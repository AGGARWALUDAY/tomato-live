import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  assignments,
  dispatchJobs,
  orders,
  outboxEvents,
  riderOffers,
  riders,
  restaurants,
} from "../../infrastructure/schema.js";
import { ApiError } from "../http/errors.js";
import { coordinates } from "../riders/contracts.js";
import type { RiderLocations } from "../riders/location-store.js";
import { findNearbyRiders, riderHasCapacity } from "../riders/nearby.js";

export type DispatchTransaction = Parameters<
  Parameters<NodePgDatabase["transaction"]>[0]
>[0];
type Order = typeof orders.$inferSelect;
const liveOffer = sql`${riderOffers.expiresAt} > clock_timestamp()`;
const pendingOffer = eq(riderOffers.status, "PENDING");
const activeAssignment = eq(assignments.status, "ACTIVE");
const enabledRider = eq(riders.enabled, true);
const pendingDispatch = and(
  eq(dispatchJobs.type, "DISPATCH_ORDER"),
  eq(dispatchJobs.status, "PENDING"),
);
const dueDispatch = and(
  pendingDispatch,
  sql`${dispatchJobs.runAt} <= statement_timestamp()`,
);

export function queueDispatch(tx: DispatchTransaction, orderId: string) {
  return tx.insert(dispatchJobs).values({
    orderId,
    type: "DISPATCH_ORDER",
    round: sql`(select coalesce(max(round), 0) + 1 from rider_offers where order_id = ${orderId})`,
  });
}

