import { actorRequest } from "../modules/evaluation/routes.js";
import {
  createOrderBody,
  evaluatorOrderBody,
  idempotencyKey,
  transitionBody,
} from "../modules/orders/contracts.js";
import { paymentEventBody } from "../modules/payments/contracts.js";
import { coordinates } from "../modules/riders/contracts.js";
import {
  delayReasons,
  locationStatuses,
  supportRequest,
} from "../modules/support/contracts.js";
import { z } from "zod";
import { dispatchStatuses } from "./schema.js";

const bearerAuth = [{ bearerAuth: [] }];
const orderIdParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
};
const uuid = { type: "string", format: "uuid" };
const offerProperties = { offer_id: uuid, order_id: uuid };
const offerSchema = {
  type: "object",
  required: Object.keys(offerProperties),
  properties: offerProperties,
};
const orderResponse = {
  description: "Order details. total and unit_price are in paise.",
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Order" } },
  },
};
const errorResponse = (description: string) => ({
  description,
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
});
const offerErrors = {
  400: errorResponse("Invalid path ID"),
  401: errorResponse("Authentication required"),
  403: errorResponse("Rider token and matching rider ID required"),
};
const jsonRequest = (schema: object) => ({
  required: true,
  content: { "application/json": { schema } },
});
const supportResponse = (description: string, schema: string) => ({
  description,
  content: {
    "application/json": { schema: { $ref: `#/components/schemas/${schema}` } },
  },
});
const supportOrderProperties = {
  id: uuid,
  version: { type: "integer", minimum: 1 },
  status: z.toJSONSchema(transitionBody.shape.status),
  payment_status: {
    enum: ["PENDING", "SUCCEEDED", "REFUND_PENDING", "REFUNDED"],
  },
  dispatch_status: { enum: dispatchStatuses },
  location_status: { enum: locationStatuses },
  eta_seconds: { type: ["integer", "null"], minimum: 0 },
};
const classifiedOrder = {
  order: { $ref: "#/components/schemas/SupportOrder" },
  delay: { $ref: "#/components/schemas/DelayClassification" },
};
const credentialsRequest = (minimumPasswordLength: number) =>
  jsonRequest({
    type: "object",
    additionalProperties: false,
    required: ["email", "password"],
    properties: {
      email: { type: "string", format: "email", maxLength: 254 },
      password: {
        type: "string",
        minLength: minimumPasswordLength,
        maxLength: 128,
        writeOnly: true,
      },
    },
  });
const refreshRequest = jsonRequest({
  type: "object",
  additionalProperties: false,
  required: ["refresh_token"],
  properties: {
    refresh_token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
  },
});
const sessionResponse = {
  description: "User identity and authentication tokens",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["user", "token", "refresh_token"],
        properties: {
          user: {
            type: "object",
            required: ["id", "role"],
            properties: {
              id: { type: "string", format: "uuid" },
              role: { enum: ["customer", "restaurant", "rider", "admin"] },
            },
          },
          token: { type: "string" },
          refresh_token: { type: "string" },
        },
      },
    },
  },
};
const actor = {
  id: { type: "string", format: "uuid" },
  token: { type: "string" },
};
const actorList = (rider: boolean) => ({
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: rider ? ["id", "token", "capacity"] : ["id", "token"],
    properties: rider ? { ...actor, capacity: { type: "integer" } } : actor,
  },
});

const healthResponse = {
  description: "The API process is running",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["status"],
        properties: { status: { const: "ok" } },
      },
    },
  },
};

const checks = {
  type: "object",
  required: ["postgres", "redis", "worker"],
  properties: Object.fromEntries(
    ["postgres", "redis", "worker"].map((name) => [
      name,
      { enum: ["ok", "unavailable"] },
    ]),
  ),
};

