import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { compactActivityIntervals } from '../../apps/server/src/modules/activity/compaction.js';
import { decryptTotpSecret, hashSessionToken } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required for activity integration tests`);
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

async function loginLearner(
  app: AppInstance,
  pools: DbPools,
  alias: string,
  password: string,
  totpKey: string,
): Promise<{ sid: string; csrf: string; accountId: string }> {
  const acct = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'auth_bootstrap' },
    async (client) => {
      const res = await client.query<{ account_id: string; demo_totp_secret: string | null }>(
        'SELECT account_id, demo_totp_secret FROM accounts WHERE alias = $1',
        [alias],
      );
      return res.rows[0];
    },
  );
  if (!acct?.demo_totp_secret) {
    throw new Error(`Missing demo_totp_secret for ${alias}`);
  }

  const totpCode = await generateTotp(decryptTotpSecret(acct.demo_totp_secret, totpKey));
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/session/login',
    payload: { alias, password, totp_code: totpCode },
  });
  expect(loginRes.statusCode).toBe(200);

  const sid = extractCookieValue(loginRes.headers['set-cookie'], 'lt_sid');
  const csrf = (loginRes.json() as { csrf_token: string }).csrf_token;
  return { sid, csrf, accountId: acct.account_id };
}

describe('Milestone 2 Feature 2: Single-Clock Activity Ownership & 5-Min Compaction', () => {
  const databaseUrl = getRequiredEnv('DATABASE_URL');
  const totpKey = getRequiredEnv('DEMO_TOTP_ENCRYPTION_KEY');
  const sessionPepper = getRequiredEnv('SESSION_HASH_PEPPER');

  let pools: DbPools;
  let app: AppInstance;
  let learnerId: string;
  let enrAi101Id: string;
  let enrMl201Id: string;
  let foreignEnrId: string;

  beforeAll(async () => {
    pools = createPools(databaseUrl);
    app = await buildApp({
      logger: false,
      appEnv: 'test',
      pools,
      demoTotpEncryptionKey: totpKey,
      sessionHashPepper: sessionPepper,
    });

    const ids = await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      const lRes = await client.query<{ account_id: string }>(
        `SELECT account_id FROM accounts WHERE alias = 'L028'`,
      );
      const eRes = await client.query<{ source_enrollment_id: string; enrollment_id: string }>(
        `SELECT source_enrollment_id, enrollment_id
         FROM enrollments
         WHERE source_enrollment_id IN ('ENR028', 'ENR028_ML201', 'ENR027')`,
      );
      const map = new Map(eRes.rows.map((r) => [r.source_enrollment_id, r.enrollment_id]));
      return {
        learnerId: lRes.rows[0]?.account_id ?? '',
        enrAi101Id: map.get('ENR028') ?? '',
        enrMl201Id: map.get('ENR028_ML201') ?? '',
        foreignEnrId: map.get('ENR027') ?? '',
      };
    });
    learnerId = ids.learnerId;
    enrAi101Id = ids.enrAi101Id;
    enrMl201Id = ids.enrMl201Id;
    foreignEnrId = ids.foreignEnrId;
  });

  beforeEach(async () => {
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await client.query(`DELETE FROM activity_intervals WHERE learner_account_id = $1::uuid`, [
        learnerId,
      ]);
      await client.query(`DELETE FROM activity_owner WHERE learner_account_id = $1::uuid`, [
        learnerId,
      ]);
    });
  });

  afterAll(async () => {
    await app.close();
    await closePools(pools);
  });

  it('Tests 02, 03 & 16: enforces single account-level lease, takeover generation lock, stale 409, and rejects foreign enrollment', async () => {
    const l028 = await loginLearner(app, pools, 'L028', 'Demo!Learner#2026', totpKey);

    // Test 16: Cannot acquire lease for L027's enrollment
    const foreignLease = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        enrollment_id: foreignEnrId,
        tab_id: 'tab_foreign',
      },
    });
    expect(foreignLease.statusCode).toBe(404);

    // Acquire initial lease on AI101 (generation 1)
    const acq1 = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        enrollment_id: enrAi101Id,
        tab_id: 'tab_ai101',
      },
    });
    expect(acq1.statusCode).toBe(201);
    const lease1 = acq1.json() as { lease_id: string; generation: number; expires_at: string };
    expect(lease1.generation).toBe(1);

    // GET /api/v1/activity/owner reflects active lease
    const ownerRes = await app.inject({
      method: 'GET',
      url: '/api/v1/activity/owner',
      headers: { cookie: `lt_sid=${l028.sid}` },
    });
    expect(ownerRes.statusCode).toBe(200);
    expect(ownerRes.json()).toMatchObject({
      has_active_lease: true,
      enrollment_id: enrAi101Id,
      generation: 1,
      switch_required: true,
    });

    // Without takeover=true and with stale expected_generation, second tab receives 409
    const blockedAcq = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        enrollment_id: enrMl201Id,
        tab_id: 'tab_ml201',
        expected_generation: 0,
        takeover: false,
      },
    });
    expect(blockedAcq.statusCode).toBe(409);

    // Test 03: Takeover increments generation to 2 and closes prior lease
    const takeoverRes = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        enrollment_id: enrMl201Id,
        tab_id: 'tab_ml201',
        takeover: true,
      },
    });
    expect(takeoverRes.statusCode).toBe(201);
    const lease2 = takeoverRes.json() as { lease_id: string; generation: number };
    expect(lease2.generation).toBe(2);
    expect(lease2.lease_id).not.toBe(lease1.lease_id);

    // Stale generation-1 renewal returns 409
    const staleRenew = await app.inject({
      method: 'POST',
      url: `/api/v1/activity/leases/${lease1.lease_id}/renew`,
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        generation: 1,
        sequence: 1,
        signal_type: 'verified_interaction',
        client_elapsed_seconds: 30,
      },
    });
    expect(staleRenew.statusCode).toBe(409);

    // Close active lease cleanly -> 204
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/activity/leases/${lease2.lease_id}`,
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: { generation: 2 },
    });
    expect(delRes.statusCode).toBe(204);
  });

  it('Tests 05 & 39: rejects expired lease (>90s gap) with 409 and bounds inflated client_elapsed_seconds to server UTC / 90s cap', async () => {
    const l028 = await loginLearner(app, pools, 'L028', 'Demo!Learner#2026', totpKey);

    const acq = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        enrollment_id: enrAi101Id,
        tab_id: 'tab_cap',
      },
    });
    expect(acq.statusCode).toBe(201);
    const lease = acq.json() as { lease_id: string; generation: number };

    // Move last_renewed_at back by 45s while keeping lease active; send inflated client_elapsed_seconds=172800 (2 days)
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await client.query(
        `UPDATE activity_owner
         SET last_renewed_at = NOW() - INTERVAL '45 seconds'
         WHERE learner_account_id = $1::uuid`,
        [learnerId],
      );
    });

    const renewRes = await app.inject({
      method: 'POST',
      url: `/api/v1/activity/leases/${lease.lease_id}/renew`,
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        generation: lease.generation,
        sequence: 1,
        signal_type: 'verified_interaction',
        client_elapsed_seconds: 172800,
      },
    });
    expect(renewRes.statusCode).toBe(200);
    const renewBody = renewRes.json() as { credited_seconds: number; capped: boolean };
    expect(renewBody.credited_seconds).toBeGreaterThanOrEqual(44);
    expect(renewBody.credited_seconds).toBeLessThanOrEqual(90);
    expect(renewBody.capped).toBe(true);

    // Test 05: Expire lease > 90s -> renewal returns 409 and credits 0 backfilled time
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await client.query(
        `UPDATE activity_owner
         SET expires_at = NOW() - INTERVAL '5 seconds',
             last_renewed_at = NOW() - INTERVAL '120 seconds'
         WHERE learner_account_id = $1::uuid`,
        [learnerId],
      );
    });

    const expiredRenew = await app.inject({
      method: 'POST',
      url: `/api/v1/activity/leases/${lease.lease_id}/renew`,
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${l028.sid}`,
        'x-csrf-token': l028.csrf,
      },
      payload: {
        generation: lease.generation,
        sequence: 2,
        signal_type: 'verified_interaction',
        client_elapsed_seconds: 120,
      },
    });
    expect(expiredRenew.statusCode).toBe(409);
  });

  it('Test 62 & rate limit: activity renewals do NOT extend auth idle timeout and enforce 6/min 429 + Retry-After', async () => {
    const isolatedApp = await buildApp({
      logger: false,
      appEnv: 'test',
      pools,
      demoTotpEncryptionKey: totpKey,
      sessionHashPepper: sessionPepper,
    });
    try {
      const l028 = await loginLearner(isolatedApp, pools, 'L028', 'Demo!Learner#2026', totpKey);

      const acq = await isolatedApp.inject({
        method: 'POST',
        url: '/api/v1/activity/leases',
        headers: {
          host: '127.0.0.1:8443',
          origin: 'https://127.0.0.1:8443',
          cookie: `lt_sid=${l028.sid}`,
          'x-csrf-token': l028.csrf,
        },
        payload: {
          enrollment_id: enrAi101Id,
          tab_id: 'tab_rate',
        },
      });
      expect(acq.statusCode).toBe(201);
      const lease = acq.json() as { lease_id: string; generation: number };

      const tokenHash = hashSessionToken(l028.sid, sessionPepper);
      const beforeTouch = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'auth_bootstrap' },
        async (client) => {
          const res = await client.query<{ idle_expires_at: Date; last_auth_activity: Date }>(
            'SELECT idle_expires_at, last_auth_activity FROM sessions WHERE token_hash = $1',
            [tokenHash],
          );
          return res.rows[0]!;
        },
      );

      // Send 6 valid renewals within 1 minute (7th must hit 429 + Retry-After)
      for (let seq = 1; seq <= 6; seq += 1) {
        const r = await isolatedApp.inject({
          method: 'POST',
          url: `/api/v1/activity/leases/${lease.lease_id}/renew`,
          headers: {
            host: '127.0.0.1:8443',
            origin: 'https://127.0.0.1:8443',
            cookie: `lt_sid=${l028.sid}`,
            'x-csrf-token': l028.csrf,
          },
          payload: {
            generation: lease.generation,
            sequence: seq,
            signal_type: 'verified_interaction',
            client_elapsed_seconds: 1,
          },
        });
        expect(r.statusCode).toBe(200);
      }

      const rateLimited = await isolatedApp.inject({
        method: 'POST',
        url: `/api/v1/activity/leases/${lease.lease_id}/renew`,
        headers: {
          host: '127.0.0.1:8443',
          origin: 'https://127.0.0.1:8443',
          cookie: `lt_sid=${l028.sid}`,
          'x-csrf-token': l028.csrf,
        },
        payload: {
          generation: lease.generation,
          sequence: 7,
          signal_type: 'verified_interaction',
          client_elapsed_seconds: 1,
        },
      });
      expect(rateLimited.statusCode).toBe(429);
      expect(Number(rateLimited.headers['retry-after'])).toBeGreaterThan(0);

      // Test 62: Verify idle_expires_at and last_auth_activity were NOT extended by activity renewals
      const afterRenewals = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'auth_bootstrap' },
        async (client) => {
          const res = await client.query<{ idle_expires_at: Date; last_auth_activity: Date }>(
            'SELECT idle_expires_at, last_auth_activity FROM sessions WHERE token_hash = $1',
            [tokenHash],
          );
          return res.rows[0]!;
        },
      );
      expect(afterRenewals.idle_expires_at.getTime()).toBe(beforeTouch.idle_expires_at.getTime());
      expect(afterRenewals.last_auth_activity.getTime()).toBe(
        beforeTouch.last_auth_activity.getTime(),
      );

      // Simulate > 30m idle: /me returns 401
      await withRlsTransaction(pools.academicWrites, { role: 'auth_bootstrap' }, async (client) => {
        await client.query(
          `UPDATE sessions SET idle_expires_at = NOW() - INTERVAL '1 second' WHERE token_hash = $1`,
          [tokenHash],
        );
      });
      const meAfterIdle = await isolatedApp.inject({
        method: 'GET',
        url: '/api/v1/me',
        headers: { cookie: `lt_sid=${l028.sid}` },
      });
      expect(meAfterIdle.statusCode).toBe(401);
    } finally {
      await isolatedApp.close();
    }
  });

  it('Test 75: compacts 10 sequential 30s intervals (300s) into 1 compacted row with exact 300s conservation', async () => {
    const sessionId = randomUUID();
    const baseMs = Date.parse('2026-12-20T10:00:00.000Z');

    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      for (let i = 0; i < 10; i += 1) {
        const startIso = new Date(baseMs + i * 30_000).toISOString();
        const endIso = new Date(baseMs + (i + 1) * 30_000).toISOString();
        await client.query(
          `INSERT INTO activity_intervals (
             learner_account_id, enrollment_id, session_id, generation,
             active_range, credited_seconds, signal_quality, compacted
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 1,
             tstzrange($4::timestamptz, $5::timestamptz, '[)'),
             30, 'verified_interaction', FALSE
           )`,
          [learnerId, enrAi101Id, sessionId, startIso, endIso],
        );
      }

      const summary = await compactActivityIntervals(client, learnerId);
      expect(summary).toEqual({
        compactedGroups: 1,
        compactedRowsDeleted: 10,
        compactedRowsInserted: 1,
      });

      const rowsRes = await client.query<{
        credited_seconds: number;
        compacted: boolean;
        range_start: Date;
        range_end: Date;
      }>(
        `SELECT
           credited_seconds,
           compacted,
           lower(active_range) AS range_start,
           upper(active_range) AS range_end
         FROM activity_intervals
         WHERE learner_account_id = $1::uuid`,
        [learnerId],
      );
      expect(rowsRes.rows).toHaveLength(1);
      expect(rowsRes.rows[0]?.compacted).toBe(true);
      expect(rowsRes.rows[0]?.credited_seconds).toBe(300);
      expect(rowsRes.rows[0]?.range_start.toISOString()).toBe('2026-12-20T10:00:00.000Z');
      expect(rowsRes.rows[0]?.range_end.toISOString()).toBe('2026-12-20T10:05:00.000Z');
    });
  });
});
