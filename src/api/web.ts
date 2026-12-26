import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { Type } from 'typebox';
import { authenticate } from '../auth.ts';
import type { App } from '../app.ts';
import type { Ctx } from '../context.ts';
import { AppError, notFound } from '../errors.ts';
import { getOrderFor } from '../orders.ts';
import { sign } from '../payments.ts';
import { rateLimit } from '../rate-limit.ts';
import { bearer, errors, Id, LatLng } from './schemas.ts';

const dir = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** The website, and the few endpoints only it needs. */
export async function webRoutes(app: App, ctx: Ctx) {
  app.get('/api/config', {
    schema: { tags: ['web'], summary: 'Which optional features this server has on',
      response: { 200: Type.Object({ demo: Type.Boolean(), mock_payments: Type.Boolean() }) } },
  }, async () => ({ demo: ctx.cfg.evalHooks, mock_payments: ctx.cfg.mockPayments }));

  app.get('/api/restaurants', {
    schema: { tags: ['orders'], summary: 'Registered restaurants',
      description: 'Test restaurants made by /api/eval/actors are left out.',
      response: { 200: Type.Object({ restaurants: Type.Array(Type.Object({ id: Id, name: Type.String(), location: LatLng, prep_minutes: Type.Integer() })) }) } },
  }, async () => {
    const { rows } = await ctx.db.query(
      `SELECT r.id, u.name, u.lat, u.lng, r.prep_seconds FROM restaurants r JOIN users u USING (id)
       WHERE u.email IS NOT NULL ORDER BY u.name LIMIT 200`);
    return { restaurants: rows.map((r) => ({ id: r.id, name: r.name, location: { lat: r.lat, lng: r.lng }, prep_minutes: Math.round(r.prep_seconds / 60) })) };
  });

  // Plays the part of the payment provider. It has no shortcut into the order: it signs an event and
  // sends it to the public webhook, which checks it like any other.
  if (ctx.cfg.mockPayments) {
    app.post('/api/payments/mock/pay', {
      preValidation: [authenticate(ctx.cfg.jwtSecret, ['customer']), rateLimit(ctx, 'mockpay', 60, 60)],
      schema: { tags: ['payments'], summary: 'Mock provider: pay for your own order', security: bearer,
        description: 'Only with MOCK_PAYMENTS=true. Sends a signed payment.succeeded event to the webhook.',
        body: Type.Object({ order_id: Id }),
        response: { 200: Type.Object({ paid: Type.Boolean() }), ...errors(400, 401, 403, 404, 409, 429) } },
    }, async (req) => {
      const order = await getOrderFor(ctx, req.body.order_id, req.actor);
      if (order.status === 'CANCELLED') throw new AppError(409, 'ORDER_CANCELLED', 'This order was cancelled');
      const payload = JSON.stringify({ id: `evt_mock_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total_minor / 100 } });
      const t = Math.floor(Date.now() / 1000);
      const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', payload,
        headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(ctx.cfg.webhookSecret, t, payload)}` } });
      if (res.statusCode === 404) throw notFound('Order');
      if (res.statusCode !== 200) throw new AppError(502, 'PAYMENT_FAILED', 'The payment could not be completed');
      return { paid: true };
    });
  }

  const serve = (root: string, prefix: string, maxAge = 0) =>
    app.register(fastifyStatic, { root: dir(root), prefix, decorateReply: false, wildcard: false, maxAge });
  await serve('public', '/');
  await serve('node_modules/leaflet/dist', '/vendor/leaflet/', 86_400_000);
  await serve('node_modules/htm/preact', '/vendor/preact/', 86_400_000);
  await serve('node_modules/@fontsource-variable/onest/files', '/vendor/font/', 86_400_000);
}
