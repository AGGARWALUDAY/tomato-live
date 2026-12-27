import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  assignments,
  dispatchJobs,
  idempotencyKeys,
  menuItems,
  orderHistory,
  orderItems,
  orders,
  outboxEvents,
  restaurants,
  riderOffers,
  users,
} from "../../infrastructure/schema.js";
import { type Actor, requireOwner } from "../auth/security.js";
import { queueDispatch } from "../dispatch/service.js";
import { ApiError } from "../http/errors.js";
import type { CreateOrder, OrderStatus } from "./contracts.js";
import { checkTransition } from "./state-machine.js";

type Order = typeof orders.$inferSelect;
type LineItem = { menu_item_id: string; quantity: number; unit_price: number };
type Transaction = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

function orderResponse(order: Order, items: LineItem[]) {
  return {
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    status: order.status,
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    total: order.total,
    currency: "INR",
    delivery_location: { lat: order.deliveryLat, lng: order.deliveryLng },
    items,
    version: order.version,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };
}

const itemSelection = {
  menu_item_id: orderItems.menuItemId,
  quantity: orderItems.quantity,
  unit_price: orderItems.unitPrice,
};

async function recordChange(
  tx: Transaction,
  order: Order,
  actor: Actor,
  previousStatus: OrderStatus | null,
  riderId?: string,
) {
  await tx.insert(orderHistory).values({
    orderId: order.id,
    version: order.version,
    actorId: actor.id,
    previousStatus,
    status: order.status,
  });
  await tx.insert(outboxEvents).values({
    orderId: order.id,
    version: order.version,
    eventType:
      previousStatus === null ? "ORDER_CREATED" : "ORDER_STATUS_CHANGED",
    payload: {
      order_id: order.id,
      version: order.version,
      status: order.status,
      dispatch_status: order.dispatchStatus,
      previous_status: previousStatus,
      ...(riderId ? { rider_id: riderId } : {}),
    },
  });
}

export function createOrder(
  db: NodePgDatabase,
  actor: Actor,
  key: string,
  input: CreateOrder,
) {
  const requestedItems =
    input.items &&
    [...input.items].sort((a, b) =>
      a.menu_item_id.localeCompare(b.menu_item_id),
    );
  const canonicalRequest = { ...input, items: requestedItems };
  const requestHash = createHash("sha256")
    .update(JSON.stringify(canonicalRequest))
    .digest("hex");
  const keyMatch = and(
    eq(idempotencyKeys.customerId, actor.id),
    eq(idempotencyKeys.key, key),
  );

  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .insert(idempotencyKeys)
      .values({
        customerId: actor.id,
        key,
        requestHash,
      })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });
    if (!claimed) {
      const [previous] = await tx
        .select()
        .from(idempotencyKeys)
        .where(keyMatch);
      if (previous.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "This idempotency key was used for a different order request.",
        );
      }
      const response = previous.response as ReturnType<typeof orderResponse>;
      return {
        ...response,
        dispatch_status: response.dispatch_status ?? "NOT_REQUESTED",
      };
    }

    const [restaurant] = await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.id, input.restaurant_id));
    if (!restaurant)
      throw new ApiError(404, "NOT_FOUND", "Restaurant unavailable.");
    const fixture = !requestedItems
      ? await tx
          .select({ menu_item_id: menuItems.id })
          .from(menuItems)
          .innerJoin(users, eq(users.id, menuItems.restaurantId))
          .where(
            and(eq(menuItems.restaurantId, restaurant.id), isNull(users.email)),
          )
          .orderBy(menuItems.id)
          .limit(1)
      : [];
    const selectedItems =
      requestedItems ?? fixture.map((item) => ({ ...item, quantity: 1 }));
    if (!selectedItems.length)
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "Items are required for this restaurant.",
      );
    const prices = await tx
      .select({ id: menuItems.id, price: menuItems.price })
      .from(menuItems)
      .where(
        and(
          eq(menuItems.restaurantId, restaurant.id),
          inArray(
            menuItems.id,
            selectedItems.map((item) => item.menu_item_id),
          ),
        ),
      );
    const priceById = new Map(prices.map(({ id, price }) => [id, price]));
    const items = selectedItems.map((item) => {
      const price = priceById.get(item.menu_item_id);
      if (price === undefined)
        throw new ApiError(
          422,
          "INVALID_MENU_ITEMS",
          "All items must belong to the selected restaurant.",
        );
      return { ...item, unit_price: price };
    });
    const total = items.reduce(
      (sum, item) => sum + item.unit_price * item.quantity,
      0,
    );
    if (total > 2_147_483_647)
      throw new ApiError(
        422,
        "ORDER_TOTAL_TOO_LARGE",
        "The order total exceeds the allowed maximum.",
      );

    const [order] = await tx
      .insert(orders)
      .values({
        customerId: actor.id,
        restaurantId: restaurant.id,
        total,
        deliveryLat: input.delivery_location.lat,
        deliveryLng: input.delivery_location.lng,
      })
      .returning();
    await tx.insert(orderItems).values(
      items.map((item) => ({
        orderId: order.id,
        menuItemId: item.menu_item_id,
        unitPrice: item.unit_price,
        quantity: item.quantity,
      })),
    );
    const response = orderResponse(order, items);
    await recordChange(tx, order, actor, null);
    await tx.update(idempotencyKeys).set({ response }).where(keyMatch);
    return response;
  });
}

