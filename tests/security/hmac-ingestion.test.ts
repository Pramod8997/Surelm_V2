import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { decryptTotpSecret } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required for HMAC security tests`);
  }
  return val;
}

function signHeaders(
  serviceId: string,
  secret: string,
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000),
  nonce = randomUUID(),
): Record<string, string> {
  const ts = String(timestampSec);
  const sigHex = createHmac('sha256', secret).update(`${ts}.${nonce}.${rawBody}`).digest('hex');
  return {
    'content-type': 'application/json',
    'x-lms-service-id': serviceId,
    'x-lms-timestamp': ts,
    'x-lms-nonce': nonce,
    'x-lms-signature': `v1=${sigHex}`,
  };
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

describe('Milestone 2 Feature 1: HMAC service auth, replay, scope & schema guards (Tests 17, 20, 21, 43)', () => {
  const databaseUrl = getRequiredEnv('DATABASE_URL');
  const totpKey = getRequiredEnv('DEMO_TOTP_ENCRYPTION_KEY');
  const sessionPepper = getRequiredEnv('SESSION_HASH_PEPPER');
  const lms01Secret = getRequiredEnv('LMS_HMAC_SECRET_LMS01');
  const lms02Secret = 'test_lms02_hmac_secret_value';

  const runSuffix = randomUUID().slice(0, 8);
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
      lmsSecrets: {
        'LMS-01': lms01Secret,
        'LMS-02': lms02Secret,
      },
    });
  });

  afterAll(async () => {
    await app.close();
    await closePools(pools);
  });

  it('Test 20: rejects browser session cookie (lt_sid) on /api/v1/integrations/events with 403', async () => {
    const encrypted = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'auth_bootstrap' },
      async (client) => {
        const res = await client.query<{ demo_totp_secret: string | null }>(
          'SELECT demo_totp_secret FROM accounts WHERE alias = $1',
          ['L027'],
        );
        return res.rows[0]?.demo_totp_secret ?? null;
      },
    );
    const totp = await generateTotp(decryptTotpSecret(encrypted!, totpKey));
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/session/login',
      payload: { alias: 'L027', password: 'Demo!Learner027#2026', totp_code: totp },
    });
    expect(loginRes.statusCode).toBe(200);
    const sid = extractCookieValue(loginRes.headers['set-cookie'], 'lt_sid');

    const body = JSON.stringify({
      event_id: `evt_sec_cookie_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: 'S_SEC',
      occurred_at: '2026-12-20T10:00:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics' },
    });

    // Reject even when valid HMAC headers are also present alongside lt_sid
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: {
        ...signHeaders('LMS-01', lms01Secret, body),
        cookie: `lt_sid=${sid}`,
      },
      payload: body,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: { code: 'FORBIDDEN_BROWSER_AUTH' },
    });
  });

  it('Test 21: rejects invalid HMAC, expired timestamp (>300s), and replayed nonce with 401', async () => {
    const body = JSON.stringify({
      event_id: `evt_sec_hmac_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: 'S_SEC',
      occurred_at: '2026-12-20T10:00:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics' },
    });

    // Bad signature
    const badSigHeaders = signHeaders('LMS-01', 'wrong_secret', body);
    const badSigRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: badSigHeaders,
      payload: body,
    });
    expect(badSigRes.statusCode).toBe(401);

    // Expired timestamp (>300s skew)
    const staleTs = Math.floor(Date.now() / 1000) - 360;
    const staleHeaders = signHeaders('LMS-01', lms01Secret, body, staleTs);
    const staleRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: staleHeaders,
      payload: body,
    });
    expect(staleRes.statusCode).toBe(401);

    // Replayed nonce
    const nonce = randomUUID();
    const firstHeaders = signHeaders('LMS-01', lms01Secret, body, undefined, nonce);
    const firstRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: firstHeaders,
      payload: body,
    });
    expect(firstRes.statusCode).toBe(202);

    const replayHeaders = signHeaders('LMS-01', lms01Secret, body, undefined, nonce);
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: replayHeaders,
      payload: body,
    });
    expect(replayRes.statusCode).toBe(401);
  });

  it('Tests 17 & 43: rejects LMS-02 on unassigned AI101 (403) and unknown schema_version (422)', async () => {
    const unauthorizedBody = JSON.stringify({
      event_id: `evt_sec_unauth_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: 'S_SEC',
      occurred_at: '2026-12-20T10:00:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics' },
    });

    const unauthRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signHeaders('LMS-02', lms02Secret, unauthorizedBody),
      payload: unauthorizedBody,
    });
    expect(unauthRes.statusCode).toBe(403);

    const badSchemaBody = JSON.stringify({
      event_id: `evt_sec_schema_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: 'S_SEC',
      occurred_at: '2026-12-20T10:00:00.000Z',
      schema_version: 99,
      payload: { lesson_id: 'rag_basics' },
    });

    const badSchemaRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signHeaders('LMS-01', lms01Secret, badSchemaBody),
      payload: badSchemaBody,
    });
    expect(badSchemaRes.statusCode).toBe(422);
  });
});
