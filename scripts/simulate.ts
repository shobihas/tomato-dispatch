// Moving riders and a stream of orders against a running server, checking the dispatch guarantees from outside.
//   node scripts/simulate.ts --url https://your-app --orders 300 --riders 100 --seconds 120
// Without --url it starts a throwaway system itself. The server needs EVAL_HOOKS=true and the same WEBHOOK_SECRET.
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: {
  url: { type: 'string' }, orders: { type: 'string', default: '200' }, riders: { type: 'string', default: '100' },
  seconds: { type: 'string', default: '60' }, capacity: { type: 'string', default: '2' },
} });
const N = Number(v.orders), RIDERS = Number(v.riders), SPREAD_MS = Number(v.seconds) * 1000, CAPACITY = Number(v.capacity);
const secret = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 12.9716 + (Math.random() - 0.5) * 2, lng: 77.5946 + (Math.random() - 0.5) * 2 }; // away from earlier runs
const TICK_MS = 1000;
const STEP_DEG = 0.0018; // about 200 m a second, so that a whole trip fits in the run

let stop = async () => {};
let base = v.url?.replace(/\/$/, '');
if (!base) {
  const { startInfra } = await import('./infra.ts');
  const infra = await startInfra();
  Object.assign(process.env, { DATABASE_URL: infra.databaseUrl, REDIS_URL: infra.redisUrl, EVAL_HOOKS: 'true', LOG_LEVEL: 'warn' });
  const { buildApp } = await import('../src/app.ts');
  const { loadConfig } = await import('../src/config.ts');
  const { app } = await buildApp(loadConfig());
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  stop = async () => { await app.close(); await infra.stop(); };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const latencies: number[] = [];
const failures = new Map<string, number>();
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const t0 = performance.now();
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(base + path, { method, body: raw, headers: {
    ...(token && { authorization: `Bearer ${token}` }), ...(raw && { 'content-type': 'application/json' }), ...headers } });
  const json: any = await res.json();
  latencies.push(performance.now() - t0);
  if (!res.ok) {
    const key = `${res.status} ${json.error?.code}`;
    failures.set(key, (failures.get(key) ?? 0) + 1);
  }
  return { ok: res.ok, status: res.status, body: json };
}

type P = { lat: number; lng: number };
const violations: string[] = [];
const winners = new Map<string, string>(); // order -> rider
const placed: { id: string; token: string }[] = [];
let delivered = 0, ignored = 0, running = true;

const actors = (await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: CAPACITY })).body;

async function rider(r: { id: string; token: string }) {
  const at: P = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
  const jobs: { id: string; pickup: P; drop: P; picked: boolean }[] = [];
  const willIgnore = new Set<string>(), seen = new Set<string>();
  await sleep(Math.random() * TICK_MS);
  for (let tick = 0; running; tick++) {
    const started = Date.now();
    try {
      const job = jobs[0];
      const goal = job ? (job.picked ? job.drop : job.pickup) : null;
      if (goal) {
        const d = Math.hypot(goal.lat - at.lat, goal.lng - at.lng), k = d <= STEP_DEG ? 1 : STEP_DEG / d;
        at.lat += (goal.lat - at.lat) * k;
        at.lng += (goal.lng - at.lng) * k;
        if (k === 1 && !job.picked) job.picked = (await api('POST', `/api/orders/${job.id}/status`, r.token, { status: 'PICKED_UP' })).ok;
        else if (k === 1) {
          jobs.shift(); // before the call, so a new offer cannot look like an overload
          if ((await api('POST', `/api/orders/${job.id}/status`, r.token, { status: 'DELIVERED' })).ok) delivered++;
        }
      }
      if (tick % 5 === 0) await api('POST', `/api/riders/${r.id}/location`, r.token, at);
      const { body } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const o of body.offers ?? []) {
        if (!seen.has(o.offer_id)) {
          seen.add(o.offer_id);
          if (Math.random() < 0.03) { willIgnore.add(o.offer_id); ignored++; } // lets it time out
        }
        if (willIgnore.has(o.offer_id)) continue;
        // Double-tap: both must agree, and count once.
        const taps = await Promise.all([1, 2].map(() => api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token)));
        if (!taps.some((t) => t.ok)) continue;
        const before = winners.get(o.order_id);
        if (before && before !== r.id) violations.push(`order ${o.order_id} went to two riders`);
        winners.set(o.order_id, r.id);
        jobs.push({ id: o.order_id, pickup: o.pickup, drop: o.dropoff, picked: false });
        if (jobs.length > CAPACITY) violations.push(`rider ${r.id} holds ${jobs.length} orders`);
      }
    } catch (err) { failures.set(`network ${(err as Error).message}`, 1); }
    await sleep(Math.max(0, TICK_MS - (Date.now() - started)));
  }
}

async function order(i: number) {
  await sleep((i / N) * SPREAD_MS);
  const customer = actors.customers[i % actors.customers.length], restaurant = actors.restaurants[i % actors.restaurants.length];
  const { body: o } = await api('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Veg Biryani', quantity: 1 + (i % 3) }] }, { 'idempotency-key': randomUUID() });
  const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', undefined, event,
    { 'x-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${event}`).digest('hex')}` });
  await api('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await api('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'READY' });
  placed.push({ id: o.id, token: customer.token });
}

console.log(`${N} orders over ${v.seconds}s, ${RIDERS} riders, against ${base}`);
const t0 = Date.now();
const riders = Promise.all(actors.riders.map(rider));
const ordering = Promise.all(Array.from({ length: N }, (_, i) => order(i)));
const progress = setInterval(() => console.log(`${Math.round((Date.now() - t0) / 1000)}s  ready ${placed.length}  assigned ${winners.size}  delivered ${delivered}`), 10_000);
await ordering;
const deadline = Date.now() + 75_000; // room for two offers in a row to time out
while (winners.size < N && Date.now() < deadline) await sleep(250);
clearInterval(progress);
running = false;
await riders;

const waits: number[] = [];
let unassigned = 0;
for (let i = 0; i < placed.length; i += 20) {
  for (const { body: o } of await Promise.all(placed.slice(i, i + 20).map((p) => api('GET', `/api/orders/${p.id}`, p.token)))) {
    if (!o.rider_id) { unassigned++; continue; }
    waits.push((Date.parse(o.assigned_at) - Date.parse(o.ready_at)) / 1000);
    if (winners.has(o.id) && winners.get(o.id) !== o.rider_id) violations.push(`order ${o.id}: server and rider disagree`);
  }
}
const pct = (a: number[], p: number) => { a.sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };
console.log(`
Assigned            ${N - unassigned} of ${N} (${delivered} already delivered; ${ignored} offers deliberately ignored)
Ready to assigned   p50 ${pct(waits, 0.5)?.toFixed(1)}s, p95 ${pct(waits, 0.95)?.toFixed(1)}s, max ${pct(waits, 1)?.toFixed(1)}s (riders check for offers once a second)
API requests        ${latencies.length}, p50 ${pct(latencies, 0.5).toFixed(0)}ms, p95 ${pct(latencies, 0.95).toFixed(0)}ms, p99 ${pct(latencies, 0.99).toFixed(0)}ms
Unexpected replies  ${failures.size ? [...failures].map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}
Violations          ${violations.length ? `\n  ${violations.join('\n  ')}` : 'none: no order had two riders, no rider exceeded capacity'}`);
await stop();
process.exit(violations.length || unassigned ? 1 : 0);
