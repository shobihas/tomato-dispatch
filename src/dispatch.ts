import type { Ctx } from './context.ts';
import type { Queryable, Row, Tx } from './db.ts';
import { conflict, forbidden, notFound } from './errors.ts';
import { orderChannel, riderChannel } from './events.ts';
import { distanceM, type Point } from './geo.ts';
import { enqueue } from './queue.ts';

/*
 * Locking rule for this whole file: every change to an order's offers happens while holding that
 * order's row lock, and rider rows are locked after it. riders.load counts carried orders plus
 * pending offers, so a slot is taken when the offer is made, not when it is accepted.
 */

const SURGE_MIN_WAITING = 5; // a lone order with no riders nearby is not a surge
const SURGE_RATIO = 1.5; // waiting orders per free rider slot
const BATCH_PICKUP_M = 300;
const BATCH_DROP_M = 2000;
const BATCH_BONUS_M = 500; // how much further a batching rider may be and still win
const BATCH_BONUS_SURGE_M = 1500;

export async function takeSlot(t: Queryable, riderId: string): Promise<boolean> {
  // One atomic statement: parallel dispatchers queue on the row and re-check the load.
  const { rowCount } = await t.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
  return rowCount === 1;
}
export async function releaseSlot(t: Queryable, riderId: string) {
  await t.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

export interface Candidate { id: string; distance: number; batched: boolean }

/** Nearest first, with a bounded head start for a rider already collecting next door for a nearby address. */
export function rankCandidates(list: Candidate[], surge: boolean): Candidate[] {
  const bonus = surge ? BATCH_BONUS_SURGE_M : BATCH_BONUS_M;
  const score = (c: Candidate) => c.distance - (c.batched ? bonus : 0);
  return [...list].sort((a, b) => score(a) - score(b));
}

export const isSurge = (waiting: number, freeSlots: number) =>
  waiting >= SURGE_MIN_WAITING && waiting / Math.max(1, freeSlots) >= SURGE_RATIO;

async function freeRidersNear(ctx: Ctx, t: Queryable, at: Point, radiusM: number) {
  // Usually the closest 200 include someone free; in a crowded area look further before giving up.
  for (const limit of [200, 5000]) {
    const near = await ctx.locations.nearby(at, radiusM, limit);
    if (!near.length) return [];
    const { rows } = await t.query(
      'SELECT id, capacity - load AS free FROM riders WHERE id = ANY($1) AND load < capacity', [near.map((r) => r.id)]);
    if (rows.length || near.length < limit) {
      const free = new Map(rows.map((r) => [r.id, r.free as number]));
      return near.filter((r) => free.has(r.id)).map((r) => ({ ...r, free: free.get(r.id)! }));
    }
  }
  return [];
}

/** Orders near a point that nobody is considering. Local, so a backlog across town is not a surge here. */
async function backlogNear(q: Queryable, p: Point, radiusM: number): Promise<number> {
  const dLat = radiusM / 111_195;
  const dLng = dLat / Math.max(0.05, Math.cos((p.lat * Math.PI) / 180));
  const { rows } = await q.query(
    `SELECT count(*)::int AS n FROM orders o WHERE status = 'READY' AND rider_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')`,
    [p.lat - dLat, p.lat + dLat, p.lng - dLng, p.lng + dLng]);
  return rows[0].n;
}

export const countWaiting = async (q: Queryable) =>
  (await q.query(`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`)).rows[0].n as number;

/** Queue job: find one rider for a READY order and make the offer. */
export async function dispatchOrder(ctx: Ctx, t: Tx, orderId: string) {
  const { rows: [order] } = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!order || order.status !== 'READY' || order.rider_id) return;
  const { rows: history } = await t.query(
    `SELECT rider_id, bool_or(status = 'PENDING') AS pending,
            max(ended_at) > clock_timestamp() - make_interval(secs => $2) AS cooling
     FROM offers WHERE order_id = $1 GROUP BY rider_id`, [orderId, ctx.cfg.reofferCooldownSec]);
  if (history.some((h) => h.pending)) return; // already on offer

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  let riders = await freeRidersNear(ctx, t, pickup, ctx.cfg.dispatchRadiusM);
  const surge = isSurge(await backlogNear(t, pickup, ctx.cfg.dispatchRadiusM), riders.reduce((n, r) => n + r.free, 0));
  if (surge) riders = await freeRidersNear(ctx, t, pickup, ctx.cfg.surgeRadiusM);

  // Riders who have not seen this order come first; the others only once nobody new is left.
  const asked = new Map(history.map((h) => [h.rider_id, h.cooling as boolean]));
  const fresh = riders.filter((r) => !asked.has(r.id));
  const pool = fresh.length ? fresh : riders.filter((r) => asked.get(r.id) === false);

  const batching = await ridersBatchableWith(t, pool.map((r) => r.id), pickup, drop);
  const ranked = rankCandidates(pool.map((r) => ({ id: r.id, distance: r.distance, batched: batching.has(r.id) })), surge);

  for (const c of ranked) {
    if (!(await takeSlot(t, c.id))) continue; // filled up by a parallel dispatch
    const { rows: [offer] } = await t.query(
      `INSERT INTO offers (order_id, rider_id, distance_m, batched, surge, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp(), clock_timestamp() + make_interval(secs => $6)) RETURNING id`,
      [orderId, c.id, Math.round(c.distance), c.batched, surge, ctx.cfg.offerTtlSec]);
    await enqueue(ctx, t, 'expire_offer', offer.id, ctx.cfg.offerTtlSec);
    return;
  }
  // Nobody free: try again shortly, for as long as the order is waiting.
  await t.query('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id = $1', [orderId]);
  await enqueue(ctx, t, 'dispatch', orderId, Math.min(4, 1 + order.dispatch_attempts * 0.5));
}

