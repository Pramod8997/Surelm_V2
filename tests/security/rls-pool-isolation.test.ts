import { createHash, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ALL_ACTIVE_ROLES = [
  'learner',
  'instructor',
  'course_owner',
  'academic_reviewer',
  'lms_service',
  'operator',
  'worker',
  'auth_bootstrap',
] as const;

interface BaselineIds {
  inst01Id: string;
  inst02Id: string;
  instRevokedId: string;
  instExpiredId: string;
  instFutureId: string;
  l027Id: string;
  l028Id: string;
  courseOwnerId: string;
  reviewerId: string;
  operatorId: string;
  lms01Id: string;
  lms02Id: string;
  course1Id: string;
  course2Id: string;
  courseVersion1Id: string;
  courseVersion2Id: string;
  cohort1Id: string;
  cohort2Id: string;
  enr027Ai101Id: string;
  enr027Ml201Id: string;
  enr028Ai101Id: string;
  enr028Ml201Id: string;
  concept1Id: string;
  item1Id: string;
  attempt1Id: string;
  alert1Id: string;
  alert2Id: string;
  cohort1AlertIds: string[];
  intervention1Id: string;
  session1Id: string;
  job1Id: string;
  eval1Id: string;
}

function getDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required for security tests');
  }
  return url;
}

