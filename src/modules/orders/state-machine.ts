import type { Role } from "../auth/security.js";
import { ApiError } from "../http/errors.js";
import type { OrderStatus } from "./contracts.js";

const transitions: Record<
  OrderStatus,
  Partial<Record<OrderStatus, readonly Role[]>>
> = {
  PLACED: {
    ACCEPTED: ["restaurant"],
    CANCELLED: ["customer", "restaurant", "admin"],
  },
  ACCEPTED: { READY: ["restaurant"], CANCELLED: ["restaurant", "admin"] },
  READY: { PICKED_UP: ["rider"], CANCELLED: ["admin"] },
  PICKED_UP: { DELIVERED: ["rider"] },
  DELIVERED: {},
  CANCELLED: {},
};

export function checkTransition(
  current: OrderStatus,
  target: OrderStatus,
  role: Role,
) {
  const allowedRoles = transitions[current][target];
  if (!allowedRoles)
    throw new ApiError(
      409,
      "INVALID_TRANSITION",
      `Cannot move an order from ${current} to ${target}.`,
    );
  if (!allowedRoles.includes(role))
    throw new ApiError(
      403,
      "FORBIDDEN",
      "This role cannot perform the requested transition.",
    );
}