async function ridersBatchableWith(t: Queryable, riderIds: string[], pickup: Point, drop: Point): Promise<Set<string>> {
  if (!riderIds.length) return new Set();
  const { rows } = await t.query(
    `SELECT rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders
     WHERE rider_id = ANY($1) AND status = 'READY'`, [riderIds]);
  return new Set(rows
    .filter((o) => distanceM(pickup, { lat: o.pickup_lat, lng: o.pickup_lng }) <= BATCH_PICKUP_M
      && distanceM(drop, { lat: o.drop_lat, lng: o.drop_lng }) <= BATCH_DROP_M)
    .map((o) => o.rider_id));
}

/** Locks the order, then returns its offer. The offer cannot change until the transaction ends. */
async function lockOffer(t: Queryable, offerId: string): Promise<{ order: Row; offer: Row } | null> {
  const { rows: [ref] } = await t.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!ref) return null;
  const { rows: [order] } = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [ref.order_id]);
  const { rows: [offer] } = await t.query('SELECT *, clock_timestamp() >= expires_at AS overdue FROM offers WHERE id = $1', [offerId]);
  return { order, offer };
}

async function endOffer(t: Queryable, offer: Row, status: 'EXPIRED' | 'REJECTED' | 'CANCELLED') {
  await t.query('UPDATE offers SET status = $2, ended_at = clock_timestamp() WHERE id = $1', [offer.id, status]);
  await releaseSlot(t, offer.rider_id);
}

/** Queue job: runs when an offer's time is up. */
export async function expireOffer(ctx: Ctx, t: Tx, offerId: string) {
  const found = await lockOffer(t, offerId);
  if (found?.offer.status !== 'PENDING') return; // answered in time
  await endOffer(t, found.offer, 'EXPIRED');
  await enqueue(ctx, t, 'dispatch', found.order.id);
}

/** Used when an order is cancelled. The caller holds the order lock. */
export async function cancelPendingOffer(t: Queryable, orderId: string) {
  const { rows: [offer] } = await t.query(`SELECT * FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  if (offer) await endOffer(t, offer, 'CANCELLED');
}

export async function acceptOffer(ctx: Ctx, riderId: string, offerId: string): Promise<Row> {
  const result = await ctx.db.tx(async (t) => {
    const found = await lockOffer(t, offerId);
    if (!found) throw notFound('Offer');
    const { offer, order } = found;
    if (offer.rider_id !== riderId) throw forbidden('This offer was made to another rider');
    if (offer.status === 'ACCEPTED') return { offer, order }; // a retried request
    if (offer.status === 'PENDING' && offer.overdue) {
      // Late, but the expiry job has not run yet. Expire it here so the answer does not depend on that race.
      await endOffer(t, offer, 'EXPIRED');
      await enqueue(ctx, t, 'dispatch', order.id);
      return { offer: { ...offer, status: 'EXPIRED' }, order };
    }
    if (offer.status !== 'PENDING') return { offer, order };

    await t.query(`UPDATE offers SET status = 'ACCEPTED', ended_at = clock_timestamp() WHERE id = $1`, [offerId]);
    const { rows: [updated] } = await t.query(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1 RETURNING *`,
      [order.id, riderId]);
    t.after(() => Promise.all([
      ctx.events.publish(orderChannel(order.id), { type: 'status' }),
      ctx.events.publish(riderChannel(riderId), { type: 'route' }),
    ]));
    return { offer: { ...offer, status: 'ACCEPTED' }, order: updated };
  });
  // Thrown outside the transaction so that a late accept still commits the expiry.
  if (result.offer.status !== 'ACCEPTED') {
    throw conflict(`OFFER_${result.offer.status}`, result.offer.status === 'EXPIRED'
      ? 'The offer timed out and the order has moved on to another rider'
      : `The offer is ${result.offer.status.toLowerCase()}`);
  }
  return result.order;
}

export async function rejectOffer(ctx: Ctx, riderId: string, offerId: string) {
  await ctx.db.tx(async (t) => {
    const found = await lockOffer(t, offerId);
    if (!found) throw notFound('Offer');
    if (found.offer.rider_id !== riderId) throw forbidden('This offer was made to another rider');
    if (found.offer.status === 'REJECTED') return;
    if (found.offer.status !== 'PENDING') throw conflict(`OFFER_${found.offer.status}`, `The offer is ${found.offer.status.toLowerCase()}`);
    await endOffer(t, found.offer, 'REJECTED');
    await enqueue(ctx, t, 'dispatch', found.order.id);
  });
}
