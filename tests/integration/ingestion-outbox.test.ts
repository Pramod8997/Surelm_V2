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
    throw new Error(`${name} environment variable is required for ingestion integration tests`);
  }
  return val;
}

function signLmsRequest(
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

async function loginAsLearner(
  app: AppInstance,
  pools: DbPools,
  alias: string,
  password: string,
  totpKey: string,
): Promise<{ sid: string; csrf: string }> {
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
  const totp = await generateTotp(decryptTotpSecret(encrypted, totpKey));
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/session/login',
    payload: { alias, password, totp_code: totp },
  });
  expect(res.statusCode).toBe(200);
  const sid = extractCookieValue(res.headers['set-cookie'], 'lt_sid');
  const csrf = (res.json() as { csrf_token: string }).csrf_token;
  return { sid, csrf };
}

describe('Milestone 2 Feature 1: Transactional outbox ingestion, idempotency, receipts & corrections', () => {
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

  it('Tests 01, 04 & 11: isolates lesson_launched across AI101 and ML201 and deduplicates reloads', async () => {
    const bodyAi101 = JSON.stringify({
      event_id: `evt_m2_l1_ai_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_L1_${runSuffix}`,
      occurred_at: '2026-12-20T10:00:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics', lesson_version: 1 },
    });

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, bodyAi101),
      payload: bodyAi101,
    });
    expect(res1.statusCode).toBe(202);

    // Reload / duplicate tab with new event_id reuses same (enrollment_id, lesson_id) row
    const bodyAi101Reload = JSON.stringify({
      event_id: `evt_m2_l1_ai_reload_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_L1_${runSuffix}`,
      occurred_at: '2026-12-20T10:05:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics', lesson_version: 1 },
    });
    const resReload = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, bodyAi101Reload),
      payload: bodyAi101Reload,
    });
    expect(resReload.statusCode).toBe(202);

    // Second course ML201 for L027 via LMS-02
    const bodyMl201 = JSON.stringify({
      event_id: `evt_m2_l1_ml_${runSuffix}`,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027_ML201',
      course_id: 'ML201',
      session_id: `S_L1_${runSuffix}`,
      occurred_at: '2026-12-20T10:01:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'optim_basics', lesson_version: 1 },
    });
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-02', lms02Secret, bodyMl201),
      payload: bodyMl201,
    });
    expect(res2.statusCode).toBe(202);

    const counts = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const lp = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM lesson_progress lp
           JOIN enrollments e ON e.enrollment_id = lp.enrollment_id
           WHERE e.source_enrollment_id IN ('ENR027', 'ENR027_ML201')`,
        );
        const awards = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM course_completion cc
           JOIN enrollments e ON e.enrollment_id = cc.enrollment_id
           WHERE e.source_enrollment_id IN ('ENR027', 'ENR027_ML201')
             AND cc.status = 'completed'`,
        );
        return {
          lessonProgressCount: Number(lp.rows[0]?.cnt ?? 0),
          awardCount: Number(awards.rows[0]?.cnt ?? 0),
        };
      },
    );
    expect(counts.lessonProgressCount).toBe(2);
    expect(counts.awardCount).toBe(0);
  });

  it('Test 10: attributes quiz submission to AI101 independently of active activity_owner in ML201', async () => {
    const { sid, csrf } = await loginAsLearner(app, pools, 'L027', 'Demo!Learner027#2026', totpKey);

    const leaseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/leases',
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': csrf,
      },
      payload: {
        enrollment_id: 'ENR027_ML201',
        tab_id: `tab_ml_${runSuffix}`,
        takeover: true,
      },
    });
    expect(leaseRes.statusCode).toBe(201);
    const { lease_id: leaseId, generation } = leaseRes.json() as {
      lease_id: string;
      generation: number;
    };

    const eventId = `evt_m2_t10_${runSuffix}`;
    const attemptId = `A_T10_${runSuffix}`;
    const body = JSON.stringify({
      event_id: eventId,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_T10_${runSuffix}`,
      occurred_at: '2026-12-20T10:10:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attemptId,
        response_revision: 1,
        is_correct: true,
        response_time_seconds: 35,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });

    const ingestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, body),
      payload: body,
    });
    expect(ingestRes.statusCode).toBe(202);

    const stored = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const res = await client.query<{ source_enrollment_id: string; is_correct: boolean }>(
          `SELECT e.source_enrollment_id, ir.is_correct
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           JOIN enrollments e ON e.enrollment_id = ir.enrollment_id
           WHERE aa.source_attempt_id = $1`,
          [attemptId],
        );
        return res.rows;
      },
    );
    expect(stored).toEqual([{ source_enrollment_id: 'ENR027', is_correct: true }]);

    await app.inject({
      method: 'DELETE',
      url: `/api/v1/activity/leases/${leaseId}`,
      headers: {
        host: '127.0.0.1:8443',
        origin: 'https://127.0.0.1:8443',
        cookie: `lt_sid=${sid}`,
        'x-csrf-token': csrf,
      },
      payload: { generation },
    });
  });

  it('Tests 22 & 31: handles 5x concurrent identical retries (1 event/response/job) and rejects modified payload with 409 + audit log', async () => {
    const eventId = `evt_m2_idemp_${runSuffix}`;
    const attemptId = `A_IDEMP_${runSuffix}`;

    const bodyA = JSON.stringify({
      event_id: eventId,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_IDEMP_${runSuffix}`,
      occurred_at: '2026-12-20T10:15:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attemptId,
        response_revision: 1,
        is_correct: false,
        response_time_seconds: 50,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });

    // Different key order -> identical canonical SHA-256
    const bodyB = JSON.stringify({
      schema_version: 1,
      occurred_at: '2026-12-20T10:15:00.000Z',
      session_id: `S_IDEMP_${runSuffix}`,
      course_id: 'AI101',
      enrollment_id: 'ENR027',
      event_type: 'question_answered',
      event_id: eventId,
      payload: {
        feedback_given: true,
        answer_revealed: false,
        hints_used: 0,
        response_time_seconds: 50,
        is_correct: false,
        response_revision: 1,
        attempt_id: attemptId,
        question_version: 1,
        question_id: 'Q045',
      },
    });

    const responses = await Promise.all(
      [bodyA, bodyB, bodyA, bodyB, bodyA].map((payloadBody) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/integrations/events',
          headers: signLmsRequest('LMS-01', lms01Secret, payloadBody),
          payload: payloadBody,
        }),
      ),
    );

    const statusCodes = responses.map((r) => r.statusCode).sort((a, b) => a - b);
    expect(statusCodes).toEqual([200, 200, 200, 200, 202]);

    const receiptIds = new Set(
      responses.map((r) => (r.json() as { receipt_id: string }).receipt_id),
    );
    expect(receiptIds.size).toBe(1);

    // Test 22: Same event_id with modified payload -> 409 Conflict
    const modifiedBody = JSON.stringify({
      event_id: eventId,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_IDEMP_${runSuffix}`,
      occurred_at: '2026-12-20T10:15:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attemptId,
        response_revision: 1,
        is_correct: true,
        response_time_seconds: 50,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });

    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, modifiedBody),
      payload: modifiedBody,
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json()).toMatchObject({
      error: { code: 'CONFLICT_PAYLOAD_MISMATCH' },
    });

    const counts = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const ev = await client.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM learning_events WHERE source_id = $1 AND event_id = $2',
          ['LMS-01', eventId],
        );
        const resp = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           WHERE aa.source_attempt_id = $1`,
          [attemptId],
        );
        const jobs = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM processing_jobs pj
           JOIN learning_events le ON pj.processing_key = 'event:' || le.event_pk::text
           WHERE le.source_id = $1 AND le.event_id = $2`,
          ['LMS-01', eventId],
        );
        return {
          events: Number(ev.rows[0]?.cnt ?? 0),
          responses: Number(resp.rows[0]?.cnt ?? 0),
          jobs: Number(jobs.rows[0]?.cnt ?? 0),
        };
      },
    );

    const opsAccountId = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'auth_bootstrap' },
      async (client) => {
        const res = await client.query<{ account_id: string }>(
          "SELECT account_id FROM accounts WHERE alias = 'OPS01'",
        );
        return res.rows[0]?.account_id;
      },
    );
    const conflictAudits = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'operator', accountId: opsAccountId },
      async (client) => {
        const res = await client.query<{ decision: string; reason_code: string }>(
          `SELECT decision, reason_code
           FROM audit_logs
           WHERE actor_alias = 'LMS-01' AND resource_ref = $1 AND decision = 'conflict'`,
          [`event:${eventId}`],
        );
        return res.rows.length;
      },
    );

    expect({ ...counts, conflicts: conflictAudits }).toEqual({
      events: 1,
      responses: 1,
      jobs: 1,
      conflicts: 1,
    });
  });

  it('Tests 32, 33 & 34: deduplicates logical response revisions, allows retakes, stores reported_total, and serializes racing finalizations', async () => {
    const attempt1 = `A_RACE1_${runSuffix}`;
    const attempt2 = `A_RACE2_${runSuffix}`;

    const q1 = JSON.stringify({
      event_id: `evt_m2_dedup1_${runSuffix}`,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_RACE_${runSuffix}`,
      occurred_at: '2026-12-20T10:20:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attempt1,
        response_revision: 1,
        is_correct: false,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });
    const q1DupLogical = JSON.stringify({
      event_id: `evt_m2_dedup2_${runSuffix}`,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_RACE_${runSuffix}`,
      occurred_at: '2026-12-20T10:20:05.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attempt1,
        response_revision: 1,
        is_correct: false,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });
    const q2Retake = JSON.stringify({
      event_id: `evt_m2_retake_${runSuffix}`,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_RACE_${runSuffix}`,
      occurred_at: '2026-12-20T10:21:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attempt2,
        response_revision: 1,
        is_correct: true,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });

    for (const b of [q1, q1DupLogical, q2Retake]) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/integrations/events',
        headers: signLmsRequest('LMS-01', lms01Secret, b),
        payload: b,
      });
      expect(r.statusCode).toBe(202);
    }

    // Test 34: Race two assessment_finalized calls concurrently
    const finA = JSON.stringify({
      event_id: `evt_m2_finA_${runSuffix}`,
      event_type: 'assessment_finalized',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_RACE_${runSuffix}`,
      occurred_at: '2026-12-20T10:25:00.000Z',
      schema_version: 1,
      payload: { attempt_id: attempt1, assessment_version: 'v1', reported_total: 42.5 },
    });
    const finB = JSON.stringify({
      event_id: `evt_m2_finB_${runSuffix}`,
      event_type: 'assessment_finalized',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_RACE_${runSuffix}`,
      occurred_at: '2026-12-20T10:25:01.000Z',
      schema_version: 1,
      payload: { attempt_id: attempt1, assessment_version: 'v1', reported_total: 42.5 },
    });

    const [finResA, finResB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/integrations/events',
        headers: signLmsRequest('LMS-01', lms01Secret, finA),
        payload: finA,
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/integrations/events',
        headers: signLmsRequest('LMS-01', lms01Secret, finB),
        payload: finB,
      }),
    ]);

    const finStatuses = [finResA.statusCode, finResB.statusCode].sort((a, b) => a - b);
    expect(finStatuses).toEqual([202, 409]);

    const dbState = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const respA1 = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           WHERE aa.source_attempt_id = $1`,
          [attempt1],
        );
        const respA2 = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           WHERE aa.source_attempt_id = $1`,
          [attempt2],
        );
        const attemptRow = await client.query<{ status: string; reported_total: number }>(
          `SELECT status, reported_total
           FROM assessment_attempts
           WHERE source_attempt_id = $1`,
          [attempt1],
        );
        return {
          attempt1Responses: Number(respA1.rows[0]?.cnt ?? 0),
          attempt2Responses: Number(respA2.rows[0]?.cnt ?? 0),
          attempt1Status: attemptRow.rows[0]?.status,
          attempt1Total: attemptRow.rows[0]?.reported_total,
        };
      },
    );

    expect(dbState).toEqual({
      attempt1Responses: 1,
      attempt2Responses: 1,
      attempt1Status: 'finalized',
      attempt1Total: 42.5,
    });
  });

  it('supports GET /integrations/receipts/:id (scoped to submitting LMS) and POST /integrations/corrections', async () => {
    const attemptId = `A_CORR_${runSuffix}`;
    const evBody = JSON.stringify({
      event_id: `evt_m2_corr_src_${runSuffix}`,
      event_type: 'question_answered',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_CORR_${runSuffix}`,
      occurred_at: '2026-12-20T10:30:00.000Z',
      schema_version: 1,
      payload: {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attemptId,
        response_revision: 1,
        is_correct: true,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
    });

    const ingestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, evBody),
      payload: evBody,
    });
    expect(ingestRes.statusCode).toBe(202);
    const { receipt_id: receiptId } = ingestRes.json() as { receipt_id: string };

    // LMS-01 can read its own receipt
    const ownReceipt = await app.inject({
      method: 'GET',
      url: `/api/v1/integrations/receipts/${receiptId}`,
      headers: signLmsRequest('LMS-01', lms01Secret, ''),
    });
    expect(ownReceipt.statusCode).toBe(200);
    expect(ownReceipt.json()).toMatchObject({
      receipt_id: receiptId,
      status: 'pending',
      revision: 1,
      processed_at: null,
      error_code: null,
    });

    // LMS-02 cannot read LMS-01's receipt -> 404
    const foreignReceipt = await app.inject({
      method: 'GET',
      url: `/api/v1/integrations/receipts/${receiptId}`,
      headers: signLmsRequest('LMS-02', lms02Secret, ''),
    });
    expect(foreignReceipt.statusCode).toBe(404);

    // Lookup response_pk to issue compensating correction
    const respPk = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const res = await client.query<{ response_pk: string }>(
          `SELECT ir.response_pk
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           WHERE aa.source_attempt_id = $1 AND ir.response_revision = 1`,
          [attemptId],
        );
        return res.rows[0]?.response_pk;
      },
    );
    expect(respPk).toBeTruthy();

    const corrBody = JSON.stringify({
      correction_event_id: `corr_${runSuffix}`,
      original_fact_id: respPk,
      revision: 2,
      reason: 'Answer key corrected on Q045',
      replacement: { is_correct: false },
    });

    const corrRes = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/corrections',
      headers: signLmsRequest('LMS-01', lms01Secret, corrBody),
      payload: corrBody,
    });
    expect(corrRes.statusCode).toBe(202);
    expect(corrRes.json()).toMatchObject({
      rebuild_status: 'queued',
    });

    const corrDb = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const revRows = await client.query<{
          response_revision: number;
          is_correct: boolean;
          superseded_by: string | null;
        }>(
          `SELECT ir.response_revision, ir.is_correct, ir.superseded_by
           FROM item_responses ir
           JOIN assessment_attempts aa ON aa.attempt_pk = ir.attempt_pk
           WHERE aa.source_attempt_id = $1
           ORDER BY ir.response_revision ASC`,
          [attemptId],
        );
        const jobs = await client.query<{ job_type: string }>(
          `SELECT job_type
           FROM processing_jobs
           WHERE processing_key LIKE $1
           ORDER BY job_type ASC`,
          [`%:${corrRes.json<{ receipt_id: string }>().receipt_id}%`],
        );
        return { revRows: revRows.rows, jobTypes: jobs.rows.map((r) => r.job_type) };
      },
    );

    expect(corrDb.revRows).toHaveLength(2);
    expect(corrDb.revRows[0]?.is_correct).toBe(true);
    expect(corrDb.revRows[0]?.superseded_by).toBeTruthy();
    expect(corrDb.revRows[1]).toMatchObject({
      response_revision: 2,
      is_correct: false,
      superseded_by: null,
    });
    expect(corrDb.jobTypes).toEqual(['recompute_cohort_item', 'replay_enrollment']);
  });

  it('Tests 36 & 44: returns 503 Service Unavailable with zero partial writes when DB pool fails', async () => {
    const isolatedPools = createPools(databaseUrl);
    const isolatedApp = await buildApp({
      logger: false,
      appEnv: 'test',
      pools: isolatedPools,
      demoTotpEncryptionKey: totpKey,
      sessionHashPepper: sessionPepper,
      lmsSecrets: { 'LMS-01': lms01Secret },
    });

    // Close academicWrites pool while leaving interactiveReads open so HMAC nonce check runs
    // and the transactional outbox fails cleanly with 503.
    await isolatedPools.academicWrites.end();

    const eventId = `evt_m2_503_${runSuffix}`;
    const body = JSON.stringify({
      event_id: eventId,
      event_type: 'lesson_launched',
      enrollment_id: 'ENR027',
      course_id: 'AI101',
      session_id: `S_503_${runSuffix}`,
      occurred_at: '2026-12-20T10:35:00.000Z',
      schema_version: 1,
      payload: { lesson_id: 'rag_basics', lesson_version: 1 },
    });

    const res = await isolatedApp.inject({
      method: 'POST',
      url: '/api/v1/integrations/events',
      headers: signLmsRequest('LMS-01', lms01Secret, body),
      payload: body,
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE' },
    });

    await isolatedApp.close();
    await Promise.all([isolatedPools.interactiveReads.end(), isolatedPools.worker.end()]);

    const eventRows = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'worker' },
      async (client) => {
        const check = await client.query<{ cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM learning_events WHERE event_id = $1',
          [eventId],
        );
        return Number(check.rows[0]?.cnt ?? 0);
      },
    );
    expect(eventRows).toBe(0);
  });
});
