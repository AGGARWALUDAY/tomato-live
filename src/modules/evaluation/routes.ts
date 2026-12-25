import { randomUUID } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { z } from "zod";
import {
  menuItems,
  restaurants,
  riders,
  users,
} from "../../infrastructure/schema.js";
import { type Actor, type Role, createJwt } from "../auth/security.js";
import { ApiError, validate } from "../http/errors.js";
import { coordinates } from "../riders/contracts.js";
import type { RiderLocations } from "../riders/location-store.js";

const count = z.number().int().min(0).max(500);
export const actorRequest = z.strictObject({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(100),
});

function makeActors(count: number, role: Role): Actor[] {
  return Array.from({ length: count }, () => ({ id: randomUUID(), role }));
}

export function evaluationRoutes(
  db: NodePgDatabase,
  jwt: ReturnType<typeof createJwt>,
  locations: RiderLocations,
) {
  const router = express.Router();
  router.post("/actors", express.json({ limit: "8kb" }), async (req, res) => {
    const input = validate(actorRequest, req.body);
    const customers = makeActors(input.customers, "customer");
    const restaurantActors = makeActors(input.restaurants, "restaurant");
    const riderActors = makeActors(input.riders, "rider");
    const all = [...customers, ...restaurantActors, ...riderActors];

    await db.transaction(async (tx) => {
      if (all.length) await tx.insert(users).values(all);
      if (restaurantActors.length) {
        await tx.insert(restaurants).values(
          restaurantActors.map(({ id }) => ({
            id,
            name: "Evaluation restaurant",
            ...input.near,
          })),
        );
        await tx.insert(menuItems).values(
          restaurantActors.map(({ id }) => ({
            restaurantId: id,
            name: "Evaluation meal",
            price: 15000,
          })),
        );
      }
      if (riderActors.length) {
        await tx.insert(riders).values(
          riderActors.map(({ id }) => ({
            id,
            capacity: input.rider_capacity,
            initialLat: input.near.lat,
            initialLng: input.near.lng,
          })),
        );
        const [first, ...rest] = riderActors;
        const location = coordinates.safeParse(input.near);
        if (location.success) {
          const fix = ({ id }: Actor) => ({ riderId: id, ...location.data });
          await locations.record([fix(first), ...rest.map(fix)]).catch(() => {
            throw new ApiError(
              503,
              "LOCATIONS_UNAVAILABLE",
              "Rider location storage is unavailable.",
            );
          });
        }
      }
    });

    const withToken = async (actor: Actor) => ({
      id: actor.id,
      token: await jwt.issue({ ...actor, evaluation: true }),
    });
    const [riderResults, restaurantResults, customerResults] =
      await Promise.all([
        Promise.all(
          riderActors.map(async (actor) => ({
            ...(await withToken(actor)),
            capacity: input.rider_capacity,
          })),
        ),
        Promise.all(restaurantActors.map(withToken)),
        Promise.all(customers.map(withToken)),
      ]);
    res.set("Cache-Control", "no-store").status(200).json({
      riders: riderResults,
      restaurants: restaurantResults,
      customers: customerResults,
    });
  });
  return router;
}
