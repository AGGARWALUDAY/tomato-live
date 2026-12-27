import { sql } from "drizzle-orm";
import express from "express";
import pino from "pino";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createServices } from "./infrastructure/services.js";
import { authRoutes } from "./modules/auth/routes.js";
import { createJwt, requireRole } from "./modules/auth/security.js";
import { listDispatchAlerts } from "./modules/dispatch/offline.js";
import { evaluationRoutes } from "./modules/evaluation/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { restaurantRoutes } from "./modules/restaurants/routes.js";
import { createRiderLocations } from "./modules/riders/location-store.js";
import { riderRoutes } from "./modules/riders/routes.js";
import { supportRoutes } from "./modules/support/routes.js";
import { createSupportToolSelector } from "./modules/support/tool-selection.js";
import { createTrackingFeed } from "./modules/tracking/feed.js";
import { trackingRoutes } from "./modules/tracking/routes.js";

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, name: "tomato-api" });
const services = createServices(config, logger);
const jwt = createJwt(config.JWT_SECRET);
const locations = createRiderLocations(services.redis);
const tracking = createTrackingFeed(services.redis, logger);
const api = express.Router();
api.use("/auth", authRoutes(services.db, jwt));
api.use("/orders", orderRoutes(services.db, jwt, config.ENABLE_EVAL));
api.use(
  "/orders",
  trackingRoutes(services.db, locations, tracking, jwt, logger),
);
api.use("/payments", paymentRoutes(services.db, config.PAYMENT_WEBHOOK_SECRET));
api.use("/restaurants", restaurantRoutes(services.db, jwt));
api.use("/riders", riderRoutes(services.db, locations, jwt));
api.use(
  supportRoutes(
    services.db,
    locations,
    jwt,
    createSupportToolSelector(config, logger),
  ),
);
api.get(
  "/ops/dispatch-alerts",
  jwt.authenticate,
  requireRole("admin"),
  async (_req, res) => {
    res
      .set("Cache-Control", "no-store")
      .json({ alerts: await listDispatchAlerts(services.db) });
  },
);
if (config.ENABLE_EVAL)
  api.use("/eval", evaluationRoutes(services.db, jwt, locations));

void services.redis.connect().catch((err: unknown) => {
  logger.error({ err }, "Redis connection closed");
});
void tracking.start().catch((err: unknown) => {
  logger.error({ err }, "Tracking subscription closed");
});

const app = createApp(
  logger,
  {
    postgres: () => services.db.execute(sql`select 1`),
    async redis() {
      if (!tracking.isReady())
        throw new Error("Tracking subscriber unavailable");
      await services.redis.sendCommand(["PING"], {
        timeout: 1_500,
      });
    },
    async worker() {
      const result = await services.db.execute(sql`
      select 1 from service_heartbeats
      where service = 'worker' and last_seen_at >= clock_timestamp() - interval '20 seconds'
    `);
      if (result.rowCount !== 1)
        throw new Error("Worker heartbeat is stale or missing");
    },
  },
  api,
);
const server = app.listen(config.PORT, config.HOST, () => {
  logger.info({ host: config.HOST, port: config.PORT }, "API listening");
});

server.once("error", (err) => {
  logger.fatal({ err }, "API failed to listen");
  process.exitCode = 1;
  tracking.close();
  void services
    .close()
    .catch((closeError: unknown) =>
      logger.error({ err: closeError }, "Shutdown failed"),
    );
});

function shutdown() {
  tracking.close();
  const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
  deadline.unref();
  server.close(() => {
    clearTimeout(deadline);
    void services.close().catch((err: unknown) => {
      process.exitCode = 1;
      logger.error({ err }, "Shutdown failed");
    });
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
