import { execFile } from "node:child_process";
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const base = process.env.TRACKING_TEST_URL;
const project = process.env.TRACKING_TEST_COMPOSE_PROJECT;
const exec = promisify(execFile);
const paymentSecret =
  process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
type Actor = { id: string; token: string };
type Point = { lat: number; lng: number };
type Order = { id: string; total: number };
type Fix = Point & { sequence: number; last_seen_at: string };
type State = {
  order_id: string;
  status: string;
  payment_status: string;
  dispatch_status: string;
  version: number;
  rider_id: string | null;
  rider_location: Fix | null;
  eta_seconds: number | null;
  remaining_stops: number | null;
};

function request(
  path: string,
  actor?: Actor,
  body?: object,
  headers?: Record<string, string>,
) {
  return fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function trackPath(order: Order) {
  return `/api/orders/${order.id}/track`;
}

async function openStream(order: Order, customer: Actor) {
  const abort = new AbortController();
  const response = await fetch(base + trackPath(order), {
    headers: { Authorization: `Bearer ${customer.token}` },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(16_000)]),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function next() {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith(":")) continue;
        const lines = frame.split("\n");
        const name = lines.find((line) => line.startsWith("event: "))?.slice(7);
        const json = lines.find((line) => line.startsWith("data: "))?.slice(6);
        if (!name || !json) throw new Error(`Unexpected SSE frame: ${frame}`);
        return { event: name, data: JSON.parse(json) as State };
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }

  return {
    next,
    async until(matches: (state: State) => boolean) {
      for (;;) {
        const frame = await next();
        if (!frame)
          throw new Error("Tracking stream ended before the expected state");
        if (matches(frame.data)) return frame;
      }
    },
    close: () => abort.abort(),
  };
}

async function fixture() {
  const near = { lat: randomInt(-45, 46), lng: randomInt(-165, 166) };
  const res = await request("/api/eval/actors", undefined, {
    riders: 1,
    restaurants: 1,
    customers: 2,
    near,
    rider_capacity: 2,
  });
  expect(res.status).toBe(200);
  const {
    customers: [customer, other],
    restaurants: [restaurant],
    riders: [rider],
  } = (await res.json()) as {
    customers: Actor[];
    restaurants: Actor[];
    riders: Actor[];
  };

  return {
    customer,
    other,
    restaurant,
    rider,
    near,
    async create(
      owner: Actor = customer,
      delivery: Point = { ...near, lat: near.lat + 0.02 },
    ) {
      const response = await request(
        "/api/orders",
        owner,
        {
          restaurant_id: restaurant.id,
          delivery_location: delivery,
        },
        { "Idempotency-Key": randomUUID() },
      );
      expect(response.status).toBe(201);
      return (await response.json()) as Order;
    },
  };
}

async function pay(order: Order) {
  const event = {
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total },
  };
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", paymentSecret)
    .update(`${t}.${JSON.stringify(event)}`)
    .digest("hex");
  const response = await request("/api/payments/webhook", undefined, event, {
    "X-Signature": `t=${t},v1=${signature}`,
  });
  expect(response.status).toBe(200);
}

async function transition(order: Order, actor: Actor, status: string) {
  const response = await request(`/api/orders/${order.id}/status`, actor, {
    status,
  });
  expect(response.status).toBe(200);
}

async function assign(order: Order, restaurant: Actor, rider: Actor) {
  await transition(order, restaurant, "ACCEPTED");
  await transition(order, restaurant, "READY");
  const path = `/api/riders/${rider.id}/offers`;
  let offerId: string | undefined;
  await expect
    .poll(
      async () => {
        const response = await request(path, rider);
        expect(response.status).toBe(200);
        const { offers } = (await response.json()) as {
          offers: { offer_id: string; order_id: string }[];
        };
        offerId = offers.find(
          ({ order_id }) => order_id === order.id,
        )?.offer_id;
        return offerId;
      },
      { timeout: 5_000, interval: 150 },
    )
    .toBeDefined();
  expect((await request(`${path}/${offerId}/accept`, rider, {})).status).toBe(
    200,
  );
}

