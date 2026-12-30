import { buildApp } from './app.js';
import { parseServerConfig } from './config/env.js';
import { closePools, createPools } from './db/pools.js';
import { createAnalyticsWorkerHooks } from './worker/default-hooks.js';
import { startWorkerLoop } from './worker/loop.js';

async function main(): Promise<void> {
  const config = parseServerConfig(process.env);
  const pools = createPools(config.databaseUrl);
  const app = await buildApp({
    logger: config.appEnv !== 'test',
    config,
    pools,
  });
  const workerLoop = startWorkerLoop(pools, createAnalyticsWorkerHooks());

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutting down server');
    await workerLoop.stop();
    await app.close();
    await closePools(pools);
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({ host: config.host, port: config.port });
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'Server failed to start';
  console.error(message);
  process.exit(1);
});
