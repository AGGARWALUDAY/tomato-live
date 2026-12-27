import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import express from "express";
import type { Logger } from "pino";
import { type Actor, type createJwt, requireRole } from "../auth/security.js";
import { ApiError, validate } from "../http/errors.js";
import { orderId } from "../orders/contracts.js";
import type { RiderLocations } from "../riders/location-store.js";
import type { TrackingFeed } from "./feed.js";
import { estimateArrival, loadTrackingRoute } from "./snapshot.js";

type Route = Awaited<ReturnType<typeof loadTrackingRoute>>;
type Fix = NonNullable<Awaited<ReturnType<RiderLocations["latest"]>>>["fix"];
type TrackingState = Omit<Route, "stops"> &
  ReturnType<typeof estimateArrival> & {
    rider_location: Fix | null;
  };

export function trackingRoutes(
  db: NodePgDatabase,
  locations: RiderLocations,
  feed: TrackingFeed,
  jwt: ReturnType<typeof createJwt>,
  logger: Logger,
) {
  const router = express.Router();
  router.get(
    "/:id/track",
    jwt.authenticate,
    requireRole("customer"),
    (req, res, next) => {
      const id = validate(orderId, req.params.id);
      const { id: customerId } = res.locals.actor as Actor;
      let closed = false;
      let reading = false;
      let dirty = false;
      let previous: TrackingState | undefined;
      let heartbeat: NodeJS.Timeout | undefined;
      let expiration: NodeJS.Timeout | undefined;

      // Attach the local listener after Redis has subscribed and before reading state.
      const watch = feed.watch(id, { refresh, disconnect });
      res.once("close", cleanup);
      refresh();

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(expiration);
        watch.close();
      }

      function disconnect() {
        cleanup();
        if (res.headersSent) res.end();
        else if (!res.destroyed)
          next(
            new ApiError(
              503,
              "TRACKING_UNAVAILABLE",
              "Live tracking is temporarily unavailable.",
            ),
          );
      }

      function write(frame: string) {
        if (res.write(frame)) return;
        // A slow connection can reconnect for the latest state.
        cleanup();
        res.end();
      }

      function refresh() {
        dirty = true;
        if (!closed && !reading) void readLatest();
      }

      async function readLatest() {
        reading = true;
        try {
          while (dirty && !closed) {
            dirty = false;
            const { stops, ...order } = await loadTrackingRoute(
              db,
              id,
              customerId,
            );
            if (closed) return;
            if (watch.setRider(order.rider_id)) {
              // The route could have changed before the rider listener was attached.
              dirty = true;
              continue;
            }
            const location = order.rider_id
              ? await locations.latest(order.rider_id).catch(() => {
                  throw new ApiError(
                    503,
                    "TRACKING_UNAVAILABLE",
                    "Live tracking is temporarily unavailable.",
                  );
                })
              : null;
            if (closed) return;
            if (dirty) continue;

            clearTimeout(expiration);
            if (location) expiration = setTimeout(refresh, location.ttlMs);
            const fix = location?.fix ?? null;
            const state: TrackingState = {
              ...order,
              rider_location: fix,
              ...(fix
                ? estimateArrival(fix, stops, order.order_id)
                : order.status === "DELIVERED"
                  ? { eta_seconds: 0, remaining_stops: 0 }
                  : { eta_seconds: null, remaining_stops: null }),
            };

            if (!previous) {
              res.set({
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
              });
              res.flushHeaders();
              heartbeat = setInterval(() => write(": keep-alive\n\n"), 15_000);
            } else if (JSON.stringify(previous) === JSON.stringify(state)) {
              continue;
            }

            const event = !previous
              ? "snapshot"
              : previous.version !== state.version
                ? "status"
                : previous.rider_location?.sequence !== fix?.sequence
                  ? "location"
                  : "eta";
            previous = state;
            write(`event: ${event}\ndata: ${JSON.stringify(state)}\n\n`);
            if (state.status === "DELIVERED" || state.status === "CANCELLED") {
              cleanup();
              res.end();
            }
          }
        } catch (err) {
          if (closed) return;
          cleanup();
          if (res.headersSent) {
            logger.warn(
              { err, order_id: id },
              "Tracking stream closed after read failure",
            );
            res.end();
          } else {
            next(err);
          }
        } finally {
          reading = false;
        }
      }
    },
  );
  return router;
}
