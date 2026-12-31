import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { recomputeCohortItemStatistics } from '../../apps/server/src/modules/cohort/service.js';
import { isBeforeCourseDeadline } from '../../apps/server/src/modules/completion/service.js';
import { evaluateConceptualGapAlerts } from '../../apps/server/src/modules/detection/service.js';
import { recomputeEnrollmentMastery } from '../../apps/server/src/modules/mastery/service.js';
import { createAnalyticsWorkerHooks } from '../../apps/server/src/worker/default-hooks.js';
import { drainWorkerQueue } from '../../apps/server/src/worker/loop.js';

describe('Milestone 3 Feature 2: Cohort Normalization, Alert Engine & Worker Analytics', () => {
  let pools!: DbPools;

  beforeAll(() => {
    const databaseUrl = process.env['DATABASE_URL'];
    if (!databaseUrl) {
      throw new Error('DATABASE_URL is required for analytics-worker tests');
    }
    pools = createPools(databaseUrl);
  });

  afterAll(async () => {
    if (pools) {
      await closePools(pools);
    }
  });

  it('Tests 52, 53 & 54: N<20 uncertain, Q012 7/20->8/20 regrade withholds L001-L003 alerts, and reviewer clear restores', async () => {
    const client = await pools.worker.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );

      const idsRes = await client.query<{
        ai_cohort_id: string;
        ai_cv_id: string;
        vdb_concept_id: string;
        q012_item_id: string;
        l008_enr_id: string;
        l001_alert_id: string;
        l002_alert_id: string;
        l003_alert_id: string;
      }>(
        `SELECT
           (SELECT cohort_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1') AS ai_cohort_id,
           (SELECT course_version_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1') AS ai_cv_id,
           (SELECT concept_id FROM concepts WHERE concept_key = 'vector_db') AS vdb_concept_id,
           (SELECT item_id FROM items WHERE item_code = 'Q012' LIMIT 1) AS q012_item_id,
           (SELECT enrollment_id FROM enrollments WHERE source_enrollment_id = 'ENR008') AS l008_enr_id,
           '80000000-0000-4000-8000-000000000003'::uuid AS l001_alert_id,
           '80000000-0000-4000-8000-000000000004'::uuid AS l002_alert_id,
           '80000000-0000-4000-8000-000000000005'::uuid AS l003_alert_id`,
      );
      const ids = idsRes.rows[0]!;

      // Ensure L001-L003 alerts start open regardless of Vitest sequential file execution order.
      await client.query(
        `UPDATE alerts
         SET status = 'open', prior_active_status = NULL
         WHERE alert_id = ANY($1::uuid[])`,
        [[ids.l001_alert_id, ids.l002_alert_id, ids.l003_alert_id]],
      );

      // Test 52: N=19 learners with 10 failures (52.6%) -> 'uncertain', does not suppress alerts
      const famUncertain = `FAM_UNC_${randomUUID().slice(0, 8)}`;
      const uncItemId = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'course_owner', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000005', true),
                set_config('app.service_id', '', true)`,
      );
      await client.query(
        `INSERT INTO items (item_id, course_version_id, item_code, item_version, item_family_id, difficulty, expected_fail_rate)
         VALUES ($1::uuid, $2::uuid, $3, 1, $3, 'basic', 0.20)`,
        [uncItemId, ids.ai_cv_id, famUncertain],
      );
      await client.query(
        `INSERT INTO item_concepts (item_id, concept_id, weight)
         VALUES ($1::uuid, $2::uuid, 1.0)`,
        [uncItemId, ids.vdb_concept_id],
      );

      await client.query(
        `SELECT set_config('app.role', 'lms_service', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000007', true),
                set_config('app.service_id', 'LMS-01', true)`,
      );
      const enr19Res = await client.query<{ enrollment_id: string }>(
        `SELECT enrollment_id
         FROM enrollments
         WHERE cohort_id = $1::uuid
         ORDER BY source_enrollment_id ASC
         OFFSET 20 LIMIT 19`,
        [ids.ai_cohort_id],
      );
      for (let i = 0; i < enr19Res.rows.length; i += 1) {
        const enrId = enr19Res.rows[i]!.enrollment_id;
        const evtPk = randomUUID();
        const attPk = randomUUID();
        await client.query(
          `INSERT INTO learning_events (
             event_pk, source_id, event_id, enrollment_id, event_type,
             schema_version, occurred_at, provenance, payload_sha256, payload
           ) VALUES ($1::uuid, 'LMS-01', $2, $3::uuid, 'question_answered', 1, NOW(), 'lms_verified', $4, '{}'::jsonb)`,
          [
            evtPk,
            `evt_unc_${i}_${randomUUID()}`,
            enrId,
            createHash('sha256').update('{}').digest(),
          ],
        );
        await client.query(
          `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
           VALUES ($1::uuid, $2::uuid, 'v1', $3, 'finalized', NOW())`,
          [attPk, enrId, `A_UNC_${i}_${randomUUID()}`],
        );
        await client.query(
          `INSERT INTO item_responses (
             attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, session_id, is_independent, source_event_pk, occurred_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, $4, $5, TRUE, $6::uuid, NOW())`,
          [attPk, enrId, uncItemId, i >= 10, `S_UNC_${i}`, evtPk],
        );
      }

      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const uncStat = await recomputeCohortItemStatistics(client, ids.ai_cohort_id, famUncertain);
      expect(uncStat.independentLearners).toBe(19);
      expect(uncStat.failureCount).toBe(10);
      expect(uncStat.baselineStatus).toBe('uncertain');

      // Test 53 & 54: Regrade L008 on Q012 (FAM_Q012) from pass -> fail (7/20 -> 8/20 = 40% > 35%)
      const origL008Resp = await client.query<{ response_pk: string; attempt_pk: string }>(
        `SELECT response_pk, attempt_pk
         FROM item_responses
         WHERE enrollment_id = $1::uuid AND item_id = $2::uuid AND superseded_by IS NULL
         LIMIT 1`,
        [ids.l008_enr_id, ids.q012_item_id],
      );
      const regradeEvtPk = randomUUID();
      const newRespPk = randomUUID();
      await client.query(
        `SELECT set_config('app.role', 'lms_service', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000007', true),
                set_config('app.service_id', 'LMS-01', true)`,
      );
      await client.query(
        `INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at, checkpoint_verified)
         SELECT e.enrollment_id, $1::uuid, '2026-12-17T08:30:00Z', TRUE
         FROM enrollments e
         WHERE e.source_enrollment_id IN ('ENR001', 'ENR002', 'ENR003')
         ON CONFLICT (enrollment_id, lesson_id) DO NOTHING`,
        ['61000000-0000-4000-8000-000000000004'],
      );
      await client.query(
        `INSERT INTO learning_events (
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload
         ) VALUES ($1::uuid, 'LMS-01', $2, $3::uuid, 'regrade_correction', 1, NOW(), 'system_correction', $4, '{}'::jsonb)`,
        [
          regradeEvtPk,
          `evt_regrade_${randomUUID()}`,
          ids.l008_enr_id,
          createHash('sha256').update('{}').digest(),
        ],
      );
      await client.query(
        `INSERT INTO item_responses (
           response_pk, attempt_pk, enrollment_id, item_id, response_revision,
           is_correct, feedback_given, session_id, is_independent, source_event_pk, occurred_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 2, FALSE, TRUE, 'S_Q012_8', TRUE, $5::uuid, NOW())`,
        [
          newRespPk,
          origL008Resp.rows[0]!.attempt_pk,
          ids.l008_enr_id,
          ids.q012_item_id,
          regradeEvtPk,
        ],
      );
      await client.query(
        `UPDATE item_responses SET superseded_by = $1::uuid WHERE response_pk = $2::uuid`,
        [newRespPk, origL008Resp.rows[0]!.response_pk],
      );

      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const q012Suspect = await recomputeCohortItemStatistics(client, ids.ai_cohort_id, 'FAM_Q012');
      expect(q012Suspect.independentLearners).toBe(20);
      expect(q012Suspect.failureCount).toBe(8);
      expect(q012Suspect.baselineStatus).toBe('suspect_content');

      // Verify cohort_content_issue alert opened and L001-L003 alerts transitioned to withheld_suspect_item
      const contentAlertRes = await client.query<{ status: string }>(
        `SELECT status FROM alerts WHERE cohort_id = $1::uuid AND item_family_id = 'FAM_Q012' AND detection_type = 'cohort_content_issue'`,
        [ids.ai_cohort_id],
      );
      expect(contentAlertRes.rows[0]?.status).toBe('open');

      const withheldRes = await client.query<{ alert_id: string; status: string }>(
        `SELECT alert_id, status FROM alerts WHERE alert_id = ANY($1::uuid[]) ORDER BY alert_id ASC`,
        [[ids.l001_alert_id, ids.l002_alert_id, ids.l003_alert_id]],
      );
      expect(withheldRes.rows.map((r) => r.status)).toEqual([
        'withheld_suspect_item',
        'withheld_suspect_item',
        'withheld_suspect_item',
      ]);

      // Reviewer clears FAM_Q012 -> recompute once restores L001-L003 alerts
      await client.query(
        `SELECT set_config('app.role', 'academic_reviewer', true),
                set_config('app.account_id', '10000000-0000-4000-8000-000000000006', true),
                set_config('app.service_id', '', true)`,
      );
      await client.query(
        `UPDATE cohort_item_statistics SET cleared_by_reviewer = TRUE WHERE cohort_id = $1::uuid AND item_family_id = 'FAM_Q012'`,
        [ids.ai_cohort_id],
      );
      await client.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      const q012Cleared = await recomputeCohortItemStatistics(client, ids.ai_cohort_id, 'FAM_Q012');
      expect(q012Cleared.baselineStatus).toBe('normal');

      const restoredRes = await client.query<{ status: string }>(
        `SELECT status FROM alerts WHERE alert_id = ANY($1::uuid[]) ORDER BY alert_id ASC`,
        [[ids.l001_alert_id, ids.l002_alert_id, ids.l003_alert_id]],
      );
      expect(restoredRes.rows.map((r) => r.status)).toEqual(['open', 'open', 'open']);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('Tests 56, 57, 58, 59, 60 & 72: decay guard, 72h cooldown, snooze restoration, dismissal, recovery, accommodations & missing_follow_up', async () => {
    const hooks = createAnalyticsWorkerHooks();
    // Drain any pre-existing jobs from prior tests without running analytics hooks on L027
    await drainWorkerQueue(pools, {}, 500);

    const ctx = await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      const enrRes = await client.query<{
        enrollment_id: string;
        cohort_id: string;
        course_version_id: string;
      }>(
        `SELECT enrollment_id, cohort_id, course_version_id
         FROM enrollments
         WHERE source_enrollment_id = 'ENR032'`,
      );
      const conceptRes = await client.query<{ concept_id: string }>(
        `SELECT concept_id FROM concepts WHERE concept_key = 'retrieval_strategies'`,
      );
      const lessonRes = await client.query<{ lesson_id: string }>(
        `SELECT lesson_id FROM lessons WHERE course_version_id = $1::uuid AND lesson_key = 'rag_basics'`,
        [enrRes.rows[0]!.course_version_id],
      );
      return {
        enr032Id: enrRes.rows[0]!.enrollment_id,
        cohortId: enrRes.rows[0]!.cohort_id,
        courseVersionId: enrRes.rows[0]!.course_version_id,
        ragConceptId: conceptRes.rows[0]!.concept_id,
        ragLessonId: lessonRes.rows[0]!.lesson_id,
      };
    });

    // Test 56: Approved accommodations_json extension prevents disengagement flag
    expect(
      isBeforeCourseDeadline(
        new Date('2026-12-20T18:00:00Z'),
        '2026-12-19T23:59:00',
        'America/New_York',
        new Date('2026-12-21T23:59:00Z'),
      ),
    ).toBe(true);

    // Create 5 distinct RAG items for L032 (3 misses across 2 sessions -> open alert; 4th miss -> cooldown; 2 passes -> recovery)
    const itemIds: string[] = [];
    await withRlsTransaction(
      pools.academicWrites,
      { role: 'course_owner', accountId: '10000000-0000-4000-8000-000000000005' },
      async (client) => {
        for (let i = 1; i <= 6; i += 1) {
          const itemId = randomUUID();
          const code = `RAG_T_${i}_${randomUUID().slice(0, 6)}`;
          await client.query(
            `INSERT INTO items (item_id, course_version_id, item_code, item_version, item_family_id, difficulty)
             VALUES ($1::uuid, $2::uuid, $3, 1, $3, 'basic')`,
            [itemId, ctx.courseVersionId, code],
          );
          await client.query(
            `INSERT INTO item_concepts (item_id, concept_id, weight) VALUES ($1::uuid, $2::uuid, 1.0)`,
            [itemId, ctx.ragConceptId],
          );
          itemIds.push(itemId);
        }
      },
    );

    // Expose L032 to rag_basics and ingest 3 misses across 2 distinct sessions (> 4h apart)
    const missTimes = [
      { ts: '2026-12-15T10:00:00Z', sid: 'S_L032_1', itemIdx: 0 },
      { ts: '2026-12-15T10:05:00Z', sid: 'S_L032_1', itemIdx: 1 },
      { ts: '2026-12-16T14:00:00Z', sid: 'S_L032_2', itemIdx: 2 },
    ];
    await withRlsTransaction(
      pools.academicWrites,
      {
        role: 'lms_service',
        accountId: '10000000-0000-4000-8000-000000000007',
        serviceId: 'LMS-01',
      },
      async (client) => {
        await client.query(
          `INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at, checkpoint_verified)
           VALUES ($1::uuid, $2::uuid, '2026-12-15T09:50:00Z', TRUE)
           ON CONFLICT (enrollment_id, lesson_id) DO NOTHING`,
          [ctx.enr032Id, ctx.ragLessonId],
        );
        const attPk = randomUUID();
        await client.query(
          `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
           VALUES ($1::uuid, $2::uuid, 'v1', $3, 'finalized', NOW())`,
          [attPk, ctx.enr032Id, `A_L032_${randomUUID()}`],
        );
        for (const m of missTimes) {
          const evtPk = randomUUID();
          await client.query(
            `INSERT INTO learning_events (
               event_pk, source_id, event_id, enrollment_id, event_type,
               schema_version, occurred_at, provenance, payload_sha256, payload
             ) VALUES ($1::uuid, 'LMS-01', $2, $3::uuid, 'question_answered', 1, $4::timestamptz, 'lms_verified', $5, '{}'::jsonb)`,
            [
              evtPk,
              `evt_l032_${randomUUID()}`,
              ctx.enr032Id,
              m.ts,
              createHash('sha256').update('{}').digest(),
            ],
          );
          await client.query(
            `INSERT INTO item_responses (
               attempt_pk, enrollment_id, item_id, response_revision,
               is_correct, feedback_given, session_id, is_independent, source_event_pk, occurred_at
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, FALSE, TRUE, $4, TRUE, $5::uuid, $6::timestamptz)`,
            [attPk, ctx.enr032Id, itemIds[m.itemIdx]!, m.sid, evtPk, m.ts],
          );
          await client.query(
            `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, payload)
             VALUES ($1, 'process_event', $2::uuid, jsonb_build_object('event_pk', $3::text))`,
            [`event:${evtPk}`, ctx.enr032Id, evtPk],
          );
        }
      },
    );

    await drainWorkerQueue(pools, hooks, 500);

    const openedAlert = await withRlsTransaction(
      pools.worker,
      { role: 'worker' },
      async (client) => {
        const res = await client.query<{
          alert_id: string;
          status: string;
          notification_count: number;
        }>(
          `SELECT alert_id, status, notification_count
         FROM alerts
         WHERE enrollment_id = $1::uuid AND concept_id = $2::uuid AND detection_type = 'conceptual_gap'`,
          [ctx.enr032Id, ctx.ragConceptId],
        );
        return res.rows[0]!;
      },
    );
    expect(openedAlert.status).toBe('open');
    expect(openedAlert.notification_count).toBe(1);

    // Test 58: 4th miss within 72h updates alert continuously while keeping notification_count = 1
    await withRlsTransaction(
      pools.academicWrites,
      {
        role: 'lms_service',
        accountId: '10000000-0000-4000-8000-000000000007',
        serviceId: 'LMS-01',
      },
      async (client) => {
        const evtPk = randomUUID();
        const attPk = randomUUID();
        await client.query(
          `INSERT INTO learning_events (
             event_pk, source_id, event_id, enrollment_id, event_type,
             schema_version, occurred_at, provenance, payload_sha256, payload
           ) VALUES ($1::uuid, 'LMS-01', $2, $3::uuid, 'question_answered', 1, '2026-12-17T02:00:00Z', 'lms_verified', $4, '{}'::jsonb)`,
          [
            evtPk,
            `evt_l032_4_${randomUUID()}`,
            ctx.enr032Id,
            createHash('sha256').update('{}').digest(),
          ],
        );
        await client.query(
          `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
           VALUES ($1::uuid, $2::uuid, 'v1', $3, 'finalized', NOW())`,
          [attPk, ctx.enr032Id, `A_L032_4_${randomUUID()}`],
        );
        await client.query(
          `INSERT INTO item_responses (
             attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, feedback_given, session_id, is_independent, source_event_pk, occurred_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, FALSE, TRUE, 'S_L032_3', TRUE, $4::uuid, '2026-12-17T02:00:00Z')`,
          [attPk, ctx.enr032Id, itemIds[3]!, evtPk],
        );
        await client.query(
          `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, payload)
           VALUES ($1, 'process_event', $2::uuid, jsonb_build_object('event_pk', $3::text))`,
          [`event:${evtPk}`, ctx.enr032Id, evtPk],
        );
      },
    );
    await drainWorkerQueue(pools, hooks, 500);

    const after4thMiss = await withRlsTransaction(
      pools.worker,
      { role: 'worker' },
      async (client) => {
        const a = await client.query<{ notification_count: number }>(
          `SELECT notification_count FROM alerts WHERE alert_id = $1::uuid`,
          [openedAlert.alert_id],
        );
        const n = await client.query<{ status: string }>(
          `SELECT status FROM alert_notifications WHERE alert_id = $1::uuid AND status = 'suppressed_cooldown'`,
          [openedAlert.alert_id],
        );
        return {
          notificationCount: a.rows[0]!.notification_count,
          suppressedCount: n.rowCount ?? 0,
        };
      },
    );
    expect(after4thMiss.notificationCount).toBe(1);
    expect(after4thMiss.suppressedCount).toBeGreaterThanOrEqual(1);

    // Test 72: Snooze an 'acknowledged' alert past snoozed_until -> restores 'acknowledged'
    await withRlsTransaction(
      pools.academicWrites,
      { role: 'instructor', accountId: '10000000-0000-4000-8000-000000000001' },
      async (client) => {
        await client.query(
          `UPDATE alerts
           SET status = 'snoozed',
               prior_active_status = 'acknowledged',
               snoozed_until = NOW() - INTERVAL '1 hour'
           WHERE alert_id = $1::uuid`,
          [openedAlert.alert_id],
        );
      },
    );
    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      await evaluateConceptualGapAlerts(client, ctx.enr032Id, { suppressNotifications: true });
      const res = await client.query<{ status: string }>(
        `SELECT status FROM alerts WHERE alert_id = $1::uuid`,
        [openedAlert.alert_id],
      );
      expect(res.rows[0]!.status).toBe('acknowledged');
    });

    // Test 60: Record missing_follow_up separately from recovered/failed
    await withRlsTransaction(
      pools.academicWrites,
      { role: 'instructor', accountId: '10000000-0000-4000-8000-000000000001' },
      async (client) => {
        const intRes = await client.query<{ intervention_id: string }>(
          `INSERT INTO interventions (alert_id, instructor_id, action_type, prescribed_activity, rationale)
           VALUES ($1::uuid, '10000000-0000-4000-8000-000000000001'::uuid, 'assign_intervention', 'RAG review', 'Struggling')
           RETURNING intervention_id`,
          [openedAlert.alert_id],
        );
        await client.query(
          `INSERT INTO alert_follow_ups (intervention_id, instructor_id, outcome_status, notes)
           VALUES ($1::uuid, '10000000-0000-4000-8000-000000000001'::uuid, 'missing_follow_up', 'No 7-day follow-up evidence')`,
          [intRes.rows[0]!.intervention_id],
        );
        const fuRes = await client.query<{ outcome_status: string }>(
          `SELECT outcome_status FROM alert_follow_ups WHERE intervention_id = $1::uuid`,
          [intRes.rows[0]!.intervention_id],
        );
        expect(fuRes.rows[0]!.outcome_status).toBe('missing_follow_up');
      },
    );

    // Test 59: Fresh unassisted passes lift mastery >= 0.40 -> resolves alert
    await withRlsTransaction(
      pools.academicWrites,
      {
        role: 'lms_service',
        accountId: '10000000-0000-4000-8000-000000000007',
        serviceId: 'LMS-01',
      },
      async (client) => {
        const attPk = randomUUID();
        await client.query(
          `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
           VALUES ($1::uuid, $2::uuid, 'v1', $3, 'finalized', NOW())`,
          [attPk, ctx.enr032Id, `A_L032_REC_${randomUUID()}`],
        );
        for (const idx of [4, 5]) {
          const evtPk = randomUUID();
          await client.query(
            `INSERT INTO learning_events (
               event_pk, source_id, event_id, enrollment_id, event_type,
               schema_version, occurred_at, provenance, payload_sha256, payload
             ) VALUES ($1::uuid, 'LMS-01', $2, $3::uuid, 'question_answered', 1, '2026-12-18T10:00:00Z', 'lms_verified', $4, '{}'::jsonb)`,
            [
              evtPk,
              `evt_l032_rec_${idx}_${randomUUID()}`,
              ctx.enr032Id,
              createHash('sha256').update('{}').digest(),
            ],
          );
          await client.query(
            `INSERT INTO item_responses (
               attempt_pk, enrollment_id, item_id, response_revision,
               is_correct, feedback_given, session_id, is_independent, source_event_pk, occurred_at
             ) VALUES ($1::uuid, $2::uuid, $3::uuid, 1, TRUE, TRUE, 'S_L032_4', TRUE, $4::uuid, '2026-12-18T10:00:00Z')`,
            [attPk, ctx.enr032Id, itemIds[idx]!, evtPk],
          );
          await client.query(
            `INSERT INTO processing_jobs (processing_key, job_type, enrollment_id, payload)
             VALUES ($1, 'process_event', $2::uuid, jsonb_build_object('event_pk', $3::text))`,
            [`event:${evtPk}`, ctx.enr032Id, evtPk],
          );
        }
      },
    );
    await drainWorkerQueue(pools, hooks, 500);

    await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
      const res = await client.query<{ status: string }>(
        `SELECT status FROM alerts WHERE alert_id = $1::uuid`,
        [openedAlert.alert_id],
      );
      expect(res.rows[0]!.status).toBe('resolved');
    });

    // Test 57 & Test 72 (dismissed never auto-reopens; retention_decay never opens a new alert)
    const testDismissClient = await pools.worker.connect();
    try {
      await testDismissClient.query('BEGIN');
      await testDismissClient.query(
        `SELECT set_config('app.role', 'worker', true),
                set_config('app.account_id', '', true),
                set_config('app.service_id', '', true)`,
      );
      await testDismissClient.query(
        `INSERT INTO alerts (
           cohort_id, enrollment_id, concept_id, detection_type, status,
           priority_rank, severity, summary_text, uncertainty_note
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'conceptual_gap', 'dismissed',
           50, 'medium', 'Dismissed by instructor', 'Test 72'
         )`,
        [ctx.cohortId, ctx.enr032Id, ctx.ragConceptId],
      );
      await recomputeEnrollmentMastery(testDismissClient, ctx.enr032Id);
      const decayAlerts = await evaluateConceptualGapAlerts(testDismissClient, ctx.enr032Id, {
        triggerEventType: 'retention_decay',
      });
      expect(decayAlerts).toEqual([]);
    } finally {
      await testDismissClient.query('ROLLBACK').catch(() => {});
      testDismissClient.release();
    }
  });
});
