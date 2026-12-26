import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openStream, sleep, startSystem, until } from './harness.ts';

let s: Awaited<ReturnType<typeof startSystem>>;
// Short timers so that timeouts can be tested for real. Each test works in its own part of the map.
before(async () => { s = await startSystem(2, { offerTtlSec: 2, riderOfflineSec: 4, reofferCooldownSec: 1 }); });
after(() => s?.stop());

let region = 0;
const setup = async (riders: number, customers = 1, rider_capacity = 2) => {
  const near = { lat: 10 + region++, lng: 77 };
  return { near, ...(await s.actors({ riders, restaurants: 1, customers, near, rider_capacity })) };
};
const M = 1 / 111_195; // one metre in degrees of latitude
const loadOf = async (id: string) => (await s.ctx.db.query('SELECT load FROM riders WHERE id = $1', [id])).rows[0].load;

test('the nearest rider is asked first; far, silent and never-seen riders are not', async () => {
  const { near, riders: [far, close, distant, silent], restaurants: [rest], customers: [c] } = await setup(4);
  await s.ping(far, near.lat + 900 * M, near.lng);
  await s.ping(close, near.lat + 300 * M, near.lng);
  await s.ping(distant, near.lat + 20_000 * M, near.lng);
  const order = await s.ready(c, rest);
  const offer = await s.offerFor(close, order);
  for (const r of [far, distant, silent]) assert.equal((await s.offers(r)).length, 0);
  const accepted = await s.accept(close, offer.offer_id);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.order.rider_id, close.id);
  assert.equal((await s.accept(close, offer.offer_id)).status, 200, 'a retried accept is harmless');
  assert.equal(await loadOf(close.id), 1);
  assert.equal((await s.accept(far, offer.offer_id)).status, 403);
  assert.equal((await s.get(`/api/riders/${close.id}/offers`, far.token)).status, 403);
});

test('an unanswered offer moves to the next rider, and a late accept is refused', async () => {
  const { near, riders: [a, b], restaurants: [rest], customers: [c] } = await setup(2);
  await s.ping(a, near.lat + 100 * M, near.lng);
  await s.ping(b, near.lat + 200 * M, near.lng);
  const order = await s.ready(c, rest);
  const first = await s.offerFor(a, order);
  assert.equal((await s.offers(b)).length, 0);
  const second = await s.offerFor(b, order, 5000);
  assert.equal((await s.offers(a)).length, 0);
  const late = await s.accept(a, first.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  assert.equal(await loadOf(a.id), 0, 'the slot was given back');
  assert.equal((await s.accept(b, second.offer_id)).status, 200);
});

test('a late accept is refused even if the expiry job never ran', async () => {
  const { near, riders: [a], restaurants: [rest], customers: [c] } = await setup(1);
  await s.ping(a, near.lat, near.lng);
  const order = await s.ready(c, rest);
  const offer = await s.offerFor(a, order);
  await s.ctx.db.query(`DELETE FROM jobs WHERE ref_id = $1`, [offer.offer_id]);
  await s.ctx.db.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offer.offer_id]);
  assert.equal((await s.accept(a, offer.offer_id)).body.error.code, 'OFFER_EXPIRED');
  await s.offerFor(a, order, 6000); // and the order is dispatched again
});

test('declining passes the order on at once', async () => {
  const { near, riders: [a, b], restaurants: [rest], customers: [c] } = await setup(2);
  await s.ping(a, near.lat, near.lng);
  await s.ping(b, near.lat + 500 * M, near.lng);
  const order = await s.ready(c, rest);
  const offer = await s.offerFor(a, order);
  assert.equal((await s.post(`/api/riders/${a.id}/offers/${offer.offer_id}/reject`, a.token)).status, 200);
  await s.offerFor(b, order, 1000);
});

test('a rider who stops pinging goes offline; an order with no rider waits for one', async () => {
  const { near, riders: [gone, later], restaurants: [rest], customers: [c] } = await setup(2);
  await s.ping(gone, near.lat, near.lng);
  assert.equal((await s.get(`/api/riders/${gone.id}`, gone.token)).body.online, true);
  await sleep(4200);
  assert.equal((await s.get(`/api/riders/${gone.id}`, gone.token)).body.online, false);
  const order = await s.ready(c, rest);
  await sleep(600);
  assert.equal((await s.offers(gone)).length, 0);
  await s.ping(later, near.lat, near.lng);
  await s.offerFor(later, order, 6000);
});

