import { existsSync } from "node:fs";
import { z } from "zod";

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    HOST: z.string().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    PAYMENT_WEBHOOK_SECRET: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    OPENAI_API_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    SUPPORT_OPENAI_MODEL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    JWT_SECRET: z.string().min(32),
    ENABLE_EVAL: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    ADMIN_EMAIL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.email().max(254).optional(),
    ),
    ADMIN_PASSWORD: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(12).max(128).optional(),
    ),
  })
  .refine((env) => Boolean(env.ADMIN_EMAIL) === Boolean(env.ADMIN_PASSWORD), {
    path: ["ADMIN_EMAIL", "ADMIN_PASSWORD"],
  })
  .refine(
    (env) =>
      env.NODE_ENV !== "production" ||
      env.JWT_SECRET !== "tomato-local-only-jwt-signing-key-change-me",
    {
      path: ["JWT_SECRET"],
    },
  );

export function loadConfig() {
  if (existsSync(".env")) process.loadEnvFile(".env");

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join("."));
    throw new Error(
      `Invalid environment configuration for ${fields.join(", ")}`,
    );
  }

  return parsed.data;
}

export type Config = ReturnType<typeof loadConfig>;
