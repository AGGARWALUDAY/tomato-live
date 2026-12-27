import { z } from "zod";
import { orderId } from "../orders/contracts.js";

const question = z.string().trim().min(1).max(500);
export const supportRequest = z.union([
  z.strictObject({ order_id: orderId, question }),
  z.strictObject({ order_id: orderId, message: question }),
]);
export const delayQuery = z.strictObject({ order_id: orderId });

export const locationStatuses = [
  "UNASSIGNED",
  "LIVE",
  "STALE",
  "UNAVAILABLE",
] as const;
export const delayReasons = [
  "NO_ACTIVE_DELAY",
  "WITHIN_STAGE_THRESHOLD",
  "INSUFFICIENT_DATA",
  "PAYMENT_PENDING",
  "RESTAURANT_ACCEPTANCE",
  "RESTAURANT_PREPARATION",
  "DISPATCH_WAIT",
  "OFFER_EXPIRED",
  "RIDER_REASSIGNMENT",
  "RIDER_LOCATION_STALE",
  "PICKUP_WAIT",
  "DELIVERY_IN_PROGRESS",
] as const;

export type LocationStatus = (typeof locationStatuses)[number];
export type DelayReason = (typeof delayReasons)[number];
