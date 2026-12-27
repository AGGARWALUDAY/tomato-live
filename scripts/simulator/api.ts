import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";

const actor = z.object({ id: z.uuid(), token: z.string().min(1) });
const actors = z.object({
  riders: z.array(actor.extend({ capacity: z.int().positive() })),
  restaurants: z.array(actor),
  customers: z.array(actor),
});
const createdOrder = z.object({ id: z.uuid(), total: z.int().positive() });
const offers = z.object({
  offers: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })),
});
export type Actor = z.infer<typeof actor>;
export type Point = { lat: number; lng: number };

export class RequestError extends Error {
  constructor(
    readonly status: number,
    operation: string,
  ) {
    super(`${operation} returned HTTP ${status}`);
  }
}

export function simulatorApi(base: URL, paymentSecret: string) {
  async function call(
    path: string,
    auth?: Actor,
    body?: object | string,
    headers?: Record<string, string>,
  ) {
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth.token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(4_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RequestError(
        response.status,
        `${body === undefined ? "GET" : "POST"} ${path}`,
      );
    }
    return response;
  }

  return {
    async ready() {
      await (await call("/ready")).json();
    },
    async seed(near: Point, count: number, capacity: number) {
      const response = await call("/api/eval/actors", undefined, {
        riders: count,
        restaurants: 1,
        customers: Math.min(count, 10),
        near,
        rider_capacity: capacity,
      });
      return actors.parse(await response.json());
    },
    async create(customer: Actor, restaurant: Actor, destination: Point) {
      const response = await call(
        "/api/orders",
        customer,
        {
          restaurant_id: restaurant.id,
          delivery_location: destination,
        },
        { "Idempotency-Key": randomUUID() },
      );
      return createdOrder.parse(await response.json());
    },
    async pay(order: z.infer<typeof createdOrder>) {
      const rawBody = JSON.stringify({
        id: randomUUID(),
        type: "payment.succeeded",
        data: { order_id: order.id, amount: order.total },
      });
      const timestamp = Math.floor(Date.now() / 1_000);
      const signature = createHmac("sha256", paymentSecret)
        .update(`${timestamp}.${rawBody}`)
        .digest("hex");
      await (
        await call("/api/payments/webhook", undefined, rawBody, {
          "X-Signature": `t=${timestamp},v1=${signature}`,
        })
      ).json();
    },
    async transition(
      auth: Actor,
      id: string,
      status: "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED",
    ) {
      await (await call(`/api/orders/${id}/status`, auth, { status })).json();
    },
    async ping(rider: Actor, point: Point) {
      await (
        await call(`/api/riders/${rider.id}/location`, rider, point)
      ).json();
    },
    async offers(rider: Actor) {
      return offers.parse(
        await (await call(`/api/riders/${rider.id}/offers`, rider)).json(),
      ).offers;
    },
    async accept(rider: Actor, offerId: string) {
      await (
        await call(
          `/api/riders/${rider.id}/offers/${offerId}/accept`,
          rider,
          {},
        )
      ).json();
    },
  };
}