async function authorizeOrder(tx: Transaction, order: Order, actor: Actor) {
  switch (actor.role) {
    case "admin":
      return;
    case "customer":
      return requireOwner(actor, order.customerId);
    case "restaurant":
      return requireOwner(actor, order.restaurantId);
    case "rider": {
      const [assignment] = await tx
        .select({ riderId: assignments.riderId })
        .from(assignments)
        .where(
          and(
            eq(assignments.orderId, order.id),
            eq(
              assignments.status,
              order.status === "DELIVERED" ? "DELIVERED" : "ACTIVE",
            ),
          ),
        )
        .limit(1);
      if (!assignment)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "This order is unavailable to the rider.",
        );
      requireOwner(actor, assignment.riderId);
    }
  }
}

async function loadOrder(tx: Transaction, id: string, lock: boolean) {
  const query = tx.select().from(orders).where(eq(orders.id, id));
  const [order] = await (lock ? query.for("update") : query);
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order unavailable.");
  return order;
}

export function getOrder(db: NodePgDatabase, actor: Actor, id: string) {
  return db.transaction(
    async (tx) => {
      const order = await loadOrder(tx, id, false);
      await authorizeOrder(tx, order, actor);
      const items = await tx
        .select(itemSelection)
        .from(orderItems)
        .where(eq(orderItems.orderId, id))
        .orderBy(orderItems.menuItemId);
      return orderResponse(order, items);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function changeOrderStatus(
  db: NodePgDatabase,
  actor: Actor,
  id: string,
  status: OrderStatus,
) {
  return db.transaction(async (tx) => {
    // Assignment and dispatch mutations must also take this order lock first.
    const current = await loadOrder(tx, id, true);
    await authorizeOrder(tx, current, actor);
    checkTransition(current.status, status, actor.role);
    if (status === "ACCEPTED" && current.paymentStatus !== "SUCCEEDED") {
      throw new ApiError(
        409,
        "PAYMENT_REQUIRED",
        "Payment must succeed before the restaurant can accept this order.",
      );
    }

    const [order] = await tx
      .update(orders)
      .set({
        status,
        dispatchStatus:
          status === "READY"
            ? "SEARCHING"
            : status === "CANCELLED"
              ? "CANCELLED"
              : status === "DELIVERED"
                ? "COMPLETED"
                : current.dispatchStatus,
        paymentStatus:
          status === "CANCELLED" && current.paymentStatus === "SUCCEEDED"
            ? "REFUND_PENDING"
            : current.paymentStatus,
        version: current.version + 1,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(orders.id, id))
      .returning();

    if (status === "READY") {
      await queueDispatch(tx, id);
    }
    if (status === "CANCELLED") {
      await tx
        .update(riderOffers)
        .set({ status: "CANCELLED" })
        .where(
          and(eq(riderOffers.orderId, id), eq(riderOffers.status, "PENDING")),
        );
      await tx
        .update(dispatchJobs)
        .set({ status: "CANCELLED", leaseUntil: null })
        .where(
          and(
            eq(dispatchJobs.orderId, id),
            inArray(dispatchJobs.status, ["PENDING", "RUNNING"]),
          ),
        );
    }
    let riderId = status === "PICKED_UP" ? actor.id : undefined;
    if (status === "CANCELLED" || status === "DELIVERED") {
      const [endedAssignment] = await tx
        .update(assignments)
        .set({ status, endedAt: sql`clock_timestamp()` })
        .where(
          and(eq(assignments.orderId, id), eq(assignments.status, "ACTIVE")),
        )
        .returning({ riderId: assignments.riderId });
      riderId = endedAssignment?.riderId;
    }

    await recordChange(tx, order, actor, current.status, riderId);
    const items = await tx
      .select(itemSelection)
      .from(orderItems)
      .where(eq(orderItems.orderId, id))
      .orderBy(orderItems.menuItemId);
    return orderResponse(order, items);
  });
}
