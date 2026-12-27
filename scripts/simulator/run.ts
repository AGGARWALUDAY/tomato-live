import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { type Actor, type Point, RequestError, simulatorApi } from "./api.js";
import { auditDispatch } from "./audit.js";

type SimOrder = {
  id: string;
  index: number;
  pickup: Point;
  destination: Point;
  createdAt: number;
  readyAt?: number;
  acceptedAt?: number;
  deliveredAt?: number;
};
type Trip = {
  order: SimOrder;
  from: Point;
  startedAt: number;
  pickupMs: number;
  deliveryMs: number;
  pickedUpAt?: number;
};
type SimRider = {
  actor: Actor;
  index: number;
  home: Point;
  trips: Map<string, Trip>;
  pings: number;
  polls: number;
  movedInWindow: boolean;
  lastPoint?: Point;
};

const waveMs = 4_000;
const pollMs = 650;
const pingMs = 5_000;
const drainMs = 20_000;
const capacity = 2;

function options() {
  const { values } = parseArgs({
    options: {
      "api-url": { type: "string", default: "http://127.0.0.1:3000" },
      orders: { type: "string", default: "200" },
      riders: { type: "string", default: "100" },
      "duration-seconds": { type: "string", default: "120" },
      "compose-project": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "npm run simulate -- [--api-url URL] [--orders 200] [--riders 100] [--duration-seconds 120] [--compose-project NAME]",
    );
    return;
  }
  return {
    apiUrl: new URL(z.url({ protocol: /^https?$/ }).parse(values["api-url"])),
    orders: z.coerce.number().int().min(1).max(5_000).parse(values.orders),
    riders: z.coerce.number().int().min(1).max(500).parse(values.riders),
    durationMs:
      1_000 *
      z.coerce
        .number()
        .int()
        .min(8)
        .max(1_800)
        .parse(values["duration-seconds"]),
    project: values["compose-project"],
  };
}

function interpolate(from: Point, to: Point, fraction: number): Point {
  const t = Math.max(0, Math.min(fraction, 1));
  return {
    lat: from.lat + (to.lat - from.lat) * t,
    lng: from.lng + (to.lng - from.lng) * t,
  };
}

function position(rider: SimRider, time: number): Point {
  const trip = rider.trips.values().next().value;
  if (!trip) {
    const angle = time / 8_000 + rider.index;
    return {
      lat: rider.home.lat + Math.sin(angle) * 0.003,
      lng: rider.home.lng + Math.cos(angle) * 0.003,
    };
  }
  if (trip.pickedUpAt === undefined)
    return interpolate(
      trip.from,
      trip.order.pickup,
      (time - trip.startedAt) / trip.pickupMs,
    );
  return interpolate(
    trip.order.pickup,
    trip.order.destination,
    (time - trip.pickedUpAt) / trip.deliveryMs,
  );
}

async function run(config: NonNullable<ReturnType<typeof options>>) {
  const api = simulatorApi(
    config.apiUrl,
    process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
  );
  await api.ready();

  const clusterCount = Math.min(10, config.riders);
  const clusters = await Promise.all(
    Array.from({ length: clusterCount }, async (_, index) => {
      const center = {
        lat: 19.07 + Math.floor(index / 5) * 0.018,
        lng: 72.86 + (index % 5) * 0.016,
      };
      const count =
        Math.floor(((index + 1) * config.riders) / clusterCount) -
        Math.floor((index * config.riders) / clusterCount);
      const seeded = await api.seed(center, count, capacity);
      if (
        seeded.riders.length !== count ||
        seeded.riders.some((rider) => rider.capacity !== capacity) ||
        !seeded.restaurants[0] ||
        !seeded.customers.length
      )
        throw new Error("Evaluator hook returned an unexpected actor fixture.");
      return { center, ...seeded };
    }),
  );
  const riders = clusters
    .flatMap(({ riders, center }) =>
      riders.map((actor) => ({ actor, home: center })),
    )
    .map<SimRider>((rider, index) => ({
      ...rider,
      index,
      trips: new Map(),
      pings: 0,
      polls: 0,
      movedInWindow: false,
    }));

  const orders = new Map<string, SimOrder>();
  const journeys = new Set<Promise<void>>();
  const triedOffers = new Set<string>();
  const abort = new AbortController();
  const sampleErrors: string[] = [];
  let errors = 0;
  let duplicateAttempts = 0;
  let duplicateConflicts = 0;
  let unexpectedOfferConflicts = 0;
  let duplicateSuccesses = 0;
  const started = performance.now();
  const deadline = started + config.durationMs;

  function recordError(operation: string, err: unknown) {
    errors++;
    if (sampleErrors.length < 12)
      sampleErrors.push(
        `${operation}: ${err instanceof Error ? err.message : String(err)}`,
      );
  }

  async function pause(ms: number) {
    try {
      await sleep(Math.max(0, ms), undefined, { signal: abort.signal });
    } catch (err) {
      if (!abort.signal.aborted) throw err;
    }
  }

  async function submit(index: number) {
    const cluster = clusters[index % clusters.length];
    const customer =
      cluster.customers[
        Math.floor(index / clusterCount) % cluster.customers.length
      ];
    const angle = index * 2.39996;
    const destination = {
      lat: cluster.center.lat + Math.sin(angle) * 0.016,
      lng: cluster.center.lng + Math.cos(angle) * 0.016,
    };
    try {
      const created = await api.create(
        customer,
        cluster.restaurants[0],
        destination,
      );
      const order: SimOrder = {
        id: created.id,
        index,
        pickup: cluster.center,
        destination,
        createdAt: performance.now(),
      };
      orders.set(order.id, order);
      await api.pay(created);
      await api.transition(cluster.restaurants[0], order.id, "ACCEPTED");
      await api.transition(cluster.restaurants[0], order.id, "READY");
      order.readyAt = performance.now();
    } catch (err) {
      recordError(`order ${index + 1}`, err);
    }
  }

  async function ride(rider: SimRider, trip: Trip) {
    const { order } = trip;
    try {
      await pause(trip.pickupMs);
      if (abort.signal.aborted) return;
      await api.transition(rider.actor, order.id, "PICKED_UP");
      trip.pickedUpAt = performance.now();
      await pause(trip.deliveryMs);
      if (abort.signal.aborted) return;
      await api.transition(rider.actor, order.id, "DELIVERED");
      order.deliveredAt = performance.now();
    } catch (err) {
      recordError("ride completion", err);
    } finally {
      rider.trips.delete(order.id);
    }
  }

  async function accept(rider: SimRider, offerId: string, order: SimOrder) {
    if (triedOffers.has(offerId)) return;
    triedOffers.add(offerId);
    const duplicate = order.index % 10 === 0;
    if (duplicate) duplicateAttempts++;
    const attempts = Array.from({ length: duplicate ? 2 : 1 }, async () => {
      try {
        await api.accept(rider.actor, offerId);
        return performance.now();
      } catch (err) {
        if (err instanceof RequestError && err.status === 409) return null;
        recordError("offer acceptance", err);
        return undefined;
      }
    });
    const results = await Promise.all(attempts);
    const successes = results.filter(
      (result): result is number => typeof result === "number",
    );
    const conflicts = results.filter((result) => result === null).length;
    if (duplicate && successes.length === 1) duplicateConflicts += conflicts;
    else unexpectedOfferConflicts += conflicts;
    if (!successes.length) return;
    duplicateSuccesses +=
      successes.length - (order.acceptedAt === undefined ? 1 : 0);
    order.acceptedAt ??= Math.min(...successes);
    const now = performance.now();
    const trip = {
      order,
      from: position(rider, now),
      startedAt: now,
      pickupMs: 1_100 + (order.index % 3) * 250,
      deliveryMs: 6_000 + (order.index % 5) * 850,
    };
    rider.trips.set(order.id, trip);
    const journey = ride(rider, trip);
    journeys.add(journey);
    void journey.then(() => journeys.delete(journey));
  }

  async function riderLoop(rider: SimRider) {
    const offset = (rider.index / riders.length) * pollMs;
    await pause(offset);
    let nextPing = started + offset;
    while (!abort.signal.aborted) {
      const tick = performance.now();
      if (tick >= nextPing) {
        nextPing += pingMs;
        try {
          const fix = position(rider, tick);
          await api.ping(rider.actor, fix);
          const previous = rider.lastPoint;
          if (
            performance.now() <= deadline &&
            previous &&
            (fix.lat !== previous.lat || fix.lng !== previous.lng)
          )
            rider.movedInWindow = true;
          rider.lastPoint = fix;
          rider.pings++;
        } catch (err) {
          recordError("rider ping", err);
        }
      }
      try {
        const offers = await api.offers(rider.actor);
        rider.polls++;
        await Promise.all(
          offers.map(async ({ offer_id, order_id }) => {
            const order = orders.get(order_id);
            if (order) await accept(rider, offer_id, order);
          }),
        );
      } catch (err) {
        recordError("rider offer poll", err);
      }
      await pause(pollMs - (performance.now() - tick));
    }
  }

  const waves = Math.ceil(config.durationMs / waveMs);
  const progress = setInterval(() => {
    console.error(
      `Simulator: ${Math.round((performance.now() - started) / 1_000)}s elapsed, ${orders.size} orders created, ${[...orders.values()].filter((order) => order.acceptedAt !== undefined).length} assigned`,
    );
  }, 20_000);
  const loops = riders.map(riderLoop);
  const submissions = Array.from({ length: waves }, async (_, wave) => {
    await pause(started + wave * waveMs - performance.now());
    const begin = Math.floor((wave * config.orders) / waves);
    const end = Math.floor(((wave + 1) * config.orders) / waves);
    await Promise.all(
      Array.from({ length: end - begin }, (_, index) => submit(begin + index)),
    );
  });
  try {
    await Promise.all([pause(deadline - performance.now()), ...submissions]);
    while (
      performance.now() < deadline + drainMs &&
      [...orders.values()].some(
        (order) =>
          order.readyAt !== undefined && order.deliveredAt === undefined,
      )
    ) {
      await pause(250);
    }
  } finally {
    clearInterval(progress);
    abort.abort();
    await Promise.all(loops);
    await Promise.all(journeys);
  }
  const durationSeconds = Math.round(performance.now() - started) / 1_000;

  const audit = await auditDispatch(
    config.project,
    [...orders.keys()],
    riders.map(({ actor }) => actor.id),
  );
  const all = [...orders.values()];
  const createdInWindow = all.filter(
    ({ createdAt }) => createdAt <= deadline,
  ).length;
  const readyInWindow = all.filter(
    ({ readyAt }) => readyAt !== undefined && readyAt <= deadline,
  ).length;
  const assignedInWindow = all.filter(
    ({ acceptedAt }) => acceptedAt !== undefined && acceptedAt <= deadline,
  ).length;
  const deliveredInWindow = all.filter(
    ({ deliveredAt }) => deliveredAt !== undefined && deliveredAt <= deadline,
  ).length;
  const movingRiders = riders.filter(
    ({ movedInWindow }) => movedInWindow,
  ).length;
  const passed =
    errors === 0 &&
    createdInWindow === config.orders &&
    readyInWindow === config.orders &&
    assignedInWindow === config.orders &&
    audit.orders === config.orders &&
    audit.assigned === config.orders &&
    audit.delivered === config.orders &&
    audit.doubleAssignedOrders === 0 &&
    audit.capacityViolations === 0 &&
    duplicateSuccesses === 0 &&
    unexpectedOfferConflicts === 0 &&
    duplicateAttempts === duplicateConflicts &&
    audit.outsideSimulatedRiderAssignments === 0 &&
    movingRiders === config.riders;

  console.log(
    JSON.stringify(
      {
        passed,
        requestedOrders: config.orders,
        riders: config.riders,
        restaurants: clusters.length,
        capacityPerRider: capacity,
        windowSeconds: config.durationMs / 1_000,
        durationSeconds,
        createdInWindow,
        readyInWindow,
        assignedInWindow,
        deliveredInWindow,
        movingRiders,
        riderPings: riders.reduce((sum, rider) => sum + rider.pings, 0),
        offerPolls: riders.reduce((sum, rider) => sum + rider.polls, 0),
        duplicateAttempts,
        duplicateConflicts,
        unexpectedOfferConflicts,
        duplicateSuccesses,
        errors,
        sampleErrors,
        audit,
      },
      null,
      2,
    ),
  );
  if (!passed) process.exitCode = 1;
}

try {
  const config = options();
  if (config) await run(config);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
