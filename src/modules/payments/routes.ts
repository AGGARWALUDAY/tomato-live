import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import { ApiError, validate } from "../http/errors.js";
import { paymentEventBody } from "./contracts.js";
import { settlePayment } from "./service.js";

const signaturePattern = /^t=(0|[1-9]\d{0,14}),\s*v1=([\da-f]{64})$/i;
const toleranceSeconds = 300;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
) {
  const signature = signaturePattern.exec(header ?? "");
  if (!signature)
    throw new ApiError(
      400,
      "INVALID_SIGNATURE",
      "The payment webhook signature is invalid.",
    );

  const [, timestamp, digest] = signature;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`, "ascii")
    .update(rawBody)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(digest, "hex"))) {
    throw new ApiError(
      400,
      "INVALID_SIGNATURE",
      "The payment webhook signature is invalid.",
    );
  }
  const age = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Math.abs(age) > toleranceSeconds) {
    throw new ApiError(
      400,
      "STALE_SIGNATURE",
      "The payment webhook timestamp is outside the allowed window.",
    );
  }
}

export function paymentRoutes(db: NodePgDatabase, secret: string | undefined) {
  const router = express.Router();

  // This route owns its body parser so HMAC uses the received bytes.
  router.post(
    "/webhook",
    express.raw({ type: "application/json", limit: "16kb", inflate: false }),
    async (req, res) => {
      if (!secret)
        throw new ApiError(
          503,
          "PAYMENTS_UNAVAILABLE",
          "Payment webhook processing is unavailable.",
        );
      if (!req.is("application/json") || !Buffer.isBuffer(req.body)) {
        throw new ApiError(
          415,
          "INVALID_BODY",
          "The webhook requires an uncompressed JSON body.",
        );
      }
      const rawBody: Buffer = req.body;
      verifySignature(secret, req.get("X-Signature"), rawBody);
      let data: unknown;
      try {
        data = JSON.parse(utf8.decode(rawBody));
      } catch {
        throw new ApiError(
          400,
          "INVALID_BODY",
          "The payment webhook body must be valid JSON.",
        );
      }
      const event = validate(paymentEventBody, data);
      await settlePayment(
        db,
        event,
        createHash("sha256").update(rawBody).digest("hex"),
      );
      res.json({ received: true });
    },
  );
  return router;
}
