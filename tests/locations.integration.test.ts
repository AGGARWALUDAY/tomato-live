import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const base = process.env.LOCATION_TEST_URL;
const project = process.env.LOCATION_TEST_COMPOSE_PROJECT;
const exec = promisify(execFile);
const geoKey = "tomato:{riders}:geo";
const presenceKey = "tomato:{riders}:presence";
const latestKey = "tomato:{riders}:latest";

async function inContainer(service: string, command: string[]) {
  const { stdout } = await exec("docker", [
    "compose",
    ...(project ? ["-p", project] : []),
    "exec",
    "-T",
    service,
    ...command,
  ]);
  return stdout.trim();
}

function redis(...command: string[]) {
  return inContainer("redis", ["redis-cli", "--raw", ...command]);
}

function sql(statement: string) {
  return inContainer("postgres", [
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
}

function post(path: string, body: object, token?: string, key?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers["Idempotency-Key"] = key;
  return fetch(base + path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

type Actor = { id: string; token: string };
type Coordinates = { lat: number; lng: number };
type Nearby = { id: string; distanceKm: number };

async function nearby(origin: Coordinates, radiusKm: number, limit: number) {
  const result = await inContainer("api", [
    "node",
    "--input-type=module",
    "-e",
    `
    import pino from 'pino';
    import { loadConfig } from './dist/config/env.js';
    import { createServices } from './dist/infrastructure/services.js';
    import { createRiderLocations } from './dist/modules/riders/location-store.js';
    import { findNearbyRiders } from './dist/modules/riders/nearby.js';
    const services = createServices(loadConfig(), pino({ level: 'silent' }));
    const [origin, options] = JSON.parse(process.argv[1]);
    try {
      await services.redis.connect();
      console.log(JSON.stringify(await findNearbyRiders(services.db, createRiderLocations(services.redis), origin, options)));
    } finally {
      await services.close();
    }
  `,
    JSON.stringify([origin, { radiusKm, limit }]),
  ]);
  return JSON.parse(result) as Nearby[];
}

describe.skipIf(!base)("Phase 5 locations on Redis and PostgreSQL", () => {
  it("seeds evaluators, ingests owned rider pings, and finds eligible riders in distance order", async () => {
    const origin = JSON.parse(
      await redis(
        "EVAL",
        `
      local start = tonumber(ARGV[1])
      for offset = 0, 31 do
        local cell = (start + offset) % 34000
        local lat = (cell % 100) - 50
        local lng = math.floor(cell / 100) - 170
        local nearby = redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', lng, lat, 'BYRADIUS', 5, 'KM', 'COUNT', 1, 'ANY')
        if #nearby == 0 then return cjson.encode({lat = lat, lng = lng}) end
      end
      return redis.error_reply('Could not locate an unused test area')
    `,
        "1",
        geoKey,
        String(randomInt(34000)),
      ),
    ) as Coordinates;
    const fixture = await post("/api/eval/actors", {
      riders: 27,
      customers: 1,
      restaurants: 1,
      near: origin,
      rider_capacity: 1,
    });
    expect(fixture.status).toBe(200);
    const actors = (await fixture.json()) as {
      riders: Actor[];
      customers: Actor[];
      restaurants: Actor[];
    };
    const [near, farther, outside, full, ...disabled] = actors.riders;
    const [customer] = actors.customers;
    const [restaurant] = actors.restaurants;
    const locationPath = (actor: Actor) => `/api/riders/${actor.id}/location`;
    const ping = (actor: Actor, point: Coordinates) =>
      post(locationPath(actor), point, actor.token);

    expect(await redis("ZSCORE", geoKey, near.id)).not.toBe("");
    expect((await post(locationPath(near), origin)).status).toBe(401);
    expect(
      (await post(locationPath(near), origin, customer.token)).status,
    ).toBe(403);
    expect((await post(locationPath(near), origin, farther.token)).status).toBe(
      403,
    );
    expect((await ping(near, { ...origin, lat: 90 })).status).toBe(400);
    expect((await ping(near, { ...origin, lng: -181 })).status).toBe(400);

    const pings = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        ping(near, {
          ...origin,
          lat: origin.lat + 0.001 + i * 0.00001,
        }),
      ),
    );
    expect(pings.every((response) => response.status === 200)).toBe(true);
    const written = await Promise.all(
      pings.map(
        (response) =>
          response.json() as Promise<
            Coordinates & { sequence: number; last_seen_at: string }
          >,
      ),
    );
    const latest = written.reduce((a, b) => (a.sequence > b.sequence ? a : b));
    const stored = JSON.parse(
      await redis("HGET", latestKey, near.id),
    ) as Coordinates;
    expect(stored.lat).toBeCloseTo(latest.lat, 10);
    expect(stored).toMatchObject({
      sequence: latest.sequence,
      last_seen_ms: Date.parse(latest.last_seen_at),
    });

    expect(
      (await ping(farther, { ...origin, lat: origin.lat + 0.01 })).status,
    ).toBe(200);
    expect(
      (await ping(outside, { ...origin, lat: origin.lat + 0.08 })).status,
    ).toBe(200);
    await sql(
      `UPDATE riders SET enabled = false WHERE id IN (${disabled.map(({ id }) => `'${id}'`).join(",")})`,
    );
    const menu = await fetch(base + `/api/restaurants/${restaurant.id}/menu`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    const { items } = (await menu.json()) as { items: { id: string }[] };
    const order = await post(
      "/api/orders",
      {
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: items[0].id, quantity: 1 }],
        delivery_location: origin,
      },
      customer.token,
      randomUUID(),
    );
    expect(order.status).toBe(201);
    const { id: orderId } = (await order.json()) as { id: string };
    await sql(
      `INSERT INTO assignments(order_id, rider_id) VALUES ('${orderId}', '${full.id}')`,
    );

    const found = await nearby(origin, 2, 2);
    expect(found.map(({ id }) => id)).toEqual([near.id, farther.id]);
    expect(found[0].distanceKm).toBeLessThan(found[1].distanceKm);

    await redis(
      "EVAL",
      "local t = redis.call('TIME'); return redis.call('ZADD', KEYS[1], t[1] * 1000 + math.floor(t[2] / 1000) - 60000, ARGV[1])",
      "1",
      presenceKey,
      near.id,
    );
    expect((await nearby(origin, 2, 2)).map(({ id }) => id)).toEqual([
      farther.id,
    ]);
    await expect
      .poll(() => redis("ZSCORE", geoKey, near.id), {
        timeout: 12_000,
        interval: 500,
      })
      .toBe("");
    expect(await redis("HGET", latestKey, near.id)).toBe("");
    expect(
      (await ping(near, { ...origin, lat: origin.lat + 0.001 })).status,
    ).toBe(200);
    expect((await nearby(origin, 2, 2)).map(({ id }) => id)).toEqual([
      near.id,
      farther.id,
    ]);
  }, 40_000);
});
