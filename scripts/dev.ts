// npm run dev: the whole system on localhost:3000 with throwaway databases and the test hooks on.
import { startInfra } from './infra.ts';

const infra = await startInfra();
Object.assign(process.env, { DATABASE_URL: infra.databaseUrl, REDIS_URL: infra.redisUrl, EVAL_HOOKS: 'true' });
process.env.ADMIN_EMAIL ??= 'admin@tomato.test';
process.env.ADMIN_PASSWORD ??= 'admin-dev-only';
process.env.LOG_LEVEL ??= 'warn';
const { buildApp } = await import('../src/app.ts');
const { loadConfig } = await import('../src/config.ts');
const cfg = loadConfig();
const { app } = await buildApp(cfg);
await app.listen({ port: cfg.port, host: '127.0.0.1' });
console.log(`Tomato is running on http://localhost:${cfg.port}/docs`);
process.once('SIGINT', async () => {
  await app.close();
  await infra.stop();
  process.exit(0);
});
