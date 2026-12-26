import { createHmac, randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { startInfra } from '../scripts/infra.ts';

export interface TestActor { id: string; token: string }
export type Reply = { status: number; body: any; headers: Headers };

/** Starts the real app, over HTTP, on real Postgres and Redis. `redisDb` separates files run in parallel. */
export async function startSystem(redisDb: number, overrides: Partial<Config> = {}) {
  const infra = await startInfra();
  const cfg: Config = {
    ...loadConfig(), databaseUrl: infra.databaseUrl, redisUrl: `${infra.redisUrl}/${redisDb}`,
    evalHooks: true, mockPayments: true, logLevel: 'fatal', adminEmail: 'admin@tomato.test', adminPassword: 'admin-password',
    anthropicApiKey: undefined, ...overrides,
  };
  const { app, ctx } = await buildApp(cfg);
  await ctx.redis.flushdb();
  const base = await app.listen({ port: 0, host: '127.0.0.1' });

  const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  };
  const post = (path: string, token?: string, body?: unknown, headers?: Record<string, string>) => call('POST', path, token, body, headers);
  const get = (path: string, token?: string) => call('GET', path, token);

  const actors = async (o: object) => (await post('/api/eval/actors', undefined, o)).body as
    { riders: (TestActor & { capacity: number })[]; restaurants: TestActor[]; customers: TestActor[] };
  const place = (customer: TestActor, restaurant: TestActor, extra: object = {}, key: string = randomUUID()) =>
    post('/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Cold Coffee', quantity: 2 }], ...extra }, { 'idempotency-key': key });
  const webhook = (event: any, opts: { secret?: string; t?: number; header?: string } = {}) => {
    const raw = typeof event === 'string' ? event : JSON.stringify(event);
    const t = opts.t ?? Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', opts.secret ?? cfg.webhookSecret).update(`${t}.${raw}`).digest('hex');
    return post('/api/payments/webhook', undefined, raw, { 'x-signature': opts.header ?? `t=${t},v1=${v1}` });
  };
  const pay = (order: any) => webhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const setStatus = (order: { id: string }, who: TestActor, status: string) => post(`/api/orders/${order.id}/status`, who.token, { status });
  const ready = async (customer: TestActor, restaurant: TestActor, extra: object = {}) => {
    const { body: order } = await place(customer, restaurant, extra);
    await pay(order);
    await setStatus(order, restaurant, 'ACCEPTED');
    await setStatus(order, restaurant, 'READY');
    return order;
  };
  const ping = (r: TestActor, lat: number, lng: number) => post(`/api/riders/${r.id}/location`, r.token, { lat, lng });
  const offers = async (r: TestActor) => (await get(`/api/riders/${r.id}/offers`, r.token)).body.offers as { offer_id: string; order_id: string; batched: boolean }[];
  const accept = (r: TestActor, offerId: string) => post(`/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
  const offerFor = (r: TestActor, order: { id: string }, ms = 4000) =>
    until(async () => (await offers(r)).find((o) => o.order_id === order.id), ms, 'an offer');

  return { base, cfg, ctx, app, call, post, get, actors, place, webhook, pay, setStatus, ready, ping, offers, accept, offerFor,
    stop: async () => { await app.close(); await infra.stop(); } };
}

export async function until<T>(fn: () => Promise<T | undefined | false>, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal SSE client. */
export async function openStream(url: string, token: string) {
  const abort = new AbortController();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
  const events: any[] = [];
  let ended = false;
  if (res.ok) {
    void (async () => {
      let buf = '';
      const decoder = new TextDecoder();
      try {
        for await (const chunk of res.body!) {
          buf += decoder.decode(chunk, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop()!;
          for (const p of parts) {
            const data = p.split('\n').find((l) => l.startsWith('data: '));
            if (data) events.push(JSON.parse(data.slice(6)));
          }
        }
        ended = true;
      } catch { /* aborted by the test */ }
    })();
  }
  return { status: res.status, events, isEnded: () => ended, close: () => abort.abort(),
    next: (match: (e: any) => boolean, ms = 4000) => until(async () => events.find(match), ms, 'a stream event') };
}
