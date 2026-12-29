import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HttpStatusError,
  buildApp,
  parseSortParam,
  type AppInstance,
} from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { decryptTotpSecret } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required for security tests`);
  }
  return val;
}

function extractCookieValue(raw: string | string[] | undefined, name: string): string {
  const setCookie = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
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
  return generateTotp(decryptTotpSecret(encrypted, totpKey));
}

describe('Milestone 1 Feature 4: Auth & API security hardening (Tests 16, 20, 63, 64, 66, 67, 68)', () => {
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

  it('Tests 16, 20 & 63: blocks unauthenticated /me, learner /ops/status, and CSRF/Origin bypasses on logout', async () => {
    const unauthMe = await app.inject({ method: 'GET', url: '/api/v1/me' });
    expect(unauthMe.statusCode).toBe(401);

    const code = await getTotpCodeForAlias(pools, 'L027', totpKey);
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: { alias: 'L027', password: 'Demo!Learner027#2026', totp_code: code },
    });
    expect(loginRes.statusCode).toBe(200);
    const sid = extractCookieValue(loginRes.headers['set-cookie'], 'lt_sid');
    const csrf = (loginRes.json() as { csrf_token: string }).csrf_token;

    // Learner calling operator route -> 403
    const learnerOps = await app.inject({
      method: 'GET',
      url: '/api/v1/ops/status',
      headers: { cookie: `lt_sid=${sid}` },
    });
    expect(learnerOps.statusCode).toBe(403);

    // Test 63: Missing X-CSRF-Token -> 403
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/session/logout',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
      },
    });
    expect(missingCsrf.statusCode).toBe(403);

    // Test 63: Mismatched X-CSRF-Token -> 403
    const badCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/session/logout',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': 'invalid_csrf_token_value',
      },
    });
    expect(badCsrf.statusCode).toBe(403);

    // Test 63: Foreign Origin -> 403
    const foreignOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/session/logout',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://evil.example',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': csrf,
      },
    });
    expect(foreignOrigin.statusCode).toBe(403);

    // Valid logout still works cleanly -> 204
    const validLogout = await app.inject({
      method: 'POST',
      url: '/api/v1/session/logout',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': csrf,
      },
    });
    expect(validLogout.statusCode).toBe(204);
  });

  it('Test 64: enforces brute-force lockout (429 + Retry-After) after 5 failed TOTP attempts', async () => {
    const targetAlias = 'INST_REVOKED';
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/session/login',
        payload: {
          alias: targetAlias,
          password: 'wrong-password',
          totp_code: '000000',
        },
      });
      expect(res.statusCode).toBe(401);
    }

    const lockedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: {
        alias: targetAlias,
        password: 'wrong-password',
        totp_code: '000000',
      },
    });
    expect(lockedRes.statusCode).toBe(429);
    const retryAfter = Number(lockedRes.headers['retry-after']);
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
    expect(lockedRes.json()).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });
  });

  it('Test 66 & 67: rejects extra properties, >16-level nested JSON (400), and >64 KiB payloads (413)', async () => {
    // Extra unexpected property -> 400 ErrorEnvelope
    const extraPropRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: {
        alias: 'INST01',
        password: 'Demo!Inst01#2026',
        totp_code: '123456',
        role: 'admin',
      },
    });
    expect(extraPropRes.statusCode).toBe(400);
    expect(extraPropRes.json()).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });

    // 50-level nested JSON -> 400 ErrorEnvelope
    let nested: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 50; i += 1) {
      nested = { child: nested };
    }
    const deepRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: nested,
    });
    expect(deepRes.statusCode).toBe(400);
    expect(deepRes.json()).toMatchObject({
      error: {
        code: 'INVALID_JSON_DEPTH',
      },
    });

    // > 64 KiB payload -> 413 ErrorEnvelope
    const oversizedPayload = JSON.stringify({
      alias: 'INST01',
      password: 'x'.repeat(66 * 1024),
      totp_code: '123456',
    });
    const largeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      headers: { 'content-type': 'application/json' },
      payload: oversizedPayload,
    });
    expect(largeRes.statusCode).toBe(413);
    expect(largeRes.json()).toMatchObject({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
      },
    });
  });

  it('Test 68: validates parseSortParam allowlist and rejects SQL injection payloads', () => {
    expect(parseSortParam(undefined, ['updated_at', 'priority_rank'], 'priority_rank')).toBe(
      'priority_rank',
    );
    expect(parseSortParam('updated_at', ['updated_at', 'priority_rank'], 'priority_rank')).toBe(
      'updated_at',
    );
    expect(() =>
      parseSortParam(
        'created_at;DROP TABLE alerts--',
        ['updated_at', 'priority_rank'],
        'priority_rank',
      ),
    ).toThrow(HttpStatusError);
  });

  it('omits /api/v1/session/login (404) when APP_ENV=pilot', async () => {
    const pilotApp = await buildApp({
      logger: false,
      appEnv: 'pilot',
      pools,
      sessionHashPepper: sessionPepper,
    });
    try {
      const res = await pilotApp.inject({
        method: 'POST',
        url: '/api/v1/session/login',
        payload: {
          alias: 'INST01',
          password: 'Demo!Inst01#2026',
          totp_code: '123456',
        },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({
        error: {
          code: 'NOT_FOUND',
        },
      });
    } finally {
      await pilotApp.close();
    }
  });

  it('writes redacted auth allow/deny records to audit_logs with zero secrets or tokens', async () => {
    const markerPassword = `SecretPass_${randomUUID()}`;
    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: {
        alias: 'INST01',
        password: markerPassword,
        totp_code: '999999',
      },
    });
    expect(badLogin.statusCode).toBe(401);

    const code = await getTotpCodeForAlias(pools, 'INST01', totpKey);
    const goodLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: {
        alias: 'INST01',
        password: 'Demo!Inst01#2026',
        totp_code: code,
      },
    });
    expect(goodLogin.statusCode).toBe(200);
    const sid = extractCookieValue(goodLogin.headers['set-cookie'], 'lt_sid');
    const csrf = (goodLogin.json() as { csrf_token: string }).csrf_token;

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

    const auditRows = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'operator', accountId: '10000000-0000-4000-8000-000000000008' },
      async (client) => {
        const res = await client.query<{
          actor_alias: string;
          action: string;
          resource_ref: string;
          decision: string;
          reason_code: string;
        }>(
          `SELECT actor_alias, action, resource_ref, decision, reason_code
           FROM audit_logs
           WHERE actor_alias = 'INST01'
             AND action IN ('session.login', 'session.logout')
           ORDER BY audit_id DESC
           LIMIT 10`,
        );
        return res.rows;
      },
    );

    expect(auditRows.some((r) => r.action === 'session.login' && r.decision === 'deny')).toBe(true);
    expect(auditRows.some((r) => r.action === 'session.login' && r.decision === 'allow')).toBe(
      true,
    );
    expect(auditRows.some((r) => r.action === 'session.logout' && r.decision === 'allow')).toBe(
      true,
    );

    const serialized = JSON.stringify(auditRows);
    expect(serialized).not.toContain(markerPassword);
    expect(serialized).not.toContain('Demo!Inst01#2026');
    expect(serialized).not.toContain(sid);
    expect(serialized).not.toContain(csrf);
  });
});