test('race: 60 orders, 12 riders with 24 slots, everyone hammering accept', async () => {
  const { near, riders, restaurants: [rest], customers } = await setup(12, 6);
  const pingAll = () => Promise.all(riders.map((r, i) => s.ping(r, near.lat + i * 20 * M, near.lng)));
  await pingAll();
  const orders = await Promise.all(Array.from({ length: 60 }, (_, i) => s.ready(customers[i % 6], rest)));
  const ids = new Set(orders.map((o) => o.id));
  const winners = new Map<string, string[]>();
  let stop = false;
  const maxLoad = { v: 0 };
  const watch = (async () => {
    while (!stop) {
      const { rows } = await s.ctx.db.query(
        `SELECT coalesce(max(n), 0)::int AS n FROM (SELECT count(*) AS n FROM offers f JOIN orders o ON o.id = f.order_id
          WHERE f.status = 'PENDING' OR (f.status = 'ACCEPTED' AND o.status IN ('READY','PICKED_UP')) GROUP BY f.rider_id) x`);
      maxLoad.v = Math.max(maxLoad.v, rows[0].n);
    }
  })();
  const deadline = Date.now() + 5000;
  await Promise.all(riders.map(async (r) => {
    while (Date.now() < deadline) {
      const open = await s.offers(r);
      // Three parallel accepts of each offer, plus a neighbour trying to steal it.
      const thief = riders[(riders.indexOf(r) + 1) % riders.length];
      await Promise.all(open.flatMap((o) => [...[1, 2, 3].map(() => s.accept(r, o.offer_id)), s.accept(thief, o.offer_id).then((x) => assert.equal(x.status, 403))]));
      await sleep(30);
      if (Date.now() + 2500 > deadline) await s.ping(r, near.lat, near.lng);
    }
  }));
  stop = true;
  await watch;
  const { rows: accepted } = await s.ctx.db.query(`SELECT order_id, rider_id FROM offers WHERE status = 'ACCEPTED' AND order_id = ANY($1)`, [[...ids]]);
  for (const a of accepted) winners.set(a.order_id, [...(winners.get(a.order_id) ?? []), a.rider_id]);
  assert.ok([...winners.values()].every((w) => w.length === 1), 'no order has two riders');
  assert.equal(accepted.length, 24, 'every slot was used, and no more');
  assert.equal(maxLoad.v, 2, 'nobody was ever over capacity');
  const { rows: drift } = await s.ctx.db.query(
    `SELECT r.id FROM riders r WHERE r.id = ANY($1) AND r.load <> (SELECT count(*) FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = r.id AND (f.status = 'PENDING' OR (f.status = 'ACCEPTED' AND o.status IN ('READY','PICKED_UP'))))`, [riders.map((r) => r.id)]);
  assert.equal(drift.length, 0, 'the load counter matches reality');
});

test('race: cancel against accept leaves one consistent outcome', async () => {
  const { near, riders, restaurants: [rest], customers: [c] } = await setup(8);
  await Promise.all(riders.map((r) => s.ping(r, near.lat, near.lng)));
  await Promise.all(riders.map(async () => {
    const order = await s.ready(c, rest);
    const { rider, offer } = await until(async () => {
      for (const r of riders) {
        const f = (await s.offers(r)).find((x) => x.order_id === order.id);
        if (f) return { rider: r, offer: f };
      }
      return undefined;
    }, 5000, 'an offer');
    await Promise.all([s.accept(rider, offer.offer_id), s.setStatus(order, rest, 'CANCELLED')]);
    assert.equal((await s.get(`/api/orders/${order.id}`, c.token)).body.status, 'CANCELLED');
  }));
  for (const r of riders) assert.equal(await loadOf(r.id), 0);
});

test('a full rider gets no more offers until a delivery frees a slot', async () => {
  const { near, riders: [r], restaurants: [rest], customers: [c] } = await setup(1, 1, 1);
  await s.ping(r, near.lat, near.lng);
  const one = await s.ready(c, rest);
  await s.accept(r, (await s.offerFor(r, one)).offer_id);
  const two = await s.ready(c, rest);
  await sleep(1500);
  assert.equal((await s.offers(r)).length, 0);
  assert.equal((await s.setStatus(two, r, 'PICKED_UP')).status, 403, 'not their order');
  assert.equal((await s.setStatus(one, r, 'PICKED_UP')).status, 200);
  assert.equal((await s.setStatus(one, r, 'DELIVERED')).status, 200);
  await s.ping(r, near.lat, near.lng);
  await s.offerFor(r, two, 6000);
});

