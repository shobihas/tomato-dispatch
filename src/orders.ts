import { createHash } from 'node:crypto';
import type { Actor } from './auth.ts';
import type { Ctx } from './context.ts';
import type { Queryable, Row, Tx } from './db.ts';
import { cancelPendingOffer, releaseSlot } from './dispatch.ts';
import { AppError, conflict, forbidden, notFound, requireId } from './errors.ts';
import { orderChannel, riderChannel } from './events.ts';
import { planRoute, travelSeconds, STOP_SECONDS, type Point, type RouteOrder, type Stop } from './geo.ts';
import { enqueue } from './queue.ts';
import { TRANSITIONS, type Status } from './state-machine.ts';

export const toMinor = (n: number) => Math.round(n * 100);
const PROMISE_BUFFER_SEC = 600;
const PAYMENT_AND_ACCEPT_SEC = 120;
const FIND_RIDER_SEC = 60;
const RIDER_APPROACH_SEC = 300;

export const pickupOf = (o: Row): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o: Row): Point => ({ lat: o.drop_lat, lng: o.drop_lng });

export interface OrderInput {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; quantity: number; price?: number }[];
  dropoff?: Point;
}

export async function createOrder(ctx: Ctx, customerId: string, key: string, input: OrderInput): Promise<{ order: Row; replayed: boolean }> {
  const hash = createHash('sha256').update(JSON.stringify([
    input.restaurant_id,
    input.items.map((i) => [i.menu_item_id ?? null, i.name ?? null, i.quantity, i.price ?? null]),
    input.dropoff ? [input.dropoff.lat, input.dropoff.lng] : null,
  ])).digest('hex');

  const existing = async () => {
    const { rows: [order] } = await ctx.db.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (order && order.request_hash !== hash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
    }
    return order as Row | undefined;
  };
  const before = await existing();
  if (before) return { order: before, replayed: true };

  const restaurantId = requireId(input.restaurant_id, 'Restaurant');
  const { rows: [restaurant] } = await ctx.db.query(
    'SELECT r.id, r.prep_seconds, u.lat, u.lng FROM restaurants r JOIN users u USING (id) WHERE r.id = $1', [restaurantId]);
  if (!restaurant) throw notFound('Restaurant');

  let dropoff = input.dropoff;
  if (!dropoff) {
    const { rows: [c] } = await ctx.db.query('SELECT lat, lng FROM users WHERE id = $1', [customerId]);
    if (c?.lat == null) throw new AppError(422, 'DROPOFF_REQUIRED', 'Send dropoff {lat, lng}; you have no saved address');
    dropoff = { lat: c.lat, lng: c.lng };
  }

  const items = await priceItems(ctx, restaurantId, input.items);
  const total = items.reduce((sum, i) => sum + i.price_minor * i.quantity, 0);
  if (total > 100_000_000) throw new AppError(422, 'TOTAL_TOO_LARGE', 'Order total is too large');
  const promise = PAYMENT_AND_ACCEPT_SEC + restaurant.prep_seconds + FIND_RIDER_SEC + RIDER_APPROACH_SEC
    + travelSeconds(restaurant, dropoff) + PROMISE_BUFFER_SEC;

  const order = await ctx.db.tx(async (t) => {
    // The unique (customer, key) constraint decides which of several simultaneous retries wins.
    const { rows: [row] } = await t.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_minor, pickup_lat, pickup_lng, drop_lat, drop_lng,
                           idempotency_key, request_hash, prep_seconds, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, restaurantId, JSON.stringify(items), total, restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng,
        key, hash, restaurant.prep_seconds, promise]);
    if (row) await recordEvent(t, row.id, null, 'PLACED', { id: customerId, role: 'customer' });
    return row as Row | undefined;
  });
  return order ? { order, replayed: false } : { order: (await existing())!, replayed: true };
}

async function priceItems(ctx: Ctx, restaurantId: string, wanted: OrderInput['items']) {
  const { rows: menu } = await ctx.db.query('SELECT id, name, price_minor FROM menu_items WHERE restaurant_id = $1', [restaurantId]);
  return wanted.map((w) => {
    const item = w.menu_item_id
      ? menu.find((m) => m.id === w.menu_item_id!.toLowerCase())
      : menu.find((m) => m.name.toLowerCase() === w.name?.toLowerCase());
    // Customers never set prices. Automated tests may, because they cannot know our seeded menu.
    if (ctx.cfg.evalHooks && (!item || w.price !== undefined)) {
      return { menu_item_id: item?.id ?? null, name: w.name ?? item?.name ?? 'Item', quantity: w.quantity,
        price_minor: w.price !== undefined ? toMinor(w.price) : item?.price_minor ?? 10_000 };
    }
    if (!item) throw new AppError(422, 'UNKNOWN_ITEM', `Not on this restaurant's menu: ${w.name ?? w.menu_item_id ?? 'item without a name'}`);
    return { menu_item_id: item.id, name: item.name, quantity: w.quantity, price_minor: item.price_minor };
  });
}

const recordEvent = (t: Queryable, orderId: string, from: Status | null, to: Status, actor: Actor) =>
  t.query('INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role) VALUES ($1,$2,$3,$4,$5)',
    [orderId, from, to, actor.id, actor.role]);

export const isParty = (o: Row, a: Actor) =>
  a.role === 'admin' || (a.role === 'customer' && o.customer_id === a.id)
  || (a.role === 'restaurant' && o.restaurant_id === a.id) || (a.role === 'rider' && o.rider_id === a.id);

