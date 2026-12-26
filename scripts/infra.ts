// Real Postgres and Redis for development and tests, without Docker.
// Skipped when DATABASE_URL and REDIS_URL are set, as in CI.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as { port: number };
    s.close(() => resolve(port));
  });
});

export async function startInfra(): Promise<{ databaseUrl: string; redisUrl: string; stop: () => Promise<void> }> {
  if (process.env.DATABASE_URL && process.env.REDIS_URL) {
    // Give each test file a clean database on the shared server.
    const name = `tomato_${process.pid}_${Date.now()}`;
    const admin = new pg.Client(process.env.DATABASE_URL);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${name}`;
    return { databaseUrl: url.href, redisUrl: process.env.REDIS_URL, stop: async () => {} };
  }
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const { RedisMemoryServer } = await import('redis-memory-server');
  const dir = join(tmpdir(), `tomato-pg-${process.pid}`);
  const port = await freePort();
  const db = new EmbeddedPostgres({ databaseDir: dir, port, user: 'postgres', password: 'postgres', persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} });
  const redis = new RedisMemoryServer();
  const stop = async () => {
    await Promise.allSettled([db.stop(), redis.stop()]);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  let redisPort: number;
  try {
    await db.initialise();
    await db.start();
    await db.createDatabase('tomato');
    redisPort = await redis.getPort();
  } catch (err) {
    await stop(); // otherwise the child processes keep this one alive
    throw err;
  }
  return {
    databaseUrl: `postgres://postgres:postgres@127.0.0.1:${port}/tomato`,
    redisUrl: `redis://127.0.0.1:${redisPort}`,
    stop,
  };
}