test('batching: a second order for the same street goes to the rider already collecting', async () => {
  const { near, riders: [carrying, idle], restaurants: [rest], customers: [c] } = await setup(2);
  const dropoff = { lat: near.lat + 0.01, lng: near.lng };
  await s.ping(carrying, near.lat + 300 * M, near.lng);
  const one = await s.ready(c, rest, { dropoff });
  await s.accept(carrying, (await s.offerFor(carrying, one)).offer_id);
  await s.ping(idle, near.lat + 100 * M, near.lng);
  const two = await s.ready(c, rest, { dropoff });
  const offer = await s.offerFor(carrying, two);
  assert.equal(offer.batched, true);
  await s.accept(carrying, offer.offer_id);
  const { route } = (await s.get(`/api/riders/${carrying.id}`, carrying.token)).body;
  assert.deepEqual(route.map((x: any) => x.kind), ['pickup', 'pickup', 'dropoff', 'dropoff']);
});

test('surge: with a backlog and few riders, riders further out are asked', async () => {
  const { near, riders: [far], restaurants: [rest], customers: [c] } = await setup(1);
  await s.ping(far, near.lat + 7000 * M, near.lng);
  await s.ready(c, rest);
  await sleep(700);
  assert.equal((await s.offers(far)).length, 0, 'outside the normal radius');
  await Promise.all(Array.from({ length: 5 }, () => s.ready(c, rest)));
  await until(async () => { await s.ping(far, near.lat + 7000 * M, near.lng); return (await s.offers(far)).length > 0; }, 6000, 'a surge offer');
});

test('a job survives a crash in the middle of handling it', async () => {
  const { near, riders: [r], restaurants: [rest], customers: [c] } = await setup(1);
  await s.ping(r, near.lat, near.lng);
  const real = s.ctx.locations.nearby.bind(s.ctx.locations);
  let crashes = 0;
  s.ctx.locations.nearby = async (...args) => {
    if (Math.abs(args[0].lat - near.lat) < 0.1 && crashes++ < 1) throw new Error('simulated crash');
    return real(...args);
  };
  try {
    const order = await s.ready(c, rest);
    await s.offerFor(r, order, 4000);
    assert.ok(crashes >= 1);
  } finally { s.ctx.locations.nearby = real; }
});

test('tracking: the customer sees status, movement and a falling ETA, live', async () => {
  const { near, riders: [r], restaurants: [rest], customers: [c, stranger] } = await setup(1, 2);
  const { body: order } = await s.place(c, rest, { dropoff: { lat: near.lat + 0.02, lng: near.lng } });
  const url = `${s.base}/api/orders/${order.id}/track`;
  assert.equal((await openStream(url, stranger.token)).status, 403);
  const stream = await openStream(url, c.token);
  assert.equal((await stream.next((e) => e.type === 'snapshot')).status, 'PLACED');
  await s.pay(order);
  await stream.next((e) => e.payment_status === 'PAID');
  await s.setStatus(order, rest, 'ACCEPTED');
  await stream.next((e) => e.status === 'ACCEPTED');
  await s.ping(r, near.lat - 0.005, near.lng);
  await s.setStatus(order, rest, 'READY');
  await s.accept(r, (await s.offerFor(r, order)).offer_id);
  const assigned = await stream.next((e) => e.rider_id === r.id);
  assert.ok(assigned.rider_location);

  const t0 = Date.now();
  await s.ping(r, near.lat, near.lng);
  const moved = await stream.next((e) => e.type === 'location' && e.rider_location.lat === near.lat);
  assert.ok(Date.now() - t0 < 1000);
  await s.setStatus(order, r, 'PICKED_UP');
  await stream.next((e) => e.status === 'PICKED_UP');
  const etas = [moved.eta_seconds];
  for (const step of [0.005, 0.01, 0.015, 0.0199]) {
    await s.ping(r, near.lat + step, near.lng);
    etas.push((await stream.next((e) => e.status === 'PICKED_UP' && e.rider_location?.lat === near.lat + step)).eta_seconds);
  }
  assert.deepEqual(etas, [...etas].sort((a, b) => b - a), 'ETA only falls as the rider approaches');
  assert.ok(etas[1] > 120 && etas[1] < 900 && etas.at(-1) < 30, `sensible: ${etas}`);
  await s.setStatus(order, r, 'DELIVERED');
  assert.equal((await stream.next((e) => e.status === 'DELIVERED')).eta_seconds, null);
  await until(async () => stream.isEnded(), 2000, 'the stream to end');
  const query = await fetch(`${url}?token=${c.token}`, { headers: { 'last-event-id': '9' } });
  assert.equal(query.status, 204, 'a reconnecting browser is told to stop');
});
