import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { type Actor, type createJwt, requireRole } from "../auth/security.js";
import { ApiError, validate } from "../http/errors.js";
import type { RiderLocations } from "../riders/location-store.js";
import { delayQuery, supportRequest } from "./contracts.js";
import { classifyDelay, delayExplanation } from "./delays.js";
import {
  authorizeSupportOrder,
  lookupOrderFacts,
  type OrderFacts,
} from "./facts.js";
import type { SupportTool } from "./tool-selection.js";

function currentStage(order: OrderFacts["order"]) {
  switch (order.status) {
    case "PLACED":
      return order.payment_status === "PENDING"
        ? "Your order is awaiting payment confirmation."
        : "Your payment is confirmed and your order is waiting for restaurant acceptance.";
    case "ACCEPTED":
      return "The restaurant is preparing your order.";
    case "READY":
      return order.location_status === "UNASSIGNED"
        ? "Your order is ready and is waiting for a rider."
        : "A rider has been assigned and your order is awaiting pickup.";
    case "PICKED_UP":
      return "Your rider has picked up your order.";
    case "DELIVERED":
      return "Your order has been delivered.";
    case "CANCELLED":
      return "Your order was cancelled.";
  }
}

function arrivalEstimate(order: OrderFacts["order"]) {
  if (order.status === "DELIVERED" || order.status === "CANCELLED") return "";
  if (order.eta_seconds !== null)
    return ` Estimated time to delivery is about ${Math.max(1, Math.ceil(order.eta_seconds / 60))} min.`;
  if (order.location_status === "STALE")
    return " A recent rider location is unavailable, so there is no current ETA.";
  if (order.location_status === "UNAVAILABLE")
    return " Live location and the ETA are temporarily unavailable.";
  return "";
}

export function supportRoutes(
  db: NodePgDatabase,
  locations: RiderLocations,
  jwt: ReturnType<typeof createJwt>,
  selectTool: (question: string) => Promise<SupportTool>,
) {
  const router = express.Router();
  router.post(
    "/support/ask",
    jwt.authenticate,
    requireRole("customer"),
    express.json({ limit: "4kb" }),
    async (req, res) => {
      const input = validate(supportRequest, req.body);
      const actor = res.locals.actor as Actor;
      await authorizeSupportOrder(db, input.order_id, actor);
      const tool = await selectTool(
        "question" in input ? input.question : input.message,
      );
      if (tool === "unsupported_question") {
        throw new ApiError(
          422,
          "UNSUPPORTED_SUPPORT_QUESTION",
          "Ask about this order's status, arrival time, or delay.",
        );
      }
      const facts = await lookupOrderFacts(
        db,
        locations,
        input.order_id,
        actor,
      );
      const delay = classifyDelay(facts);
      const stage = currentStage(facts.order);
      const explanation = delayExplanation[delay.reason];
      const detail =
        tool === "get_order_status"
          ? stage
          : delay.is_delayed && delay.reason !== "RIDER_LOCATION_STALE"
            ? explanation
            : `${stage} ${explanation}`;
      const estimate =
        tool === "explain_order_delay" &&
        delay.reason === "RIDER_LOCATION_STALE"
          ? ""
          : arrivalEstimate(facts.order);
      res.set("Cache-Control", "no-store").json({
        order_id: input.order_id,
        intent: tool === "get_order_status" ? "ORDER_STATUS" : "DELAY_REASON",
        answer: `${detail}${estimate}`,
        order: facts.order,
        delay,
      });
    },
  );

  router.get(
    "/ops/delay-reasons",
    jwt.authenticate,
    requireRole("admin"),
    async (req, res) => {
      const { order_id } = validate(delayQuery, req.query);
      const facts = await lookupOrderFacts(
        db,
        locations,
        order_id,
        res.locals.actor as Actor,
      );
      const delay = classifyDelay(facts);
      res.set("Cache-Control", "no-store").json({
        order: facts.order,
        delay,
        explanation: delayExplanation[delay.reason],
        evidence: {
          observed_at: new Date(
            facts.evidence.observedAt * 1_000,
          ).toISOString(),
          expired_offers: facts.evidence.expiredOffers,
          last_release_at:
            facts.evidence.releasedAt === null
              ? null
              : new Date(facts.evidence.releasedAt * 1_000).toISOString(),
        },
      });
    },
  );
  return router;
}
