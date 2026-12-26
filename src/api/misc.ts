import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { authenticate, signToken, type Role } from '../auth.ts';
import type { App } from '../app.ts';
import type { Ctx } from '../context.ts';
import { lateOrders } from '../delays.ts';
import { countWaiting } from '../dispatch.ts';
import { badRequest } from '../errors.ts';
import { handlePaymentEvent, verifySignature } from '../payments.ts';
import { rateLimit } from '../rate-limit.ts';
import { answerSupport } from '../support.ts';
import { bearer, errors, Id, LatLng, Lng, PingLat } from './schemas.ts';

export function paymentRoutes(app: App, ctx: Ctx) {
  app.post('/api/payments/webhook', {
    // Before validation, so that unsigned bodies are rejected without being looked at.
    preValidation: async (req) => verifySignature(ctx.cfg.webhookSecret, req.headers['x-signature'] as string | undefined,
      req.rawBody ?? Buffer.alloc(0), ctx.cfg.webhookToleranceSec),
    schema: {
      tags: ['payments'], summary: 'Signed events from the payment provider',
      description: 'X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Signatures older than 5 minutes are rejected. '
        + 'A repeated event id returns 200 with duplicate: true and changes nothing.',
      body: Type.Object({
        id: Type.String({ minLength: 1, maxLength: 200 }), type: Type.String({ minLength: 1, maxLength: 100 }),
        data: Type.Object({ order_id: Type.String(), amount: Type.Optional(Type.Number({ minimum: 0, maximum: 10_000_000 })) }),
      }),
      response: { 200: Type.Object({ received: Type.Boolean(), duplicate: Type.Boolean(), applied: Type.Boolean() }), ...errors(400, 401, 404, 422) },
    },
  }, async (req) => handlePaymentEvent(ctx, req.body));
}

export function supportRoutes(app: App, ctx: Ctx) {
  app.post('/api/support/ask', {
    preValidation: [authenticate(ctx.cfg.jwtSecret), rateLimit(ctx, 'support', 30, 60), async (req: FastifyRequest) => {
      const b = req.body as any;
      if (!b || typeof b !== 'object') return;
      b.question ??= b.message;
      b.order_id ??= b.orderId;
      if (b.order_id == null) delete b.order_id;
    }],
    schema: {
      tags: ['support'], summary: 'Ask where an order is, or why it is late', security: bearer,
      description: 'Facts come only from tool calls on the real order, returned in tool_calls. Without order_id, your latest active order is used.',
      body: Type.Object({ question: Type.String({ minLength: 1, maxLength: 1000 }), order_id: Type.Optional(Type.String()) }),
      response: { 200: Type.Object({
        answer: Type.String(), order_id: Type.Union([Id, Type.Null()]), status: Type.Union([Type.String(), Type.Null()]),
        eta_minutes: Type.Union([Type.Integer(), Type.Null()]), delay_reason: Type.Union([Type.String(), Type.Null()]),
        source: Type.String({ description: 'model, or rules when no model is configured or its text failed the grounding check' }),
        tool_calls: Type.Array(Type.Object({ name: Type.String(), input: Type.Unknown(), result: Type.Unknown() })),
      }), ...errors(400, 401, 403, 404, 429) },
    },
  }, async (req) => answerSupport(ctx, req.actor, req.body.question, req.body.order_id));
}

export function opsRoutes(app: App, ctx: Ctx) {
  const admin = authenticate(ctx.cfg.jwtSecret, ['admin']);
  app.get('/api/ops/delays', {
    preValidation: admin,
    schema: { tags: ['ops'], summary: 'Late orders, classified by cause', security: bearer,
      response: { 200: Type.Object({ total: Type.Integer(), by_reason: Type.Unknown(), orders: Type.Array(Type.Unknown()) }), ...errors(401, 403) } },
  }, async () => lateOrders(ctx));

  app.get('/api/ops/dispatch', {
    preValidation: admin,
    schema: { tags: ['ops'], summary: 'Dispatch health', security: bearer,
      response: { 200: Type.Object({ orders_waiting: Type.Integer(), riders_online: Type.Integer(), pending_offers: Type.Integer(),
        jobs_due: Type.Integer(), oldest_due_job_seconds: Type.Number() }), ...errors(401, 403) } },
  }, async () => {
    const [waiting, online, { rows: [q] }] = await Promise.all([countWaiting(ctx.db), ctx.locations.onlineCount(), ctx.db.query(
      `SELECT (SELECT count(*)::int FROM offers WHERE status = 'PENDING') AS offers, count(*)::int AS due,
              coalesce(extract(epoch FROM now() - min(run_at)), 0)::float AS lag FROM jobs WHERE run_at <= now()`)]);
    return { orders_waiting: waiting, riders_online: online, pending_offers: q.offers, jobs_due: q.due, oldest_due_job_seconds: q.lag };
  });
}

const MENU = [['Margherita Pizza', 24900], ['Paneer Tikka', 19900], ['Veg Biryani', 17900], ['Cold Coffee', 9900]] as const;

/** Test accounts for the automated evaluation. Registered only when EVAL_HOOKS=true. */
export function evalRoutes(app: App, ctx: Ctx) {
  const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 2000 }));
  const Actor = Type.Object({ id: Id, token: Type.String() });
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Create test riders, restaurants and customers',
      description: 'Restaurants are placed exactly at `near`, customers within about 2 km. Riders start offline until their first location ping.',
      body: Type.Object({ riders: Count, restaurants: Count, customers: Count,
        near: Type.Optional(Type.Object({ lat: PingLat, lng: Lng })), rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })) }),
      response: { 200: Type.Object({
        riders: Type.Array(Type.Object({ id: Id, token: Type.String(), capacity: Type.Integer() })),
        restaurants: Type.Array(Actor), customers: Type.Array(Actor) }), ...errors(400) },
    },
  }, async (req) => {
    const b = req.body ?? {};
    const near = b.near ?? { lat: 12.9716, lng: 77.5946 };
    const capacity = b.rider_capacity ?? 2;
    if ((b.riders ?? 0) + (b.restaurants ?? 0) + (b.customers ?? 0) === 0) throw badRequest('Ask for at least one actor');
    return ctx.db.tx(async (t) => {
      const make = async (role: Role, n = 0, spreadDeg = 0) => {
        const { rows } = await t.query(
          `INSERT INTO users (role, name, lat, lng)
           SELECT $1, 'eval ' || $1 || ' ' || g, $3::float8 + (random() - 0.5) * $5::float8, $4::float8 + (random() - 0.5) * $5::float8
           FROM generate_series(1, $2::int) g RETURNING id`, [role, n, near.lat, near.lng, spreadDeg]);
        return rows.map((r) => ({ id: r.id as string, token: signToken(ctx.cfg.jwtSecret, { id: r.id, role }) }));
      };
      const [riders, restaurants, customers] = [await make('rider', b.riders), await make('restaurant', b.restaurants), await make('customer', b.customers, 0.025)];
      await t.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), capacity]);
      const ids = restaurants.map((r) => r.id);
      await t.query('INSERT INTO restaurants (id) SELECT unnest($1::uuid[])', [ids]);
      await t.query(`INSERT INTO menu_items (restaurant_id, name, price_minor)
        SELECT r, m.name, m.price FROM unnest($1::uuid[]) r CROSS JOIN unnest($2::text[], $3::int[]) AS m(name, price)`,
        [ids, MENU.map((m) => m[0]), MENU.map((m) => m[1])]);
      return { riders: riders.map((r) => ({ ...r, capacity })), restaurants, customers };
    });
  });
}
