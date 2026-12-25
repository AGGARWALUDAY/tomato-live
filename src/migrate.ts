import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { loadConfig } from "./config/env.js";
import { seedAdmin } from "./modules/auth/admin.js";

const config = loadConfig();
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
});
try {
  const db = drizzle(pool);
  await migrate(db, { migrationsFolder: "drizzle" });
  await seedAdmin(db, config);
  console.log("Database migrations applied");
} finally {
  await pool.end();
}
