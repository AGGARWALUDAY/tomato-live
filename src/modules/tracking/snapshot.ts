import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { alias } from "drizzle-orm/pg-core";
import {
  assignments,
  orders,
  restaurants,
} from "../../infrastructure/schema.js";
import { ApiError } from "../http/errors.js";
import type { Coordinates } from "../riders/contracts.js";

const routeAssignment = alias(assignments, "route_assignment");
const routeOrder = alias(orders, "route_order");
const routeRestaurant = alias(restaurants, "route_restaurant");

export async function loadTrackingRoute(
  db: Pick<NodePgDatabase, "select">,
  orderId: string,
  customerId: string,
) {
  const rows = await db
    .select({
      order: {
        id: orders.id,
        customerId: orders.customerId,
        version: orders.version,
        status: orders.status,
        payment_status: orders.paymentStatus,
        dispatch_status: orders.dispatchStatus,
      },
      riderId: assignments.riderId,
      stopOrder: {
        id: routeOrder.id,
        status: routeOrder.status,
        deliveryLat: routeOrder.deliveryLat,
        deliveryLng: routeOrder.deliveryLng,
      },
      pickup: { lat: routeRestaurant.lat, lng: routeRestaurant.lng },
    })
    .from(orders)
    .leftJoin(
      assignments,
      and(eq(assignments.orderId, orders.id), eq(assignments.status, "ACTIVE")),
    )
    .leftJoin(
      routeAssignment,
      and(
        eq(routeAssignment.riderId, assignments.riderId),
        eq(routeAssignment.status, "ACTIVE"),
      ),
    )
    .leftJoin(routeOrder, eq(routeOrder.id, routeAssignment.orderId))
    .leftJoin(routeRestaurant, eq(routeRestaurant.id, routeOrder.restaurantId))
    .where(eq(orders.id, orderId))
    .orderBy(routeAssignment.assignedAt, routeAssignment.id);
  const first = rows[0];
  if (!first) throw new ApiError(404, "NOT_FOUND", "Order unavailable.");
  if (first.order.customerId !== customerId)
    throw new ApiError(
      403,
      "FORBIDDEN",
      "This order is unavailable to the customer.",
    );

  const pickups: Stop[] = [];
  const deliveries: Stop[] = [];
  for (const { stopOrder, pickup } of rows) {
    if (
      !stopOrder ||
      (stopOrder.status !== "READY" && stopOrder.status !== "PICKED_UP")
    )
      continue;
    if (stopOrder.status === "READY" && pickup) {
      pickups.push({
        orderId: stopOrder.id,
        kind: "pickup",
        point: pickup,
      });
    }
    deliveries.push({
      orderId: stopOrder.id,
      kind: "delivery",
      point: { lat: stopOrder.deliveryLat, lng: stopOrder.deliveryLng },
    });
  }

  const { id, version, status, payment_status, dispatch_status } = first.order;
  return {
    order_id: id,
    version,
    status,
    payment_status,
    dispatch_status,
    rider_id: first.riderId,
    stops: [...pickups, ...deliveries],
  };
}

type Stop = {
  orderId: string;
  kind: "pickup" | "delivery";
  point: Coordinates;
};
const roadDistanceFactor = 1.25;
const citySpeedKmPerHour = 20;
const pickupDwellSeconds = 60;
const deliveryDwellSeconds = 30;

export function estimateArrival(
  from: Coordinates,
  stops: Stop[],
  orderId: string,
) {
  const radians = Math.PI / 180;
  let seconds = 0;
  let previous = from;
  for (const [index, stop] of stops.entries()) {
    const { point } = stop;
    const haversine =
      Math.sin(((point.lat - previous.lat) * radians) / 2) ** 2 +
      Math.cos(previous.lat * radians) *
        Math.cos(point.lat * radians) *
        Math.sin(((point.lng - previous.lng) * radians) / 2) ** 2;
    const distanceKm = 2 * 6_371 * Math.asin(Math.sqrt(Math.min(1, haversine)));
    seconds += (distanceKm * roadDistanceFactor * 3_600) / citySpeedKmPerHour;
    if (stop.kind === "delivery" && stop.orderId === orderId)
      return { eta_seconds: Math.ceil(seconds), remaining_stops: index + 1 };
    seconds +=
      stop.kind === "pickup" ? pickupDwellSeconds : deliveryDwellSeconds;
    previous = point;
  }
  return { eta_seconds: null, remaining_stops: null };
}
