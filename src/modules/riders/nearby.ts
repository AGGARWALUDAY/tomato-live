import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  assignments,
  riderOffers,
  riders,
} from "../../infrastructure/schema.js";
import type { Coordinates } from "./contracts.js";
import type { RiderLocations } from "./location-store.js";

export function riderHasCapacity(includeOffers: boolean) {
  const assigned = sql`(select count(*) from ${assignments}
    where ${assignments.riderId} = ${riders.id} and ${assignments.status} = 'ACTIVE')`;
  const reserved = sql`(select count(*) from ${riderOffers}
    where ${riderOffers.riderId} = ${riders.id} and ${riderOffers.status} = 'PENDING'
    and ${riderOffers.expiresAt} > clock_timestamp())`;
  return includeOffers
    ? sql`${assigned} + ${reserved} < ${riders.capacity}`
    : sql`${assigned} < ${riders.capacity}`;
}

export async function findNearbyRiders(
  db: Pick<NodePgDatabase, "select">,
  locations: RiderLocations,
  origin: Coordinates,
  {
    radiusKm = 5,
    limit = 20,
    excluded,
  }: {
    radiusKm?: number;
    limit?: number;
    excluded?: ReadonlySet<string>;
  } = {},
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
    const untried = online.filter(({ id }) => !excluded?.has(id));
    const candidates =
      untried.length === 0
        ? []
        : await db
            .select({ id: riders.id })
            .from(riders)
            .where(
              and(
                eq(riders.enabled, true),
                inArray(
                  riders.id,
                  untried.map(({ id }) => id),
                ),
                riderHasCapacity(true),
              ),
            );

    const eligible = new Set(candidates.map(({ id }) => id));
    const results = untried
      .filter(({ id }) => eligible.has(id))
      .slice(0, limit);
    if (results.length === limit || matched < candidateCount) return results;
    candidateCount *= 2;
  }
}
