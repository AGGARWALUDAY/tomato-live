import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, expect, it } from "vitest";
import { createApp } from "../src/app.js";

const servers: ReturnType<ReturnType<typeof createApp>["listen"]>[] = [];

async function startApp(worker = async (): Promise<void> => {}) {
  const app = createApp(pino({ level: "silent" }), {
    postgres: async () => {},
    redis: async () => {},
    worker,
  });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

it("serves liveness, readiness, and OpenAPI documentation", async () => {
  const base = await startApp();
  const [health, ready, spec, docs] = await Promise.all(
    ["/health", "/ready", "/openapi.json", "/docs/"].map((path) =>
      fetch(base + path),
    ),
  );
  expect(await health.json()).toEqual({ status: "ok" });
  expect(await ready.json()).toEqual({
    status: "ready",
    checks: { postgres: "ok", redis: "ok", worker: "ok" },
  });
  expect(await spec.json()).toHaveProperty("openapi", "3.1.0");
  expect(await docs.text()).toContain("Swagger UI");
});

it("reports unavailable worker separately from API liveness", async () => {
  const base = await startApp(async () => {
    throw new Error("Missing heartbeat");
  });
  const response = await fetch(base + "/ready");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: {
      code: "SERVICE_UNAVAILABLE",
      request_id: response.headers.get("x-request-id"),
    },
    checks: { postgres: "ok", redis: "ok", worker: "unavailable" },
  });
  const health = await fetch(base + "/health");
  expect(await health.json()).toEqual({ status: "ok" });
});

it("returns the standard error envelope for unknown routes", async () => {
  const base = await startApp();
  const response = await fetch(base + "/missing");
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({
    error: {
      code: "NOT_FOUND",
      request_id: response.headers.get("x-request-id"),
    },
  });
});
