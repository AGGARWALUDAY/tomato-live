import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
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

export const orderStatuses = [
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
] as const;
export const orderStatus = pgEnum("order_status", orderStatuses);
export const paymentStatus = pgEnum("payment_status", [
  "PENDING",
  "SUCCEEDED",
  "REFUND_PENDING",
  "REFUNDED",
]);
export const assignmentStatus = pgEnum("assignment_status", [
  "ACTIVE",
  "DELIVERED",
  "CANCELLED",
  "RELEASED",
]);
export const dispatchJobStatus = pgEnum("dispatch_job_status", [
  "PENDING",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export const dispatchStatuses = [
  "NOT_REQUESTED",
  "SEARCHING",
  "OFFERED",
  "ASSIGNED",
  "COMPLETED",
  "CANCELLED",
] as const;
export const dispatchStatus = pgEnum("dispatch_status", dispatchStatuses);
export const offerStatus = pgEnum("offer_status", [
  "PENDING",
  "ACCEPTED",
  "EXPIRED",
  "CANCELLED",
]);

export const orders = pgTable(
  "orders",
  {
    id: uuid().primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => users.id),
    restaurantId: uuid("restaurant_id")
      .notNull()
      .references(() => restaurants.id),
    status: orderStatus().notNull().default("PLACED"),
    paymentStatus: paymentStatus("payment_status").notNull().default("PENDING"),
    dispatchStatus: dispatchStatus("dispatch_status")
      .notNull()
      .default("NOT_REQUESTED"),
    total: integer().notNull(),
    deliveryLat: doublePrecision("delivery_lat").notNull(),
    deliveryLng: doublePrecision("delivery_lng").notNull(),
    version: integer().notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [check("orders_total_positive", sql`${table.total} > 0`)],
);

export const orderItems = pgTable(
  "order_items",
  {
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    menuItemId: uuid("menu_item_id")
      .notNull()
      .references(() => menuItems.id),
    quantity: integer().notNull(),
    unitPrice: integer("unit_price").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orderId, table.menuItemId] }),
    check(
      "order_items_positive",
      sql`${table.quantity} > 0 and ${table.unitPrice} > 0`,
    ),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    customerId: uuid("customer_id")
      .notNull()
      .references(() => users.id),
    key: text().notNull(),
    requestHash: text("request_hash").notNull(),
    response: jsonb(),
  },
  (table) => [primaryKey({ columns: [table.customerId, table.key] })],
);

export const assignments = pgTable(
  "assignments",
  {
    id: uuid().primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    riderId: uuid("rider_id")
      .notNull()
      .references(() => riders.id),
    status: assignmentStatus().notNull().default("ACTIVE"),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("assignments_one_active_per_order")
      .on(table.orderId)
      .where(sql`${table.status} = 'ACTIVE'`),
    index("assignments_order_rider_idx").on(table.orderId, table.riderId),
    index("assignments_active_rider_idx")
      .on(table.riderId)
      .where(sql`${table.status} = 'ACTIVE'`),
  ],
);

export const orderHistory = pgTable(
  "order_history",
  {
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    version: integer().notNull(),
    previousStatus: orderStatus("previous_status"),
    status: orderStatus().notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orderId, table.version] })],
);

export const dispatchJobs = pgTable(
  "dispatch_jobs",
  {
    id: uuid().primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    type: text().notNull(),
    payload: jsonb().notNull().default({}),
    status: dispatchJobStatus().notNull().default("PENDING"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    attempts: integer().notNull().default(0),
    round: integer().notNull().default(1),
  },
  (table) => [
    index("dispatch_jobs_due_idx").on(table.status, table.runAt),
    index("dispatch_jobs_order_idx").on(table.orderId),
  ],
);

export const riderOffers = pgTable(
  "rider_offers",
  {
    id: uuid().primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    riderId: uuid("rider_id")
      .notNull()
      .references(() => riders.id),
    status: offerStatus().notNull().default("PENDING"),
    round: integer().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("rider_offers_one_pending_per_order")
      .on(table.orderId)
      .where(sql`${table.status} = 'PENDING'`),
    index("rider_offers_pending_rider_idx")
      .on(table.riderId, table.expiresAt)
      .where(sql`${table.status} = 'PENDING'`),
    uniqueIndex("rider_offers_round_rider_idx").on(
      table.orderId,
      table.round,
      table.riderId,
    ),
  ],
);

export const dispatchAlerts = pgTable("dispatch_alerts", {
  assignmentId: uuid("assignment_id")
    .primaryKey()
    .references(() => assignments.id),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    version: integer().notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("outbox_order_version_idx").on(table.orderId, table.version),
    index("outbox_unpublished_idx")
      .on(table.createdAt)
      .where(sql`${table.publishedAt} is null`),
  ],
);

export const paymentEvents = pgTable("payment_events", {
  eventId: text("event_id").primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  bodyHash: text("body_hash").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const payments = pgTable(
  "payments",
  {
    orderId: uuid("order_id")
      .primaryKey()
      .references(() => orders.id),
    eventId: text("event_id")
      .notNull()
      .unique()
      .references(() => paymentEvents.eventId),
    amount: integer().notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("payments_amount_positive", sql`${table.amount} > 0`)],
);
