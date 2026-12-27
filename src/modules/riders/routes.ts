import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { z } from "zod";
import {
  type Actor,
  createJwt,
  requireOwner,
  requireRole,
} from "../auth/security.js";
import { acceptOffer, listOffers } from "../dispatch/service.js";
import { ApiError, validate } from "../http/errors.js";
import { coordinates } from "./contracts.js";
import type { RiderLocations } from "./location-store.js";

export function riderRoutes(
  db: NodePgDatabase,
  locations: RiderLocations,
  jwt: ReturnType<typeof createJwt>,
) {
  const router = express.Router();
  const id = z.uuid().toLowerCase();
  router.get(
    "/:id/offers",
    jwt.authenticate,
    requireRole("rider"),
    async (req, res) => {
      const riderId = validate(id, req.params.id);
      requireOwner(res.locals.actor as Actor, riderId);
      res
        .set("Cache-Control", "no-store")
        .json({ offers: await listOffers(db, riderId) });
    },
  );
  router.post(
    "/:id/offers/:offerId/accept",
    jwt.authenticate,
    requireRole("rider"),
    async (req, res) => {
      const riderId = validate(id, req.params.id);
      requireOwner(res.locals.actor as Actor, riderId);
      const offerId = validate(id, req.params.offerId);
      res
        .set("Cache-Control", "no-store")
        .json(await acceptOffer(db, locations, riderId, offerId));
    },
  );
  router.post(
    "/:id/location",
    jwt.authenticate,
    requireRole("rider"),
    express.json({ limit: "2kb" }),
    async (req, res) => {
      const riderId = validate(id, req.params.id);
      requireOwner(res.locals.actor as Actor, riderId);
      const fix = validate(coordinates, req.body);
      const [lastSeenMs, sequence] = await locations
        .record([{ riderId, ...fix }])
        .catch(() => {
          throw new ApiError(
            503,
            "LOCATIONS_UNAVAILABLE",
            "Rider location storage is unavailable.",
          );
        });
      res.set("Cache-Control", "no-store").json({
        ...fix,
        last_seen_at: new Date(lastSeenMs).toISOString(),
        sequence,
      });
    },
  );
  return router;
}
