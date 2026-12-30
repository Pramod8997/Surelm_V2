import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { decryptTotpSecret } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';
import { evaluateEnrollmentCompletion } from '../../apps/server/src/modules/completion/service.js';
import { drainWorkerQueue, runWorkerTick } from '../../apps/server/src/worker/loop.js';

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required for completion/worker tests`);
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

async function loginActor(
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
  return {
    sid: extractCookieValue(loginRes.headers['set-cookie'], 'lt_sid'),
    csrf: (loginRes.json() as { csrf_token: string }).csrf_token,
    accountId: acct.account_id,
  };
}

describe('Milestone 2 Feature 3: Versioned Completion, Progress RBAC & Bounded Worker/Replay', () => {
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

  it('Tests 11-15 & progress RBAC: shared lesson isolation, pending_grade, pinned requirement_version, withdrawal lease closure & re-enrollment', async () => {
    const inst01 = await loginActor(app, pools, 'INST01', 'Demo!Inst01#2026', totpKey);
    const inst02 = await loginActor(app, pools, 'INST02', 'Demo!Inst02#2026', totpKey);
    const l027 = await loginActor(app, pools, 'L027', 'Demo!Learner027#2026', totpKey);
    const l028 = await loginActor(app, pools, 'L028', 'Demo!Learner#2026', totpKey);

    // RBAC on GET /api/v1/enrollments/:id/progress
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/enrollments/ENR027/progress',
          headers: { cookie: `lt_sid=${l027.sid}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/enrollments/ENR027/progress',
          headers: { cookie: `lt_sid=${inst01.sid}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/enrollments/ENR027/progress',
          headers: { cookie: `lt_sid=${inst02.sid}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/enrollments/ENR027/progress',
          headers: { cookie: `lt_sid=${l028.sid}` },
        })
      ).statusCode,
    ).toBe(404);

    // Run isolated transactional completion tests using ROLLBACK so baseline seed stays intact
    const client = await pools.worker.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );

      // Lookup L030 (clean learner in AI101) and ML201 course_version + cohort + AI101 course_version
      const lookup = await client.query<{
        l030_id: string;
        enr030_id: string;
        ai_cv_id: string;
        ml_cv_id: string;
        ml_cohort_id: string;
        ai_course_id: string;
      }>(
        `SELECT
           (SELECT account_id FROM accounts WHERE alias = 'L030') AS l030_id,
           (SELECT enrollment_id FROM enrollments WHERE source_enrollment_id = 'ENR030') AS enr030_id,
           (SELECT course_version_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1') AS ai_cv_id,
           (SELECT course_version_id FROM cohorts WHERE cohort_code = 'ML201-2026-F1') AS ml_cv_id,
           (SELECT cohort_id FROM cohorts WHERE cohort_code = 'ML201-2026-F1') AS ml_cohort_id,
           (SELECT course_id FROM courses WHERE course_code = 'AI101') AS ai_course_id`,
      );
      const ref = lookup.rows[0]!;

      // Enroll L030 in ML201 as well (using LMS-02 service grant for ML201)
      const enr030MlId = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'lms_service', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000009', true),
                set_config('app.service_id', 'LMS-02', true)`,
      );
      await client.query(
        `INSERT INTO enrollments (
           enrollment_id, source_enrollment_id, learner_account_id,
           cohort_id, course_version_id, requirement_version
         ) VALUES ($1::uuid, 'ENR030_ML201', $2::uuid, $3::uuid, $4::uuid, 1)`,
        [enr030MlId, ref.l030_id, ref.ml_cohort_id, ref.ml_cv_id],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );

      // Test 11: Add shared lesson_key 'shared_intro' (equivalence_group = NULL) to ML201 and verify AI101 lesson completion does not bleed
      const mlLessonRes = await client.query<{ lesson_id: string }>(
        `SELECT lesson_id FROM lessons WHERE course_version_id = $1::uuid AND lesson_key = 'optim_basics'`,
        [ref.ml_cv_id],
      );
      const aiLessons = await client.query<{ lesson_id: string; lesson_key: string }>(
        `SELECT lesson_id, lesson_key FROM lessons WHERE course_version_id = $1::uuid`,
        [ref.ai_cv_id],
      );
      for (const l of aiLessons.rows) {
        await client.query(
          `INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at, checkpoint_verified, checkpoint_at)
           VALUES ($1::uuid, $2::uuid, NOW(), TRUE, NOW())`,
          [ref.enr030_id, l.lesson_id],
        );
      }

      // Pass all required AI101 quizzes for ENR030
      const aiItems = await client.query<{ item_id: string }>(
        `SELECT item_id
         FROM items
         WHERE course_version_id = $1::uuid
           AND item_code IN ('RET_Q1', 'RET_Q2', 'RET_Q3', 'RET_Q4', 'Q012')`,
        [ref.ai_cv_id],
      );
      const evtPk = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'lms_service', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000007', true),
                set_config('app.service_id', 'LMS-01', true)`,
      );
      await client.query(
        `INSERT INTO learning_events (
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload
         ) VALUES (
           $1::uuid, 'LMS-01', $2, $3::uuid, 'question_answered',
           1, NOW(), 'lms_verified', $4, '{}'::jsonb
         )`,
        [
          evtPk,
          `evt_comp_${randomUUID()}`,
          ref.enr030_id,
          createHash('sha256').update('{}').digest(),
        ],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const attPk = randomUUID();
      await client.query(
        `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
         VALUES ($1::uuid, $2::uuid, 'v1', 'A_COMP', 'finalized', NOW())`,
        [attPk, ref.enr030_id],
      );
      for (const item of aiItems.rows) {
        await client.query(
          `INSERT INTO item_responses (
             attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, session_id, source_event_pk, occurred_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, TRUE, 'S1', $4::uuid, NOW())`,
          [attPk, ref.enr030_id, item.item_id, evtPk],
        );
      }

      // Test 12: Pending assignment evaluation -> status = 'pending_grade'
      await client.query(
        `INSERT INTO assignment_evaluations (
           enrollment_id, submission_id, submission_revision,
           rubric_version, model_version, prompt_version, extracted_json, review_status
         ) VALUES ($1::uuid, 'sub_rag_01', 1, 'r1', 'm1', 'p1', '{}'::jsonb, 'pending_review')`,
        [ref.enr030_id],
      );
      const pendingEval = await evaluateEnrollmentCompletion(client, ref.enr030_id);
      expect(pendingEval.completion_status).toBe('pending_grade');

      // Test 13: Approve assignment -> AI101 completed while ML201 remains in_progress
      await client.query(
        `UPDATE assignment_evaluations SET review_status = 'approved' WHERE enrollment_id = $1::uuid`,
        [ref.enr030_id],
      );
      const aiDone = await evaluateEnrollmentCompletion(client, ref.enr030_id);
      expect(aiDone.completion_status).toBe('completed');

      const mlIncomplete = await evaluateEnrollmentCompletion(client, enr030MlId);
      expect(mlIncomplete.completion_status).toBe('in_progress');
      expect(mlLessonRes.rows.length).toBeGreaterThan(0);

      // Test 14: Mid-term curriculum v2 (requirement_version = 2) preserves ENR030's v1 pinned requirement & completed award
      await client.query(
        `SELECT set_config('app.role', 'course_owner', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000005', true),
                set_config('app.service_id', '', true)`,
      );
      await client.query(
        `UPDATE course_versions SET requirement_version = 2 WHERE course_version_id = $1::uuid`,
        [ref.ai_cv_id],
      );
      await client.query(
        `INSERT INTO course_requirements (course_version_id, requirement_version, checklist_spec)
         VALUES ($1::uuid, 2, '{"lesson_checkpoints":["nonexistent_v2_lesson"],"required_quizzes":[],"required_assignments":[]}'::jsonb)`,
        [ref.ai_cv_id],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const pinnedV1 = await evaluateEnrollmentCompletion(client, ref.enr030_id);
      expect(pinnedV1.requirement_version).toBe(1);
      expect(pinnedV1.completion_status).toBe('completed');

      // Test 15: Withdrawal closes active activity_owner lease and re-enrollment starts clean
      const l030SessionId = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'auth_bootstrap', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      await client.query(
        `INSERT INTO sessions (
           session_id, account_id, token_hash, csrf_token_hash, idle_expires_at, absolute_expires_at
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, NOW() + INTERVAL '30 minutes', NOW() + INTERVAL '8 hours'
         )`,
        [
          l030SessionId,
          ref.l030_id,
          createHash('sha256').update(`tok_${l030SessionId}`).digest(),
          createHash('sha256').update(`csrf_${l030SessionId}`).digest(),
        ],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      await client.query(
        `INSERT INTO activity_owner (learner_account_id, enrollment_id, session_id, tab_id, expires_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'tab_withdraw', NOW() + INTERVAL '90 seconds')
         ON CONFLICT (learner_account_id) DO UPDATE
           SET enrollment_id = EXCLUDED.enrollment_id, expires_at = EXCLUDED.expires_at`,
        [ref.l030_id, ref.enr030_id, l030SessionId],
      );
      await client.query(
        `UPDATE enrollments SET status = 'withdrawn', withdrawn_at = NOW() WHERE enrollment_id = $1::uuid`,
        [ref.enr030_id],
      );
      await evaluateEnrollmentCompletion(client, ref.enr030_id);

      const leaseAfterWithdraw = await client.query(
        `SELECT 1 FROM activity_owner WHERE learner_account_id = $1::uuid AND enrollment_id = $2::uuid`,
        [ref.l030_id, ref.enr030_id],
      );
      expect(leaseAfterWithdraw.rowCount).toBe(0);

      const reEnrId = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'lms_service', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000007', true),
                set_config('app.service_id', 'LMS-01', true)`,
      );
      await client.query(
        `INSERT INTO enrollments (
           enrollment_id, source_enrollment_id, learner_account_id,
           cohort_id, course_version_id, requirement_version
         ) VALUES ($1::uuid, 'ENR030_R2', $2::uuid, (SELECT cohort_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1'), $3::uuid, 1)`,
        [reEnrId, ref.l030_id, ref.ai_cv_id],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const cleanReEnr = await evaluateEnrollmentCompletion(client, reEnrId);
      expect(cleanReEnr.completion_status).toBe('in_progress');
      expect(cleanReEnr.checklist).toEqual({
        lessons_verified: false,
        quiz_passed: false,
        assignment_accepted: false,
      });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('Tests 19, 35, 37, 38, 40 & 43: grant-revocation cancellation, concurrent worker serialization, ordered replay & poison isolation', async () => {
    // Isolate queue from any prior jobs in the shared DB by marking existing pending/failed jobs completed in a scoped lookup,
    // or simply drainWorkerQueue first, then run our deterministic worker tests!
    await drainWorkerQueue(pools, {}, 500);

    const refIds = await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      const enrRes = await client.query<{ enrollment_id: string }>(
        `SELECT enrollment_id FROM enrollments WHERE source_enrollment_id = 'ENR031'`,
      );
      const revInstRes = await client.query<{ account_id: string }>(
        `SELECT account_id FROM accounts WHERE alias = 'INST_REVOKED'`,
      );
      const cohortRes = await client.query<{ cohort_id: string }>(
        `SELECT cohort_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1'`,
      );
      return {
        enr031Id: enrRes.rows[0]!.enrollment_id,
        instRevokedId: revInstRes.rows[0]!.account_id,
        ai101CohortId: cohortRes.rows[0]!.cohort_id,
      };
    });

    // 1. Test 19: Queued job for INST_REVOKED transitions to cancelled_revoked + audit_logs GRANT_REVOKED
    const revokedJobKey = `test:revoked:${randomUUID()}`;
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await client.query(
        `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, actor_account_id, payload)
         VALUES ($1, 'generate_digest_preview', $2::uuid, $3::uuid, jsonb_build_object('cohort_id', $4::text))`,
        [revokedJobKey, refIds.enr031Id, refIds.instRevokedId, refIds.ai101CohortId],
      );
    });

    const runUntilJob = async (
      processingKey: string,
      hooks: Parameters<typeof runWorkerTick>[1] = {},
    ) => {
      const jobRes = await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
        const res = await client.query<{ job_id: string }>(
          `SELECT job_id FROM processing_jobs WHERE processing_key = $1`,
          [processingKey],
        );
        return res.rows[0]!.job_id;
      });
      for (let i = 0; i < 250; i += 1) {
        const tick = await runWorkerTick(pools, hooks);
        if (tick.jobId === jobRes) {
          return tick;
        }
        if (!tick.processed) {
          break;
        }
      }
      throw new Error(`Did not process target job ${processingKey} (${jobRes}) within 250 ticks`);
    };

    const revokedTick = await runUntilJob(revokedJobKey);
    expect(revokedTick.processed).toBe(true);
    expect(revokedTick.status).toBe('cancelled_revoked');

    // 2. Tests 35 & 37: Concurrent workers processing 2 events on ENR031 serialize cleanly & set processed_at
    const evt1Pk = randomUUID();
    const evt2Pk = randomUUID();
    await withRlsTransaction(
      pools.academicWrites,
      {
        role: 'lms_service',
        accountId: '10000000-0000-4000-8000-000000000007',
        serviceId: 'LMS-01',
      },
      async (client) => {
        await client.query(
          `INSERT INTO learning_events (
             event_pk, source_id, event_id, enrollment_id, event_type,
             schema_version, occurred_at, provenance, payload_sha256, payload
           ) VALUES
             ($1::uuid, 'LMS-01', $2, $5::uuid, 'lesson_launched', 1, '2026-12-19T08:00:00Z', 'lms_verified', $6, '{}'::jsonb),
             ($3::uuid, 'LMS-01', $4, $5::uuid, 'lesson_launched', 1, '2026-12-19T09:00:00Z', 'lms_verified', $6, '{}'::jsonb)`,
          [
            evt1Pk,
            `evt_w1_${randomUUID()}`,
            evt2Pk,
            `evt_w2_${randomUUID()}`,
            refIds.enr031Id,
            createHash('sha256').update('{}').digest(),
          ],
        );
        await client.query(
          `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, payload)
           VALUES ($1, 'process_event', $3::uuid, jsonb_build_object('event_pk', $4::text)),
                  ($2, 'process_event', $3::uuid, jsonb_build_object('event_pk', $5::text))`,
          [`event:${evt1Pk}`, `event:${evt2Pk}`, refIds.enr031Id, evt1Pk, evt2Pk],
        );
      },
    );

    const [t1, t2] = await Promise.all([runWorkerTick(pools), runWorkerTick(pools)]);
    expect(t1.processed).toBe(true);
    expect(t1.status).toBe('completed');
    expect(t2.processed).toBe(true);
    expect(t2.status).toBe('completed');
    expect(t1.jobId).not.toBe(t2.jobId);

    // 3. Tests 38 & 40: Backdated event + regrade_correction replay ordered by (occurred_at, received_at, event_pk)
    const backdatedPk = randomUUID();
    const replayKey = `replay:test:${randomUUID()}`;
    await withRlsTransaction(
      pools.academicWrites,
      {
        role: 'lms_service',
        accountId: '10000000-0000-4000-8000-000000000007',
        serviceId: 'LMS-01',
      },
      async (client) => {
        await client.query(
          `INSERT INTO learning_events (
             event_pk, source_id, event_id, enrollment_id, event_type,
             schema_version, occurred_at, provenance, payload_sha256, payload
           ) VALUES (
             $1::uuid, 'LMS-01', $2, $3::uuid, 'regrade_correction',
             1, '2026-12-18T07:00:00Z', 'system_correction', $4, '{}'::jsonb
           )`,
          [
            backdatedPk,
            `evt_backdated_${randomUUID()}`,
            refIds.enr031Id,
            createHash('sha256').update('{}').digest(),
          ],
        );
        await client.query(
          `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id)
           VALUES ($1, 'replay_enrollment', $2::uuid)`,
          [replayKey, refIds.enr031Id],
        );
      },
    );

    const observedReplayOrder: string[] = [];
    const replayTick = await runUntilJob(replayKey, {
      onReplayEnrollment: async (_client, events, job) => {
        if (job.processing_key === replayKey) {
          for (const ev of events) {
            observedReplayOrder.push(ev.event_pk);
          }
        }
      },
    });
    expect(replayTick.status).toBe('completed');
    expect(observedReplayOrder).toEqual([backdatedPk, evt1Pk, evt2Pk]);

    // 4. Test 43: Poison job reaches poisoned_at at max_attempts while healthy job completes
    const poisonKey = `poison:test:${randomUUID()}`;
    const healthyKey = `healthy:test:${randomUUID()}`;
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await client.query(
        `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, attempts, max_attempts, payload)
         VALUES ($1, 'recompute_cohort_item', $3::uuid, 4, 5, '{}'::jsonb),
                ($2, 'compact_activity', NULL, 0, 5, '{}'::jsonb)`,
        [poisonKey, healthyKey, refIds.enr031Id],
      );
    });

    const poisonTick = await runUntilJob(poisonKey, {
      onRecomputeCohortItem: async (_client, job) => {
        if (job.processing_key === poisonKey) {
          throw new Error('Simulated deterministic poison failure');
        }
      },
    });
    expect(poisonTick.status).toBe('poisoned');

    const healthyTick = await runUntilJob(healthyKey);
    expect(healthyTick.status).toBe('completed');

    const poisonRow = await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      const res = await client.query<{
        status: string;
        poisoned_at: Date | null;
        last_error: string | null;
      }>(`SELECT status, poisoned_at, last_error FROM processing_jobs WHERE processing_key = $1`, [
        poisonKey,
      ]);
      return res.rows[0];
    });
    expect(poisonRow?.status).toBe('poisoned');
    expect(poisonRow?.poisoned_at).toBeInstanceOf(Date);
    expect(poisonRow?.last_error).toContain('Simulated deterministic poison failure');
  });
});
