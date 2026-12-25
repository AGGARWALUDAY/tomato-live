import { drizzle } from "drizzle-orm/node-postgres";
import type { Logger } from "pino";
import pg from "pg";
import { createClient } from "redis";
import type { Config } from "../config/env.js";

export function createServices(config: Config, logger: Logger) {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  pool.on("error", (err) =>
    logger.error({ err }, "Idle PostgreSQL client error"),
  );

  const redis = createClient({
    url: config.REDIS_URL,
    disableOfflineQueue: true,
    socket: { connectTimeout: 2_000 },
  });
  redis.on("error", (err) => logger.warn({ err }, "Redis connection error"));

  return {
    db: drizzle(pool),
    redis,
    async close() {
      if (redis.isOpen) redis.destroy();
      await pool.end();
    },
  };
}
