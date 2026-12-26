import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from './context.ts';
import { AppError } from './errors.ts';

/** Fixed-window limit in Redis, shared by all instances. Keyed by user once authenticated, otherwise by IP. */
export function rateLimit(ctx: Ctx, bucket: string, max: number, windowSec: number) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!ctx.cfg.rateLimits) return;
    const now = Date.now();
    const window = Math.floor(now / (windowSec * 1000));
    const key = `rl:${bucket}:${req.actor?.id ?? req.ip}:${window}`;
    let count: number;
    try {
      const res = await ctx.redis.multi().incr(key).expire(key, windowSec + 1).exec();
      count = Number(res![0][1]);
    } catch {
      return; // an unavailable limiter must not take ordering down
    }
    const reset = Math.ceil(((window + 1) * windowSec * 1000 - now) / 1000);
    reply.headers({ 'X-RateLimit-Limit': max, 'X-RateLimit-Remaining': Math.max(0, max - count), 'X-RateLimit-Reset': reset });
    if (count > max) {
      reply.header('Retry-After', reset);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests; try again in ${reset}s`);
    }
  };
}
