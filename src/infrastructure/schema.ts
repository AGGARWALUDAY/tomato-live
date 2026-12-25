import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const roles = ["customer", "restaurant", "rider", "admin"] as const;
export const userRole = pgEnum("user_role", roles);

export const users = pgTable(
  "users",
  {
    id: uuid().primaryKey().defaultRandom(),
    email: text().unique(),
    passwordHash: text("password_hash"),
    role: userRole().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "users_credentials_pair",
      sql`(${table.email} is null) = (${table.passwordHash} is null)`,
    ),
  ],
);

export const restaurants = pgTable("restaurants", {
  id: uuid()
    .primaryKey()
    .references(() => users.id),
  name: text().notNull(),
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
});

export const riders = pgTable(
  "riders",
  {
    id: uuid()
      .primaryKey()
      .references(() => users.id),
    capacity: integer().notNull(),
    initialLat: doublePrecision("initial_lat"),
    initialLng: doublePrecision("initial_lng"),
    enabled: boolean().notNull().default(true),
  },
  (table) => [check("rider_capacity_positive", sql`${table.capacity} > 0`)],
);

export const menuItems = pgTable(
  "menu_items",
  {
    id: uuid().primaryKey().defaultRandom(),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id),
    name: text().notNull(),
    price: integer().notNull(),
  },
  (table) => [
    index("menu_items_restaurant_idx").on(table.restaurantId),
    check("menu_items_price_positive", sql`${table.price} > 0`),
  ],
);

export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    digest: text().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("refresh_tokens_expiry_idx").on(table.expiresAt)],
);

export const serviceHeartbeats = pgTable("service_heartbeats", {
  service: text("service").primaryKey(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
});
