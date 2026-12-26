import { Type } from 'typebox';
import { hashPassword, signToken, verifyPassword, type Role } from '../auth.ts';
import { AppError, conflict, unauthorized } from '../errors.ts';
import { rateLimit } from '../rate-limit.ts';
import type { App } from '../app.ts';
import type { Ctx } from '../context.ts';
import { errors, Id, LatLng } from './schemas.ts';

const DUMMY_HASH = await hashPassword('no such user');
const Session = Type.Object({ id: Id, role: Type.String(), token: Type.String() });

export function authRoutes(app: App, ctx: Ctx) {
  const limit = rateLimit(ctx, 'auth', 30, 60);

  app.post('/api/auth/register', {
    preValidation: limit,
    schema: {
      tags: ['auth'], summary: 'Create a customer, restaurant or rider account',
      description: 'Admin accounts come only from ADMIN_EMAIL / ADMIN_PASSWORD on the server.',
      body: Type.Object({
        role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
        name: Type.String({ minLength: 1, maxLength: 100 }),
        email: Type.String({ format: 'email', maxLength: 200 }),
        password: Type.String({ minLength: 8, maxLength: 200 }),
        location: Type.Optional(LatLng),
        capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: 'Riders only; default 2' })),
        prep_seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 7200, description: 'Restaurants only; default 900' })),
        menu: Type.Optional(Type.Array(Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }), price: Type.Number({ minimum: 0.01, maximum: 100000 }),
        }), { maxItems: 200, description: 'Restaurants only' })),
      }),
      response: { 201: Session, ...errors(400, 409, 422, 429) },
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && !b.location) throw new AppError(422, 'LOCATION_REQUIRED', 'A restaurant needs a location');
    const hash = await hashPassword(b.password);
    const id = await ctx.db.tx(async (t) => {
      const { rows: [u] } = await t.query(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [b.role, b.name, b.email.toLowerCase(), hash, b.location?.lat ?? null, b.location?.lng ?? null]);
      if (!u) throw conflict('EMAIL_TAKEN', 'This email is already registered');
      if (b.role === 'rider') await t.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [u.id, b.capacity ?? 2]);
      if (b.role === 'restaurant') {
        await t.query('INSERT INTO restaurants (id, prep_seconds) VALUES ($1,$2)', [u.id, b.prep_seconds ?? 900]);
        for (const m of b.menu ?? []) {
          await t.query(`INSERT INTO menu_items (restaurant_id, name, price_minor) VALUES ($1,$2,$3)
            ON CONFLICT (restaurant_id, name) DO UPDATE SET price_minor = excluded.price_minor`, [u.id, m.name, Math.round(m.price * 100)]);
        }
      }
      return u.id as string;
    });
    return reply.code(201).send({ id, role: b.role, token: signToken(ctx.cfg.jwtSecret, { id, role: b.role }) });
  });

  app.post('/api/auth/login', {
    preValidation: limit,
    schema: {
      tags: ['auth'], summary: 'Exchange email and password for a 24-hour JWT',
      body: Type.Object({ email: Type.String({ maxLength: 200 }), password: Type.String({ maxLength: 200 }) }),
      response: { 200: Session, ...errors(400, 401, 429) },
    },
  }, async (req) => {
    const { rows: [u] } = await ctx.db.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email.toLowerCase()]);
    // Hash either way, so response time does not reveal which emails exist.
    const ok = await verifyPassword(req.body.password, u?.password_hash ?? DUMMY_HASH);
    if (!u || !ok) throw unauthorized('Wrong email or password');
    return { id: u.id as string, role: u.role as string, token: signToken(ctx.cfg.jwtSecret, { id: u.id, role: u.role as Role }) };
  });
}
