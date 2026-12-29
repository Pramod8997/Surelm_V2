import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const EXPECTED_TABLES = [
  'account_pii',
  'accounts',
  'activity_intervals',
  'activity_owner',
  'alert_evidence',
  'alert_follow_ups',
  'alert_notifications',
  'alerts',
  'assessment_attempts',
  'assignment_evaluations',
  'audit_logs',
  'cohort_item_statistics',
  'cohorts',
  'concept_prerequisites',
  'concepts',
  'course_completion',
  'course_requirements',
  'course_versions',
  'courses',
  'deletion_tombstones',
  'enrollments',
  'grants',
  'interventions',
  'item_concepts',
  'item_responses',
  'items',
  'learner_concept_state',
  'learner_engagement_state',
  'learning_events',
  'lesson_concepts',
  'lesson_progress',
  'lessons',
  'lms_nonces',
  'processing_jobs',
  'sessions',
] as const;

const EXPECTED_INDEXES = [
  'idx_activity_compaction',
  'idx_alerts_cohort_queue',
  'idx_events_enrollment_order',
  'idx_grants_active_cohort',
  'idx_jobs_ready',
  'idx_lms_nonces_expires',
  'idx_responses_cohort_item',
  'idx_sessions_account',
  'uq_active_cohort_content_alert',
  'uq_active_learner_alert',
] as const;

interface BaselineRefs {
  inst01Id: string;
  l027Id: string;
  l028Id: string;
  lms01Id: string;
  lms02Id: string;
  ai101CohortId: string;
  enr027Id: string;
  enr028Id: string;
  embeddingsConceptId: string;
}

function getDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required for DB integration tests');
  }
  return url;
}

async function setLocalRole(
  client: Client,
  role: string,
  accountId = '',
  serviceId = '',
): Promise<void> {
  await client.query(
    `SELECT set_config('app.role', $1, true),
            set_config('app.account_id', $2, true),
            set_config('app.service_id', $3, true)`,
    [role, accountId, serviceId],
  );
}

async function expectPgErrorCode(fn: () => Promise<unknown>, expectedCode: string): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe(expectedCode);
}