async function setLocalContext(
  client: { query: Client['query'] },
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

async function expectRlsDenied(fn: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe('42501');
}

async function withRollbackTx(client: Client, fn: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await fn();
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function loadBaselineIds(client: Client): Promise<BaselineIds> {
  let ids: BaselineIds | undefined;
  await withRollbackTx(client, async () => {
    await setLocalContext(client, 'worker');
    const accRes = await client.query<{ alias: string; account_id: string }>(
      `SELECT alias, account_id FROM accounts`,
    );
    const acc = new Map(accRes.rows.map((r) => [r.alias, r.account_id]));

    const crsRes = await client.query<{ course_code: string; course_id: string }>(
      `SELECT course_code, course_id FROM courses`,
    );
    const crs = new Map(crsRes.rows.map((r) => [r.course_code, r.course_id]));

    const cvRes = await client.query<{ course_id: string; course_version_id: string }>(
      `SELECT course_id, course_version_id FROM course_versions`,
    );
    const cv = new Map(cvRes.rows.map((r) => [r.course_id, r.course_version_id]));

    const cohRes = await client.query<{ cohort_code: string; cohort_id: string }>(
      `SELECT cohort_code, cohort_id FROM cohorts`,
    );
    const coh = new Map(cohRes.rows.map((r) => [r.cohort_code, r.cohort_id]));

    const enrRes = await client.query<{ source_enrollment_id: string; enrollment_id: string }>(
      `SELECT source_enrollment_id, enrollment_id
       FROM enrollments
       WHERE source_enrollment_id IN ('ENR027', 'ENR027_ML201', 'ENR028', 'ENR028_ML201')`,
    );
    const enr = new Map(enrRes.rows.map((r) => [r.source_enrollment_id, r.enrollment_id]));

    const conRes = await client.query<{ concept_key: string; concept_id: string }>(
      `SELECT concept_key, concept_id FROM concepts`,
    );
    const con = new Map(conRes.rows.map((r) => [r.concept_key, r.concept_id]));

    const itmRes = await client.query<{ item_code: string; item_id: string }>(
      `SELECT item_code, item_id FROM items`,
    );
    const itm = new Map(itmRes.rows.map((r) => [r.item_code, r.item_id]));

    const enr027Ai101Id = enr.get('ENR027') ?? '';
    const enr028Ml201Id = enr.get('ENR028_ML201') ?? '';
    const cohort1Id = coh.get('AI101-2026-F1') ?? '';
    const cohort2Id = coh.get('ML201-2026-F1') ?? '';

    const attRes = await client.query<{ attempt_pk: string }>(
      `SELECT attempt_pk
       FROM assessment_attempts
       WHERE enrollment_id = $1
       ORDER BY source_attempt_id ASC
       LIMIT 1`,
      [enr027Ai101Id],
    );
    const alRes = await client.query<{
      enrollment_id: string;
      cohort_id: string;
      alert_id: string;
    }>(`SELECT enrollment_id, cohort_id, alert_id FROM alerts ORDER BY alert_id ASC`);
    const alByEnr = new Map(alRes.rows.map((r) => [r.enrollment_id, r.alert_id]));
    const cohort1AlertIds = alRes.rows
      .filter((r) => r.cohort_id === cohort1Id)
      .map((r) => r.alert_id);

    const alert1Id = alByEnr.get(enr027Ai101Id) ?? '';
    const ivRes = await client.query<{ intervention_id: string }>(
      `SELECT intervention_id FROM interventions WHERE alert_id = $1`,
      [alert1Id],
    );
    const jobRes = await client.query<{ job_id: string }>(
      `SELECT job_id FROM processing_jobs WHERE enrollment_id = $1`,
      [enr027Ai101Id],
    );
    const evalRes = await client.query<{ eval_id: string }>(
      `SELECT eval_id FROM assignment_evaluations WHERE enrollment_id = $1`,
      [enr027Ai101Id],
    );

    const l027Id = acc.get('L027') ?? '';
    await setLocalContext(client, 'auth_bootstrap');
    const sessRes = await client.query<{ session_id: string }>(
      `SELECT session_id FROM sessions WHERE account_id = $1`,
      [l027Id],
    );

    const course1Id = crs.get('AI101') ?? '';
    const course2Id = crs.get('ML201') ?? '';

    ids = {
      inst01Id: acc.get('INST01') ?? '',
      inst02Id: acc.get('INST02') ?? '',
      instRevokedId: acc.get('INST_REVOKED') ?? '',
      instExpiredId: acc.get('INST_EXPIRED') ?? '',
      instFutureId: acc.get('INST_FUTURE') ?? '',
      l027Id,
      l028Id: acc.get('L028') ?? '',
      courseOwnerId: acc.get('CO_OWNER') ?? '',
      reviewerId: acc.get('REV01') ?? '',
      operatorId: acc.get('OPS01') ?? '',
      lms01Id: acc.get('LMS-01') ?? '',
      lms02Id: acc.get('LMS-02') ?? '',
      course1Id,
      course2Id,
      courseVersion1Id: cv.get(course1Id) ?? '',
      courseVersion2Id: cv.get(course2Id) ?? '',
      cohort1Id,
      cohort2Id,
      enr027Ai101Id,
      enr027Ml201Id: enr.get('ENR027_ML201') ?? '',
      enr028Ai101Id: enr.get('ENR028') ?? '',
      enr028Ml201Id,
      concept1Id: con.get('retrieval_strategies') ?? '',
      item1Id: itm.get('Q045') ?? '',
      attempt1Id: attRes.rows[0]?.attempt_pk ?? '',
      alert1Id,
      alert2Id: alByEnr.get(enr028Ml201Id) ?? '',
      cohort1AlertIds,
      intervention1Id: ivRes.rows[0]?.intervention_id ?? '',
      session1Id: sessRes.rows[0]?.session_id ?? '',
      job1Id: jobRes.rows[0]?.job_id ?? '',
      eval1Id: evalRes.rows[0]?.eval_id ?? '',
    };
  });

  if (!ids) {
    throw new Error('Failed to load CI baseline seed IDs');
  }
  for (const [k, v] of Object.entries(ids)) {
    if (Array.isArray(v)) {
      expect(v.length, `Empty baseline seeded array: ${k}`).toBeGreaterThan(0);
    } else {
      expect(v, `Missing baseline seeded ID: ${k}`).not.toBe('');
    }
  }
  return ids;
}

describe('Milestone 1 RLS pool isolation (Test 61) & 6-actor least-privilege boundaries', () => {
  const dbUrl = getDatabaseUrl();
  const client = new Client({ connectionString: dbUrl });
  const isolatedPool = new Pool({ connectionString: dbUrl, max: 1 });
  let ids: BaselineIds;

  beforeAll(async () => {
    await client.connect();
    const roleCheck = await client.query<{ current_user: string }>('SELECT current_user');
    expect(roleCheck.rows[0]?.current_user).toBe('learntrace_app');
    ids = await loadBaselineIds(client);
  });

  afterAll(async () => {
    await isolatedPool.end();
    await client.end();
  });

  it('Test 61: enforces zero session-variable leakage across max:1 pool transactions and fails closed when unset/empty', async () => {
    const pids = new Set<number>();

    // Transaction 1: INST01 using literal SET LOCAL -> sees Cohort 1 (AI101) ONLY
    const c1 = await isolatedPool.connect();
    try {
      await c1.query('BEGIN');
      const pid1 = await c1.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid1.rows[0]!.pid);
      await c1.query(`SET LOCAL app.account_id = '${ids.inst01Id}'`);
      await c1.query(`SET LOCAL app.role = 'instructor'`);

      const alerts1 = await c1.query<{ alert_id: string; cohort_id: string }>(
        'SELECT alert_id, cohort_id FROM alerts ORDER BY alert_id ASC',
      );
      expect(alerts1.rows.map((r) => r.alert_id)).toEqual(ids.cohort1AlertIds);
      expect(alerts1.rows.every((r) => r.cohort_id === ids.cohort1Id)).toBe(true);
      expect(alerts1.rows.some((r) => r.alert_id === ids.alert2Id)).toBe(false);

      const enr1 = await c1.query<{ cohort_id: string; enrollment_id: string }>(
        'SELECT cohort_id, enrollment_id FROM enrollments',
      );
      expect(enr1.rows).toHaveLength(100);
      expect(enr1.rows.every((r) => r.cohort_id === ids.cohort1Id)).toBe(true);
      expect(enr1.rows.some((r) => r.enrollment_id === ids.enr028Ml201Id)).toBe(false);
      await c1.query('COMMIT');
    } finally {
      c1.release();
    }

    // Transaction 2: Immediate reuse of the single pooled connection with NO SET LOCAL (must fail closed)
    const c2 = await isolatedPool.connect();
    try {
      await c2.query('BEGIN');
      const pid2 = await c2.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid2.rows[0]!.pid);

      expect((await c2.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await c2.query('SELECT enrollment_id FROM enrollments')).rows).toEqual([]);
      expect((await c2.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await c2.query('SELECT session_id FROM sessions')).rows).toEqual([]);
      expect((await c2.query('SELECT job_id FROM processing_jobs')).rows).toEqual([]);
      expect((await c2.query('SELECT response_pk FROM item_responses')).rows).toEqual([]);
      expect((await c2.query('SELECT nonce FROM lms_nonces')).rows).toEqual([]);
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }

    // Transaction 3: INST02 on the exact same backend connection -> sees Cohort 2 (ML201) ONLY
    const c3 = await isolatedPool.connect();
    try {
      await c3.query('BEGIN');
      const pid3 = await c3.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid3.rows[0]!.pid);
      await setLocalContext(c3, 'instructor', ids.inst02Id);

      const alerts2 = await c3.query<{ alert_id: string; cohort_id: string }>(
        'SELECT alert_id, cohort_id FROM alerts',
      );
      expect(alerts2.rows).toEqual([{ alert_id: ids.alert2Id, cohort_id: ids.cohort2Id }]);

      const enr2 = await c3.query<{ enrollment_id: string; cohort_id: string }>(
        'SELECT enrollment_id, cohort_id FROM enrollments ORDER BY enrollment_id ASC',
      );
      expect(enr2.rows).toEqual([
        { enrollment_id: ids.enr028Ml201Id, cohort_id: ids.cohort2Id },
        { enrollment_id: ids.enr027Ml201Id, cohort_id: ids.cohort2Id },
      ]);
      await c3.query('COMMIT');
    } finally {
      c3.release();
    }

    // Transaction 4: Empty app.account_id with instructor role -> fails closed (0 rows, no UUID cast error)
    const c4 = await isolatedPool.connect();
    try {
      await c4.query('BEGIN');
      const pid4 = await c4.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid4.rows[0]!.pid);
      await setLocalContext(c4, 'instructor', '');

      expect((await c4.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await c4.query('SELECT enrollment_id FROM enrollments')).rows).toEqual([]);
      await c4.query('COMMIT');
    } finally {
      c4.release();
    }

    // Transaction 5: INST01 account_id with empty app.role -> fails closed (0 rows)
    const c5 = await isolatedPool.connect();
    try {
      await c5.query('BEGIN');
      const pid5 = await c5.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid5.rows[0]!.pid);
      await setLocalContext(c5, '', ids.inst01Id);

      expect((await c5.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await c5.query('SELECT enrollment_id FROM enrollments')).rows).toEqual([]);
      await c5.query('COMMIT');
    } finally {
      c5.release();
    }

    // Transaction 6: ROLLBACK after SET LOCAL followed by clean query must not leak
    const c6 = await isolatedPool.connect();
    try {
      await c6.query('BEGIN');
      await setLocalContext(c6, 'instructor', ids.inst01Id);
      expect((await c6.query('SELECT alert_id FROM alerts')).rows).toHaveLength(
        ids.cohort1AlertIds.length,
      );
      await c6.query('ROLLBACK');

      await c6.query('BEGIN');
      const pid6 = await c6.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.add(pid6.rows[0]!.pid);
      expect((await c6.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      await c6.query('COMMIT');
    } finally {
      c6.release();
    }

    // Prove all 6 transactions reused the single max:1 PostgreSQL backend process
    expect(pids.size).toBe(1);
  });

  it('enforces learner least-privilege isolation and blocks grade/alert writes', async () => {
    await withRollbackTx(client, async () => {
      await setLocalContext(client, 'learner', ids.l027Id);

      expect(
        (await client.query<{ account_id: string }>('SELECT account_id FROM accounts')).rows,
      ).toEqual([{ account_id: ids.l027Id }]);

      const ownEnrollments = (
        await client.query<{ enrollment_id: string }>(
          'SELECT enrollment_id FROM enrollments ORDER BY enrollment_id ASC',
        )
      ).rows.map((r) => r.enrollment_id);
      expect(ownEnrollments).toEqual([ids.enr027Ai101Id, ids.enr027Ml201Id]);
      expect(ownEnrollments).not.toContain(ids.enr028Ai101Id);
      expect(ownEnrollments).not.toContain(ids.enr028Ml201Id);

      expect(
        (await client.query<{ account_id: string }>('SELECT DISTINCT account_id FROM sessions'))
          .rows,
      ).toEqual([{ account_id: ids.l027Id }]);
      const l027Sessions = (
        await client.query<{ session_id: string }>('SELECT session_id FROM sessions')
      ).rows.map((r) => r.session_id);
      expect(l027Sessions).toContain(ids.session1Id);
      expect(
        (await client.query<{ account_id: string }>('SELECT account_id FROM account_pii')).rows,
      ).toEqual([{ account_id: ids.l027Id }]);
      expect(
        (
          await client.query<{ course_id: string }>(
            'SELECT course_id FROM courses ORDER BY course_id ASC',
          )
        ).rows,
      ).toEqual([{ course_id: ids.course1Id }, { course_id: ids.course2Id }]);
      const lpEnrollments = (
        await client.query<{ enrollment_id: string }>(
          'SELECT DISTINCT enrollment_id FROM lesson_progress ORDER BY enrollment_id ASC',
        )
      ).rows.map((r) => r.enrollment_id);
      expect(lpEnrollments.length).toBeGreaterThanOrEqual(1);
      for (const eid of lpEnrollments) {
        expect([ids.enr027Ai101Id, ids.enr027Ml201Id]).toContain(eid);
      }
      expect(lpEnrollments).not.toContain(ids.enr028Ai101Id);
      expect(lpEnrollments).not.toContain(ids.enr028Ml201Id);
      const ccEnrollments = (
        await client.query<{ enrollment_id: string }>(
          'SELECT DISTINCT enrollment_id FROM course_completion ORDER BY enrollment_id ASC',
        )
      ).rows.map((r) => r.enrollment_id);
      expect(ccEnrollments.length).toBeGreaterThanOrEqual(1);
      for (const eid of ccEnrollments) {
        expect([ids.enr027Ai101Id, ids.enr027Ml201Id]).toContain(eid);
      }
      expect(ccEnrollments).not.toContain(ids.enr028Ai101Id);
      expect(ccEnrollments).not.toContain(ids.enr028Ml201Id);
      expect(
        (await client.query('SELECT DISTINCT enrollment_id FROM learner_concept_state')).rows,
      ).toEqual([{ enrollment_id: ids.enr027Ai101Id }]);
      expect(
        (await client.query('SELECT enrollment_id FROM learner_engagement_state')).rows,
      ).toEqual([{ enrollment_id: ids.enr027Ai101Id }]);
      expect(
        (await client.query('SELECT DISTINCT enrollment_id FROM item_responses')).rows,
      ).toEqual([{ enrollment_id: ids.enr027Ai101Id }]);

      // Forbidden tables return 0 rows
      expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await client.query('SELECT intervention_id FROM interventions')).rows).toEqual([]);
      expect((await client.query('SELECT job_id FROM processing_jobs')).rows).toEqual([]);
      expect((await client.query('SELECT nonce FROM lms_nonces')).rows).toEqual([]);
      expect((await client.query('SELECT audit_id FROM audit_logs')).rows).toEqual([]);
      expect((await client.query('SELECT event_pk FROM learning_events')).rows).toEqual([]);

      // Own activity_owner / activity_intervals write allowed
      await client.query(
        `INSERT INTO activity_owner (learner_account_id, enrollment_id, session_id, tab_id, expires_at)
         VALUES ($1, $2, $3, 'tab_1', NOW() + interval '90 seconds')`,
        [ids.l027Id, ids.enr027Ai101Id, ids.session1Id],
      );
      await client.query(
        `INSERT INTO activity_intervals (
           learner_account_id, enrollment_id, session_id, generation,
           active_range, credited_seconds, signal_quality
         ) VALUES (
           $1, $2, $3, 1,
           tstzrange('2026-12-19T11:00:00Z', '2026-12-19T11:00:30Z', '[)'),
           30, 'verified_interaction'
         )`,
        [ids.l027Id, ids.enr027Ai101Id, ids.session1Id],
      );

      // Cannot bind activity_owner to L028's enrollment or mutate grades/completions/alerts
      await client.query('SAVEPOINT sp_l_act');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO activity_owner (learner_account_id, enrollment_id, session_id, tab_id, expires_at)
           VALUES ($1, $2, $3, 'tab_evil', NOW() + interval '90 seconds')`,
          [ids.l027Id, ids.enr028Ml201Id, ids.session1Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_l_act');

      await client.query('SAVEPOINT sp_l_resp');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO item_responses (
             attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, session_id, source_event_pk, occurred_at
           ) VALUES ($1, $2, $3, 99, TRUE, 'S1', $4, NOW())`,
          [ids.attempt1Id, ids.enr027Ai101Id, ids.item1Id, randomUUID()],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_l_resp');

      await client.query('SAVEPOINT sp_l_comp');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO course_completion (enrollment_id, requirement_version, status)
           VALUES ($1, 99, 'completed')`,
          [ids.enr027Ai101Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_l_comp');

      await client.query('SAVEPOINT sp_l_alert');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO alerts (
             cohort_id, enrollment_id, concept_id, detection_type,
             severity, summary_text, uncertainty_note
           ) VALUES ($1, $2, $3, 'conceptual_gap', 'low', 'x', 'y')`,
          [ids.cohort1Id, ids.enr027Ai101Id, ids.concept1Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_l_alert');
    });
  });

  it('enforces instructor cohort isolation, revoked/expired/future grants, and write bounds', async () => {
    await withRollbackTx(client, async () => {
      await setLocalContext(client, 'instructor', ids.inst01Id);

      // Sees Cohort 1 rows only (100 AI101 enrollments, 4 AI101 alerts)
      const instAlerts = (
        await client.query<{ alert_id: string }>(
          'SELECT alert_id FROM alerts ORDER BY alert_id ASC',
        )
      ).rows.map((r) => r.alert_id);
      expect(instAlerts).toEqual(ids.cohort1AlertIds);

      const instEnrollments = (
        await client.query<{ cohort_id: string }>('SELECT DISTINCT cohort_id FROM enrollments')
      ).rows;
      expect(instEnrollments).toEqual([{ cohort_id: ids.cohort1Id }]);

      expect(
        (await client.query('SELECT DISTINCT cohort_id FROM cohort_item_statistics')).rows,
      ).toEqual([{ cohort_id: ids.cohort1Id }]);
      const instInterventions = (
        await client.query<{ intervention_id: string; cohort_id: string }>(
          `SELECT i.intervention_id, a.cohort_id
           FROM interventions i
           JOIN alerts a ON a.alert_id = i.alert_id`,
        )
      ).rows;
      expect(instInterventions.some((r) => r.intervention_id === ids.intervention1Id)).toBe(true);
      for (const row of instInterventions) {
        expect(row.cohort_id).toBe(ids.cohort1Id);
      }
      expect((await client.query('SELECT eval_id FROM assignment_evaluations')).rows).toEqual([
        { eval_id: ids.eval1Id },
      ]);
      const instJobs = (
        await client.query<{ job_id: string }>('SELECT job_id FROM processing_jobs')
      ).rows.map((r) => r.job_id);
      expect(instJobs).toContain(ids.job1Id);
      expect(instJobs).not.toContain('90000000-0000-4000-8000-000000000002');

      // Zero access to account_pii, sessions, lms_nonces, audit_logs, deletion_tombstones
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT session_id FROM sessions')).rows).toEqual([]);
      expect((await client.query('SELECT nonce FROM lms_nonces')).rows).toEqual([]);
      expect((await client.query('SELECT audit_id FROM audit_logs')).rows).toEqual([]);
      expect((await client.query('SELECT tombstone_id FROM deletion_tombstones')).rows).toEqual([]);

      // Cannot update Cohort 2 alert (0 rows) or insert Cohort 2 intervention (42501)
      const updForeign = await client.query(
        `UPDATE alerts SET status = 'acknowledged' WHERE alert_id = $1`,
        [ids.alert2Id],
      );
      expect(updForeign.rowCount).toBe(0);

      await client.query('SAVEPOINT sp_inst_iv_foreign');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO interventions (alert_id, instructor_id, action_type, rationale)
           VALUES ($1, $2, 'acknowledge', 'Cross-cohort attack')`,
          [ids.alert2Id, ids.inst01Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_inst_iv_foreign');

      // Can update own cohort alert and insert intervention/follow-up/digest job
      const updOwn = await client.query(
        `UPDATE alerts SET status = 'acknowledged' WHERE alert_id = $1`,
        [ids.alert1Id],
      );
      expect(updOwn.rowCount).toBe(1);

      await client.query(
        `INSERT INTO alert_follow_ups (intervention_id, instructor_id, outcome_status)
         VALUES ($1, $2, 'recovered')`,
        [ids.intervention1Id, ids.inst01Id],
      );
      await client.query(
        `INSERT INTO processing_jobs (processing_key, job_type, actor_account_id, payload)
         VALUES ($1, 'generate_digest_preview', $2, jsonb_build_object('cohort_id', $3::text))`,
        [`test:digest:${randomUUID()}`, ids.inst01Id, ids.cohort1Id],
      );

      // Cannot insert unauthorized job_type ('process_event') as instructor
      await client.query('SAVEPOINT sp_inst_job_evil');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, actor_account_id)
           VALUES ($1, 'process_event', $2, $3)`,
          [`test:evil:${randomUUID()}`, ids.enr027Ai101Id, ids.inst01Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_inst_job_evil');

      // Revoked, expired, and future-dated grants fail closed (0 rows)
      for (const inactiveInstId of [ids.instRevokedId, ids.instExpiredId, ids.instFutureId]) {
        await setLocalContext(client, 'instructor', inactiveInstId);
        expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
        expect((await client.query('SELECT enrollment_id FROM enrollments')).rows).toEqual([]);
      }
    });
  });

  it('enforces course_owner, academic_reviewer, lms_service, operator, auth_bootstrap, worker & audit_logs boundaries', async () => {
    await withRollbackTx(client, async () => {
      // 1. LMS service boundary: sees Course 1 only, blocked from Course 2, LMS-02 nonces, alerts, sessions, PII
      await setLocalContext(client, 'lms_service', ids.lms01Id, 'LMS-01');
      const lmsCohorts = (
        await client.query<{ cohort_id: string }>('SELECT DISTINCT cohort_id FROM enrollments')
      ).rows;
      expect(lmsCohorts).toEqual([{ cohort_id: ids.cohort1Id }]);
      expect((await client.query('SELECT course_id FROM courses')).rows).toEqual([
        { course_id: ids.course1Id },
      ]);
      expect((await client.query('SELECT DISTINCT source_id FROM lms_nonces')).rows).toEqual([
        { source_id: 'LMS-01' },
      ]);
      expect((await client.query('SELECT DISTINCT source_id FROM learning_events')).rows).toEqual([
        { source_id: 'LMS-01' },
      ]);
      expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await client.query('SELECT intervention_id FROM interventions')).rows).toEqual([]);
      expect((await client.query('SELECT session_id FROM sessions')).rows).toEqual([]);
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT audit_id FROM audit_logs')).rows).toEqual([]);

      const evtRes = await client.query<{ event_pk: string }>(
        `INSERT INTO learning_events (
           source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload
         ) VALUES (
           'LMS-01', $1, $2, 'question_answered',
           1, NOW(), 'lms_verified', $3, '{"q":"Q045"}'::jsonb
         )
         RETURNING event_pk`,
        [
          `evt_sec_${randomUUID()}`,
          ids.enr027Ai101Id,
          createHash('sha256').update('{"q":"Q045"}').digest(),
        ],
      );
      const eventPk = evtRes.rows[0]!.event_pk;

      await client.query('SAVEPOINT sp_lms_c2');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO enrollments (source_enrollment_id, learner_account_id, cohort_id, course_version_id, requirement_version)
           VALUES ($1, $2, $3, $4, 1)`,
          [`ENR_EVIL_${randomUUID()}`, ids.l028Id, ids.cohort2Id, ids.courseVersion2Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_lms_c2');

      // 2. Course Owner boundary: Course 1 curriculum write ok; Course 2 & learner data blocked
      await setLocalContext(client, 'course_owner', ids.courseOwnerId);
      expect((await client.query('SELECT course_id FROM courses')).rows).toEqual([
        { course_id: ids.course1Id },
      ]);
      await client.query(
        `INSERT INTO course_requirements (course_version_id, requirement_version, checklist_spec)
         VALUES ($1, 2, '{"lesson_checkpoints":["rag_basics"]}'::jsonb)`,
        [ids.courseVersion1Id],
      );
      expect((await client.query('SELECT enrollment_id FROM enrollments')).rows).toEqual([]);
      expect((await client.query('SELECT response_pk FROM item_responses')).rows).toEqual([]);
      expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);

      await client.query('SAVEPOINT sp_co_c2');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO concepts (course_version_id, concept_key, concept_version, display_name)
           VALUES ($1, 'evil_concept', 1, 'Evil')`,
          [ids.courseVersion2Id],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_co_c2');

      // 3. Academic Reviewer boundary: scoped Cohort 1 reads + cohort_item_statistics update; grades read-only
      await setLocalContext(client, 'academic_reviewer', ids.reviewerId);
      expect((await client.query('SELECT DISTINCT cohort_id FROM enrollments')).rows).toEqual([
        { cohort_id: ids.cohort1Id },
      ]);
      const revAlertIds = (
        await client.query<{ alert_id: string }>(
          'SELECT alert_id FROM alerts ORDER BY alert_id ASC',
        )
      ).rows.map((r) => r.alert_id);
      expect(revAlertIds).toEqual(ids.cohort1AlertIds);
      expect(
        (await client.query('SELECT response_pk FROM item_responses')).rows.length,
      ).toBeGreaterThanOrEqual(26);
      expect(
        (await client.query('SELECT event_pk FROM learning_events')).rows.length,
      ).toBeGreaterThanOrEqual(26);
      expect((await client.query('SELECT audit_id FROM audit_logs')).rows).not.toEqual([]);
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT session_id FROM sessions')).rows).toEqual([]);

      const revStatUpd = await client.query(
        `UPDATE cohort_item_statistics SET cleared_by_reviewer = TRUE WHERE cohort_id = $1`,
        [ids.cohort1Id],
      );
      expect(revStatUpd.rowCount).toBeGreaterThanOrEqual(1);

      await client.query('SAVEPOINT sp_ar_grade');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO item_responses (
             attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, session_id, source_event_pk, occurred_at
           ) VALUES ($1, $2, $3, 2, TRUE, 'S1', $4, NOW())`,
          [ids.attempt1Id, ids.enr027Ai101Id, ids.item1Id, eventPk],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_ar_grade');

      // 4. Operator boundary: sees processing_jobs, audit_logs, deletion_tombstones; zero academic/PII/alerts
      await setLocalContext(client, 'operator', ids.operatorId);
      expect(
        (await client.query('SELECT job_id FROM processing_jobs')).rows.length,
      ).toBeGreaterThanOrEqual(2);
      expect((await client.query('SELECT audit_id FROM audit_logs')).rows).not.toEqual([]);
      expect((await client.query('SELECT tombstone_id FROM deletion_tombstones')).rows).not.toEqual(
        [],
      );
      expect((await client.query('SELECT response_pk FROM item_responses')).rows).toEqual([]);
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await client.query('SELECT session_id FROM sessions')).rows).toEqual([]);
      expect((await client.query('SELECT event_pk FROM learning_events')).rows).toEqual([]);

      await client.query('SAVEPOINT sp_op_job_mut');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO processing_jobs (processing_key, job_type) VALUES ('evil_op_job', 'compact_activity')`,
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_op_job_mut');

      // 5. auth_bootstrap boundary: login/session/grant/courses/cohorts read; zero PII/alerts/responses
      await setLocalContext(client, 'auth_bootstrap');
      expect(
        (await client.query('SELECT account_id FROM accounts')).rows.length,
      ).toBeGreaterThanOrEqual(110);
      expect(
        (await client.query('SELECT grant_id FROM grants')).rows.length,
      ).toBeGreaterThanOrEqual(110);
      expect(
        (await client.query('SELECT session_id FROM sessions')).rows.length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        (await client.query('SELECT course_id FROM courses')).rows.length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        (await client.query('SELECT cohort_id FROM cohorts')).rows.length,
      ).toBeGreaterThanOrEqual(2);
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT response_pk FROM item_responses')).rows).toEqual([]);
      expect((await client.query('SELECT alert_id FROM alerts')).rows).toEqual([]);
      expect((await client.query('SELECT job_id FROM processing_jobs')).rows).toEqual([]);

      // 6. worker boundary: can read/update alerts and processing_jobs, cannot read account_pii or sessions
      await setLocalContext(client, 'worker');
      expect((await client.query('SELECT account_id FROM account_pii')).rows).toEqual([]);
      expect((await client.query('SELECT session_id FROM sessions')).rows).toEqual([]);
      expect(
        (await client.query('SELECT job_id FROM processing_jobs')).rows.length,
      ).toBeGreaterThanOrEqual(2);

      // 7. audit_logs INSERT permitted for all 8 active roles, rejected when role is unset/empty
      for (const activeRole of ALL_ACTIVE_ROLES) {
        await setLocalContext(client, activeRole);
        await client.query(
          `INSERT INTO audit_logs (request_id, actor_alias, action, resource_ref, decision, reason_code)
           VALUES ($1, $2, 'role.audit', 'test', 'allow', 'OK')`,
          [randomUUID(), `ALIAS_${activeRole}`],
        );
      }

      await setLocalContext(client, '');
      await client.query('SAVEPOINT sp_audit_empty_role');
      await expectRlsDenied(() =>
        client.query(
          `INSERT INTO audit_logs (request_id, actor_alias, action, resource_ref, decision, reason_code)
           VALUES ($1, 'ANON', 'role.audit', 'test', 'deny', 'UNAUTH')`,
          [randomUUID()],
        ),
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_audit_empty_role');
    });
  });
});
