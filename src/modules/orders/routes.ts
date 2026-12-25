import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { type Actor, createJwt, requireRole } from "../auth/security.js";
import { validate } from "../http/errors.js";
import {
  createOrderBody,
  idempotencyKey,
  orderId,
  transitionBody,
} from "./contracts.js";
import { changeOrderStatus, createOrder, getOrder } from "./service.js";

export function orderRoutes(
  db: NodePgDatabase,
  jwt: ReturnType<typeof createJwt>,
) {
  const router = express.Router();
  const json = express.json({ limit: "16kb" });

  router.post(
    "/",
    jwt.authenticate,
    requireRole("customer"),
    json,
    async (req, res) => {
      const key = validate(idempotencyKey, req.get("Idempotency-Key"));
      const input = validate(createOrderBody, req.body);
      const order = await createOrder(
        db,
        res.locals.actor as Actor,
        key,
        input,
      );
      res.location(`/api/orders/${order.id}`).status(201).json(order);
    },
  );

  router.get("/:id", jwt.authenticate, async (req, res) => {
    const order = await getOrder(
      db,
      res.locals.actor as Actor,
      validate(orderId, req.params.id),
    );
    res.set("Cache-Control", "no-store").json(order);
  });

  router.post("/:id/status", jwt.authenticate, json, async (req, res) => {
    const id = validate(orderId, req.params.id);
    const { status } = validate(transitionBody, req.body);
    const order = await changeOrderStatus(
      db,
      res.locals.actor as Actor,
      id,
      status,
    );
    res.json(order);
  });

  return router;
}
