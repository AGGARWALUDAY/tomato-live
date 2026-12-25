import { createHash, randomBytes } from "node:crypto";
import { Algorithm, hash, verify } from "@node-rs/argon2";
import { SignJWT, jwtVerify } from "jose";
import type { RequestHandler } from "express";
import { z } from "zod";
import { roles } from "../../infrastructure/schema.js";
import { ApiError } from "../http/errors.js";

export const password = z.string().min(12).max(128);
export const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
export type Role = (typeof roles)[number];
export type Actor = { id: string; role: Role; evaluation?: boolean };
const claims = z.object({
  sub: z.uuid(),
  role: z.enum(roles),
  evaluation: z.literal(true).optional(),
});
const issuer = "tomato-live";
const audience = "tomato-live-api";

export function hashPassword(value: string) {
  return hash(value, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

export function verifyPassword(digest: string, value: string) {
  return verify(digest, value);
}

export function newRefreshToken() {
  return randomBytes(32).toString("base64url");
}

export function refreshDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createJwt(secret: string) {
  const key = new TextEncoder().encode(secret);
  return {
    issue(actor: Actor) {
      return new SignJWT({
        role: actor.role,
        evaluation: actor.evaluation ? true : undefined,
      })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(actor.id)
        .setIssuedAt()
        .setExpirationTime(actor.evaluation ? "24h" : "15m")
        .sign(key);
    },
    authenticate: (async (req, res, next) => {
      const token = /^Bearer ([^\s]+)$/i.exec(
        req.get("Authorization") ?? "",
      )?.[1];
      if (!token)
        throw new ApiError(
          401,
          "UNAUTHENTICATED",
          "A bearer token is required.",
        );
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ["HS256"],
          issuer,
          audience,
          typ: "JWT",
          requiredClaims: ["exp", "sub"],
        });
        const { sub, role, evaluation } = claims.parse(payload);
        res.locals.actor = { id: sub, role, evaluation } satisfies Actor;
      } catch {
        throw new ApiError(
          401,
          "INVALID_TOKEN",
          "The access token is invalid or expired.",
        );
      }
      next();
    }) satisfies RequestHandler,
  };
}

export function requireRole(...allowed: Role[]): RequestHandler {
  return (_req, res, next) => {
    const actor = res.locals.actor as Actor | undefined;
    if (!actor)
      throw new ApiError(401, "UNAUTHENTICATED", "Authentication is required.");
    if (!allowed.includes(actor.role))
      throw new ApiError(
        403,
        "FORBIDDEN",
        "This role cannot perform the requested action.",
      );
    next();
  };
}

export function requireOwner(actor: Actor, ownerId: string) {
  if (actor.id !== ownerId)
    throw new ApiError(
      403,
      "FORBIDDEN",
      "This resource belongs to another actor.",
    );
}
