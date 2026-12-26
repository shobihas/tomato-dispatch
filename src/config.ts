const prod = process.env.NODE_ENV === 'production';

function secret(name: string, devDefault: string): string {
  const v = process.env[name];
  if (v) return v;
  if (prod) throw new Error(`${name} must be set in production`);
  return devDefault;
}
function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

export function loadConfig() {
  return {
    port: num('PORT', 3000),
    host: process.env.HOST ?? '0.0.0.0',
    databaseUrl: secret('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/tomato'),
    databaseSsl: process.env.DATABASE_SSL === 'true',
    dbPoolSize: num('DB_POOL_SIZE', 20),
    redisUrl: secret('REDIS_URL', 'redis://localhost:6379'),
    jwtSecret: secret('JWT_SECRET', 'dev-only-jwt-secret'),
    webhookSecret: secret('WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
    webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
    evalHooks: process.env.EVAL_HOOKS === 'true',
    /** Lets the website pay through a built-in mock provider. Follows the test hooks unless set. */
    mockPayments: (process.env.MOCK_PAYMENTS ?? process.env.EVAL_HOOKS) === 'true',
    adminEmail: process.env.ADMIN_EMAIL,
    adminPassword: process.env.ADMIN_PASSWORD,
    logLevel: process.env.LOG_LEVEL ?? 'info',
    /** Reverse proxies in front of the app; needed to read the client IP safely. */
    trustProxyHops: num('TRUST_PROXY_HOPS', prod ? 1 : 0),
    rateLimits: process.env.RATE_LIMITS !== 'false',

    workerConcurrency: num('WORKER_CONCURRENCY', 8),
    offerTtlSec: num('OFFER_TTL_SEC', 30),
    riderOfflineSec: num('RIDER_OFFLINE_SEC', 60),
    dispatchRadiusM: num('DISPATCH_RADIUS_M', 5000),
    surgeRadiusM: num('SURGE_RADIUS_M', 8000),
    /** Wait before offering the same order to a rider who already let it lapse. */
    reofferCooldownSec: num('REOFFER_COOLDOWN_SEC', 10),

    anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || undefined,
    aiModel: process.env.AI_MODEL ?? 'claude-opus-5-6',
  };
}
export type Config = ReturnType<typeof loadConfig>;
