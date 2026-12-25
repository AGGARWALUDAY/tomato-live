import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const serviceHeartbeats = pgTable("service_heartbeats", {
  service: text("service").primaryKey(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
});
