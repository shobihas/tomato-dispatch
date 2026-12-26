import type { Ctx } from './context.ts';
import type { Tx } from './db.ts';

export type JobType = 'dispatch' | 'expire_offer';
export type Handler = (ctx: Ctx, t: Tx, refId: string) => Promise<void>;

/** Enqueue inside the caller's transaction: the job exists if and only if the state change does. */
export async function enqueue(ctx: Ctx, t: Tx, type: JobType, refId: string, delaySec = 0) {
  await t.query(`INSERT INTO jobs (type, ref_id, run_at) VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))`, [type, refId, delaySec]);
  if (delaySec === 0) t.after(() => ctx.events.wakeWorkers());
}

/**
 * Each loop claims one due job with SKIP LOCKED and handles it in that same transaction.
 * If the process dies mid-job the transaction rolls back and another worker picks the job up.
 */
export class Worker {
  private ctx: Ctx;
  private handlers: Record<JobType, Handler>;
  private running = false;
  private loops: Promise<void>[] = [];
  private wakeups = new Set<() => void>();
  private sweeper?: NodeJS.Timeout;

  constructor(ctx: Ctx, handlers: Record<JobType, Handler>) {
    this.ctx = ctx;
    this.handlers = handlers;
  }

  async start() {
    this.running = true;
    await this.ctx.events.onWake(() => this.wake());
    for (let i = 0; i < this.ctx.cfg.workerConcurrency; i++) this.loops.push(this.loop());
    this.sweeper = setInterval(() => {
      this.ctx.locations.sweep().catch((err) => this.ctx.log.warn({ err }, 'sweep failed'));
    }, 5000);
  }

  async stop() {
    this.running = false;
    clearInterval(this.sweeper);
    this.wake();
    await Promise.all(this.loops);
  }

  private wake() {
    for (const fn of this.wakeups) fn();
  }
  private idle(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.wakeups.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.wakeups.add(done);
    });
  }

  private async loop() {
    while (this.running) {
      try {
        if (!(await this.runOne())) await this.idle(500);
      } catch (err) {
        this.ctx.log.error({ err }, 'worker loop error');
        await this.idle(1000);
      }
    }
  }

  async runOne(): Promise<boolean> {
    let job: { id: string; type: JobType; ref_id: string } | undefined;
    try {
      await this.ctx.db.tx(async (t) => {
        job = undefined;
        const { rows } = await t.query(`
          DELETE FROM jobs WHERE id = (
            SELECT id FROM jobs WHERE run_at <= clock_timestamp()
            ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
          ) RETURNING id, type, ref_id`);
        if (!rows[0]) return;
        job = rows[0] as any;
        await this.handlers[job!.type](this.ctx, t, job!.ref_id);
      });
    } catch (err) {
      if (!job) throw err;
      // The delete rolled back with everything else. Push the job out so it cannot spin.
      this.ctx.log.error({ err, job }, 'job failed, will retry');
      await this.ctx.db.query(
        `UPDATE jobs SET attempts = attempts + 1, run_at = clock_timestamp() + make_interval(secs => least(30, power(2, least(attempts, 5))))
         WHERE id = $1`, [job.id]);
    }
    return job !== undefined;
  }
}
