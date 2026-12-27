import type { Logger } from "pino";
import type { createClient } from "redis";
import { ApiError } from "../http/errors.js";
import { trackingChannel, trackingNotification } from "./events.js";

type Listener = { refresh: () => void; disconnect: () => void };

export function createTrackingFeed(
  redis: ReturnType<typeof createClient>,
  logger: Logger,
) {
  const subscriber = redis.duplicate();
  const byOrder = new Map<string, Set<Listener>>();
  const byRider = new Map<string, Set<Listener>>();
  let subscribed = false;

  function add(
    index: Map<string, Set<Listener>>,
    id: string,
    listener: Listener,
  ) {
    let listeners = index.get(id);
    if (!listeners) index.set(id, (listeners = new Set()));
    listeners.add(listener);
  }

  function remove(
    index: Map<string, Set<Listener>>,
    id: string,
    listener: Listener,
  ) {
    const listeners = index.get(id);
    listeners?.delete(listener);
    if (!listeners?.size) index.delete(id);
  }

  function disconnectAll() {
    for (const listeners of byOrder.values()) {
      for (const listener of listeners) listener.disconnect();
    }
  }

  subscriber.on("error", (err) =>
    logger.warn({ err }, "Tracking subscriber error"),
  );
  // Pub/Sub cannot replay a gap. Close streams so clients reconnect for a snapshot.
  subscriber.on("reconnecting", disconnectAll);
  subscriber.on("end", disconnectAll);

  return {
    isReady() {
      return subscribed && subscriber.isReady;
    },
    async start() {
      await subscriber.connect();
      await subscriber.subscribe(trackingChannel, (message) => {
        let decoded: unknown;
        try {
          decoded = JSON.parse(message) as unknown;
        } catch {
          return;
        }
        const parsed = trackingNotification.safeParse(decoded);
        if (!parsed.success) return;
        const event = parsed.data;
        const direct =
          event.kind === "order" ? byOrder.get(event.order_id) : undefined;
        const rider = event.rider_id ? byRider.get(event.rider_id) : undefined;
        for (const listener of direct ?? []) listener.refresh();
        for (const listener of rider ?? []) {
          if (!direct?.has(listener)) listener.refresh();
        }
      });
      subscribed = true;
    },
    watch(orderId: string, listener: Listener) {
      if (!subscribed || !subscriber.isReady)
        throw new ApiError(
          503,
          "TRACKING_UNAVAILABLE",
          "Live tracking is temporarily unavailable.",
        );
      let riderId: string | null = null;
      add(byOrder, orderId, listener);
      return {
        setRider(next: string | null) {
          if (next === riderId) return false;
          if (riderId) remove(byRider, riderId, listener);
          riderId = next;
          if (riderId) add(byRider, riderId, listener);
          return true;
        },
        close() {
          remove(byOrder, orderId, listener);
          if (riderId) remove(byRider, riderId, listener);
        },
      };
    },
    close() {
      disconnectAll();
      if (subscriber.isOpen) subscriber.destroy();
    },
  };
}

export type TrackingFeed = ReturnType<typeof createTrackingFeed>;