export const openApi = {
  openapi: "3.1.0",
  info: {
    title: "Tomato Live API",
    version: "0.1.0",
    description:
      "Infrastructure, authentication, orders, and evaluation endpoints.",
  },
  paths: {
    "/api/support/ask": {
      post: {
        summary: "Ask about a customer's own order or a delivery delay",
        description:
          "Answers use the stored order, dispatch history, and live tracking ETA. Include the order ID and a question about status, arrival time, or a delay.",
        security: bearerAuth,
        requestBody: jsonRequest(z.toJSONSchema(supportRequest)),
        responses: {
          200: supportResponse(
            "Grounded support answer and current order facts",
            "SupportAnswer",
          ),
          400: errorResponse("Invalid order ID or question"),
          401: errorResponse("Authentication required"),
          403: errorResponse("The owning customer token is required"),
          404: errorResponse("Order unavailable"),
          413: errorResponse("Request body exceeds 4 KB"),
          422: errorResponse(
            "Question is outside order tracking and delay support",
          ),
        },
      },
    },
    "/api/ops/delay-reasons": {
      get: {
        summary: "Classify the current delay for an order",
        description:
          "For admins. Returns the same delay classification as customer support, along with the observed offer expiry count and last release timestamp.",
        security: bearerAuth,
        parameters: [
          { name: "order_id", in: "query", required: true, schema: uuid },
        ],
        responses: {
          200: supportResponse(
            "Delay classification and dispatch evidence",
            "OpsDelay",
          ),
          400: errorResponse("A valid order_id query parameter is required"),
          401: errorResponse("Authentication required"),
          403: errorResponse("Admin token required"),
          404: errorResponse("Order unavailable"),
        },
      },
    },
    "/api/orders/{id}/track": {
      get: {
        summary: "Stream live tracking for the owning customer",
        description:
          "Send the customer bearer token. The first SSE event is snapshot. Later events are status, location, or eta. All share the TrackingState payload. After a terminal status the server closes the stream. Reconnect for current state.",
        security: bearerAuth,
        parameters: [orderIdParameter],
        responses: {
          200: {
            description:
              "Server-sent events with current order state and estimated arrival",
            headers: {
              "X-Accel-Buffering": { schema: { const: "no" } },
            },
            content: {
              "text/event-stream": {
                schema: { type: "string" },
                "x-sse-data-schema": {
                  $ref: "#/components/schemas/TrackingState",
                },
              },
            },
          },
          400: errorResponse("Invalid order ID"),
          401: errorResponse("Authentication required"),
          403: errorResponse("The owning customer token is required"),
          404: errorResponse("Order unavailable"),
          503: errorResponse("Live tracking temporarily unavailable"),
        },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        summary: "Update the authenticated rider's position",
        security: bearerAuth,
        parameters: [orderIdParameter],
        requestBody: jsonRequest(z.toJSONSchema(coordinates)),
        responses: {
          200: {
            description: "Latest coordinates and server-assigned heartbeat",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["lat", "lng", "last_seen_at", "sequence"],
                  properties: {
                    ...z.toJSONSchema(coordinates).properties,
                    last_seen_at: { type: "string", format: "date-time" },
                    sequence: { type: "integer" },
                  },
                },
              },
            },
          },
          400: errorResponse("Invalid coordinates or rider ID"),
          401: errorResponse("Authentication required"),
          403: errorResponse("Rider token and matching rider ID required"),
          503: errorResponse("Rider location storage unavailable"),
        },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        summary: "List the rider's unexpired offers",
        security: bearerAuth,
        parameters: [orderIdParameter],
        responses: {
          200: {
            description: "Offers that can still be accepted",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["offers"],
                  properties: { offers: { type: "array", items: offerSchema } },
                },
              },
            },
          },
          ...offerErrors,
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        summary: "Accept a rider offer within 30 seconds",
        security: bearerAuth,
        parameters: [
          orderIdParameter,
          { ...orderIdParameter, name: "offerId" },
        ],
        responses: {
          200: {
            description: "The order was assigned to the rider",
            content: {
              "application/json": {
                schema: {
                  ...offerSchema,
                  required: [...offerSchema.required, "assignment_id"],
                  properties: { ...offerProperties, assignment_id: uuid },
                },
              },
            },
          },
          ...offerErrors,
          404: errorResponse("Offer unavailable to this rider"),
          409: errorResponse(
            "Expired or resolved offer, offline rider, or unavailable capacity",
          ),
          503: errorResponse("Rider location storage unavailable"),
        },
      },
    },
    "/api/ops/dispatch-alerts": {
      get: {
        summary: "List the 100 most recent offline-after-pickup alerts",
        security: bearerAuth,
        responses: {
          200: {
            description: "Dispatch alerts",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["alerts"],
                  properties: {
                    alerts: {
                      type: "array",
                      items: {
                        type: "object",
                        required: [
                          "assignment_id",
                          "order_id",
                          "rider_id",
                          "created_at",
                          "reason",
                        ],
                        properties: {
                          assignment_id: uuid,
                          order_id: uuid,
                          rider_id: uuid,
                          created_at: { type: "string", format: "date-time" },
                          reason: { const: "RIDER_OFFLINE_AFTER_PICKUP" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          401: errorResponse("Authentication required"),
          403: errorResponse("Admin token required"),
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        summary: "Receive a signed mock payment event",
        description:
          "Send uncompressed JSON. Sign the exact body bytes prefixed by the Unix timestamp and a period. The signature timestamp must be within 300 seconds.",
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            schema: { type: "string" },
            description: "t=<unix seconds>,v1=<hex HMAC-SHA256>",
          },
        ],
        requestBody: jsonRequest(
          z.toJSONSchema(paymentEventBody, { io: "input" }),
        ),
        responses: {
          200: {
            description:
              "Payment processed or identical valid delivery acknowledged",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["received"],
                  properties: { received: { const: true } },
                },
              },
            },
          },
          400: errorResponse("Invalid body, signature, or timestamp"),
          404: errorResponse("Order unavailable"),
          409: errorResponse("Conflicting event ID or an existing payment"),
          413: errorResponse("Request exceeds the body size limit"),
          415: errorResponse("Body must be uncompressed JSON"),
          422: errorResponse("Payment amount does not match the order"),
          503: errorResponse("Payment signing secret is unconfigured"),
        },
      },
    },
    "/api/orders": {
      post: {
        summary: "Create an order as a customer",
        description:
          "Replaying the same key and order details returns the original 201 response.",
        security: bearerAuth,
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: z.toJSONSchema(idempotencyKey),
          },
        ],
        requestBody: jsonRequest(
          z.toJSONSchema(
            evaluatorOrderBody.describe(
              "Items are required for registered customers. Evaluator customers can omit items when ordering from an evaluator restaurant.",
            ),
            { io: "input" },
          ),
        ),
        responses: {
          201: {
            ...orderResponse,
            headers: { Location: { schema: { type: "string" } } },
          },
          400: errorResponse("Invalid input"),
          401: errorResponse("Authentication required"),
          403: errorResponse("Customer role required"),
          404: errorResponse("Restaurant unavailable"),
          409: errorResponse(
            "Key was already used with different order details",
          ),
          422: errorResponse("Invalid menu items or total"),
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        summary: "Read the current order as an authorized participant or admin",
        security: bearerAuth,
        parameters: [orderIdParameter],
        responses: {
          200: orderResponse,
          400: errorResponse("Invalid order ID"),
          401: errorResponse("Authentication required"),
          403: errorResponse("Access denied"),
          404: errorResponse("Order unavailable"),
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        summary: "Change order status",
        description:
          "Restaurant acceptance requires successful payment. Moving to READY queues dispatch in the same transaction.",
        security: bearerAuth,
        parameters: [orderIdParameter],
        requestBody: jsonRequest(z.toJSONSchema(transitionBody)),
        responses: {
          200: orderResponse,
          400: errorResponse("Invalid input"),
          401: errorResponse("Authentication required"),
          403: errorResponse("Access denied"),
          404: errorResponse("Order unavailable"),
          409: errorResponse("Payment required or illegal transition"),
        },
      },
    },
    "/api/auth/register": {
      post: {
        summary: "Register a customer",
        requestBody: credentialsRequest(12),
        responses: {
          201: sessionResponse,
          400: errorResponse("Invalid input"),
          409: errorResponse("Email already in use"),
        },
      },
    },
    "/api/auth/login": {
      post: {
        summary: "Sign in with email and password",
        requestBody: credentialsRequest(1),
        responses: {
          200: sessionResponse,
          400: errorResponse("Invalid input"),
          401: errorResponse("Invalid credentials"),
        },
      },
    },
    "/api/auth/refresh": {
      post: {
        summary: "Rotate the refresh token",
        requestBody: refreshRequest,
        responses: {
          200: sessionResponse,
          400: errorResponse("Invalid input"),
          401: errorResponse("Invalid or expired refresh token"),
        },
      },
    },
    "/api/auth/logout": {
      post: {
        summary: "Revoke a refresh token for the authenticated user",
        security: bearerAuth,
        requestBody: refreshRequest,
        responses: {
          204: { description: "Session revoked" },
          400: errorResponse("Invalid input"),
          401: errorResponse("Authentication required"),
        },
      },
    },
    "/api/restaurants/{id}/menu": {
      get: {
        summary: "List menu items with prices in paise",
        security: bearerAuth,
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          200: {
            description: "Restaurant menu",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    items: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["id", "name", "price"],
                        properties: {
                          id: { type: "string", format: "uuid" },
                          name: { type: "string" },
                          price: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          401: errorResponse("Authentication required"),
          403: errorResponse("Access denied"),
          404: errorResponse("Restaurant unavailable"),
        },
      },
    },
    "/api/eval/actors": {
      post: {
        summary: "Provision evaluation actors",
        description:
          "Available when ENABLE_EVAL=true on the evaluation deployment.",
        requestBody: jsonRequest(z.toJSONSchema(actorRequest)),
        responses: {
          200: {
            description: "Created actors",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["riders", "restaurants", "customers"],
                  properties: {
                    riders: actorList(true),
                    restaurants: actorList(false),
                    customers: actorList(false),
                  },
                },
              },
            },
          },
          400: errorResponse("Invalid input"),
          404: errorResponse("Evaluation hook disabled"),
        },
      },
    },
    "/health": {
      get: { operationId: "health", responses: { 200: healthResponse } },
    },
    "/ready": {
      get: {
        operationId: "readiness",
        responses: {
          200: {
            description: "PostgreSQL, Redis, and the worker are ready",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status", "checks"],
                  properties: { status: { const: "ready" }, checks },
                },
              },
            },
          },
          503: {
            description: "An infrastructure dependency is unavailable",
            content: {
              "application/json": {
                schema: {
                  allOf: [
                    { $ref: "#/components/schemas/Error" },
                    {
                      type: "object",
                      required: ["checks"],
                      properties: { checks },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
    schemas: {
      SupportOrder: {
        type: "object",
        required: Object.keys(supportOrderProperties),
        properties: supportOrderProperties,
      },
      DelayClassification: {
        type: "object",
        required: [
          "is_delayed",
          "reason",
          "elapsed_seconds",
          "threshold_seconds",
        ],
        properties: {
          is_delayed: {
            type: ["boolean", "null"],
            description: "Null when stage timing is unavailable.",
          },
          reason: { enum: delayReasons },
          elapsed_seconds: { type: ["integer", "null"], minimum: 0 },
          threshold_seconds: { type: ["integer", "null"], minimum: 1 },
        },
      },
      SupportAnswer: {
        type: "object",
        required: ["order_id", "intent", "answer", "order", "delay"],
        properties: {
          order_id: uuid,
          intent: { enum: ["ORDER_STATUS", "DELAY_REASON"] },
          answer: { type: "string" },
          ...classifiedOrder,
        },
      },
      OpsDelay: {
        type: "object",
        required: ["order", "delay", "explanation", "evidence"],
        properties: {
          ...classifiedOrder,
          explanation: { type: "string" },
          evidence: {
            type: "object",
            required: ["observed_at", "expired_offers", "last_release_at"],
            properties: {
              observed_at: { type: "string", format: "date-time" },
              expired_offers: { type: "integer", minimum: 0 },
              last_release_at: {
                type: ["string", "null"],
                format: "date-time",
              },
            },
          },
        },
      },
      TrackingState: {
        type: "object",
        required: [
          "order_id",
          "version",
          "status",
          "payment_status",
          "dispatch_status",
          "rider_id",
          "rider_location",
          "eta_seconds",
          "remaining_stops",
        ],
        properties: {
          order_id: uuid,
          version: { type: "integer", minimum: 1 },
          status: z.toJSONSchema(transitionBody.shape.status),
          payment_status: {
            enum: ["PENDING", "SUCCEEDED", "REFUND_PENDING", "REFUNDED"],
          },
          dispatch_status: { enum: dispatchStatuses },
          rider_id: { anyOf: [uuid, { type: "null" }] },
          rider_location: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                required: ["lat", "lng", "last_seen_at", "sequence"],
                properties: {
                  ...z.toJSONSchema(coordinates).properties,
                  last_seen_at: { type: "string", format: "date-time" },
                  sequence: { type: "integer", minimum: 1 },
                },
              },
            ],
          },
          eta_seconds: {
            type: ["integer", "null"],
            minimum: 0,
            description:
              "Estimated seconds until this delivery along the remaining stops. Null without a fresh rider location. Zero after delivery.",
          },
          remaining_stops: {
            type: ["integer", "null"],
            minimum: 0,
            description:
              "Stops through this delivery, including it. Null when an ETA is unavailable.",
          },
        },
      },
      Order: {
        type: "object",
        required: [
          "id",
          "customer_id",
          "restaurant_id",
          "status",
          "payment_status",
          "dispatch_status",
          "total",
          "currency",
          "items",
          "delivery_location",
          "version",
          "created_at",
          "updated_at",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          customer_id: { type: "string", format: "uuid" },
          restaurant_id: { type: "string", format: "uuid" },
          status: z.toJSONSchema(transitionBody.shape.status),
          payment_status: {
            enum: ["PENDING", "SUCCEEDED", "REFUND_PENDING", "REFUNDED"],
          },
          dispatch_status: { enum: dispatchStatuses },
          total: { type: "integer", minimum: 1 },
          currency: { const: "INR" },
          delivery_location: z.toJSONSchema(
            createOrderBody.shape.delivery_location,
          ),
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["menu_item_id", "quantity", "unit_price"],
              properties: {
                menu_item_id: { type: "string", format: "uuid" },
                quantity: { type: "integer" },
                unit_price: { type: "integer" },
              },
            },
          },
          version: { type: "integer", minimum: 1 },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message", "request_id"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
  },
};
