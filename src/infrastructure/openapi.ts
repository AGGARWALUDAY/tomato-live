import { actorRequest } from "../modules/evaluation/routes.js";
import { z } from "zod";

const bearerAuth = [{ bearerAuth: [] }];
const errorResponse = (description: string) => ({
  description,
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
});
const jsonRequest = (schema: object) => ({
  required: true,
  content: { "application/json": { schema } },
});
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
    description: "Infrastructure, authentication, and evaluation endpoints.",
  },
  paths: {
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
