import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import pino from "pino";
import { loadConfig } from "./config/env.js";
import { serviceHeartbeats } from "./infrastructure/schema.js";
import { createServices } from "./infrastructure/services.js";
import { reconcileOfflineAssignments } from "./modules/dispatch/offline.js";
import { dispatchNext } from "./modules/dispatch/service.js";
import { createRiderLocations } from "./modules/riders/location-store.js";
import { publishOrderChanges } from "./modules/tracking/events.js";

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

async function runLoop(
  name: string,
  interval: number,
  work: () => Promise<boolean | void>,
) {
  while (!shutdown.signal.aborted) {
    if (services.redis.isReady) {
      try {
        if (await work()) continue;
      } catch (err) {
        logger.warn({ err, task: name }, "Worker task failed");
      }
    }
    try {
      await sleep(interval, undefined, { signal: shutdown.signal });
    } catch (err) {
      if (!shutdown.signal.aborted) throw err;
    }
  }
}

logger.info("Worker started");
try {
  await Promise.all([
    runLoop("dispatch", 350, () => dispatchNext(services.db, locations)),
    runLoop("tracking-outbox", 250, () =>
      publishOrderChanges(services.db, services.redis),
    ),
    runLoop("offline-reconciliation", 5_000, async () => {
      await locations.removeStale();
      await reconcileOfflineAssignments(services.db, locations);
    }),
    runLoop("heartbeat", 5_000, async () => {
      const databaseClock = sql`clock_timestamp()`;
      await services.db
        .insert(serviceHeartbeats)
        .values({ service: "worker", lastSeenAt: databaseClock })
        .onConflictDoUpdate({
          target: serviceHeartbeats.service,
          set: { lastSeenAt: databaseClock },
        });
    }),
  ]);
} finally {
  await services.close();
  logger.info("Worker stopped");
}
