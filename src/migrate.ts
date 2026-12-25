import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { loadConfig } from "./config/env.js";

const config = loadConfig();
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
});
try {
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  console.log("Database migrations applied");
} finally {
  await pool.end();
}
