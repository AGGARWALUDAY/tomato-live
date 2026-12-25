import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const base = process.env.AUTH_TEST_URL;
const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
const password = "a-long-integration-password";

type Session = {
  user: { id: string; role: string };
  token: string;
  refresh_token: string;
};
type Actor = { id: string; token: string };
type Actors = {
  riders: (Actor & { capacity: number })[];
  restaurants: Actor[];
  customers: Actor[];
};

function request(path: string, body?: object, token?: string) {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(base + path, {
    headers,
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

describe.skipIf(!base)("Phase 2 on PostgreSQL", () => {
  it("provisions evaluator actors and enforces roles and ownership", async () => {
    const input = {
      riders: 100,
      restaurants: 2,
      customers: 200,
      near: { lat: 12.97, lng: 77.59 },
      rider_capacity: 2,
    };
    expect(
      (await request("/api/eval/actors", { ...input, riders: -1 })).status,
    ).toBe(400);
    const response = await request("/api/eval/actors", input);
    expect(response.status).toBe(200);
    const actors = (await response.json()) as Actors;
    expect(Object.keys(actors).sort()).toEqual([
      "customers",
      "restaurants",
      "riders",
    ]);
    expect(actors.riders).toHaveLength(100);
    expect(actors.restaurants).toHaveLength(2);
    expect(actors.customers).toHaveLength(200);
    for (const rider of actors.riders) {
      expect(Object.keys(rider).sort()).toEqual(["capacity", "id", "token"]);
      expect(rider.capacity).toBe(2);
    }
    for (const actor of [...actors.restaurants, ...actors.customers]) {
      expect(Object.keys(actor).sort()).toEqual(["id", "token"]);
    }
    expect(
      new Set(
        [...actors.riders, ...actors.restaurants, ...actors.customers].map(
          ({ id }) => id,
        ),
      ).size,
    ).toBe(302);

    const [restaurant, otherRestaurant] = actors.restaurants;
    const path = `/api/restaurants/${restaurant.id}/menu`;
    expect((await request(path)).status).toBe(401);
    expect((await request(path, undefined, "invalid.jwt.token")).status).toBe(
      401,
    );
    expect(
      (await request(path, undefined, actors.riders[0].token)).status,
    ).toBe(403);
    expect((await request(path, undefined, otherRestaurant.token)).status).toBe(
      403,
    );
    expect((await request(path, undefined, restaurant.token)).status).toBe(200);
    const menu = await request(path, undefined, actors.customers[0].token);
    expect(menu.status).toBe(200);
    expect(await menu.json()).toMatchObject({
      items: [{ name: "Evaluation meal", price: 15000 }],
    });

    if (!adminEmail || !adminPassword)
      throw new Error("The integration stack needs seeded admin credentials");
    const admin = await request("/api/auth/login", {
      email: adminEmail,
      password: adminPassword,
    });
    expect(admin.status).toBe(200);
    const session = (await admin.json()) as Session;
    expect(session.user.role).toBe("admin");
    expect((await request(path, undefined, session.token)).status).toBe(200);
  }, 15_000);

  it("registers customers, prevents elevation and rotates refresh tokens once", async () => {
    const credentials = { email: `test-${randomUUID()}@example.org`, password };
    expect(
      (await request("/api/auth/register", { ...credentials, role: "admin" }))
        .status,
    ).toBe(400);
    const registration = await request("/api/auth/register", credentials);
    expect(registration.status).toBe(201);
    expect(((await registration.json()) as Session).user.role).toBe("customer");
    expect(
      (
        await request("/api/auth/register", {
          ...credentials,
          email: credentials.email.toUpperCase(),
        })
      ).status,
    ).toBe(409);
    expect(
      (await request("/api/auth/login", { ...credentials, password: "wrong" }))
        .status,
    ).toBe(401);

    const login = await request("/api/auth/login", credentials);
    expect(login.status).toBe(200);
    const original = (await login.json()) as Session;
    const [first, second] = await Promise.all([
      request("/api/auth/refresh", { refresh_token: original.refresh_token }),
      request("/api/auth/refresh", { refresh_token: original.refresh_token }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 401]);
    const rotated = (await (first.ok ? first : second).json()) as Session;
    expect(rotated.refresh_token).not.toBe(original.refresh_token);
    expect(
      (
        await request(
          "/api/auth/logout",
          { refresh_token: rotated.refresh_token },
          rotated.token,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await request("/api/auth/refresh", {
          refresh_token: rotated.refresh_token,
        })
      ).status,
    ).toBe(401);
  }, 15_000);
});