describe.skipIf(!base)("Phase 8 tracking on PostgreSQL and Redis", () => {
  it("authorizes only the owning customer and streams the order, rider movement, and delivery", async () => {
    const { create, customer, other, restaurant, rider, near } =
      await fixture();
    const order = await create();
    expect((await request(trackPath(order))).status).toBe(401);
    expect((await request(trackPath(order), other)).status).toBe(403);
    expect((await request(trackPath(order), rider)).status).toBe(403);
    expect(
      (await request(`/api/orders/${randomUUID()}/track`, customer)).status,
    ).toBe(404);

    const stream = await openStream(order, customer);
    try {
      expect(await stream.next()).toMatchObject({
        event: "snapshot",
        data: {
          order_id: order.id,
          status: "PLACED",
          rider_id: null,
          rider_location: null,
          eta_seconds: null,
        },
      });
      await pay(order);
      expect(
        (await stream.until((state) => state.payment_status === "SUCCEEDED"))
          .event,
      ).toBe("status");
      await assign(order, restaurant, rider);
      const assigned = await stream.until(
        (state) => state.dispatch_status === "ASSIGNED",
      );
      expect(assigned.data).toMatchObject({
        status: "READY",
        rider_id: rider.id,
        remaining_stops: 2,
        rider_location: near,
      });
      await transition(order, rider, "PICKED_UP");
      const pickedUp = await stream.until(
        (state) => state.status === "PICKED_UP",
      );
      expect(pickedUp.data.remaining_stops).toBe(1);

      const closer = { ...near, lat: near.lat + 0.01 };
      const ping = await request(
        `/api/riders/${rider.id}/location`,
        rider,
        closer,
      );
      expect(ping.status).toBe(200);
      const fix = (await ping.json()) as Fix;
      const moved = await stream.until(
        (state) => state.rider_location?.sequence === fix.sequence,
      );
      expect(moved.event).toBe("location");
      expect(moved.data.rider_location).toEqual(fix);
      expect(moved.data.eta_seconds).toBeLessThan(pickedUp.data.eta_seconds!);

      await transition(order, rider, "DELIVERED");
      expect(
        await stream.until((state) => state.status === "DELIVERED"),
      ).toMatchObject({
        event: "status",
        data: { eta_seconds: 0, remaining_stops: 0, rider_location: null },
      });
      expect(await stream.next()).toBeNull();
    } finally {
      stream.close();
    }
  }, 20_000);

  it("includes earlier stops in a two-order ETA and updates it when the other order advances", async () => {
    const { create, customer, other, restaurant, rider, near } =
      await fixture();
    const first = await create(other, { ...near, lat: near.lat - 0.04 });
    const second = await create(customer);
    await pay(first);
    await assign(first, restaurant, rider);
    await pay(second);
    await assign(second, restaurant, rider);

    const stream = await openStream(second, customer);
    try {
      const snapshot = (await stream.next())!;
      expect(snapshot.data.remaining_stops).toBe(4);
      expect(JSON.stringify(snapshot.data)).not.toContain(first.id);
      await transition(first, rider, "PICKED_UP");
      const afterPickup = await stream.until(
        (state) => state.remaining_stops === 3,
      );
      expect(afterPickup.event).toBe("eta");
      expect(afterPickup.data.version).toBe(snapshot.data.version);
      expect(afterPickup.data.eta_seconds).toBe(
        snapshot.data.eta_seconds! - 60,
      );

      await transition(first, rider, "DELIVERED");
      const afterDelivery = await stream.until(
        (state) => state.remaining_stops === 2,
      );
      expect(afterDelivery.event).toBe("eta");
      expect(afterDelivery.data.eta_seconds).toBeLessThan(
        afterPickup.data.eta_seconds!,
      );
    } finally {
      stream.close();
    }
  }, 20_000);

  it("observes a change during stream startup with more streams than database connections", async () => {
    const { create, customer } = await fixture();
    const order = await create();
    const streams: Awaited<ReturnType<typeof openStream>>[] = [];
    try {
      await Promise.all([
        pay(order),
        ...Array.from({ length: 12 }, async () => {
          const stream = await openStream(order, customer);
          streams.push(stream);
          const frame = await stream.until(
            (state) => state.payment_status === "SUCCEEDED",
          );
          expect(["snapshot", "status"]).toContain(frame.event);
          expect(frame.data.order_id).toBe(order.id);
        }),
      ]);
    } finally {
      for (const stream of streams) stream.close();
    }
  }, 20_000);

  it("clears a stale rider location, then shows a fresh ping on reconnect", async () => {
    const { create, customer, restaurant, rider, near } = await fixture();
    const order = await create();
    await pay(order);
    await assign(order, restaurant, rider);
    await transition(order, rider, "PICKED_UP");
    await exec("docker", [
      "compose",
      ...(project ? ["-p", project] : []),
      "exec",
      "-T",
      "redis",
      "redis-cli",
      "EVAL",
      "local t = redis.call('TIME'); return redis.call('ZADD', KEYS[1], t[1] * 1000 + math.floor(t[2] / 1000) - 56000, ARGV[1])",
      "1",
      "tomato:{riders}:presence",
      rider.id,
    ]);

    const stream = await openStream(order, customer);
    try {
      expect(await stream.next()).toMatchObject({
        data: { rider_location: near },
      });
      expect(
        await stream.until((state) => state.rider_location === null),
      ).toMatchObject({
        event: "location",
        data: { rider_id: rider.id, eta_seconds: null, status: "PICKED_UP" },
      });
    } finally {
      stream.close();
    }

    const point = { ...near, lat: near.lat + 0.01 };
    expect(
      (await request(`/api/riders/${rider.id}/location`, rider, point)).status,
    ).toBe(200);
    const reopened = await openStream(order, customer);
    try {
      expect(await reopened.next()).toMatchObject({
        event: "snapshot",
        data: { rider_id: rider.id, rider_location: point, remaining_stops: 1 },
      });
    } finally {
      reopened.close();
    }
  }, 20_000);
});
