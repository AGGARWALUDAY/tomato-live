import { inArray, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { createClient } from "redis";
import { z } from "zod";
import { outboxEvents } from "../../infrastructure/schema.js";

export const trackingChannel = "tomato:{riders}:tracking";
export const trackingNotification = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("location"), rider_id: z.uuid() }),
  z.object({
    kind: z.literal("order"),
    order_id: z.uuid(),
    rider_id: z.uuid().optional(),
  }),
]);

export function publishOrderChanges(
  db: NodePgDatabase,
  redis: ReturnType<typeof createClient>,
) {
  return db.transaction(async (tx) => {
    const events = await tx
      .select({
        id: outboxEvents.id,
        orderId: outboxEvents.orderId,
        riderId: sql<string | null>`${outboxEvents.payload}->>'rider_id'`,
      })
      .from(outboxEvents)
      .where(isNull(outboxEvents.publishedAt))
      .orderBy(outboxEvents.createdAt)
      .limit(50)
      .for("update", { skipLocked: true });
    if (!events.length) return false;

    // Mark only after Redis confirms publication. A retry can send a duplicate
    // hint, which the gateway handles by reading current state.
    await Promise.all(
      events.map(({ orderId, riderId }) =>
        redis.sendCommand(
          [
            "PUBLISH",
            trackingChannel,
            JSON.stringify({
              kind: "order",
              order_id: orderId,
              rider_id: riderId ?? undefined,
            }),
          ],
          { timeout: 1_500 },
        ),
      ),
    );
    await tx
      .update(outboxEvents)
      .set({ publishedAt: sql`clock_timestamp()` })
      .where(
        inArray(
          outboxEvents.id,
          events.map(({ id }) => id),
        ),
      );
    return events.length === 50;
  });
}
