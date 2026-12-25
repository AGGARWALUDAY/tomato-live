import { createHmac, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

const base = process.env.PAYMENT_TEST_URL;
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
type Actor = { id: string; token: string };
type Order = {
  id: string;
  status: string;
  payment_status: string;
  total: number;
  version: number;
};

function request(path: string, token?: string, body?: object, key?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers["Idempotency-Key"] = key;
  if (body) headers["Content-Type"] = "application/json";
  return fetch(base + path, {
    headers,
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

function sign(body: string, now = Math.floor(Date.now() / 1000)) {
  if (!secret)
    throw new Error(
      "PAYMENT_WEBHOOK_SECRET is required for the integration test.",
    );
  const digest = createHmac("sha256", secret)
    .update(`${now}.`)
    .update(body)
    .digest("hex");
  return `t=${now},v1=${digest}`;
}

function webhook(body: string, signature = sign(body)) {
  return fetch(base + "/api/payments/webhook", {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", "X-Signature": signature },
  });
}

function event(order: Order, id = randomUUID(), amount = order.total) {
  return (
    JSON.stringify(
      { id, type: "payment.succeeded", data: { order_id: order.id, amount } },
      null,
      2,
    ) + "\n"
  );
}

describe.skipIf(!base)("Phase 4 payments on PostgreSQL", () => {
  let customer: Actor;
  let restaurant: Actor;
  let otherRestaurant: Actor;
  let menuItem: string;

  beforeAll(async () => {
    const result = await request("/api/eval/actors", undefined, {
      riders: 0,
      restaurants: 2,
      customers: 1,
      near: { lat: 12.97, lng: 77.59 },
      rider_capacity: 2,
    });
    expect(result.status).toBe(200);
    const actors = (await result.json()) as {
      customers: Actor[];
      restaurants: Actor[];
    };
    [customer] = actors.customers;
    [restaurant, otherRestaurant] = actors.restaurants;
    const menu = await request(
      `/api/restaurants/${restaurant.id}/menu`,
      customer.token,
    );
    menuItem = ((await menu.json()) as { items: { id: string }[] }).items[0].id;
  });

  async function createOrder() {
    const result = await request(
      "/api/orders",
      customer.token,
      {
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItem, quantity: 2 }],
        delivery_location: { lat: 12.96, lng: 77.6 },
      },
      randomUUID(),
    );
    expect(result.status).toBe(201);
    return (await result.json()) as Order;
  }

  async function getOrder(order: Order) {
    const result = await request(`/api/orders/${order.id}`, customer.token);
    expect(result.status).toBe(200);
    return (await result.json()) as Order;
  }

  function transition(order: Order, actor: Actor, status: string) {
    return request(`/api/orders/${order.id}/status`, actor.token, { status });
  }

  it("rejects unverified or incorrect payment and accepts only after a verified payment", async () => {
    const order = await createOrder();
    const id = randomUUID();
    const valid = event(order, id);
    const signature = sign(valid);
    const now = Math.floor(Date.now() / 1000);
    expect(
      await (await transition(order, restaurant, "ACCEPTED")).json(),
    ).toMatchObject({ error: { code: "PAYMENT_REQUIRED" } });

    expect((await webhook(valid, "")).status).toBe(400);
    expect((await webhook(valid + " ", signature)).status).toBe(400);
    expect((await webhook(valid, sign(valid, now - 301))).status).toBe(400);
    expect((await webhook(valid, sign(valid, now + 310))).status).toBe(400);
    expect((await webhook("{invalid json")).status).toBe(400);
    expect((await webhook(event(order, id, order.total + 1))).status).toBe(422);
    expect(await getOrder(order)).toMatchObject({
      status: "PLACED",
      payment_status: "PENDING",
      version: 1,
    });

    const deliveries = await Promise.all(
      Array.from({ length: 16 }, () => webhook(valid, signature)),
    );
    expect(deliveries.every((result) => result.status === 200)).toBe(true);
    expect(await deliveries[0].json()).toEqual({ received: true });
    expect(await getOrder(order)).toMatchObject({
      status: "PLACED",
      payment_status: "SUCCEEDED",
      version: 2,
    });

    expect((await webhook(valid, sign(valid, now - 600))).status).toBe(400);
    expect((await webhook(event(order, id, order.total + 1))).status).toBe(409);
    expect((await webhook(event(order))).status).toBe(409);
    const other = await createOrder();
    expect((await webhook(event(other, id))).status).toBe(409);
    expect(await getOrder(other)).toMatchObject({
      payment_status: "PENDING",
      version: 1,
    });

    expect((await transition(order, otherRestaurant, "ACCEPTED")).status).toBe(
      403,
    );
    const accepted = await transition(order, restaurant, "ACCEPTED");
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      status: "ACCEPTED",
      payment_status: "SUCCEEDED",
      version: 3,
    });
  }, 20_000);

  it("serializes different event IDs and records refunds for paid cancellations", async () => {
    const order = await createOrder();
    const results = await Promise.all([
      webhook(event(order)),
      webhook(event(order)),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await getOrder(order)).toMatchObject({
      payment_status: "SUCCEEDED",
      version: 2,
    });
    const cancelled = await transition(order, customer, "CANCELLED");
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({
      status: "CANCELLED",
      payment_status: "REFUND_PENDING",
      version: 3,
    });

    const cancelledFirst = await createOrder();
    expect(
      (await transition(cancelledFirst, customer, "CANCELLED")).status,
    ).toBe(200);
    const late = event(cancelledFirst);
    expect((await webhook(late)).status).toBe(200);
    expect((await webhook(late)).status).toBe(200);
    expect(await getOrder(cancelledFirst)).toMatchObject({
      status: "CANCELLED",
      payment_status: "REFUND_PENDING",
      version: 3,
    });
    expect(
      (await transition(cancelledFirst, restaurant, "ACCEPTED")).status,
    ).toBe(409);
  }, 20_000);
});