export async function setDispatchStatus(
  tx: DispatchTransaction,
  order: Order,
  status: Order["dispatchStatus"],
  riderId?: string,
) {
  if (order.dispatchStatus === status) return;
  const version = order.version + 1;
  await tx
    .update(orders)
    .set({
      dispatchStatus: status,
      version,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(orders.id, order.id));
  await tx.insert(outboxEvents).values({
    orderId: order.id,
    version,
    eventType: "ORDER_DISPATCH_CHANGED",
    payload: {
      order_id: order.id,
      version,
      status: order.status,
      dispatch_status: status,
      ...(riderId ? { rider_id: riderId } : {}),
    },
  });
}

async function canTakeOrder(
  tx: DispatchTransaction,
  riderId: string,
  includeOffers: boolean,
) {
  const [available] = await tx
    .select({ id: riders.id })
    .from(riders)
    .where(
      and(
        eq(riders.id, riderId),
        enabledRider,
        riderHasCapacity(includeOffers),
      ),
    );
  return Boolean(available);
}

async function pickRider(
  tx: DispatchTransaction,
  locations: RiderLocations,
  origin: { lat: number; lng: number },
  tried: Set<string>,
) {
  if (!coordinates.safeParse(origin).success) return undefined;
  const limit = 20;
  for (;;) {
    const candidates = await findNearbyRiders(tx, locations, origin, {
      limit,
      excluded: tried,
    });
    for (const { id } of candidates) {
      tried.add(id);
      const [locked] = await tx
        .select({ id: riders.id })
        .from(riders)
        .where(and(eq(riders.id, id), enabledRider))
        .for("update", { skipLocked: true });
      // Recheck in a new statement after the lock, using a fresh snapshot.
      if (
        locked &&
        (await canTakeOrder(tx, id, true)) &&
        (await locations.online([id])).has(id)
      )
        return id;
    }
    if (candidates.length < limit) return undefined;
  }
}

export function dispatchNext(db: NodePgDatabase, locations: RiderLocations) {
  return db.transaction(async (tx) => {
    // Hold the order lock through the short job transaction. On crash PostgreSQL
    // rolls it back and releases the lock, leaving the job available to other workers.
    const [due] = await tx
      .select({
        order: orders,
        jobId: dispatchJobs.id,
        origin: { lat: restaurants.lat, lng: restaurants.lng },
      })
      .from(dispatchJobs)
      .innerJoin(orders, eq(dispatchJobs.orderId, orders.id))
      .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
      .where(dueDispatch)
      .orderBy(dispatchJobs.runAt, dispatchJobs.id)
      .limit(1)
      .for("update", { of: orders, skipLocked: true });
    if (!due) return false;
    const { order, jobId, origin } = due;
    const jobMatch = eq(dispatchJobs.id, jobId);
    // The queue row can change between the first statement's snapshot and the order lock.
    const [job] = await tx
      .select()
      .from(dispatchJobs)
      .where(and(jobMatch, dueDispatch));
    if (!job) return true;
    const offerMatch = eq(riderOffers.orderId, order.id);
    const [assigned] = await tx
      .select({ id: assignments.id })
      .from(assignments)
      .where(and(eq(assignments.orderId, order.id), activeAssignment))
      .limit(1);
    if (order.status !== "READY" || assigned) {
      await tx
        .update(dispatchJobs)
        .set({ status: "COMPLETED" })
        .where(jobMatch);
      return true;
    }

    await tx
      .update(riderOffers)
      .set({ status: "EXPIRED" })
      .where(
        and(
          offerMatch,
          pendingOffer,
          sql`${riderOffers.expiresAt} <= clock_timestamp()`,
        ),
      );
    const round = await tx
      .select({
        id: riderOffers.id,
        riderId: riderOffers.riderId,
        status: riderOffers.status,
      })
      .from(riderOffers)
      .where(and(offerMatch, eq(riderOffers.round, job.round)));
    const pending = round.find((offer) => offer.status === "PENDING");
    if (pending) {
      await tx
        .update(dispatchJobs)
        .set({
          runAt: sql`(select expires_at from rider_offers where id = ${pending.id})`,
        })
        .where(jobMatch);
      return true;
    }

    const riderId = await pickRider(
      tx,
      locations,
      origin,
      new Set(round.map((offer) => offer.riderId)),
    );
    if (!riderId) {
      await tx
        .update(dispatchJobs)
        .set({
          round: job.round + 1,
          runAt: sql`clock_timestamp() + interval '5 seconds'`,
        })
        .where(jobMatch);
      await setDispatchStatus(tx, order, "SEARCHING");
      return true;
    }

    const [offer] = await tx
      .insert(riderOffers)
      .values({
        orderId: order.id,
        riderId,
        round: job.round,
        expiresAt: sql`clock_timestamp() + interval '30 seconds'`,
      })
      .returning({ id: riderOffers.id });
    await tx
      .update(dispatchJobs)
      .set({
        attempts: job.attempts + 1,
        runAt: sql`(select expires_at from rider_offers where id = ${offer.id})`,
      })
      .where(jobMatch);
    await setDispatchStatus(tx, order, "OFFERED");
    return true;
  });
}

export function listOffers(db: NodePgDatabase, riderId: string) {
  return db
    .select({ offer_id: riderOffers.id, order_id: riderOffers.orderId })
    .from(riderOffers)
    .where(and(eq(riderOffers.riderId, riderId), pendingOffer, liveOffer))
    .orderBy(riderOffers.expiresAt, riderOffers.id);
}

export function acceptOffer(
  db: NodePgDatabase,
  locations: RiderLocations,
  riderId: string,
  offerId: string,
) {
  return db.transaction(async (tx) => {
    const ownedOffer = and(
      eq(riderOffers.id, offerId),
      eq(riderOffers.riderId, riderId),
    );
    const [order] = await tx
      .select({ order: orders })
      .from(orders)
      .innerJoin(riderOffers, eq(riderOffers.orderId, orders.id))
      .where(ownedOffer)
      .for("update", { of: orders });
    if (!order) throw new ApiError(404, "NOT_FOUND", "Offer unavailable.");
    const current = order.order;
    const [pending] = await tx
      .select({ id: riderOffers.id })
      .from(riderOffers)
      .where(and(ownedOffer, pendingOffer, liveOffer));
    if (
      !pending ||
      current.status !== "READY" ||
      current.dispatchStatus !== "OFFERED"
    )
      throw new ApiError(
        409,
        "OFFER_UNAVAILABLE",
        "The offer is no longer available.",
      );

    await tx
      .select({ id: riders.id })
      .from(riders)
      .where(eq(riders.id, riderId))
      .for("update");
    if (!(await canTakeOrder(tx, riderId, false)))
      throw new ApiError(
        409,
        "RIDER_UNAVAILABLE",
        "The rider has no available capacity.",
      );
    const online = await locations.online([riderId]).catch(() => {
      throw new ApiError(
        503,
        "LOCATIONS_UNAVAILABLE",
        "Rider location storage is unavailable.",
      );
    });
    if (!online.has(riderId))
      throw new ApiError(
        409,
        "RIDER_OFFLINE",
        "Send a location update before accepting offers.",
      );

    // Check against the wall clock after both locks and the presence lookup.
    const [accepted] = await tx
      .update(riderOffers)
      .set({ status: "ACCEPTED" })
      .where(and(ownedOffer, pendingOffer, liveOffer))
      .returning({ id: riderOffers.id });
    if (!accepted)
      throw new ApiError(
        409,
        "OFFER_UNAVAILABLE",
        "The offer is no longer available.",
      );
    const [assignment] = await tx
      .insert(assignments)
      .values({
        orderId: current.id,
        riderId,
        assignedAt: sql`clock_timestamp()`,
      })
      .returning({ id: assignments.id });
    await tx
      .update(dispatchJobs)
      .set({ status: "COMPLETED" })
      .where(and(eq(dispatchJobs.orderId, current.id), pendingDispatch));
    await setDispatchStatus(tx, current, "ASSIGNED", riderId);
    return {
      offer_id: offerId,
      order_id: current.id,
      assignment_id: assignment.id,
    };
  });
}
