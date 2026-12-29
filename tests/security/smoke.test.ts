import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { parseServerConfig } from '../../apps/server/src/config/env.js';

const VALID_HEX_64 = 'b'.repeat(64);
const VALID_DB_URL = 'postgres://learntrace_app:test_pw@127.0.0.1:5432/learntrace';

describe('Milestone 0 & 1 security smoke checks', () => {
  const appsToClose: AppInstance[] = [];
  const tempDirsToRemove: string[] = [];

  afterAll(async () => {
    await Promise.all(appsToClose.map((app) => app.close()));
    await Promise.all(tempDirsToRemove.map((dir) => rm(dir, { recursive: true, force: true })));
  });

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

  it('returns 200 on GET /healthz with strict CSP and no stack traces or server headers', async () => {
    const app = await buildApp({
      logger: false,
      webDistDir: path.join(os.tmpdir(), `learntrace-nonexistent-${Date.now()}`),
    });
    appsToClose.push(app);

    const healthRes = await app.inject({
      method: 'GET',
      url: '/healthz',
    });

    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toEqual({ status: 'ok' });
    expect(healthRes.headers['server']).toBeUndefined();
    expect(healthRes.headers['x-powered-by']).toBeUndefined();
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    const csp = String(healthRes.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain('upgrade-insecure-requests');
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

  it('enforces loopback Host header under DOCKER_LOOPBACK_PUBLISH=127.0.0.1 in local_demo', async () => {
    const app = await buildApp({
      logger: false,
      appEnv: 'local_demo',
      dockerLoopbackPublish: '127.0.0.1',
      webDistDir: path.join(os.tmpdir(), `learntrace-nonexistent-host-${Date.now()}`),
    });
    appsToClose.push(app);

    for (const validHost of [
      'localhost',
      'localhost:8443',
      '127.0.0.1',
      '127.0.0.1:8443',
      '[::1]',
      '[::1]:8443',
    ]) {
      const okRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: validHost },
      });
      expect(okRes.statusCode).toBe(200);
    }

    for (const invalidHost of [
      ' ',
      'evil.example.com',
      'evil.example.com:8443',
      '127.0.0.1.evil.com',
      '0.0.0.0:8443',
      '192.168.1.10:8443',
      'localhost:70000',
    ]) {
      const badRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: invalidHost },
      });
      expect(badRes.statusCode).toBe(403);
      expect(badRes.headers['server']).toBeUndefined();
      expect(badRes.headers['x-powered-by']).toBeUndefined();
      expect(badRes.json()).toMatchObject({
        error: {
          code: 'FORBIDDEN_HOST',
          invalid_fields: [],
        },
      });
    }
  });

  it('serves built SPA assets and fallback while keeping /api/* 404 JSON envelopes', async () => {
    const tempDist = await mkdtemp(path.join(os.tmpdir(), 'learntrace-web-dist-'));
    tempDirsToRemove.push(tempDist);

    await mkdir(path.join(tempDist, 'assets'), { recursive: true });
    await writeFile(
      path.join(tempDist, 'index.html'),
      '<!doctype html><html><body><main>SureLM LearnTrace V2</main></body></html>',
      'utf8',
    );
    await writeFile(path.join(tempDist, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

    const app = await buildApp({
      logger: false,
      webDistDir: tempDist,
    });
    appsToClose.push(app);

    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers['content-type']).toContain('text/html');
    expect(rootRes.body).toContain('SureLM LearnTrace V2');

    const assetRes = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.body).toContain('console.log("ok");');

    const spaRouteRes = await app.inject({ method: 'GET', url: '/cohorts/ai101/queue' });
    expect(spaRouteRes.statusCode).toBe(200);
    expect(spaRouteRes.headers['content-type']).toContain('text/html');
    expect(spaRouteRes.body).toContain('SureLM LearnTrace V2');

    const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toEqual({ status: 'ok' });

    const api404Res = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    expect(api404Res.statusCode).toBe(404);
    expect(api404Res.headers['content-type']).toContain('application/json');
    expect(api404Res.json()).toMatchObject({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        invalid_fields: [],
      },
    });

    const postRoute404Res = await app.inject({ method: 'POST', url: '/cohorts/ai101/queue' });
    expect(postRoute404Res.statusCode).toBe(404);
    expect(postRoute404Res.json()).toMatchObject({
      error: {
        code: 'NOT_FOUND',
      },
    });
  });
});
