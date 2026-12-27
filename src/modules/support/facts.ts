import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  assignments,
  orderHistory,
  orders,
  payments,
  riderOffers,
} from "../../infrastructure/schema.js";
import type { Actor } from "../auth/security.js";
import { ApiError } from "../http/errors.js";
import type { RiderLocations } from "../riders/location-store.js";
import { estimateArrival, loadTrackingRoute } from "../tracking/snapshot.js";
import type { LocationStatus } from "./contracts.js";

function verifyAccess(order: { customerId: string } | undefined, actor: Actor) {
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order unavailable.");
  if (
    actor.role === "admin" ||
    (actor.role === "customer" && order.customerId === actor.id)
  )
    return;
  throw new ApiError(
    403,
    "FORBIDDEN",
    "This order is unavailable to the requester.",
  );
}

export async function authorizeSupportOrder(
  db: NodePgDatabase,
  id: string,
  actor: Actor,
) {
  const [order] = await db
    .select({ customerId: orders.customerId })
    .from(orders)
    .where(eq(orders.id, id));
  verifyAccess(order, actor);
}

export async function lookupOrderFacts(
  db: NodePgDatabase,
  locations: RiderLocations,
  id: string,
  actor: Actor,
) {
  // Keep outer columns qualified when Drizzle renders the single-table selection.
  const outerId = sql`${orders}.${sql.identifier(orders.id.name)}`;
  const outerStatus = sql`${orders}.${sql.identifier(orders.status.name)}`;
  const { route, evidence } = await db.transaction(
    async (tx) => {
      const [evidence] = await tx
        .select({
          customerId: orders.customerId,
          createdAt: sql<number>`extract(epoch from ${orders.createdAt})::float8`,
          observedAt: sql<number>`extract(epoch from statement_timestamp())::float8`,
          stageAt: sql<
            number | null
          >`(select extract(epoch from ${orderHistory.createdAt})::float8
        from ${orderHistory} where ${orderHistory.orderId} = ${outerId}
        and ${orderHistory.status} = ${outerStatus} order by ${orderHistory.version} desc limit 1)`,
          paidAt: sql<
            number | null
          >`(select extract(epoch from ${payments.paidAt})::float8
        from ${payments} where ${payments.orderId} = ${outerId})`,
          assignedAt: sql<
            number | null
          >`(select extract(epoch from ${assignments.assignedAt})::float8
        from ${assignments} where ${assignments.orderId} = ${outerId} and ${assignments.status} = 'ACTIVE')`,
          releasedAt: sql<
            number | null
          >`(select extract(epoch from max(${assignments.endedAt}))::float8
        from ${assignments} where ${assignments.orderId} = ${outerId} and ${assignments.status} = 'RELEASED')`,
          expiredOffers: sql<number>`(select count(*)::integer from ${riderOffers}
        where ${riderOffers.orderId} = ${outerId} and (${riderOffers.status} = 'EXPIRED'
        or (${riderOffers.status} = 'PENDING' and ${riderOffers.expiresAt} <= statement_timestamp())))`,
        })
        .from(orders)
        .where(eq(orders.id, id));
      verifyAccess(evidence, actor);
      return {
        evidence,
        route: await loadTrackingRoute(tx, id, evidence.customerId),
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );

  const latest = route.rider_id
    ? await locations.latest(route.rider_id).catch(() => undefined)
    : null;
  const locationStatus: LocationStatus = !route.rider_id
    ? "UNASSIGNED"
    : latest === undefined
      ? "UNAVAILABLE"
      : latest === null
        ? "STALE"
        : "LIVE";
  const eta = latest
    ? estimateArrival(latest.fix, route.stops, id).eta_seconds
    : route.status === "DELIVERED"
      ? 0
      : null;

  return {
    order: {
      id,
      status: route.status,
      payment_status: route.payment_status,
      dispatch_status: route.dispatch_status,
      version: route.version,
      location_status: locationStatus,
      eta_seconds: eta,
    },
    evidence: {
      observedAt: evidence.observedAt,
      createdAt: evidence.createdAt,
      stageAt: evidence.stageAt,
      paidAt: evidence.paidAt,
      assignedAt: evidence.assignedAt,
      releasedAt: evidence.releasedAt,
      expiredOffers: evidence.expiredOffers,
    },
  };
}

export type OrderFacts = Awaited<ReturnType<typeof lookupOrderFacts>>;