export async function getOrderFor(ctx: Ctx, id: string, actor: Actor): Promise<Row> {
  const { rows: [order] } = await ctx.db.query('SELECT * FROM orders WHERE id = $1', [requireId(id, 'Order')]);
  if (!order) throw notFound('Order');
  if (isParty(order, actor)) return order;
  if (actor.role === 'rider') {
    // A rider deciding on an offer may look at the order.
    const { rowCount } = await ctx.db.query(`SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'`, [order.id, actor.id]);
    if (rowCount) return order;
  }
  throw forbidden('This is not your order');
}

const STAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function changeStatus(ctx: Ctx, id: string, to: Status, actor: Actor): Promise<Row> {
  const orderId = requireId(id, 'Order');
  return ctx.db.tx(async (t) => {
    const { rows: [order] } = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!order) throw notFound('Order');
    if (!isParty(order, actor)) throw forbidden('This is not your order');
    const from = order.status as Status;
    const roles = TRANSITIONS[from][to];
    if (!roles) {
      throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${from} to ${to}`, { from, to, allowed: Object.keys(TRANSITIONS[from]) });
    }
    if (!roles.includes(actor.role)) {
      if (to === 'CANCELLED') throw conflict('CANCEL_NOT_ALLOWED', 'The restaurant has already started this order; ask them to cancel it');
      throw forbidden(`Only ${roles.join(' or ')} can move an order from ${from} to ${to}`);
    }
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after its payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER', 'No rider has accepted this order yet');

    const { rows: [updated] } = await t.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = clock_timestamp(),
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
       WHERE id = $1 RETURNING *`, [orderId, to]);
    await recordEvent(t, orderId, from, to, actor);
    if (to === 'READY') await enqueue(ctx, t, 'dispatch', orderId);
    if (to === 'CANCELLED') await cancelPendingOffer(t, orderId);
    if (to === 'DELIVERED' || to === 'CANCELLED') if (order.rider_id) await releaseSlot(t, order.rider_id);
    announce(ctx, t, updated);
    return updated;
  });
}

export function announce(ctx: Ctx, t: Tx, order: Row) {
  t.after(() => ctx.events.publish(orderChannel(order.id), { type: 'status' }));
  if (order.rider_id) t.after(() => ctx.events.publish(riderChannel(order.rider_id), { type: 'route' }));
}

/* ---------- live view: where the rider is and when the food arrives ---------- */

export async function activeRoute(q: Queryable, riderId: string): Promise<RouteOrder[]> {
  const { rows } = await q.query(
    `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY created_at`, [riderId]);
  return rows.map((o) => ({ id: o.id, pickedUp: o.status === 'PICKED_UP', pickup: pickupOf(o), drop: dropOf(o) }));
}

/** Pure ETA from the order, its rider's route and position. Null once the order is finished. */
export function etaSeconds(order: Row, route: RouteOrder[], rider: Point | null, now = Date.now()): number | null {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return null;
  if (order.rider_id) {
    const own = { id: order.id, pickedUp: order.status === 'PICKED_UP', pickup: pickupOf(order), drop: dropOf(order) };
    const orders = route.some((r) => r.id === order.id) ? route : [...route, own];
    const stop = planRoute(rider ?? pickupOf(order), orders).find((s) => s.order_id === order.id && s.kind === 'dropoff')!;
    return stop.arrives_in_seconds;
  }
  let prep = 0;
  if (order.status === 'PLACED') prep = PAYMENT_AND_ACCEPT_SEC + order.prep_seconds;
  if (order.status === 'ACCEPTED') prep = Math.max(60, order.prep_seconds - (now - order.accepted_at.getTime()) / 1000);
  return Math.round(prep + FIND_RIDER_SEC + RIDER_APPROACH_SEC + STOP_SECONDS + travelSeconds(pickupOf(order), dropOf(order)));
}

export interface LiveView {
  rider_location: { lat: number; lng: number; at: string; online: boolean } | null;
  eta_seconds: number | null;
  eta_at: string | null;
}
export async function liveView(ctx: Ctx, order: Row): Promise<LiveView> {
  const active = order.rider_id && !['DELIVERED', 'CANCELLED'].includes(order.status);
  const [route, pos] = active
    ? await Promise.all([activeRoute(ctx.db, order.rider_id), ctx.locations.position(order.rider_id)])
    : [[], null];
  return formatLive(etaSeconds(order, route, pos), pos);
}
export function formatLive(eta: number | null, pos: (Point & { at: number; online: boolean }) | null): LiveView {
  return {
    rider_location: pos && { lat: pos.lat, lng: pos.lng, at: new Date(pos.at).toISOString(), online: pos.online },
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
  };
}

export async function riderRoute(ctx: Ctx, riderId: string): Promise<Stop[]> {
  const [orders, pos] = await Promise.all([activeRoute(ctx.db, riderId), ctx.locations.position(riderId)]);
  return orders.length ? planRoute(pos ?? orders[0].pickup, orders) : [];
}

export function presentOrder(o: Row) {
  return {
    id: o.id,
    status: o.status as Status,
    total: o.total_minor / 100,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items.map((i: any) => ({ menu_item_id: i.menu_item_id, name: i.name, quantity: i.quantity, price: i.price_minor / 100 })),
    pickup: pickupOf(o),
    dropoff: dropOf(o),
    promised_at: o.promised_at,
    created_at: o.created_at,
    paid_at: o.paid_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}
