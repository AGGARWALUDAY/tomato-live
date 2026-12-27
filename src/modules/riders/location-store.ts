import type { createClient } from "redis";
import { trackingChannel } from "../tracking/events.js";
import type { Coordinates } from "./contracts.js";

type Redis = ReturnType<typeof createClient>;
type Fix = Coordinates & { riderId: string };
const offlineAfterMs = 60_000;
const geoKey = "tomato:{riders}:geo";
const presenceKey = "tomato:{riders}:presence";
const latestKey = "tomato:{riders}:latest";
const sequenceKey = "tomato:{riders}:sequence";
const redisClockMs = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

const record =
  redisClockMs +
  `
local sequence
for i = 1, #ARGV, 3 do
  local rider, lng, lat = ARGV[i], ARGV[i + 1], ARGV[i + 2]
  sequence = redis.call('INCR', KEYS[4])
  redis.call('GEOADD', KEYS[1], lng, lat, rider)
  redis.call('ZADD', KEYS[2], now, rider)
  redis.call('HSET', KEYS[3], rider, cjson.encode({
    lat = tonumber(lat), lng = tonumber(lng), last_seen_ms = now, sequence = sequence
  }))
  redis.call('PUBLISH', KEYS[5], cjson.encode({kind = 'location', rider_id = rider}))
end
return {now, sequence}
`;

const search =
  redisClockMs +
  `
local matches = redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[1], ARGV[2],
  'BYRADIUS', ARGV[3], 'KM', 'ASC', 'COUNT', ARGV[4], 'WITHDIST')
local online = {}
for _, match in ipairs(matches) do
  local lastSeen = redis.call('ZSCORE', KEYS[2], match[1])
  if lastSeen and tonumber(lastSeen) > now - tonumber(ARGV[5]) then
    online[#online + 1] = match
  end
end
return {#matches, online}
`;

const removeStale =
  redisClockMs +
  `
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now - tonumber(ARGV[1]), 'LIMIT', 0, ARGV[2])
if #stale > 0 then
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
  redis.call('HDEL', KEYS[3], unpack(stale))
end
return #stale
`;

const presence =
  redisClockMs +
  `
local online = {}
for i = 2, #ARGV do
  local lastSeen = redis.call('ZSCORE', KEYS[1], ARGV[i])
  if lastSeen and tonumber(lastSeen) > now - tonumber(ARGV[1]) then
    online[#online + 1] = ARGV[i]
  end
end
return online
`;

const latest =
  redisClockMs +
  `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score then return nil end
local ttl = tonumber(score) + tonumber(ARGV[2]) - now
if ttl <= 0 then return nil end
local fix = redis.call('HGET', KEYS[2], ARGV[1])
if not fix then return nil end
return {fix, ttl}
`;

type StoredFix = Coordinates & { last_seen_ms: number; sequence: number };

export function createRiderLocations(redis: Redis) {
  function script<Reply>(source: string, keys: string[], args: string[]) {
    return redis.sendCommand<Reply>(
      ["EVAL", source, String(keys.length), ...keys, ...args],
      { timeout: 1_500 },
    );
  }

  return {
    record(fixes: readonly [Fix, ...Fix[]]) {
      const args = fixes.flatMap(({ riderId, lng, lat }) => [
        riderId,
        String(lng),
        String(lat),
      ]);
      return script<[lastSeenMs: number, sequence: number]>(
        record,
        [geoKey, presenceKey, latestKey, sequenceKey, trackingChannel],
        args,
      );
    },

    async nearest(origin: Coordinates, radiusKm: number, count: number) {
      const [matched, online] = await script<[number, [string, string][]]>(
        search,
        [geoKey, presenceKey],
        [
          String(origin.lng),
          String(origin.lat),
          String(radiusKm),
          String(count),
          String(offlineAfterMs),
        ],
      );
      return {
        matched,
        online: online.map(([id, distance]) => ({
          id,
          distanceKm: Number(distance),
        })),
      };
    },

    removeStale() {
      return script<number>(
        removeStale,
        [geoKey, presenceKey, latestKey],
        [String(offlineAfterMs), "256"],
      );
    },

    async online(ids: string[]) {
      return new Set(
        await script<string[]>(
          presence,
          [presenceKey],
          [String(offlineAfterMs), ...ids],
        ),
      );
    },

    async latest(riderId: string) {
      const reply = await script<[string, number] | null>(
        latest,
        [presenceKey, latestKey],
        [riderId, String(offlineAfterMs)],
      );
      if (!reply) return null;
      const [encoded, ttlMs] = reply;
      const { last_seen_ms, ...fix } = JSON.parse(encoded) as StoredFix;
      return {
        fix: { ...fix, last_seen_at: new Date(last_seen_ms).toISOString() },
        ttlMs,
      };
    },
  };
}

export type RiderLocations = ReturnType<typeof createRiderLocations>;
