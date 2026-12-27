import { execFile, spawn } from "node:child_process";
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const base = process.env.DISPATCH_TEST_URL;
const project = process.env.DISPATCH_TEST_COMPOSE_PROJECT;
const exec = promisify(execFile);
const paymentSecret =
  process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
type Actor = { id: string; token: string };
type Offer = { offer_id: string; order_id: string };

function composeArgs(service: string, argv: string[]) {
  return [
    "compose",
    ...(project ? ["-p", project] : []),
    "exec",
    "-T",
    service,
    ...argv,
  ];
}

async function container(service: string, argv: string[]) {
  const { stdout } = await exec("docker", composeArgs(service, argv));
  return stdout.trim();
}

const psql = [
  "psql",
  "-XqAt",
  "-v",
  "ON_ERROR_STOP=1",
  "-U",
  "tomato",
  "-d",
  "tomato_live",
];

function sql(statement: string) {
  return container("postgres", [...psql, "-c", statement]);
}

async function holdRiderLock(rider: Actor) {
  const client = spawn("docker", composeArgs("postgres", psql), {
    timeout: 12_000,
  });
  const closed = new Promise<number | null>((resolve) =>
    client.once("close", resolve),
  );
  let output = "";
  let errors = "";
  client.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    client.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("rider_lock_held")) resolve();
    });
    client.stdin.on("error", reject);
    client.on("error", reject);
    client.once("close", () =>
      reject(new Error(`Could not acquire rider lock: ${errors}`)),
    );
    client.stdin.write(
      `BEGIN; SELECT id FROM riders WHERE id = '${rider.id}' FOR UPDATE; SELECT 'rider_lock_held';\n`,
    );
  });
  return async () => {
    client.stdin.end("ROLLBACK;\n");
    expect(await closed).toBe(0);
  };
}

