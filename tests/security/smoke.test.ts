import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { parseServerConfig } from '../../apps/server/src/config/env.js';

const VALID_HEX_64 = 'b'.repeat(64);
const VALID_DB_URL = 'postgres://learntrace_app:test_pw@127.0.0.1:5432/learntrace';

describe('Milestone 0 security smoke checks', () => {
  it('rejects non-loopback HOST in local_demo unless DOCKER_LOOPBACK_PUBLISH=127.0.0.1', () => {
    expect(() =>
      parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: '0.0.0.0',
        DATABASE_URL: VALID_DB_URL,
        DEMO_TOTP_ENCRYPTION_KEY: VALID_HEX_64,
      }),
    ).toThrow(/loopback/);

    const dockerLoopback = parseServerConfig({
      APP_ENV: 'local_demo',
      HOST: '0.0.0.0',
      DOCKER_LOOPBACK_PUBLISH: '127.0.0.1',
      DATABASE_URL: VALID_DB_URL,
      DEMO_TOTP_ENCRYPTION_KEY: VALID_HEX_64,
    });
    expect(dockerLoopback.host).toBe('0.0.0.0');

    for (const loopbackHost of ['127.0.0.1', '::1', 'localhost']) {
      const cfg = parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: loopbackHost,
        DATABASE_URL: VALID_DB_URL,
        DEMO_TOTP_ENCRYPTION_KEY: VALID_HEX_64,
      });
      expect(cfg.host).toBe(loopbackHost);
    }
  });

  it('rejects DEMO_SEED_DATABASE_URL when APP_ENV is pilot or test', () => {
    expect(() =>
      parseServerConfig({
        APP_ENV: 'pilot',
        HOST: '0.0.0.0',
        DATABASE_URL: VALID_DB_URL,
        DEMO_SEED_DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/DEMO_SEED_DATABASE_URL/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'test',
        HOST: '127.0.0.1',
        DATABASE_URL: VALID_DB_URL,
        DEMO_SEED_DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/DEMO_SEED_DATABASE_URL/);
  });

  describe('HTTP security headers & error envelope hygiene', () => {
    let appPromise: ReturnType<typeof buildApp> | undefined;

    afterAll(async () => {
      if (appPromise !== undefined) {
        const app = await appPromise;
        await app.close();
      }
    });

    it('returns 200 on GET /healthz without stack traces or server headers', async () => {
      appPromise = buildApp({ logger: false });
      const app = await appPromise;

      const healthRes = await app.inject({
        method: 'GET',
        url: '/healthz',
      });

      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json()).toEqual({ status: 'ok' });
      expect(healthRes.headers['server']).toBeUndefined();
      expect(healthRes.headers['x-powered-by']).toBeUndefined();
      expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
      expect(healthRes.headers['content-security-policy']).toContain("default-src 'self'");
      expect(healthRes.body).not.toMatch(/stack|node_modules|apps\/server/i);

      const notFoundRes = await app.inject({
        method: 'GET',
        url: '/api/v1/does-not-exist',
      });

      expect(notFoundRes.statusCode).toBe(404);
      expect(notFoundRes.headers['server']).toBeUndefined();
      expect(notFoundRes.headers['x-powered-by']).toBeUndefined();
      expect(notFoundRes.json()).toMatchObject({
        error: {
          code: 'NOT_FOUND',
          message: 'Resource not found.',
          invalid_fields: [],
        },
      });
      expect(notFoundRes.body).not.toMatch(/stack|node_modules|apps\/server/i);
    });
  });
});
