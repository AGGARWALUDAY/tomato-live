import { sql } from "drizzle-orm";
import pino from "pino";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createServices } from "./infrastructure/services.js";

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, name: "tomato-api" });
const services = createServices(config, logger);

void services.redis.connect().catch((err: unknown) => {
  logger.error({ err }, "Redis connection closed");
});

const app = createApp(logger, {
  postgres: () => services.db.execute(sql`select 1`),
  redis: () =>
    services.redis.sendCommand(["PING"], {
      timeout: 1_500,
    }),
  async worker() {
    const result = await services.db.execute(sql`
      select 1 from service_heartbeats
      where service = 'worker' and last_seen_at >= clock_timestamp() - interval '20 seconds'
    `);
    if (result.rowCount !== 1)
      throw new Error("Worker heartbeat is stale or missing");
  },
});
const server = app.listen(config.PORT, config.HOST, () => {
  logger.info({ host: config.HOST, port: config.PORT }, "API listening");
});

server.once("error", (err) => {
  logger.fatal({ err }, "API failed to listen");
  process.exitCode = 1;
  void services
    .close()
    .catch((closeError: unknown) =>
      logger.error({ err: closeError }, "Shutdown failed"),
    );
});

function shutdown() {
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