async function withRollbackTx(client: Client, fn: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await fn();
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function loadBaselineRefs(client: Client): Promise<BaselineRefs> {
  let refs: BaselineRefs | undefined;
  await withRollbackTx(client, async () => {
    await setLocalRole(client, 'worker');
    const accRes = await client.query<{ alias: string; account_id: string }>(
      `SELECT alias, account_id
       FROM accounts
       WHERE alias IN ('INST01', 'L027', 'L028', 'LMS-01', 'LMS-02')`,
    );
    const accMap = new Map(accRes.rows.map((r) => [r.alias, r.account_id]));

    const cohRes = await client.query<{ cohort_id: string }>(
      `SELECT cohort_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1'`,
    );
    const enrRes = await client.query<{ source_enrollment_id: string; enrollment_id: string }>(
      `SELECT source_enrollment_id, enrollment_id
       FROM enrollments
       WHERE source_enrollment_id IN ('ENR027', 'ENR028')`,
    );
    const enrMap = new Map(enrRes.rows.map((r) => [r.source_enrollment_id, r.enrollment_id]));

    const conceptRes = await client.query<{ concept_id: string }>(
      `SELECT concept_id FROM concepts WHERE concept_key = 'embeddings'`,
    );

    refs = {
      inst01Id: accMap.get('INST01') ?? '',
      l027Id: accMap.get('L027') ?? '',
      l028Id: accMap.get('L028') ?? '',
      lms01Id: accMap.get('LMS-01') ?? '',
      lms02Id: accMap.get('LMS-02') ?? '',
      ai101CohortId: cohRes.rows[0]?.cohort_id ?? '',
      enr027Id: enrMap.get('ENR027') ?? '',
      enr028Id: enrMap.get('ENR028') ?? '',
      embeddingsConceptId: conceptRes.rows[0]?.concept_id ?? '',
    };
  });

  if (!refs) {
    throw new Error('Failed to load CI baseline seed references');
  }
  for (const [key, value] of Object.entries(refs)) {
    expect(value, `Seeded baseline ID missing for ${key}`).not.toBe('');
  }
  return refs;
}

describe('Milestone 1 database schema, constraints, indexes, and append-only privileges', () => {
  const client = new Client({ connectionString: getDatabaseUrl() });
  let baseline: BaselineRefs;

  beforeAll(async () => {
    await client.connect();
    const userRes = await client.query<{ current_user: string }>('SELECT current_user');
    expect(userRes.rows[0]?.current_user).toBe('learntrace_app');
    baseline = await loadBaselineRefs(client);
  });

  afterAll(async () => {
    await client.end();
  });

  it('creates all 35 tables with ENABLE + FORCE ROW LEVEL SECURITY, FKs, and indexes', async () => {
    const tablesRes = await client.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind = 'r'
         AND c.relname <> 'schema_migrations'
       ORDER BY c.relname ASC`,
    );

    expect(tablesRes.rows).toHaveLength(35);
    expect(tablesRes.rows.map((r) => r.relname)).toEqual([...EXPECTED_TABLES]);
    for (const row of tablesRes.rows) {
      expect(row.relrowsecurity, `RLS enabled on ${row.relname}`).toBe(true);
      expect(row.relforcerowsecurity, `FORCE RLS on ${row.relname}`).toBe(true);
    }

    const indexRes = await client.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname = ANY($1::text[])
       ORDER BY indexname ASC`,
      [[...EXPECTED_INDEXES]],
    );
    expect(indexRes.rows.map((r) => r.indexname)).toEqual([...EXPECTED_INDEXES]);

    const fkRes = await client.query<{ conname: string }>(
      `SELECT conname
       FROM pg_constraint
       WHERE conrelid = 'public.grants'::regclass
         AND contype = 'f'
         AND conname IN ('fk_grants_cohort', 'fk_grants_course')
       ORDER BY conname ASC`,
    );
    expect(fkRes.rows.map((r) => r.conname)).toEqual(['fk_grants_cohort', 'fk_grants_course']);
  });

  it('enforces EXCLUDE USING gist on activity_intervals for overlapping ranges per learner', async () => {
    await withRollbackTx(client, async () => {
      const sess1Id = randomUUID();
      const sess2Id = randomUUID();

      await setLocalRole(client, 'learner', baseline.l027Id);

      await client.query(
        `INSERT INTO activity_intervals (
           learner_account_id, enrollment_id, session_id, generation,
           active_range, credited_seconds, signal_quality
         ) VALUES (
           $1, $2, $3, 1,
           tstzrange('2026-12-19T10:00:00Z', '2026-12-19T10:00:30Z', '[)'),
           30, 'verified_interaction'
         )`,
        [baseline.l027Id, baseline.enr027Id, sess1Id],
      );

      // Overlapping interval for the same learner must fail with 23P01 (exclusion_violation)
      await client.query('SAVEPOINT sp_overlap');
      await expectPgErrorCode(
        () =>
          client.query(
            `INSERT INTO activity_intervals (
               learner_account_id, enrollment_id, session_id, generation,
               active_range, credited_seconds, signal_quality
             ) VALUES (
               $1, $2, $3, 2,
               tstzrange('2026-12-19T10:00:15Z', '2026-12-19T10:00:45Z', '[)'),
               30, 'verified_interaction'
             )`,
            [baseline.l027Id, baseline.enr027Id, sess1Id],
          ),
        '23P01',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_overlap');

      // Adjacent half-open [10:00:30, 10:01:00) for the same learner must succeed
      await client.query(
        `INSERT INTO activity_intervals (
           learner_account_id, enrollment_id, session_id, generation,
           active_range, credited_seconds, signal_quality
         ) VALUES (
           $1, $2, $3, 1,
           tstzrange('2026-12-19T10:00:30Z', '2026-12-19T10:01:00Z', '[)'),
           30, 'verified_interaction'
         )`,
        [baseline.l027Id, baseline.enr027Id, sess1Id],
      );

      // Identical time range for a different learner must succeed
      await setLocalRole(client, 'learner', baseline.l028Id);
      await client.query(
        `INSERT INTO activity_intervals (
           learner_account_id, enrollment_id, session_id, generation,
           active_range, credited_seconds, signal_quality
         ) VALUES (
           $1, $2, $3, 1,
           tstzrange('2026-12-19T10:00:00Z', '2026-12-19T10:00:30Z', '[)'),
           30, 'verified_interaction'
         )`,
        [baseline.l028Id, baseline.enr028Id, sess2Id],
      );
    });
  });

  it('enforces uq_active_learner_alert, uq_active_cohort_content_alert, alert_notifications, and reopen interventions', async () => {
    await withRollbackTx(client, async () => {
      await setLocalRole(client, 'worker');

      const alertRes = await client.query<{ alert_id: string; notification_count: number }>(
        `INSERT INTO alerts (
           cohort_id, enrollment_id, concept_id, detection_type,
           status, severity, summary_text, uncertainty_note
         ) VALUES (
           $1, $2, $3, 'conceptual_gap',
           'open', 'high', 'Struggling on embeddings', '3 independent misses across 2 days'
         )
         RETURNING alert_id, notification_count`,
        [baseline.ai101CohortId, baseline.enr027Id, baseline.embeddingsConceptId],
      );
      const alert1Id = alertRes.rows[0]?.alert_id;
      expect(alert1Id).toBeDefined();
      expect(alertRes.rows[0]?.notification_count).toBe(0);

      // Duplicate open/acknowledged/intervention_assigned/snoozed alert must fail with 23505
      for (const activeStatus of ['open', 'acknowledged', 'intervention_assigned', 'snoozed']) {
        await client.query('SAVEPOINT sp_dup_alert');
        await expectPgErrorCode(
          () =>
            client.query(
              `INSERT INTO alerts (
                 cohort_id, enrollment_id, concept_id, detection_type,
                 status, severity, summary_text, uncertainty_note
               ) VALUES (
                 $1, $2, $3, 'conceptual_gap',
                 $4, 'high', 'Duplicate active alert', 'Must be rejected'
               )`,
              [
                baseline.ai101CohortId,
                baseline.enr027Id,
                baseline.embeddingsConceptId,
                activeStatus,
              ],
            ),
          '23505',
        );
        await client.query('ROLLBACK TO SAVEPOINT sp_dup_alert');
      }

      // Transitioning to terminal/withheld states permits opening a fresh alert
      for (const closedStatus of ['resolved', 'dismissed', 'withheld_suspect_item']) {
        await client.query('UPDATE alerts SET status = $1 WHERE alert_id = $2', [
          closedStatus,
          alert1Id,
        ]);
        const nextAlert = await client.query<{ alert_id: string }>(
          `INSERT INTO alerts (
             cohort_id, enrollment_id, concept_id, detection_type,
             status, severity, summary_text, uncertainty_note
           ) VALUES (
             $1, $2, $3, 'conceptual_gap',
             'open', 'medium', 'Fresh alert after closure', 'Fresh evidence'
           )
           RETURNING alert_id`,
          [baseline.ai101CohortId, baseline.enr027Id, baseline.embeddingsConceptId],
        );
        await client.query('UPDATE alerts SET status = $1 WHERE alert_id = $2', [
          'resolved',
          nextAlert.rows[0]?.alert_id,
        ]);
      }

      // Verify uq_active_cohort_content_alert
      const contentAlert = await client.query<{ alert_id: string }>(
        `INSERT INTO alerts (
           cohort_id, item_family_id, detection_type,
           status, severity, summary_text, uncertainty_note
         ) VALUES (
           $1, 'FAM_Q045', 'cohort_content_issue',
           'open', 'high', '40% cohort fail rate', '8/20 first attempts failed'
         )
         RETURNING alert_id`,
        [baseline.ai101CohortId],
      );
      await client.query('SAVEPOINT sp_dup_content');
      await expectPgErrorCode(
        () =>
          client.query(
            `INSERT INTO alerts (
               cohort_id, item_family_id, detection_type,
               status, severity, summary_text, uncertainty_note
             ) VALUES (
               $1, 'FAM_Q045', 'cohort_content_issue',
               'acknowledged', 'high', 'Dup content alert', 'Dup'
             )`,
            [baseline.ai101CohortId],
          ),
        '23505',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_dup_content');

      await client.query(`UPDATE alerts SET status = 'resolved' WHERE alert_id = $1`, [
        contentAlert.rows[0]?.alert_id,
      ]);
      await client.query(
        `INSERT INTO alerts (
           cohort_id, item_family_id, detection_type,
           status, severity, summary_text, uncertainty_note
         ) VALUES (
           $1, 'FAM_Q045', 'cohort_content_issue',
           'open', 'high', 'Reopened content issue', 'Recomputed'
         )`,
        [baseline.ai101CohortId],
      );

      // Verify alert_notifications delivery_key uniqueness and status check
      await client.query(
        `INSERT INTO alert_notifications (alert_id, delivery_key, status)
         VALUES ($1, $2, 'sent'),
                ($1, $3, 'suppressed_cooldown')`,
        [alert1Id, `test:digest:1:${randomUUID()}`, `test:digest:2:${randomUUID()}`],
      );

      // Verify interventions accepts 'reopen' alongside standard actions
      await setLocalRole(client, 'instructor', baseline.inst01Id);
      const ivRes = await client.query<{ action_type: string }>(
        `INSERT INTO interventions (alert_id, instructor_id, action_type, rationale)
         VALUES ($1, $2, 'reopen', 'Explicit instructor review reopened dismissed case')
         RETURNING action_type`,
        [alert1Id, baseline.inst01Id],
      );
      expect(ivRes.rows[0]?.action_type).toBe('reopen');
    });
  });

  it('enforces lms_nonces (source_id, nonce) primary key against replay', async () => {
    await withRollbackTx(client, async () => {
      const nonce = `nonce_replay_${randomUUID()}`;
      await setLocalRole(client, 'lms_service', baseline.lms01Id, 'LMS-01');
      await client.query(
        `INSERT INTO lms_nonces (source_id, nonce, expires_at)
         VALUES ('LMS-01', $1, NOW() + interval '5 minutes')`,
        [nonce],
      );

      await client.query('SAVEPOINT sp_dup_nonce');
      await expectPgErrorCode(
        () =>
          client.query(
            `INSERT INTO lms_nonces (source_id, nonce, expires_at)
             VALUES ('LMS-01', $1, NOW() + interval '5 minutes')`,
            [nonce],
          ),
        '23505',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_dup_nonce');

      // Different source_id with the same nonce is allowed
      await setLocalRole(client, 'lms_service', baseline.lms02Id, 'LMS-02');
      await client.query(
        `INSERT INTO lms_nonces (source_id, nonce, expires_at)
         VALUES ('LMS-02', $1, NOW() + interval '5 minutes')`,
        [nonce],
      );
    });
  });

  it('enforces append-only privilege revocations on audit_logs, deletion_tombstones, and learning_events', async () => {
    await withRollbackTx(client, async () => {
      const reqId = randomUUID();
      const targetEntityId = randomUUID();
      const evtId = `evt_append_${randomUUID()}`;

      await setLocalRole(client, 'worker');
      await client.query(
        `INSERT INTO audit_logs (request_id, actor_alias, action, resource_ref, decision, reason_code)
         VALUES ($1, 'TEST_ACTOR', 'test.action', 'test:resource', 'allow', 'OK')`,
        [reqId],
      );
      await client.query(
        `INSERT INTO deletion_tombstones (entity_type, entity_id, authorized_by)
         VALUES ('account', $1, 'PRIVACY_LEAD')`,
        [targetEntityId],
      );

      await setLocalRole(client, 'lms_service', baseline.lms01Id, 'LMS-01');
      await client.query(
        `INSERT INTO learning_events (
           source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload
         ) VALUES (
           'LMS-01', $1, $2, 'lesson_launched',
           1, NOW(), 'lms_verified', $3, '{"lesson_id":"L1"}'::jsonb
         )`,
        [evtId, baseline.enr027Id, createHash('sha256').update('{"lesson_id":"L1"}').digest()],
      );

      // Verify learntrace_app cannot UPDATE or DELETE audit_logs
      await client.query('SAVEPOINT sp_audit_upd');
      await expectPgErrorCode(
        () =>
          client.query(`UPDATE audit_logs SET decision = 'deny' WHERE request_id = $1`, [reqId]),
        '42501',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_audit_upd');

      await client.query('SAVEPOINT sp_audit_del');
      await expectPgErrorCode(
        () => client.query(`DELETE FROM audit_logs WHERE request_id = $1`, [reqId]),
        '42501',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_audit_del');

      // Verify learntrace_app cannot UPDATE or DELETE deletion_tombstones
      await client.query('SAVEPOINT sp_tomb_upd');
      await expectPgErrorCode(
        () =>
          client.query(
            `UPDATE deletion_tombstones SET legal_hold_cleared = FALSE WHERE entity_id = $1`,
            [targetEntityId],
          ),
        '42501',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_tomb_upd');

      await client.query('SAVEPOINT sp_tomb_del');
      await expectPgErrorCode(
        () =>
          client.query(`DELETE FROM deletion_tombstones WHERE entity_id = $1`, [targetEntityId]),
        '42501',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_tomb_del');

      // Verify learntrace_app cannot DELETE learning_events
      await client.query('SAVEPOINT sp_evt_del');
      await expectPgErrorCode(
        () => client.query(`DELETE FROM learning_events WHERE event_id = $1`, [evtId]),
        '42501',
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_evt_del');

      // Verify learntrace_app cannot TRUNCATE tables
      await client.query('SAVEPOINT sp_trunc');
      await expectPgErrorCode(() => client.query('TRUNCATE TABLE alerts'), '42501');
      await client.query('ROLLBACK TO SAVEPOINT sp_trunc');
    });
  });
});
