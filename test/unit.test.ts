import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyDelay } from '../src/delays.ts';
import { isSurge, rankCandidates } from '../src/dispatch.ts';
import { distanceM, planRoute } from '../src/geo.ts';
import { sign, verifySignature } from '../src/payments.ts';
import { isGrounded, ruleAnswer, type StatusFacts } from '../src/support.ts';

const P = (lat: number, lng = 77.6) => ({ lat, lng });

test('distance is right to within 1%', () => {
  assert.ok(Math.abs(distanceM(P(12), P(13)) - 111_195) < 1100);
});

test('a batched route collects before dropping, and the second drop is later', () => {
  const stops = planRoute(P(12.97), [
    { id: 'far', pickedUp: false, pickup: P(12.975), drop: P(13.0) },
    { id: 'near', pickedUp: false, pickup: P(12.975), drop: P(12.99) },
  ]);
  assert.deepEqual(stops.map((s) => s.kind), ['pickup', 'pickup', 'dropoff', 'dropoff']);
  assert.deepEqual(stops.slice(2).map((s) => s.order_id), ['near', 'far']);
  assert.ok(stops[3].arrives_in_seconds > stops[2].arrives_in_seconds);
});

test('batching wins only within a bounded detour, which grows in a surge', () => {
  const near = { id: 'near', distance: 100, batched: false };
  const slightlyFar = { id: 'b', distance: 500, batched: true };
  const far = { id: 'c', distance: 1200, batched: true };
  assert.equal(rankCandidates([near, slightlyFar], false)[0].id, 'b');
  assert.equal(rankCandidates([near, far], false)[0].id, 'near');
  assert.equal(rankCandidates([near, far], true)[0].id, 'c');
  assert.equal(isSurge(1, 0), false);
  assert.equal(isSurge(9, 3), true);
  assert.equal(isSurge(9, 30), false);
});

test('signatures: tampering, wrong secret, staleness and malformed headers are all rejected', () => {
  const body = Buffer.from('{"id":"e"}');
  const good = `t=1000,v1=${sign('s', 1000, body)}`;
  verifySignature('s', good, body, 300, 1100);
  assert.throws(() => verifySignature('s', good, Buffer.from('{"id":"f"}'), 300, 1100));
  assert.throws(() => verifySignature('other', good, body, 300, 1100));
  assert.throws(() => verifySignature('s', good, body, 300, 1301), /too old/);
  assert.throws(() => verifySignature('s', good.replace('t=1000', 't=1200'), body, 300, 1200), /match/);
  for (const h of [undefined, '', 'v1=ab', 't=1000,v1=zz', 't=,v1=']) assert.throws(() => verifySignature('s', h, body, 300, 1000));
});

const T0 = Date.parse('2026-01-01T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);
const order = (o: object) => ({ status: 'READY', prep_seconds: 900, created_at: at(0), paid_at: at(0.5), accepted_at: at(1), ready_at: null,
  assigned_at: null, picked_up_at: null, delivered_at: null, rider_id: null, promised_at: at(40),
  pickup_lat: 12.97, pickup_lng: 77.6, drop_lat: 12.98, drop_lng: 77.6, ...o });
const live = (etaMin: number | null, online = true) => ({ eta_seconds: null, eta_at: etaMin === null ? null : at(etaMin).toISOString(),
  rider_location: { lat: 0, lng: 0, at: '', online } });
const reason = (o: object, etaMin: number | null, nowMin: number, offersMade = 0, online = true) =>
  classifyDelay({ order: order(o), offersMade, live: live(etaMin, online), now: at(nowMin).getTime() }).reason;

test('delays are blamed on the phase that overran most', () => {
  assert.equal(reason({}, 30, 10), 'ON_TIME');
  assert.equal(reason({ status: 'ACCEPTED' }, 60, 45), 'KITCHEN_DELAY');
  assert.equal(reason({ ready_at: at(16) }, 60, 45, 0), 'NO_RIDER_AVAILABLE');
  assert.equal(reason({ ready_at: at(16) }, 60, 45, 3), 'RIDERS_NOT_ACCEPTING');
  assert.equal(reason({ ready_at: at(16), assigned_at: at(17), rider_id: 'r' }, 60, 45), 'RIDER_SLOW_TO_PICKUP');
  assert.equal(reason({ ready_at: at(16), assigned_at: at(17), rider_id: 'r' }, 60, 45, 1, false), 'RIDER_OFFLINE');
  assert.equal(reason({ status: 'PLACED', paid_at: null, accepted_at: null }, 80, 45), 'PAYMENT_PENDING');
  assert.equal(reason({ status: 'CANCELLED' }, null, 90), 'NOT_APPLICABLE');
});

test('model text claiming anything beyond the facts is rejected', () => {
  const s: StatusFacts = { order_id: 'x', status: 'ACCEPTED', status_text: 'accepted and being prepared by the restaurant', payment_status: 'PAID',
    rider_assigned: false, rider_online: null, eta_minutes: 25 };
  const d = { order_id: 'x', late: true, late_by_minutes: 7, reason: 'KITCHEN_DELAY' as const, reason_text: 'the kitchen is slow' };
  assert.ok(isGrounded('The restaurant is preparing it, about 25 min to go.', s, null));
  assert.ok(isGrounded('It is about 7 min late because the kitchen is busy.', s, d));
  assert.ok(!isGrounded('Your order was delivered.', s, null));
  assert.ok(!isGrounded('It is on its way!', s, null));
  assert.ok(!isGrounded('Your order was cancelled.', s, null));
  assert.ok(!isGrounded('It will arrive in 10 minutes.', s, null));
  assert.ok(!isGrounded('It is late because of rain.', s, null));
  assert.match(ruleAnswer('why is it late?', s, d), /7 min late because the kitchen is slow/);
});
