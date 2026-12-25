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
    description: "Phase 1 infrastructure endpoints.",
  },
  paths: {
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
