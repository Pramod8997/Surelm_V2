import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { decryptTotpSecret, hashSessionToken } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required for auth integration tests`);
  }
  return val;
}

function extractSetCookieHeader(raw: string | string[] | undefined): string {
  if (!raw) {
    throw new Error('Missing Set-Cookie header');
  }
  return Array.isArray(raw) ? (raw[0] ?? '') : raw;
}

function extractCookieValue(setCookie: string, name: string): string {
  const prefix = `${name}=`;
  const firstSegment = setCookie.split(';')[0] ?? '';
  if (!firstSegment.startsWith(prefix)) {
    throw new Error(`Expected cookie ${name}, got: ${setCookie}`);
  }
  return decodeURIComponent(firstSegment.slice(prefix.length));
}

async function getTotpCodeForAlias(
  pools: DbPools,
  alias: string,
  totpKey: string,
): Promise<string> {
  const encrypted = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'auth_bootstrap' },
    async (client) => {
      const res = await client.query<{ demo_totp_secret: string | null }>(
        'SELECT demo_totp_secret FROM accounts WHERE alias = $1',
        [alias],
      );
      return res.rows[0]?.demo_totp_secret ?? null;
    },
  );
  if (!encrypted) {
    throw new Error(`Missing demo_totp_secret for ${alias}`);
  }
  const secret = decryptTotpSecret(encrypted, totpKey);
  return generateTotp(secret);
}

describe('Milestone 1 Feature 4: Fastify auth, sessions, /me, /readyz, and /ops/status', () => {
  const databaseUrl = getRequiredEnv('DATABASE_URL');
  const totpKey = getRequiredEnv('DEMO_TOTP_ENCRYPTION_KEY');
  const sessionPepper = getRequiredEnv('SESSION_HASH_PEPPER');

  let pools: DbPools;
  let app: AppInstance;

  beforeAll(async () => {
    pools = createPools(databaseUrl);
    app = await buildApp({
      logger: false,
      appEnv: 'test',
      pools,
      demoTotpEncryptionKey: totpKey,
      sessionHashPepper: sessionPepper,
    });
  });

  afterAll(async () => {
    await app.close();
    await closePools(pools);
  });

  it('returns 200 on GET /readyz when PostgreSQL 16 is reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
  });

  it('completes login -> /me -> logout lifecycle with strict cookie attributes and invalidates session on logout', async () => {
    const totpCode = await getTotpCodeForAlias(pools, 'INST01', totpKey);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      headers: { host: '127.0.0.1:8443' },
      payload: {
        alias: 'INST01',
        password: 'Demo!Inst01#2026',
        totp_code: totpCode,
      },
    });

    expect(loginRes.statusCode).toBe(200);
    const loginBody = loginRes.json() as { alias: string; role: string; csrf_token: string };
    expect(loginBody.alias).toBe('INST01');
    expect(loginBody.role).toBe('instructor');
    expect(loginBody.csrf_token).toMatch(/^[A-Za-z0-9_-]{32,}$/);

    const setCookie = extractSetCookieHeader(loginRes.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toMatch(/;\s*Domain=/i);

    const sid = extractCookieValue(setCookie, 'lt_sid');

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: {
        host: '127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
      },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toEqual({
      alias: 'INST01',
      app_env: 'test',
      roles: ['instructor'],
      cohorts: [
        {
          cohort_id: '32000000-0000-4000-8000-000000000001',
          cohort_code: 'AI101-2026-F1',
        },
      ],
      enrollments: [],
      scopes: ['alerts:read', 'alerts:decide', 'interventions:write', 'heatmap:read'],
      csrf_token: loginBody.csrf_token,
    });

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/logout',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': loginBody.csrf_token,
      },
    });
    expect(logoutRes.statusCode).toBe(204);

    const afterLogoutMe = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: {
        host: '127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
      },
    });
    expect(afterLogoutMe.statusCode).toBe(401);
  });

  it('rotates lt_sid and csrf_token on re-login', async () => {
    const code1 = await getTotpCodeForAlias(pools, 'INST02', totpKey);
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: { alias: 'INST02', password: 'Demo!Inst02#2026', totp_code: code1 },
    });
    expect(res1.statusCode).toBe(200);
    const sid1 = extractCookieValue(extractSetCookieHeader(res1.headers['set-cookie']), 'lt_sid');
    const csrf1 = (res1.json() as { csrf_token: string }).csrf_token;

    const code2 = await getTotpCodeForAlias(pools, 'INST02', totpKey);
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: { alias: 'INST02', password: 'Demo!Inst02#2026', totp_code: code2 },
    });
    expect(res2.statusCode).toBe(200);
    const sid2 = extractCookieValue(extractSetCookieHeader(res2.headers['set-cookie']), 'lt_sid');
    const csrf2 = (res2.json() as { csrf_token: string }).csrf_token;

    expect(sid2).not.toBe(sid1);
    expect(csrf2).not.toBe(csrf1);

    // Clean up both sessions via logout
    for (const [sid, csrf] of [
      [sid1, csrf1],
      [sid2, csrf2],
    ]) {
      await app.inject({
        method: 'POST',
        url: '/api/v1/session/logout',
        headers: {
          host: '127.0.0.1:8443',
          origin: 'https://127.0.0.1:8443',
          cookie: `lt_sid=${sid}`,
          'x-csrf-token': csrf,
        },
      });
    }
  });

  it('rejects sessions past 30-minute idle expiry and 8-hour absolute expiry with 401', async () => {
    const code = await getTotpCodeForAlias(pools, 'L027', totpKey);
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: { alias: 'L027', password: 'Demo!Learner027#2026', totp_code: code },
    });
    expect(loginRes.statusCode).toBe(200);
    const sid = extractCookieValue(
      extractSetCookieHeader(loginRes.headers['set-cookie']),
      'lt_sid',
    );
    const tokenHash = hashSessionToken(sid, sessionPepper);

    // Simulate 31-minute idle timeout
    await withRlsTransaction(pools.academicWrites, { role: 'auth_bootstrap' }, async (client) => {
      await client.query(
        `UPDATE sessions
         SET idle_expires_at = NOW() - interval '1 minute'
         WHERE token_hash = $1`,
        [tokenHash],
      );
    });

    const idleExpiredRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: `lt_sid=${sid}` },
    });
    expect(idleExpiredRes.statusCode).toBe(401);

    // Restore idle_expires_at to future, but expire 8-hour absolute_expires_at
    await withRlsTransaction(pools.academicWrites, { role: 'auth_bootstrap' }, async (client) => {
      await client.query(
        `UPDATE sessions
         SET idle_expires_at = NOW() + interval '30 minutes',
             absolute_expires_at = NOW() - interval '1 minute'
         WHERE token_hash = $1`,
        [tokenHash],
      );
    });

    const absExpiredRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { cookie: `lt_sid=${sid}` },
    });
    expect(absExpiredRes.statusCode).toBe(401);
  });

  it('enforces operator RBAC on GET /api/v1/ops/status (200 for OPS01, 403 for L027 and INST01)', async () => {
    const loginAndGetCookie = async (alias: string, password: string) => {
      const code = await getTotpCodeForAlias(pools, alias, totpKey);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/session/login',
        payload: { alias, password, totp_code: code },
      });
      expect(res.statusCode).toBe(200);
      const sid = extractCookieValue(extractSetCookieHeader(res.headers['set-cookie']), 'lt_sid');
      const csrf = (res.json() as { csrf_token: string }).csrf_token;
      return { sid, csrf };
    };

    const ops = await loginAndGetCookie('OPS01', 'Demo!Ops01#2026');
    const learner = await loginAndGetCookie('L027', 'Demo!Learner027#2026');
    const inst = await loginAndGetCookie('INST01', 'Demo!Inst01#2026');

    const opsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/ops/status',
      headers: { cookie: `lt_sid=${ops.sid}` },
    });
    expect(opsRes.statusCode).toBe(200);
    const opsBody = opsRes.json<{
      status: string;
      database: string;
      queue_counts: Record<string, number>;
    }>();
    expect(opsBody.status).toBe('ok');
    expect(opsBody.database).toBe('connected');
    const queueValues = Object.values(opsBody.queue_counts);
    expect(queueValues.length).toBeGreaterThan(0);
    for (const count of queueValues) {
      expect(Number.isInteger(count) && count >= 0).toBe(true);
    }

    for (const denied of [learner, inst]) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/ops/status',
        headers: { cookie: `lt_sid=${denied.sid}` },
      });
      expect(res.statusCode).toBe(403);
    }

    for (const session of [ops, learner, inst]) {
      await app.inject({
        method: 'POST',
        url: '/api/v1/session/logout',
        headers: {
          host: '127.0.0.1:8443',
          origin: 'https://127.0.0.1:8443',
          cookie: `lt_sid=${session.sid}`,
          'x-csrf-token': session.csrf,
        },
      });
    }
  });
});
