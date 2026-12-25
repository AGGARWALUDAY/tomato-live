import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import type { Logger } from "pino";
import swaggerUi from "swagger-ui-express";
import { openApi } from "./infrastructure/openapi.js";
import { ApiError } from "./modules/http/errors.js";

type Checks = {
  postgres: () => Promise<unknown>;
  redis: () => Promise<unknown>;
  worker: () => Promise<unknown>;
};

export function createApp(
  logger: Logger,
  checks: Checks,
  api?: express.Router,
) {
  const app = express();
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    res.setHeader("X-Request-Id", requestId);
    res.on("finish", () => {
      logger.info(
        {
          request_id: requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Math.round(performance.now() - started),
        },
        "HTTP response",
      );
    });
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/ready", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const [postgres, redis, worker] = await Promise.allSettled([
      checks.postgres(),
      checks.redis(),
      checks.worker(),
    ]);
    const statuses = {
      postgres: postgres.status === "fulfilled" ? "ok" : "unavailable",
      redis: redis.status === "fulfilled" ? "ok" : "unavailable",
      worker: worker.status === "fulfilled" ? "ok" : "unavailable",
    };
    if (Object.values(statuses).every((status) => status === "ok")) {
      res.json({ status: "ready", checks: statuses });
      return;
    }
    res.status(503).json({
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "An infrastructure dependency is unavailable.",
        request_id: res.getHeader("X-Request-Id"),
      },
      checks: statuses,
    });
  });

  app.get("/openapi.json", (_req, res) => res.json(openApi));
  app.use(
    "/docs",
    swaggerUi.serve,
    swaggerUi.setup(undefined, {
      swaggerOptions: { url: "/openapi.json" },
    }),
  );

  if (api) app.use("/api", api);

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Route unavailable.",
        request_id: res.getHeader("X-Request-Id"),
      },
    });
  });

  const handleError: ErrorRequestHandler = (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const requestId = res.getHeader("X-Request-Id");
    if (err instanceof ApiError) {
      if (err.status === 401) res.set("WWW-Authenticate", "Bearer");
      res.status(err.status).json({
        error: { code: err.code, message: err.message, request_id: requestId },
      });
      return;
    }
    if (err instanceof Error && "type" in err) {
      if (
        err.type === "entity.parse.failed" ||
        err.type === "entity.too.large" ||
        err.type === "charset.unsupported" ||
        err.type === "encoding.unsupported"
      ) {
        const status =
          err.type === "entity.too.large"
            ? 413
            : err.type === "entity.parse.failed"
              ? 400
              : 415;
        res.status(status).json({
          error: {
            code: "INVALID_BODY",
            message: "The request body could not be processed.",
            request_id: requestId,
          },
        });
        return;
      }
    }
    logger.error({ err, request_id: requestId }, "Unhandled request error");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred.",
        request_id: requestId,
      },
    });
  };
  app.use(handleError);
  return app;
}
