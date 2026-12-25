import { z } from "zod";
import { orderStatuses } from "../../infrastructure/schema.js";

export const orderId = z.uuid().toLowerCase();
export const idempotencyKey = z.string().regex(/^[!-~]{1,128}$/);
export const createOrderBody = z.strictObject({
  restaurant_id: orderId,
  items: z
    .array(
      z.strictObject({
        menu_item_id: orderId,
        quantity: z.number().int().min(1).max(100),
      }),
    )
    .min(1)
    .max(50)
    .refine(
      (items) =>
        new Set(items.map((item) => item.menu_item_id)).size === items.length,
    ),
  delivery_location: z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
});
export const transitionBody = z.strictObject({
  status: z.enum(orderStatuses),
});

export const evaluatorOrderBody = createOrderBody.extend({
  items: createOrderBody.shape.items.optional(),
});
export type CreateOrder = z.infer<typeof evaluatorOrderBody>;
export type OrderStatus = (typeof orderStatuses)[number];
