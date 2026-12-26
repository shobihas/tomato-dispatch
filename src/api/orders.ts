import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { authenticate } from '../auth.ts';
import type { App } from '../app.ts';
import type { Ctx } from '../context.ts';
import { notFound, requireId } from '../errors.ts';
import { changeStatus, createOrder, getOrderFor, liveView, presentOrder } from '../orders.ts';
import { rateLimit } from '../rate-limit.ts';
import { streamOrder } from '../tracking.ts';
import { bearer, errors, Id, LatLng, Live, OrderBody, StatusEnum } from './schemas.ts';

/** Accept common spellings (camelCase, qty, address) so clients are not rejected over naming. */
async function normaliseOrder(req: FastifyRequest) {
  const b = req.body as any;
  if (!b || typeof b !== 'object') return;
  b.restaurant_id ??= b.restaurantId;
  b.dropoff ??= b.drop ?? b.dropoff_location ?? b.delivery_location ?? b.deliveryLocation ?? b.location;
  if (b.dropoff === undefined && typeof b.address === 'object') b.dropoff = b.address;
  if (Array.isArray(b.items)) {
    for (const i of b.items) {
      if (!i || typeof i !== 'object') continue;
      i.quantity ??= i.qty ?? 1;
      i.menu_item_id ??= i.menuItemId;
      i.price ??= i.unit_price ?? i.unitPrice;
      for (const k of ['menu_item_id', 'price']) if (i[k] === undefined) delete i[k];
    }
  }
  for (const k of ['restaurant_id', 'dropoff']) if (b[k] === undefined) delete b[k];
}

export function orderRoutes(app: App, ctx: Ctx, streams: Set<() => void>) {
  const auth = authenticate(ctx.cfg.jwtSecret);
  const params = Type.Object({ id: Id });

  app.post('/api/orders', {
    preValidation: [authenticate(ctx.cfg.jwtSecret, ['customer']), rateLimit(ctx, 'orders', 600, 60), normaliseOrder],
    schema: {
      tags: ['orders'], summary: 'Place an order', security: bearer,
      description: 'Retrying with the same Idempotency-Key returns the original order with 200. The same key with a different body is a 409.',
      headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 200 }) }),
      body: Type.Object({
        restaurant_id: Id,
        items: Type.Array(Type.Object({
          menu_item_id: Type.Optional(Type.String({ description: 'From GET /api/restaurants/:id/menu' })),
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'Alternative to menu_item_id' })),
          quantity: Type.Integer({ minimum: 1, maximum: 100 }),
          price: Type.Optional(Type.Number({ minimum: 0.01, maximum: 100000, description: 'Ignored unless EVAL_HOOKS is on. Prices come from the menu.' })),
        }), { minItems: 1, maxItems: 50 }),
        dropoff: Type.Optional(LatLng),
      }),
      response: { 200: OrderBody, 201: OrderBody, ...errors(400, 401, 403, 404, 409, 422, 429) },
    },
  }, async (req, reply) => {
    const { order, replayed } = await createOrder(ctx, req.actor.id, req.headers['idempotency-key'], req.body);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(presentOrder(order) as any);
  });

  app.get('/api/orders', {
    preValidation: auth,
    schema: { tags: ['orders'], summary: 'Your 50 most recent orders', security: bearer,
      response: { 200: Type.Object({ orders: Type.Array(OrderBody) }), ...errors(401) } },
  }, async (req) => {
    const own = req.actor.role === 'admin' ? 'TRUE OR $1::uuid IS NULL' : `${req.actor.role}_id = $1`;
    const { rows } = await ctx.db.query(`SELECT * FROM orders WHERE ${own} ORDER BY created_at DESC LIMIT 50`, [req.actor.id]);
    return { orders: rows.map(presentOrder) as any[] };
  });

  app.get('/api/orders/:id', {
    preValidation: auth,
    schema: { tags: ['orders'], summary: 'One order, with the rider position and ETA', security: bearer, params,
      response: { 200: Type.Intersect([OrderBody, Type.Object(Live)]), ...errors(401, 403, 404) } },
  }, async (req) => {
    const order = await getOrderFor(ctx, req.params.id, req.actor);
    return { ...presentOrder(order), ...(await liveView(ctx, order)) } as any;
  });

  app.post('/api/orders/:id/status', {
    preValidation: auth,
    schema: {
      tags: ['orders'], summary: 'Move an order to its next status', security: bearer, params,
      description: [
        'PLACED -> ACCEPTED (restaurant, once paid) -> READY (restaurant) -> PICKED_UP (assigned rider) -> DELIVERED (assigned rider).',
        'CANCELLED: customer while PLACED; restaurant or admin until pickup. Anything else is 409 ILLEGAL_TRANSITION.',
      ].join('\n\n'),
      body: Type.Object({ status: StatusEnum }),
      response: { 200: OrderBody, ...errors(400, 401, 403, 404, 409) },
    },
  }, async (req) => presentOrder(await changeStatus(ctx, req.params.id, req.body.status, req.actor)) as any);

  app.get('/api/orders/:id/track', {
    preValidation: authenticate(ctx.cfg.jwtSecret, undefined, { queryToken: true }),
    schema: {
      tags: ['orders'], summary: 'Live tracking (Server-Sent Events)', security: bearer, params,
      description: 'Each `data:` line is JSON with the full state: type (snapshot, status, location or eta), status, rider_location, eta_seconds, eta_at. '
        + 'The stream ends after DELIVERED or CANCELLED. Browsers using EventSource may pass the JWT as ?token=.',
      querystring: Type.Object({ token: Type.Optional(Type.String()) }),
      response: { 204: Type.Null({ description: 'Reconnecting to a finished order' }), ...errors(401, 403, 404) },
    },
  }, async (req, reply) => {
    const order = await getOrderFor(ctx, req.params.id, req.actor);
    // EventSource reconnects after a normal end; 204 is the standard way to tell it to stop.
    if (req.headers['last-event-id'] && ['DELIVERED', 'CANCELLED'].includes(order.status)) return reply.code(204).send(null);
    reply.hijack();
    await streamOrder(ctx, order, reply.raw, streams);
  });

  app.get('/api/restaurants/:id/menu', {
    schema: { tags: ['orders'], summary: 'Menu of a restaurant', params,
      response: { 200: Type.Object({ items: Type.Array(Type.Object({ id: Id, name: Type.String(), price: Type.Number() })) }), ...errors(404) } },
  }, async (req) => {
    const id = requireId(req.params.id, 'Restaurant');
    if (!(await ctx.db.query('SELECT 1 FROM restaurants WHERE id = $1', [id])).rowCount) throw notFound('Restaurant');
    const { rows } = await ctx.db.query('SELECT id, name, price_minor FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id]);
    return { items: rows.map((m) => ({ id: m.id, name: m.name, price: m.price_minor / 100 })) };
  });
}
