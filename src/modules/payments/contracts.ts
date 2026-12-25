import { z } from "zod";
import { orderId } from "../orders/contracts.js";

export const paymentEventBody = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => value.trim() === value),
  type: z.literal("payment.succeeded"),
  data: z.strictObject({
    order_id: orderId,
    amount: z.number().int().min(1).max(2_147_483_647),
  }),
});

export type PaymentEvent = z.infer<typeof paymentEventBody>;
