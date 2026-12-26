import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type RawReplyDefaultExpression, type RawRequestDefaultExpression, type RawServerDefault } from 'fastify';
import { authRoutes } from './api/auth.ts';
import { evalRoutes, opsRoutes, paymentRoutes, supportRoutes } from './api/misc.ts';
import { orderRoutes } from './api/orders.ts';
import { riderRoutes } from './api/riders.ts';
import { webRoutes } from './api/web.ts';
import type { Config } from './config.ts';
import { closeContext, createContext, type Ctx } from './context.ts';
import { dispatchOrder, expireOffer } from './dispatch.ts';
import { AppError, badRequest } from './errors.ts';
import { Worker } from './queue.ts';
import { seedAdmin } from './seed.ts';

export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, TypeBoxTypeProvider>;

export async function buildApp(cfg: Config): Promise<{ app: App; ctx: Ctx }> {
  const app: App = Fastify({
    // Logs leave out query strings, which may hold a tracking token.
    logger: { level: cfg.logLevel, serializers: { req: (r) => ({ method: r.method, url: r.url?.split('?')[0], ip: r.ip }) } },
    trustProxy: cfg.trustProxyHops ? (_address: string, hop: number) => hop < cfg.trustProxyHops : false,
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  const ctx = await createContext(cfg, app.log);
  await seedAdmin(ctx);

  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  // Keep the exact bytes: webhook signatures cover the raw body. An empty body is fine for e.g. accept.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    req.rawBody = body;
    if (body.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(badRequest('The body is not valid JSON'));
    }
  });

  app.setErrorHandler((err: any, req, reply) => {
    let e: AppError;
    if (err instanceof AppError) e = err;
    else if (err.validation) {
      e = badRequest(`Invalid ${err.validationContext}`, err.validation.map((v: any) => ({
        field: v.instancePath?.replace(/^\//, '').replaceAll('/', '.') || v.params?.missingProperty || v.params?.requiredProperties?.[0] || null, message: v.message })));
    } else if (err.statusCode >= 400 && err.statusCode < 500) e = new AppError(err.statusCode, err.statusCode === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST', err.message);
    else {
      req.log.error({ err }, 'unhandled error');
      e = new AppError(500, 'INTERNAL', 'Something went wrong');
    }
    reply.code(e.status).send({ error: { code: e.code, message: e.message, ...(e.details !== undefined && { details: e.details }), request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } });
  });

  // Tokens travel in headers, not cookies, so any origin may call the API.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      return reply.headers({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key' }).code(204).send();
    }
  });

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato dispatch API', version: '1.0.0',
        description: 'Orders, rider dispatch and live tracking. Every error has the shape {"error": {"code", "message", "details?", "request_id"}}.' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  const streams = new Set<() => void>();
  authRoutes(app, ctx);
  orderRoutes(app, ctx, streams);
  riderRoutes(app, ctx);
  paymentRoutes(app, ctx);
  supportRoutes(app, ctx);
  opsRoutes(app, ctx);
  if (cfg.evalHooks) evalRoutes(app, ctx);

  app.get('/health', { schema: { tags: ['ops'], summary: 'Checks Postgres and Redis' } }, async (_req, reply) => {
    const [db, redis] = await Promise.allSettled([ctx.db.query('SELECT 1'), ctx.redis.ping()]);
    const ok = db.status === 'fulfilled' && redis.status === 'fulfilled';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres: db.status === 'fulfilled', redis: redis.status === 'fulfilled' });
  });
  await webRoutes(app, ctx);

  const worker = new Worker(ctx, { dispatch: dispatchOrder, expire_offer: expireOffer });
  app.addHook('onReady', () => worker.start());
  app.addHook('preClose', async () => { for (const close of streams) close(); });
  app.addHook('onClose', async () => {
    await worker.stop();
    await closeContext(ctx);
  });
  return { app, ctx };
}
