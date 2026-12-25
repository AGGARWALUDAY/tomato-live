import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import pino from "pino";
import { loadConfig } from "./config/env.js";
import { serviceHeartbeats } from "./infrastructure/schema.js";
import { createServices } from "./infrastructure/services.js";
import { createRiderLocations } from "./modules/riders/location-store.js";

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, name: "tomato-worker" });
const services = createServices(config, logger);
const locations = createRiderLocations(services.redis);
const shutdown = new AbortController();

process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

void services.redis.connect().catch((err: unknown) => {
  if (!shutdown.signal.aborted)
    logger.error({ err }, "Redis connection closed");
});

logger.info("Worker started");
try {
  while (!shutdown.signal.aborted) {
    try {
      // Commands are rejected while the initial Redis connection is opening.
      if (!services.redis.isReady) {
        await sleep(500, undefined, { signal: shutdown.signal }).catch(
          (err: unknown) => {
            if (!shutdown.signal.aborted) throw err;
          },
        );
        continue;
      }
      await locations.removeStale();
      const databaseClock = sql`clock_timestamp()`;
      await services.db
        .insert(serviceHeartbeats)
        .values({ service: "worker", lastSeenAt: databaseClock })
        .onConflictDoUpdate({
          target: serviceHeartbeats.service,
          set: { lastSeenAt: databaseClock },
        });
    } catch (err) {
      logger.warn({ err }, "Worker heartbeat failed");
    }
    try {
      await sleep(5_000, undefined, { signal: shutdown.signal });
    } catch (err) {
      if (!shutdown.signal.aborted) throw err;
    }
  }
} finally {
  await services.close();
  logger.info("Worker stopped");
}
