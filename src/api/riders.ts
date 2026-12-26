import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { authenticate } from '../auth.ts';
import type { App } from '../app.ts';
import type { Ctx } from '../context.ts';
import { acceptOffer, rejectOffer } from '../dispatch.ts';
import { forbidden, notFound, requireId } from '../errors.ts';
import { presentOrder, riderRoute } from '../orders.ts';
import { rateLimit } from '../rate-limit.ts';
import { bearer, errors, Id, LatLng, Live, Lng, OrderBody, PingLat } from './schemas.ts';

export function riderRoutes(app: App, ctx: Ctx) {
  const params = Type.Object({ id: Id });
  const offerParams = Type.Object({ id: Id, offerId: Id });
  /** Riders act only as themselves. */
  const self = [
    authenticate(ctx.cfg.jwtSecret, ['rider']),
    async (req: FastifyRequest) => {
      if ((req.params as any).id.toLowerCase() !== req.actor.id) throw forbidden('You can only act as yourself');
    },
  ];

  app.post('/api/riders/:id/location', {
    preValidation: [...self, rateLimit(ctx, 'ping', 600, 60), async (req) => {
      const b = req.body as any;
      if (!b || typeof b !== 'object') return;
      b.lat ??= b.latitude;
      b.lng ??= b.lon ?? b.longitude;
    }],
    schema: { tags: ['riders'], summary: 'Location ping, sent every 5 seconds', security: bearer, params,
      description: 'A rider is online from their first ping until 60 seconds after their last one.',
      body: Type.Object({ lat: PingLat, lng: Lng }),
      response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 403, 429) } },
  }, async (req) => {
    await ctx.locations.record(req.actor.id, req.body);
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', {
    preValidation: self,
    schema: { tags: ['riders'], summary: 'Offers waiting for this rider’s answer', security: bearer, params,
      response: { 200: Type.Object({ offers: Type.Array(Type.Object({
        offer_id: Id, order_id: Id, expires_at: Type.String({ format: 'date-time' }), distance_m: Type.Integer(),
        batched: Type.Boolean({ description: 'Goes with an order the rider is already collecting' }), pickup: LatLng, dropoff: LatLng,
      })) }), ...errors(401, 403) } },
  }, async (req) => {
    const { rows } = await ctx.db.query(
      `SELECT f.*, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`, [req.actor.id]);
    return { offers: rows.map((f) => ({ offer_id: f.id, order_id: f.order_id, expires_at: f.expires_at, distance_m: f.distance_m,
      batched: f.batched, pickup: { lat: f.pickup_lat, lng: f.pickup_lng }, dropoff: { lat: f.drop_lat, lng: f.drop_lng } })) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preValidation: self,
    schema: { tags: ['riders'], summary: 'Accept an offer within 30 seconds', security: bearer, params: offerParams,
      description: 'Repeating a successful accept returns the same result. A late accept is 409 OFFER_EXPIRED.',
      response: { 200: Type.Object({ offer_id: Id, order_id: Id, order: OrderBody }), ...errors(401, 403, 404, 409) } },
  }, async (req) => {
    const offerId = requireId(req.params.offerId, 'Offer');
    const order = await acceptOffer(ctx, req.actor.id, offerId);
    return { offer_id: offerId, order_id: order.id, order: presentOrder(order) as any };
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    preValidation: self,
    schema: { tags: ['riders'], summary: 'Decline an offer so the next rider is asked at once', security: bearer, params: offerParams,
      response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(401, 403, 404, 409) } },
  }, async (req) => {
    await rejectOffer(ctx, req.actor.id, requireId(req.params.offerId, 'Offer'));
    return { ok: true };
  });

  app.get('/api/riders/:id', {
    preValidation: authenticate(ctx.cfg.jwtSecret, ['rider', 'admin']),
    schema: { tags: ['riders'], summary: 'Rider state and planned stops', security: bearer, params,
      response: { 200: Type.Object({
        id: Id, online: Type.Boolean(), location: Live.rider_location, capacity: Type.Integer(),
        load: Type.Integer({ description: 'Orders carried plus offers pending' }),
        route: Type.Array(Type.Object({ order_id: Id, kind: Type.String(), at: LatLng, arrives_in_seconds: Type.Integer() })),
      }), ...errors(401, 403, 404) } },
  }, async (req) => {
    const id = requireId(req.params.id, 'Rider');
    if (req.actor.role === 'rider' && req.actor.id !== id) throw forbidden('You can only see yourself');
    const { rows: [r] } = await ctx.db.query('SELECT * FROM riders WHERE id = $1', [id]);
    if (!r) throw notFound('Rider');
    const [pos, route] = await Promise.all([ctx.locations.position(id), riderRoute(ctx, id)]);
    return { id, online: pos?.online ?? false, capacity: r.capacity, load: r.load, route,
      location: pos && { lat: pos.lat, lng: pos.lng, at: new Date(pos.at).toISOString(), online: pos.online } };
  });
}
