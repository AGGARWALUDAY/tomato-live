import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  assignments,
  dispatchAlerts,
  orders,
} from "../../infrastructure/schema.js";
import type { RiderLocations } from "../riders/location-store.js";
import { queueDispatch, setDispatchStatus } from "./service.js";

export async function reconcileOfflineAssignments(
  db: NodePgDatabase,
  locations: RiderLocations,
) {
  const batchSize = 200;
  let cursor: string | undefined;
  for (;;) {
    const batch = await db
      .select({
        id: assignments.id,
        orderId: assignments.orderId,
        riderId: assignments.riderId,
      })
      .from(assignments)
      .innerJoin(orders, eq(orders.id, assignments.orderId))
      .leftJoin(dispatchAlerts, eq(dispatchAlerts.assignmentId, assignments.id))
      .where(
        and(
          eq(assignments.status, "ACTIVE"),
          inArray(orders.status, ["READY", "PICKED_UP"]),
          sql`${dispatchAlerts.assignmentId} is null`,
          cursor ? gt(assignments.id, cursor) : undefined,
        ),
      )
      .orderBy(assignments.id)
      .limit(batchSize);
    if (!batch.length) return;
    const online = await locations.online([
      ...new Set(batch.map(({ riderId }) => riderId)),
    ]);
    for (const assignment of batch) {
      if (online.has(assignment.riderId)) continue;
      await db.transaction(async (tx) => {
        // Pickup, cancellation, and reassignment all serialize on this order.
        const [order] = await tx
          .select()
          .from(orders)
          .where(
            and(
              eq(orders.id, assignment.orderId),
              inArray(orders.status, ["READY", "PICKED_UP"]),
            ),
          )
          .for("update", { skipLocked: true });
        if (!order) return;
        const current = and(
          eq(assignments.id, assignment.id),
          eq(assignments.status, "ACTIVE"),
        );
        const [active] = await tx
          .select({ id: assignments.id })
          .from(assignments)
          .where(current);
        if (
          !active ||
          (await locations.online([assignment.riderId])).has(assignment.riderId)
        )
          return;

        if (order.status === "PICKED_UP") {
          await tx
            .insert(dispatchAlerts)
            .values({ assignmentId: assignment.id })
            .onConflictDoNothing();
          return;
        }
        await tx
          .update(assignments)
          .set({ status: "RELEASED", endedAt: sql`clock_timestamp()` })
          .where(current);
        await setDispatchStatus(tx, order, "SEARCHING", assignment.riderId);
        await queueDispatch(tx, order.id);
      });
    }
    if (batch.length < batchSize) return;
    cursor = batch[batch.length - 1].id;
  }
}

export function listDispatchAlerts(db: NodePgDatabase) {
  return db
    .select({
      assignment_id: dispatchAlerts.assignmentId,
      order_id: assignments.orderId,
      rider_id: assignments.riderId,
      created_at: dispatchAlerts.createdAt,
      reason: sql<string>`'RIDER_OFFLINE_AFTER_PICKUP'`,
    })
    .from(dispatchAlerts)
    .innerJoin(assignments, eq(dispatchAlerts.assignmentId, assignments.id))
    .orderBy(desc(dispatchAlerts.createdAt), dispatchAlerts.assignmentId)
    .limit(100);
}
