import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { decodeJwt } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const base = process.env.ORDER_TEST_URL;
const project = process.env.ORDER_TEST_COMPOSE_PROJECT;
const exec = promisify(execFile);

async function sql(statement: string) {
  const { stdout } = await exec("docker", [
    "compose",
    ...(project ? ["-p", project] : []),
    "exec",
    "-T",
    "postgres",
    "psql",
    "-XqAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "tomato",
    "-d",
    "tomato_live",
    "-c",
    statement,
  ]);
  return stdout.trim();
}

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

type Actor = { id: string; token: string };
type Order = {
  id: string;
  status: string;
  payment_status: string;
  version: number;
  total: number;
};

describe.skipIf(!base)("Phase 3 orders on PostgreSQL", () => {
  let customer: Actor,
    otherCustomer: Actor,
    restaurant: Actor,
    otherRestaurant: Actor,
    rider: Actor,
    otherRider: Actor;
  let adminToken: string;
  let input: {
    restaurant_id: string;
    delivery_location: { lat: number; lng: number };
    items: { menu_item_id: string; quantity: number }[];
  };

  beforeAll(async () => {
    const provision = await request("/api/eval/actors", undefined, {
      riders: 2,
      restaurants: 2,
      customers: 2,
      near: { lat: 12.97, lng: 77.59 },
      rider_capacity: 2,
    });
    expect(provision.status).toBe(200);
    const actors = (await provision.json()) as {
      riders: Actor[];
      restaurants: Actor[];
      customers: Actor[];
    };
    [customer, otherCustomer] = actors.customers;
    [restaurant, otherRestaurant] = actors.restaurants;
    [rider, otherRider] = actors.riders;
    const menu = await request(
      `/api/restaurants/${restaurant.id}/menu`,
      customer.token,
    );
    const { items } = (await menu.json()) as { items: { id: string }[] };
    input = {
      restaurant_id: restaurant.id,
      items: [{ menu_item_id: items[0].id, quantity: 2 }],
      delivery_location: { lat: 12.96, lng: 77.6 },
    };

    const admin = await request("/api/auth/login", undefined, {
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
    });
    expect(admin.status).toBe(200);
    adminToken = ((await admin.json()) as { token: string }).token;
  });

  function transition(id: string, token: string, status: string) {
    return request(`/api/orders/${id}/status`, token, { status });
  }

  async function create() {
    const response = await request(
      "/api/orders",
      customer.token,
      input,
      randomUUID(),
    );
    expect(response.status).toBe(201);
    return z.uuid().parse(((await response.json()) as Order).id);
  }

  async function markPaid(id: string) {
    // Establish the Phase 4 payment postcondition directly in the isolated test database.
    await sql(
      `UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = '${z.uuid().parse(id)}'`,
    );
  }

  it("allows evaluator-only orders without items and keeps regular sessions short", async () => {
    const evaluation = decodeJwt(customer.token);
    expect(evaluation.exp! - evaluation.iat!).toBe(86400);
    const { restaurant_id, delivery_location } = input;
    const body = { restaurant_id, delivery_location };
    const key = randomUUID();
    const created = await request("/api/orders", customer.token, body, key);
    expect(created.status).toBe(201);
    const order = await created.json();
    expect(order).toMatchObject({
      total: 15000,
      items: [{ quantity: 1, unit_price: 15000 }],
    });
    expect(
      await (await request("/api/orders", customer.token, body, key)).json(),
    ).toEqual(order);
    expect(
      (
        await request(
          "/api/orders",
          customer.token,
          { ...body, items: [] },
          randomUUID(),
        )
      ).status,
    ).toBe(400);

    const account = await request("/api/auth/register", undefined, {
      email: `items-${randomUUID()}@example.org`,
      password: "a-test-only-password",
    });
    expect(account.status).toBe(201);
    const { token } = (await account.json()) as Actor;
    const regular = decodeJwt(token);
    expect(regular.exp! - regular.iat!).toBe(900);
    expect(
      (await request("/api/orders", token, body, randomUUID())).status,
    ).toBe(400);
  }, 20_000);

  it("deduplicates concurrent creates and preserves the original replay response", async () => {
    const key = randomUUID();
    expect((await request("/api/orders", customer.token, input)).status).toBe(
      400,
    );
    expect(
      (await request("/api/orders", restaurant.token, input, key)).status,
    ).toBe(403);
    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        request("/api/orders", customer.token, input, key),
      ),
    );
    expect(results.every((response) => response.status === 201)).toBe(true);
    const bodies = await Promise.all(
      results.map((response) => response.json() as Promise<Order>),
    );
    const created = bodies[0];
    expect(
      bodies.every((body) => body.id === created.id && body.total === 30000),
    ).toBe(true);
    const invalidItem = {
      ...input,
      items: [{ menu_item_id: randomUUID(), quantity: 2 }],
    };
    const rolledBackKey = randomUUID();
    expect(
      (await request("/api/orders", customer.token, invalidItem, rolledBackKey))
        .status,
    ).toBe(422);
    expect(
      (await request("/api/orders", customer.token, input, rolledBackKey))
        .status,
    ).toBe(201);
    expect(
      (await request("/api/orders", otherCustomer.token, input, key)).status,
    ).toBe(201);
    expect(
      (await request("/api/orders", customer.token, invalidItem, key)).status,
    ).toBe(409);
    expect(
      (await transition(created.id, customer.token, "CANCELLED")).status,
    ).toBe(200);

    const replay = await request("/api/orders", customer.token, input, key);
    expect(await replay.json()).toEqual(created);
    const path = `/api/orders/${created.id}`;
    expect((await request(path, otherCustomer.token)).status).toBe(403);
    expect((await request(path, otherRestaurant.token)).status).toBe(403);
    expect((await request(path, restaurant.token)).status).toBe(200);
    expect(await (await request(path, customer.token)).json()).toMatchObject({
      status: "CANCELLED",
      version: 2,
    });
  }, 20_000);

  it("serializes transitions and leaves exactly one job for a READY order", async () => {
    const id = await create();
    expect((await transition(id, restaurant.token, "READY")).status).toBe(409);
    expect((await transition(id, restaurant.token, "ACCEPTED")).status).toBe(
      409,
    );
    expect(
      (await transition(id, otherRestaurant.token, "ACCEPTED")).status,
    ).toBe(403);
    await markPaid(id);
    expect((await transition(id, customer.token, "ACCEPTED")).status).toBe(403);
    expect((await transition(id, restaurant.token, "ACCEPTED")).status).toBe(
      200,
    );

    const attempts = await Promise.all(
      Array.from({ length: 16 }, () =>
        transition(id, restaurant.token, "READY"),
      ),
    );
    expect(attempts.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(attempts.filter(({ status }) => status === 409)).toHaveLength(15);
    expect(
      await sql(
        `SELECT count(*) FROM dispatch_jobs WHERE order_id = '${id}' AND type = 'DISPATCH_ORDER' AND status = 'PENDING'`,
      ),
    ).toBe("1");
    expect((await transition(id, rider.token, "PICKED_UP")).status).toBe(403);
    await sql(
      `INSERT INTO assignments(order_id,rider_id) VALUES ('${id}','${z.uuid().parse(rider.id)}')`,
    );
    expect((await transition(id, otherRider.token, "PICKED_UP")).status).toBe(
      403,
    );
    expect((await transition(id, rider.token, "PICKED_UP")).status).toBe(200);
    expect((await transition(id, adminToken, "CANCELLED")).status).toBe(409);
    expect((await transition(id, rider.token, "DELIVERED")).status).toBe(200);
    expect(
      await sql(`SELECT status FROM assignments WHERE order_id = '${id}'`),
    ).toBe("DELIVERED");
    expect(
      await sql(`SELECT count(*) FROM order_history WHERE order_id = '${id}'`),
    ).toBe("5");
    expect(
      await sql(
        `SELECT count(*) FROM outbox_events WHERE order_id = '${id}' AND event_type IN ('ORDER_CREATED', 'ORDER_STATUS_CHANGED')`,
      ),
    ).toBe("5");
  }, 20_000);

  it("rolls back a READY transition when its job cannot be inserted, then supports paid cancellation", async () => {
    const id = await create();
    await markPaid(id);
    expect((await transition(id, restaurant.token, "ACCEPTED")).status).toBe(
      200,
    );
    expect((await transition(id, customer.token, "CANCELLED")).status).toBe(
      403,
    );

    const constraint = `test_dispatch_${id.replaceAll("-", "")}`;
    await sql(
      `ALTER TABLE dispatch_jobs ADD CONSTRAINT ${constraint} CHECK (order_id <> '${id}')`,
    );
    try {
      expect((await transition(id, restaurant.token, "READY")).status).toBe(
        500,
      );
      expect(await sql(`SELECT status FROM orders WHERE id = '${id}'`)).toBe(
        "ACCEPTED",
      );
      expect(
        await sql(
          `SELECT count(*) FROM order_history WHERE order_id = '${id}'`,
        ),
      ).toBe("2");
      expect(
        await sql(
          `SELECT count(*) FROM dispatch_jobs WHERE order_id = '${id}'`,
        ),
      ).toBe("0");
    } finally {
      await sql(`ALTER TABLE dispatch_jobs DROP CONSTRAINT ${constraint}`);
    }

    expect((await transition(id, restaurant.token, "READY")).status).toBe(200);
    expect((await transition(id, restaurant.token, "CANCELLED")).status).toBe(
      403,
    );
    const cancelled = await transition(id, adminToken, "CANCELLED");
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({
      status: "CANCELLED",
      payment_status: "REFUND_PENDING",
    });
    expect(
      await sql(`SELECT status FROM dispatch_jobs WHERE order_id = '${id}'`),
    ).toBe("CANCELLED");
  }, 20_000);
});
