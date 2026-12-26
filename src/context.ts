import { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import { Db } from './db.ts';
import { LocationStore } from './locations.ts';
import { EventBus } from './events.ts';

export interface Ctx {
  cfg: Config;
  db: Db;
  redis: Redis;
  locations: LocationStore;
  events: EventBus;
  log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
}

export async function createContext(cfg: Config, log: Ctx['log']): Promise<Ctx> {
  const db = new Db(cfg);
  await db.migrate();
  const redis = new Redis(cfg.redisUrl, { enableAutoPipelining: true, maxRetriesPerRequest: 3 });
  // Subscriptions need their own connection.
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  for (const r of [redis, sub]) r.on('error', (err) => log.warn({ err: err.message }, 'redis error'));
  return { cfg, db, redis, log, locations: new LocationStore(redis, cfg.riderOfflineSec), events: new EventBus(redis, sub) };
}

export async function closeContext(ctx: Ctx) {
  ctx.events.close();
  ctx.redis.disconnect();
  await ctx.db.close();
}
