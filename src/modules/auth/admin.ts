import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../../config/env.js";
import { users } from "../../infrastructure/schema.js";
import { hashPassword } from "./security.js";

export async function seedAdmin(db: NodePgDatabase, config: Config) {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;

  const email = config.ADMIN_EMAIL.toLowerCase();
  const [existing] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.email, email));
  if (!existing) {
    await db
      .insert(users)
      .values({
        email,
        role: "admin",
        passwordHash: await hashPassword(config.ADMIN_PASSWORD),
      })
      .onConflictDoNothing({ target: users.email });
  }

  const [account] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.email, email));
  if (account?.role !== "admin")
    throw new Error("Configured admin email belongs to a non-admin account");
}
