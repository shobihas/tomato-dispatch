import type { Redis } from 'ioredis';
import { riderChannel } from './events.ts';
import type { Point } from './geo.ts';

const GEO = 'riders:geo'; // geo set: rider -> position (online riders)
const SEEN = 'riders:seen'; // sorted set: rider -> last ping, ms
const posKey = (id: string) => `riders:pos:${id}`; // last known position, kept after going offline

export interface NearbyRider { id: string; distance: number }
export interface RiderPosition extends Point { at: number; online: boolean }

const SWEEP = `
local gone = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #gone > 0 then
  redis.call('ZREM', KEYS[1], unpack(gone))
  redis.call('ZREM', KEYS[2], unpack(gone))
end
return #gone`;

/**
 * Pings overwrite one small record per rider in Redis and never touch Postgres:
 * O(log riders) per write, one round trip, and memory bounded by the number of riders.
 */
export class LocationStore {
  private redis: Redis;
  private offlineMs: number;
  constructor(redis: Redis, offlineSec: number) {
    this.redis = redis;
    this.offlineMs = offlineSec * 1000;
  }

  async record(riderId: string, p: Point, now = Date.now()) {
    const results = await this.redis.multi()
      .geoadd(GEO, p.lng, p.lat, riderId)
      .zadd(SEEN, now, riderId)
      .set(posKey(riderId), JSON.stringify({ lat: p.lat, lng: p.lng, at: now }), 'EX', 86400)
      .publish(riderChannel(riderId), JSON.stringify({ type: 'location', lat: p.lat, lng: p.lng, at: now }))
      .exec();
    const failed = results?.find(([err]) => err);
    if (!results || failed) throw failed?.[0] ?? new Error('location write aborted');
  }

  /** Online riders within the radius, nearest first. Checks the last ping itself, so it never waits for a sweep. */
  async nearby(p: Point, radiusM: number, limit: number): Promise<NearbyRider[]> {
    const hits = (await this.redis.call('GEOSEARCH', GEO, 'FROMLONLAT', p.lng, p.lat,
      'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST')) as [string, string][];
    if (!hits.length) return [];
    const seen = await this.redis.zmscore(SEEN, ...hits.map((h) => h[0]));
    const cutoff = Date.now() - this.offlineMs;
    return hits.filter((_, i) => Number(seen[i] ?? 0) > cutoff).map(([id, d]) => ({ id, distance: Number(d) }));
  }

  async position(riderId: string): Promise<RiderPosition | null> {
    const raw = await this.redis.get(posKey(riderId));
    if (!raw) return null;
    const p = JSON.parse(raw) as Point & { at: number };
    return { ...p, online: p.at > Date.now() - this.offlineMs };
  }

  onlineCount() {
    return this.redis.zcount(SEEN, `(${Date.now() - this.offlineMs}`, '+inf');
  }

  /** Drops riders who have gone silent, keeping the geo index small. */
  async sweep(): Promise<number> {
    return (await this.redis.eval(SWEEP, 2, GEO, SEEN, Date.now() - this.offlineMs)) as number;
  }
}
