import { buildApp } from './app.js';
import { parseServerConfig } from './config/env.js';

async function main(): Promise<void> {
  const config = parseServerConfig(process.env);
  const app = await buildApp({
    logger: config.appEnv !== 'test',
    appEnv: config.appEnv,
    dockerLoopbackPublish: config.dockerLoopbackPublish,
    tlsCertPath: config.tlsCertPath,
    tlsKeyPath: config.tlsKeyPath,
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutting down server');
    await app.close();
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
