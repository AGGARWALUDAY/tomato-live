import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  orders,
  outboxEvents,
  paymentEvents,
  payments,
} from "../../infrastructure/schema.js";
import { ApiError } from "../http/errors.js";
import type { PaymentEvent } from "./contracts.js";

export function settlePayment(
  db: NodePgDatabase,
  event: PaymentEvent,
  bodyHash: string,
) {
  const { order_id: orderId, amount } = event.data;

  return db.transaction(async (tx) => {
    // Status changes use the same order lock, including restaurant acceptance and cancellation.
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .for("update");
    if (!order) throw new ApiError(404, "NOT_FOUND", "Order unavailable.");

    const [claimed] = await tx
      .insert(paymentEvents)
      .values({
        eventId: event.id,
        orderId,
        bodyHash,
      })
      .onConflictDoNothing({ target: paymentEvents.eventId })
      .returning({ id: paymentEvents.eventId });
    if (!claimed) {
      const [previous] = await tx
        .select({ bodyHash: paymentEvents.bodyHash })
        .from(paymentEvents)
        .where(eq(paymentEvents.eventId, event.id));
      if (previous.bodyHash !== bodyHash)
        throw new ApiError(
          409,
          "PAYMENT_EVENT_CONFLICT",
          "This payment event ID was used with a different payload.",
        );
      return;
    }

    if (amount !== order.total)
      throw new ApiError(
        422,
        "PAYMENT_AMOUNT_MISMATCH",
        "Payment amount must match the order total.",
      );
    if (order.paymentStatus !== "PENDING")
      throw new ApiError(
        409,
        "ORDER_ALREADY_PAID",
        "A payment has already been recorded for this order.",
      );

    const [payment] = await tx
      .insert(payments)
      .values({ orderId, eventId: event.id, amount })
      .onConflictDoNothing({ target: payments.orderId })
      .returning({ orderId: payments.orderId });
    if (!payment)
      throw new ApiError(
        409,
        "ORDER_ALREADY_PAID",
        "A payment has already been recorded for this order.",
      );

    const paymentStatus =
      order.status === "CANCELLED" ? "REFUND_PENDING" : "SUCCEEDED";
    const version = order.version + 1;
    await tx
      .update(orders)
      .set({
        paymentStatus,
        version,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(orders.id, orderId));
    await tx.insert(outboxEvents).values({
      orderId,
      version,
      eventType: "PAYMENT_SUCCEEDED",
      payload: {
        order_id: orderId,
        version,
        status: order.status,
        payment_status: paymentStatus,
      },
    });
  });
}
