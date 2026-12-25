import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assignments, riders } from "../../infrastructure/schema.js";
import type { Coordinates } from "./contracts.js";
import type { RiderLocations } from "./location-store.js";

export async function findNearbyRiders(
  db: NodePgDatabase,
  locations: RiderLocations,
  origin: Coordinates,
  { radiusKm = 5, limit = 20 }: { radiusKm?: number; limit?: number } = {},
) {
  if (
    !Number.isFinite(radiusKm) ||
    radiusKm <= 0 ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  ) {
    throw new RangeError("Search radius and result limit must be positive.");
  }

  let candidateCount = Math.max(20, limit * 2);
  while (true) {
    const { matched, online } = await locations.nearest(
      origin,
      radiusKm,
      candidateCount,
    );
    const candidates =
      online.length === 0
        ? []
        : await db
            .select({ id: riders.id })
            .from(riders)
            .leftJoin(
              assignments,
              and(
                eq(assignments.riderId, riders.id),
                eq(assignments.status, "ACTIVE"),
              ),
            )
            .where(
              and(
                eq(riders.enabled, true),
                inArray(
                  riders.id,
                  online.map(({ id }) => id),
                ),
              ),
            )
            .groupBy(riders.id)
            .having(sql`${count(assignments.id)} < ${riders.capacity}`);

    const eligible = new Set(candidates.map(({ id }) => id));
    const results = online.filter(({ id }) => eligible.has(id)).slice(0, limit);
    if (results.length === limit || matched < candidateCount) return results;
    candidateCount *= 2;
  }
}
