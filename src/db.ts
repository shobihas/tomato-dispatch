import { readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Config } from './config.ts';

export type Row = Record<string, any>;
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}
/** A transaction. `after` callbacks run only once it has committed, e.g. to publish events. */
export interface Tx extends Queryable {
  after(fn: () => unknown): void;
}

const RETRYABLE = new Set(['40P01', '40001']); // deadlock, serialization failure

export class Db implements Queryable {
  pool: pg.Pool;
  constructor(cfg: Config) {
    this.pool = new pg.Pool({
      connectionString: cfg.databaseUrl,
      max: cfg.dbPoolSize,
      ssl: cfg.databaseSsl ? { rejectUnauthorized: false } : undefined,
    });
    this.pool.on('error', () => {}); // idle client dropped; the pool replaces it
  }

  query(sql: string, params?: unknown[]) {
    return this.pool.query(sql, params as any[]);
  }

  async tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.pool.connect();
      const callbacks: (() => unknown)[] = [];
      let result: T;
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        result = await fn({
          query: (sql, params) => client.query(sql, params as any[]),
          after: (cb) => callbacks.push(cb),
        });
        await client.query('COMMIT');
      } catch (err: any) {
        await client.query('ROLLBACK').catch((e) => { broken = e; });
        if (RETRYABLE.has(err.code) && attempt < 5) continue;
        throw err;
      } finally {
        client.release(broken);
      }
      for (const cb of callbacks) await cb();
      return result;
    }
  }

  async migrate() {
    const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
    await this.tx(async (t) => {
      await t.query('SELECT pg_advisory_xact_lock(727001)');
      await t.query(sql);
    });
  }

  close() {
    return this.pool.end();
  }
}
