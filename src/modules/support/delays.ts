import type { DelayReason } from "./contracts.js";
import type { OrderFacts } from "./facts.js";

const minutes = 60;
const stageThresholds = {
  payment: 5 * minutes,
  acceptance: 5 * minutes,
  preparation: 20 * minutes,
  dispatch: 2 * minutes,
  pickup: 10 * minutes,
  delivery: 30 * minutes,
};

type Delay = {
  is_delayed: boolean | null;
  reason: DelayReason;
  elapsed_seconds: number | null;
  threshold_seconds: number | null;
};

export function classifyDelay({ order, evidence }: OrderFacts): Delay {
  function measure(
    since: number | null,
    threshold: number,
    reason: DelayReason,
  ): Delay {
    if (since === null) {
      return {
        is_delayed: null,
        reason: "INSUFFICIENT_DATA",
        elapsed_seconds: null,
        threshold_seconds: threshold,
      };
    }
    const elapsed = Math.max(0, Math.floor(evidence.observedAt - since));
    const delayed = elapsed >= threshold;
    return {
      is_delayed: delayed,
      reason: delayed ? reason : "WITHIN_STAGE_THRESHOLD",
      elapsed_seconds: elapsed,
      threshold_seconds: threshold,
    };
  }

  switch (order.status) {
    case "PLACED":
      return order.payment_status === "PENDING"
        ? measure(
            evidence.createdAt,
            stageThresholds.payment,
            "PAYMENT_PENDING",
          )
        : measure(
            evidence.paidAt,
            stageThresholds.acceptance,
            "RESTAURANT_ACCEPTANCE",
          );
    case "ACCEPTED":
      return measure(
        evidence.stageAt,
        stageThresholds.preparation,
        "RESTAURANT_PREPARATION",
      );
    case "READY":
      if (evidence.assignedAt !== null) {
        return measure(
          evidence.assignedAt,
          stageThresholds.pickup,
          order.location_status === "STALE"
            ? "RIDER_LOCATION_STALE"
            : "PICKUP_WAIT",
        );
      }
      if (evidence.releasedAt !== null) {
        return measure(
          evidence.releasedAt,
          stageThresholds.dispatch,
          "RIDER_REASSIGNMENT",
        );
      }
      return measure(
        evidence.stageAt,
        stageThresholds.dispatch,
        evidence.expiredOffers > 0 ? "OFFER_EXPIRED" : "DISPATCH_WAIT",
      );
    case "PICKED_UP":
      return measure(
        evidence.stageAt,
        stageThresholds.delivery,
        order.location_status === "STALE"
          ? "RIDER_LOCATION_STALE"
          : "DELIVERY_IN_PROGRESS",
      );
    case "DELIVERED":
    case "CANCELLED":
      return {
        is_delayed: false,
        reason: "NO_ACTIVE_DELAY",
        elapsed_seconds: null,
        threshold_seconds: null,
      };
  }
}

export const delayExplanation: Record<DelayReason, string> = {
  NO_ACTIVE_DELAY: "There is no active delivery to assess for delays.",
  WITHIN_STAGE_THRESHOLD:
    "The current stage is within its support time threshold.",
  INSUFFICIENT_DATA:
    "The timing information needed to assess this stage is unavailable.",
  PAYMENT_PENDING: "Payment confirmation is still pending.",
  RESTAURANT_ACCEPTANCE:
    "Payment is confirmed and the restaurant has yet to accept the order.",
  RESTAURANT_PREPARATION:
    "The restaurant is still preparing the order after the preparation time threshold.",
  DISPATCH_WAIT:
    "The order is ready and is still waiting for a rider to accept an offer.",
  OFFER_EXPIRED:
    "At least one rider offer expired and the order is still waiting for a rider.",
  RIDER_REASSIGNMENT:
    "The previous assignment ended before pickup and the order is waiting for a replacement rider.",
  RIDER_LOCATION_STALE:
    "The current stage has exceeded its time threshold and the assigned rider's latest location is stale or missing.",
  PICKUP_WAIT:
    "A rider has accepted the order and pickup is still pending after the pickup time threshold.",
  DELIVERY_IN_PROGRESS:
    "The rider picked up the order and the delivery time threshold has passed. A more specific cause hasn't been recorded.",
};