function request(
  path: string,
  actor?: Actor,
  body?: object,
  extra?: Record<string, string>,
) {
  return fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function fixture(riderCount: number, capacity = 1) {
  const near = { lat: randomInt(-45, 46), lng: randomInt(-165, 166) };
  const res = await request("/api/eval/actors", undefined, {
    riders: riderCount,
    restaurants: 1,
    customers: 1,
    near,
    rider_capacity: capacity,
  });
  expect(res.status).toBe(200);
  const {
    riders,
    restaurants: [restaurant],
    customers: [customer],
  } = (await res.json()) as {
    riders: Actor[];
    restaurants: Actor[];
    customers: Actor[];
  };
  await Promise.all(
    riders.map(async (rider, index) => {
      const ping = await request(`/api/riders/${rider.id}/location`, rider, {
        ...near,
        lat: near.lat + 0.005 * index,
      });
      expect(ping.status).toBe(200);
    }),
  );

  async function order() {
    const created = await request(
      "/api/orders",
      customer,
      {
        restaurant_id: restaurant.id,
        delivery_location: near,
      },
      { "Idempotency-Key": randomUUID() },
    );
    expect(created.status).toBe(201);
    const { id, total } = (await created.json()) as {
      id: string;
      total: number;
    };
    const event = {
      id: randomUUID(),
      type: "payment.succeeded",
      data: { order_id: id, amount: total },
    };
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", paymentSecret)
      .update(`${t}.${JSON.stringify(event)}`)
      .digest("hex");
    const payment = await request("/api/payments/webhook", undefined, event, {
      "X-Signature": `t=${t},v1=${signature}`,
    });
    expect(payment.status).toBe(200);
    expect((await transition(id, restaurant, "ACCEPTED")).status).toBe(200);
    expect((await transition(id, restaurant, "READY")).status).toBe(200);
    return id;
  }
  return { riders, order, customer };
}

function transition(id: string, actor: Actor, status: string) {
  return request(`/api/orders/${id}/status`, actor, { status });
}

async function offers(rider: Actor) {
  const res = await request(`/api/riders/${rider.id}/offers`, rider);
  expect(res.status).toBe(200);
  return ((await res.json()) as { offers: Offer[] }).offers;
}

async function waitForOffer(rider: Actor, orderId: string) {
  let found: Offer | undefined;
  await expect
    .poll(
      async () => {
        found = (await offers(rider)).find(
          (offer) => offer.order_id === orderId,
        );
        return found?.offer_id;
      },
      { timeout: 10_000, interval: 125 },
    )
    .toBeDefined();
  return found!;
}

function accept(rider: Actor, offer: Offer) {
  return request(
    `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
    rider,
    {},
  );
}

async function expire(offer: Offer) {
  await sql(`
    BEGIN;
    UPDATE rider_offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = '${offer.offer_id}';
    UPDATE dispatch_jobs SET run_at = clock_timestamp() WHERE order_id = '${offer.order_id}' AND status = 'PENDING';
    COMMIT;
  `);
}

function goOffline(rider: Actor) {
  return container("redis", [
    "redis-cli",
    "EVAL",
    "local t = redis.call('TIME'); return redis.call('ZADD', KEYS[1], t[1] * 1000 + math.floor(t[2] / 1000) - 60000, ARGV[1])",
    "1",
    "tomato:{riders}:presence",
    rider.id,
  ]);
}

async function admin() {
  const res = await request("/api/auth/login", undefined, {
    email: process.env.ADMIN_EMAIL,
    password: process.env.ADMIN_PASSWORD,
  });
  expect(res.status).toBe(200);
  const { token, user } = (await res.json()) as {
    token: string;
    user: { id: string };
  };
  return { id: user.id, token };
}

describe.skipIf(!base)(
  "Phase 7 dispatch with real PostgreSQL and Redis",
  () => {
    it("has one acceptance winner per order and reserves no more than rider capacity across orders", async () => {
      const {
        riders: [rider],
        order,
        customer,
      } = await fixture(1, 2);
      const ids = await Promise.all(Array.from({ length: 6 }, order));
      await expect.poll(async () => (await offers(rider)).length).toBe(2);
      const listed = await offers(rider);
      expect(new Set(listed.map((offer) => offer.order_id)).size).toBe(2);
      expect(
        (await request(`/api/riders/${rider.id}/offers`, customer)).status,
      ).toBe(403);
      const responses = await Promise.all(
        listed.flatMap((offer) =>
          Array.from({ length: 8 }, () => accept(rider, offer)),
        ),
      );
      expect(responses.map((res) => res.status).sort()).toEqual([
        200,
        200,
        ...Array<number>(14).fill(409),
      ]);
      expect(
        await sql(
          `SELECT count(*) FROM assignments WHERE rider_id = '${rider.id}' AND status = 'ACTIVE'`,
        ),
      ).toBe("2");
      expect(
        await sql(
          `SELECT count(*) FROM rider_offers WHERE rider_id = '${rider.id}'`,
        ),
      ).toBe("2");
      expect(await offers(rider)).toEqual([]);
      for (const offer of listed) {
        expect(ids).toContain(offer.order_id);
        expect(
          await (
            await request(`/api/orders/${offer.order_id}`, customer)
          ).json(),
        ).toMatchObject({
          status: "READY",
          dispatch_status: "ASSIGNED",
        });
      }
    }, 20_000);

    it("expires the nearest offer, moves to the next rider, and tries another round after a cooldown", async () => {
      const {
        riders: [nearest, next],
        order,
      } = await fixture(2);
      const id = await order();
      const first = await waitForOffer(nearest, id);
      expect(await offers(next)).toEqual([]);
      const remaining = Number(
        await sql(
          `SELECT extract(epoch FROM expires_at - clock_timestamp()) FROM rider_offers WHERE id = '${first.offer_id}'`,
        ),
      );
      expect(remaining).toBeGreaterThan(25);
      expect(remaining).toBeLessThanOrEqual(30);

      await expire(first);
      const second = await waitForOffer(next, id);
      expect((await accept(nearest, first)).status).toBe(409);
      const retryStart = Date.now();
      await expire(second);
      const retry = await waitForOffer(nearest, id);
      expect(Date.now() - retryStart).toBeGreaterThanOrEqual(4_900);
      expect(retry.offer_id).not.toBe(first.offer_id);
      expect((await accept(next, second)).status).toBe(409);
      expect((await accept(nearest, retry)).status).toBe(200);
    }, 22_000);

    it("checks the deadline again after waiting for a rider lock", async () => {
      const {
        riders: [rider],
        order,
      } = await fixture(1);
      const id = await order();
      const offer = await waitForOffer(rider, id);
      const unlock = await holdRiderLock(rider);
      const accepting = accept(rider, offer);
      try {
        await expect
          .poll(
            () =>
              sql(
                `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%from "riders"%')`,
              ),
            { timeout: 1_000, interval: 50 },
          )
          .toBe("t");
        // Move the deadline to the current instant while acceptance is blocked.
        await sql(
          `UPDATE rider_offers SET expires_at = clock_timestamp() WHERE id = '${offer.offer_id}'`,
        );
      } finally {
        await unlock();
      }
      expect((await accepting).status).toBe(409);
      expect(
        await sql(`SELECT count(*) FROM assignments WHERE order_id = '${id}'`),
      ).toBe("0");
    }, 15_000);

    it("skips a nearest rider whose row is locked by another transaction", async () => {
      const {
        riders: [nearest, next],
        order,
      } = await fixture(2);
      const unlock = await holdRiderLock(nearest);
      try {
        const id = await order();
        const offer = await waitForOffer(next, id);
        expect(await offers(nearest)).toEqual([]);
        expect((await accept(next, offer)).status).toBe(200);
      } finally {
        await unlock();
      }
    }, 15_000);

    it("releases offline riders before pickup and records one ops alert after pickup", async () => {
      const {
        riders: [nearest, backup],
        order,
        customer,
      } = await fixture(2);
      const id = await order();
      expect(
        (await accept(nearest, await waitForOffer(nearest, id))).status,
      ).toBe(200);
      await goOffline(nearest);
      const newOffer = await waitForOffer(backup, id);
      expect((await transition(id, nearest, "PICKED_UP")).status).toBe(403);
      expect((await accept(backup, newOffer)).status).toBe(200);
      expect(
        await sql(
          `SELECT status::text FROM assignments WHERE order_id = '${id}' ORDER BY assigned_at`,
        ),
      ).toBe("RELEASED\nACTIVE");
      expect((await transition(id, backup, "PICKED_UP")).status).toBe(200);

      await goOffline(backup);
      const ops = await admin();
      const alertsPath = "/api/ops/dispatch-alerts";
      expect((await request(alertsPath, customer)).status).toBe(403);
      await expect
        .poll(
          async () => {
            const res = await request(alertsPath, ops);
            expect(res.status).toBe(200);
            const { alerts } = (await res.json()) as {
              alerts: { order_id: string; reason: string }[];
            };
            return alerts
              .filter((alert) => alert.order_id === id)
              .map((alert) => alert.reason);
          },
          { timeout: 10_000, interval: 250 },
        )
        .toEqual(["RIDER_OFFLINE_AFTER_PICKUP"]);
      expect(
        await sql(
          `SELECT status::text FROM assignments WHERE order_id = '${id}' AND rider_id = '${backup.id}'`,
        ),
      ).toBe("ACTIVE");
      expect((await transition(id, backup, "DELIVERED")).status).toBe(200);
    }, 25_000);

    it("serializes cancellation against acceptance and clears offers and capacity", async () => {
      const {
        riders: [rider],
        order,
      } = await fixture(1);
      const id = await order();
      const offer = await waitForOffer(rider, id);
      const ops = await admin();
      const [cancelled, accepted] = await Promise.all([
        transition(id, ops, "CANCELLED"),
        accept(rider, offer),
      ]);
      expect(cancelled.status).toBe(200);
      expect([200, 409]).toContain(accepted.status);
      expect(await offers(rider)).toEqual([]);
      expect(
        await sql(
          `SELECT count(*) FROM assignments WHERE order_id = '${id}' AND status = 'ACTIVE'`,
        ),
      ).toBe("0");
      expect(
        await sql(
          `SELECT count(*) FROM dispatch_jobs WHERE order_id = '${id}' AND status = 'PENDING'`,
        ),
      ).toBe("0");
      const newId = await order();
      expect(
        (await accept(rider, await waitForOffer(rider, newId))).status,
      ).toBe(200);
    }, 15_000);
  },
);
