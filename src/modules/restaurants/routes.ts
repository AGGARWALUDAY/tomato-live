import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { z } from "zod";
import { menuItems, restaurants } from "../../infrastructure/schema.js";
import {
  type Actor,
  createJwt,
  requireOwner,
  requireRole,
} from "../auth/security.js";
import { ApiError, validate } from "../http/errors.js";

export function restaurantRoutes(
  db: NodePgDatabase,
  jwt: ReturnType<typeof createJwt>,
) {
  const router = express.Router();
  router.get(
    "/:id/menu",
    jwt.authenticate,
    requireRole("customer", "restaurant", "admin"),
    async (req, res) => {
      const id = validate(z.uuid(), req.params.id);
      const actor = res.locals.actor as Actor;
      if (actor.role === "restaurant") requireOwner(actor, id);
      const [restaurant] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(eq(restaurants.id, id));
      if (!restaurant)
        throw new ApiError(404, "NOT_FOUND", "Restaurant unavailable.");
      const items = await db
        .select({
          id: menuItems.id,
          name: menuItems.name,
          price: menuItems.price,
        })
        .from(menuItems)
        .where(eq(menuItems.restaurantId, id))
        .orderBy(menuItems.id);
      res.json({ items });
    },
  );
  return router;
}
