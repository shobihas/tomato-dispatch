import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Ctx } from './context.ts';
import { AppError, isUuid, notFound } from './errors.ts';
import { announce, toMinor } from './orders.ts';

export const sign = (secret: string, t: number, rawBody: string | Buffer) =>
  createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');

/** Throws unless the header is a fresh, genuine signature of exactly these bytes. */
export function verifySignature(secret: string, header: string | undefined, rawBody: Buffer, toleranceSec: number, nowSec = Date.now() / 1000) {
  const bad = (message: string) => new AppError(401, 'INVALID_SIGNATURE', message);
  if (!header) throw bad('X-Signature header is missing');
  const m = header.trim().match(/^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i);
  if (!m) throw bad('X-Signature is malformed');
  const t = Number(m[1]);
  // Signature first, so that a forger learns nothing about the time window.
  if (!timingSafeEqual(Buffer.from(m[2], 'hex'), Buffer.from(sign(secret, t, rawBody), 'hex'))) throw bad('X-Signature does not match');
  if (Math.abs(nowSec - t) > toleranceSec) throw bad('X-Signature timestamp is too old or in the future');
}

export interface PaymentEvent { id: string; type: string; data: { order_id: string; amount?: number } }
export interface WebhookResult { received: true; duplicate: boolean; applied: boolean }

export async function handlePaymentEvent(ctx: Ctx, event: PaymentEvent): Promise<WebhookResult> {
  return ctx.db.tx(async (t) => {
    // Recording the id and applying the event share a transaction. A simultaneous replay waits on this
    // insert, then finds the id taken; if we fail, the id is released and the provider's retry works.
    const { rowCount } = await t.query(
      'INSERT INTO payment_events (id, type, order_id, amount_minor) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [event.id, event.type, isUuid(event.data.order_id) ? event.data.order_id : null,
        event.data.amount === undefined ? null : toMinor(event.data.amount)]);
    if (!rowCount) return { received: true, duplicate: true, applied: false };
    if (event.type !== 'payment.succeeded' && event.type !== 'payment.failed') return { received: true, duplicate: false, applied: false };

    if (!isUuid(event.data.order_id)) throw notFound('Order');
    const { rows: [order] } = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [event.data.order_id]);
    if (!order) throw notFound('Order');
    if (order.payment_status === 'PAID' || order.payment_status === 'REFUND_PENDING') return { received: true, duplicate: false, applied: false };

    if (event.type === 'payment.failed') {
      await t.query(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [order.id]);
    } else {
      if (event.data.amount === undefined || toMinor(event.data.amount) !== order.total_minor) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not match the order total');
      }
      // Paid after cancelling: keep the money traceable instead of reviving the order.
      const status = order.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      await t.query('UPDATE orders SET payment_status = $2, paid_at = clock_timestamp() WHERE id = $1', [order.id, status]);
    }
    announce(ctx, t, order);
    return { received: true, duplicate: false, applied: true };
  });
}
