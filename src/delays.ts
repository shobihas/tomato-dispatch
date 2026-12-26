import type { Ctx } from './context.ts';
import type { Row } from './db.ts';
import { travelSeconds } from './geo.ts';
import { dropOf, liveView, pickupOf, type LiveView } from './orders.ts';

export type DelayReason =
  | 'ON_TIME' | 'NOT_APPLICABLE' | 'PAYMENT_PENDING' | 'RESTAURANT_SLOW_TO_ACCEPT' | 'KITCHEN_DELAY'
  | 'NO_RIDER_AVAILABLE' | 'RIDERS_NOT_ACCEPTING' | 'RIDER_SLOW_TO_PICKUP' | 'SLOW_DELIVERY' | 'RIDER_OFFLINE' | 'LONG_ROUTE';

export const REASON_TEXT: Record<DelayReason, string> = {
  ON_TIME: 'the order is on time',
  NOT_APPLICABLE: 'the order was cancelled',
  PAYMENT_PENDING: 'the payment took longer than usual to be confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_DELAY: 'the kitchen is taking longer than planned to prepare the food',
  NO_RIDER_AVAILABLE: 'no free rider was near the restaurant when the food was ready',
  RIDERS_NOT_ACCEPTING: 'the riders we asked did not accept the delivery in time',
  RIDER_SLOW_TO_PICKUP: 'the rider took longer than planned to collect the food',
  SLOW_DELIVERY: 'the ride to the delivery address is taking longer than planned',
  RIDER_OFFLINE: 'we have lost contact with the rider',
  LONG_ROUTE: 'the remaining route is longer than planned',
};

export interface DelayInput { order: Row; offersMade: number; live: LiveView; now?: number }
export interface DelayReport { late: boolean; late_by_seconds: number; reason: DelayReason; phases: { phase: string; seconds: number; planned_seconds: number }[] }

/** Compares each phase with its plan and blames the one that overran most. Uses recorded times only. */
export function classifyDelay({ order: o, offersMade, live, now = Date.now() }: DelayInput): DelayReport {
  if (o.status === 'CANCELLED') return { late: false, late_by_seconds: 0, reason: 'NOT_APPLICABLE', phases: [] };
  const plan: [string, DelayReason, Date | null, Date | null, number][] = [
    ['payment', 'PAYMENT_PENDING', o.created_at, o.paid_at, 60],
    ['restaurant_acceptance', 'RESTAURANT_SLOW_TO_ACCEPT', o.paid_at, o.accepted_at, 60],
    ['preparation', 'KITCHEN_DELAY', o.accepted_at, o.ready_at, o.prep_seconds],
    ['rider_assignment', offersMade ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE', o.ready_at, o.assigned_at, 60],
    ['pickup', 'RIDER_SLOW_TO_PICKUP', o.assigned_at, o.picked_up_at, 360],
    ['delivery', 'SLOW_DELIVERY', o.picked_up_at, o.delivered_at, Math.round(travelSeconds(pickupOf(o), dropOf(o))) + 60],
  ];
  const phases = [];
  let worst: { reason: DelayReason; over: number } = { reason: 'LONG_ROUTE', over: 0 };
  for (const [phase, reason, start, end, planned] of plan) {
    if (!start) break;
    const seconds = Math.max(0, Math.round(((end?.getTime() ?? now) - start.getTime()) / 1000));
    phases.push({ phase, seconds, planned_seconds: planned });
    if (seconds - planned > worst.over) worst = { reason, over: seconds - planned };
    if (!end) break;
  }
  const arrival = o.delivered_at?.getTime() ?? (live.eta_at ? Date.parse(live.eta_at) : now);
  const lateBy = Math.max(0, Math.round((arrival - o.promised_at.getTime()) / 1000));
  if (!lateBy) return { late: false, late_by_seconds: 0, reason: 'ON_TIME', phases };
  const lost = o.rider_id && !o.delivered_at && live.rider_location?.online !== true;
  return { late: true, late_by_seconds: lateBy, reason: lost ? 'RIDER_OFFLINE' : worst.reason, phases };
}

export async function delayReport(ctx: Ctx, order: Row): Promise<DelayReport & { live: LiveView }> {
  const [live, { rows: [o] }] = await Promise.all([
    liveView(ctx, order),
    ctx.db.query('SELECT count(*)::int AS n FROM offers WHERE order_id = $1', [order.id]),
  ]);
  return { ...classifyDelay({ order, offersMade: o.n, live }), live };
}

/** Active orders plus the last 24 hours of deliveries that are, or were, late. */
export async function lateOrders(ctx: Ctx) {
  const { rows } = await ctx.db.query(
    `SELECT * FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
        OR (status = 'DELIVERED' AND delivered_at > promised_at AND delivered_at > now() - interval '24 hours')
     ORDER BY promised_at LIMIT 500`);
  const late = [];
  for (let i = 0; i < rows.length; i += 10) {
    const reports = await Promise.all(rows.slice(i, i + 10).map(async (o) => ({ o, r: await delayReport(ctx, o) })));
    for (const { o, r } of reports) {
      if (r.late) late.push({ order_id: o.id, status: o.status, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
        reason: r.reason, late_by_seconds: r.late_by_seconds, phases: r.phases });
    }
  }
  const by_reason: Record<string, number> = {};
  for (const l of late) by_reason[l.reason] = (by_reason[l.reason] ?? 0) + 1;
  return { total: late.length, by_reason, orders: late };
}
