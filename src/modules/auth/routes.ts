import { and, eq, gt, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { z } from "zod";
import { refreshTokens, users } from "../../infrastructure/schema.js";
import { ApiError, validate } from "../http/errors.js";
import {
  type Actor,
  createJwt,
  email,
  hashPassword,
  newRefreshToken,
  password,
  refreshDigest,
  verifyPassword,
} from "./security.js";

const registration = z.strictObject({ email, password });
const credentials = z.strictObject({
  email,
  password: z.string().min(1).max(128),
});
const refreshRequest = z.strictObject({
  refresh_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;

function session(
  userId: string,
  expiresAt = new Date(Date.now() + sessionLifetimeMs),
) {
  const token = newRefreshToken();
  return { token, record: { digest: refreshDigest(token), userId, expiresAt } };
}

export function authRoutes(
  db: NodePgDatabase,
  jwt: ReturnType<typeof createJwt>,
) {
  const router = express.Router();
  router.use(express.json({ limit: "8kb" }));
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.post("/register", async (req, res) => {
    const input = validate(registration, req.body);
    const passwordHash = await hashPassword(input.password);
    const result = await db.transaction(async (tx) => {
      const [actor] = await tx
        .insert(users)
        .values({
          email: input.email,
          passwordHash,
          role: "customer",
        })
        .onConflictDoNothing({ target: users.email })
        .returning({ id: users.id, role: users.role });
      if (!actor)
        throw new ApiError(
          409,
          "EMAIL_IN_USE",
          "An account already uses this email.",
        );
      const refresh = session(actor.id);
      await tx.insert(refreshTokens).values(refresh.record);
      return { actor, refresh };
    });
    res.status(201).json({
      user: result.actor,
      token: await jwt.issue(result.actor),
      refresh_token: result.refresh.token,
    });
  });

  let missingAccountHash: Promise<string> | undefined;
  router.post("/login", async (req, res) => {
    const input = validate(credentials, req.body);
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, input.email));
    const digest =
      user?.passwordHash ??
      (await (missingAccountHash ??= hashPassword(newRefreshToken())));
    const valid = await verifyPassword(digest, input.password);
    if (!user || !valid)
      throw new ApiError(
        401,
        "INVALID_CREDENTIALS",
        "Email or password is incorrect.",
      );
    const actor = { id: user.id, role: user.role };
    const refresh = session(actor.id);
    await db.insert(refreshTokens).values(refresh.record);
    res.json({
      user: actor,
      token: await jwt.issue(actor),
      refresh_token: refresh.token,
    });
  });

  router.post("/refresh", async (req, res) => {
    const { refresh_token } = validate(refreshRequest, req.body);
    const result = await db.transaction(async (tx) => {
      const [previous] = await tx
        .delete(refreshTokens)
        .where(
          and(
            eq(refreshTokens.digest, refreshDigest(refresh_token)),
            gt(refreshTokens.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning();
      if (!previous)
        throw new ApiError(
          401,
          "INVALID_REFRESH_TOKEN",
          "The refresh token is invalid or expired.",
        );
      const [actor] = await tx
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(eq(users.id, previous.userId));
      const refresh = session(actor.id, previous.expiresAt);
      await tx.insert(refreshTokens).values(refresh.record);
      return { actor, refresh };
    });
    res.json({
      user: result.actor,
      token: await jwt.issue(result.actor),
      refresh_token: result.refresh.token,
    });
  });

  router.post("/logout", jwt.authenticate, async (req, res) => {
    const { refresh_token } = validate(refreshRequest, req.body);
    const actor = res.locals.actor as Actor;
    await db
      .delete(refreshTokens)
      .where(
        and(
          eq(refreshTokens.digest, refreshDigest(refresh_token)),
          eq(refreshTokens.userId, actor.id),
        ),
      );
    res.sendStatus(204);
  });

  return router;
}
