import type { PoolClient } from 'pg';
import { countDistinctQualifyingSessions } from './midnight.js';

export interface EvaluateAlertsOptions {
  readonly triggerEventType?: string;
  readonly suppressNotifications?: boolean;
}

export interface EvaluatedAlertResult {
  readonly alertId: string;
  readonly conceptId: string;
  readonly action:
    | 'opened'
    | 'updated'
    | 'resolved'
    | 'withheld_suspect_item'
    | 'reopened_from_withheld'
    | 'snooze_restored';
  readonly status: string;
}

interface EnrollmentContextRow {
  readonly enrollment_id: string;
  readonly learner_account_id: string;
  readonly cohort_id: string;
  readonly status: string;
  readonly timezone: string;
}

interface ConceptStateRow {
  readonly concept_id: string;
  readonly concept_name: string;
  readonly mastery_p: number;
  readonly exposure_count: number;
  readonly independent_count: number;
  readonly distinct_missed_cnt: number;
}

interface QualifyingMissRow {
  readonly response_pk: string;
  readonly session_id: string;
  readonly occurred_at: Date;
  readonly item_family_id: string;
}

interface ExistingAlertRow {
  readonly alert_id: string;
  readonly status: string;
  readonly prior_active_status: string | null;
  readonly snoozed_until: Date | null;
  readonly cooldown_until: Date | null;
  readonly notification_count: number;
}

const ACTIVE_STATUSES = new Set(['open', 'acknowledged', 'intervention_assigned', 'snoozed']);

/**
 * Evaluates and reconciles `conceptual_gap` alerts for an enrollment against current
 * `learner_concept_state`, non-suspect `item_responses`, `activity_intervals` (midnight
 * guardrail), 72-hour notification cooldown, snooze expiry restoration, and dismissal rules.
 */
export async function evaluateConceptualGapAlerts(
  client: PoolClient,
  enrollmentId: string,
  options: EvaluateAlertsOptions = {},
): Promise<EvaluatedAlertResult[]> {
  const enrRes = await client.query<EnrollmentContextRow>(
    `SELECT e.enrollment_id, e.learner_account_id, e.cohort_id, e.status, c.timezone
     FROM enrollments e
     JOIN cohorts co ON co.cohort_id = e.cohort_id
     JOIN course_versions cv ON cv.course_version_id = e.course_version_id
     JOIN courses c ON c.course_id = cv.course_id
     WHERE e.enrollment_id = $1::uuid
     LIMIT 1`,
    [enrollmentId],
  );
  const enr = enrRes.rows[0];
  if (!enr || enr.status !== 'active') {
    return [];
  }

  const suspectRes = await client.query<{ item_family_id: string }>(
    `SELECT item_family_id
     FROM cohort_item_statistics
     WHERE cohort_id = $1::uuid
       AND baseline_status = 'suspect_content'
       AND cleared_by_reviewer = FALSE`,
    [enr.cohort_id],
  );
  const suspectFamilies = new Set(suspectRes.rows.map((r) => r.item_family_id));

  const statesRes = await client.query<ConceptStateRow>(
    `SELECT lcs.concept_id, c.display_name AS concept_name, lcs.mastery_p, lcs.exposure_count,
            lcs.independent_count, lcs.distinct_missed_cnt
     FROM learner_concept_state lcs
     JOIN concepts c ON c.concept_id = lcs.concept_id
     WHERE lcs.enrollment_id = $1::uuid
     ORDER BY c.display_name ASC`,
    [enrollmentId],
  );
  if (statesRes.rows.length === 0) {
    return [];
  }

  const intervalsRes = await client.query<{ start_at: Date; end_at: Date }>(
    `SELECT lower(active_range) AS start_at, upper(active_range) AS end_at
     FROM activity_intervals
     WHERE learner_account_id = $1::uuid
     ORDER BY lower(active_range) ASC`,
    [enr.learner_account_id],
  );
  const intervals = intervalsRes.rows.map((r) => ({ startAt: r.start_at, endAt: r.end_at }));

  const nowRes = await client.query<{ now: Date }>(`SELECT NOW() AS now`);
  const now = nowRes.rows[0]!.now;
  const suppressNotifications = options.suppressNotifications === true;
  const isDecayOnly = options.triggerEventType === 'retention_decay';

  const results: EvaluatedAlertResult[] = [];

  for (const state of statesRes.rows) {
    const missesRes = await client.query<QualifyingMissRow>(
      `SELECT ir.response_pk, ir.session_id, ir.occurred_at, i.item_family_id
       FROM item_responses ir
       JOIN items i ON i.item_id = ir.item_id
       JOIN item_concepts ic ON ic.item_id = ir.item_id AND ic.concept_id = $2::uuid
       WHERE ir.enrollment_id = $1::uuid
         AND ir.is_independent = TRUE
         AND ir.superseded_by IS NULL
         AND ir.hints_used = 0
         AND ir.answer_revealed = FALSE
         AND i.mapping_status = 'approved'
         AND ir.is_correct = FALSE
       ORDER BY ir.occurred_at ASC, ir.received_at ASC, ir.response_pk ASC`,
      [enrollmentId, state.concept_id],
    );

    const nonSuspectMisses = missesRes.rows.filter((r) => !suspectFamilies.has(r.item_family_id));
    const distinctMissedFamilies = new Set(nonSuspectMisses.map((r) => r.item_family_id));
    const qualifyingSessions = countDistinctQualifyingSessions(
      nonSuspectMisses.map((r) => ({ occurredAt: r.occurred_at, sessionId: r.session_id })),
      intervals,
      enr.timezone,
    );

    const isEligible =
      state.exposure_count >= 1 &&
      state.mastery_p < 0.4 &&
      distinctMissedFamilies.size >= 3 &&
      qualifyingSessions >= 2;

    const existingRes = await client.query<ExistingAlertRow>(
      `SELECT alert_id, status, prior_active_status, snoozed_until, cooldown_until, notification_count
       FROM alerts
       WHERE enrollment_id = $1::uuid
         AND concept_id = $2::uuid
         AND detection_type = 'conceptual_gap'
       ORDER BY
         CASE WHEN status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed') THEN 0
              WHEN status = 'withheld_suspect_item' THEN 1
              WHEN status = 'dismissed' THEN 2
              ELSE 3 END,
         updated_at DESC
       LIMIT 1`,
      [enrollmentId, state.concept_id],
    );
    const existing = existingRes.rows[0];
    const masteryPct = (state.mastery_p * 100).toFixed(1);
    const summaryText = `${state.concept_name} mastery at ${masteryPct}% with ${distinctMissedFamilies.size} distinct missed item families across ${qualifyingSessions} sessions.`;
    const uncertaintyNote = `Based on ${state.independent_count} independent observations (${suspectFamilies.size} suspect item families excluded).`;
    const severity = state.mastery_p < 0.25 ? 'high' : 'medium';
    const priorityRank = Math.max(1, Math.min(100, Math.round((1 - state.mastery_p) * 100)));

    if (existing && ACTIVE_STATUSES.has(existing.status)) {
      if (!isEligible) {
        if (state.mastery_p < 0.4 && suspectFamilies.size > 0) {
          await client.query(
            `UPDATE alerts
             SET status = 'withheld_suspect_item',
                 prior_active_status = COALESCE(prior_active_status, status),
                 summary_text = $2,
                 uncertainty_note = $3,
                 version = version + 1,
                 updated_at = NOW()
             WHERE alert_id = $1::uuid`,
            [existing.alert_id, summaryText, uncertaintyNote],
          );
          results.push({
            alertId: existing.alert_id,
            conceptId: state.concept_id,
            action: 'withheld_suspect_item',
            status: 'withheld_suspect_item',
          });
        } else {
          await client.query(
            `UPDATE alerts
             SET status = 'resolved',
                 prior_active_status = NULL,
                 snoozed_until = NULL,
                 summary_text = $2,
                 uncertainty_note = $3,
                 version = version + 1,
                 updated_at = NOW()
             WHERE alert_id = $1::uuid`,
            [existing.alert_id, summaryText, uncertaintyNote],
          );
          results.push({
            alertId: existing.alert_id,
            conceptId: state.concept_id,
            action: 'resolved',
            status: 'resolved',
          });
        }
        continue;
      }

      if (
        existing.status === 'snoozed' &&
        existing.snoozed_until !== null &&
        existing.snoozed_until.getTime() <= now.getTime()
      ) {
        const restoredStatus = existing.prior_active_status ?? 'open';
        await client.query(
          `UPDATE alerts
           SET status = $2,
               prior_active_status = NULL,
               snoozed_until = NULL,
               summary_text = $3,
               uncertainty_note = $4,
               version = version + 1,
               updated_at = NOW()
           WHERE alert_id = $1::uuid`,
          [existing.alert_id, restoredStatus, summaryText, uncertaintyNote],
        );
        results.push({
          alertId: existing.alert_id,
          conceptId: state.concept_id,
          action: 'snooze_restored',
          status: restoredStatus,
        });
        continue;
      }

      const inCooldown =
        existing.cooldown_until !== null && existing.cooldown_until.getTime() > now.getTime();
      const shouldNotify = !suppressNotifications && !inCooldown;

      await client.query(
        `UPDATE alerts
         SET priority_rank = $2,
             severity = $3,
             summary_text = $4,
             uncertainty_note = $5,
             cooldown_until = CASE WHEN $6 THEN NOW() + INTERVAL '72 hours' ELSE cooldown_until END,
             notification_count = notification_count + CASE WHEN $6 THEN 1 ELSE 0 END,
             updated_at = NOW()
         WHERE alert_id = $1::uuid`,
        [existing.alert_id, priorityRank, severity, summaryText, uncertaintyNote, shouldNotify],
      );

      if (!suppressNotifications) {
        const notifStatus = shouldNotify ? 'queued' : 'suppressed_cooldown';
        const deliveryKey = `${notifStatus}:${existing.alert_id}:${nonSuspectMisses.length}:${options.triggerEventType ?? 'eval'}`;
        await client.query(
          `INSERT INTO alert_notifications (alert_id, delivery_key, status)
           VALUES ($1::uuid, $2, $3)
           ON CONFLICT (delivery_key) DO NOTHING`,
          [existing.alert_id, deliveryKey, notifStatus],
        );
      }

      results.push({
        alertId: existing.alert_id,
        conceptId: state.concept_id,
        action: 'updated',
        status: existing.status,
      });
      continue;
    }

    if (existing && existing.status === 'withheld_suspect_item') {
      if (isEligible) {
        const restoredStatus = existing.prior_active_status ?? 'open';
        await client.query(
          `UPDATE alerts
           SET status = $2,
               prior_active_status = NULL,
               summary_text = $3,
               uncertainty_note = $4,
               version = version + 1,
               updated_at = NOW()
           WHERE alert_id = $1::uuid`,
          [existing.alert_id, restoredStatus, summaryText, uncertaintyNote],
        );
        results.push({
          alertId: existing.alert_id,
          conceptId: state.concept_id,
          action: 'reopened_from_withheld',
          status: restoredStatus,
        });
      }
      continue;
    }

    if (existing && existing.status === 'dismissed') {
      // Test 72: dismissed alerts never auto-reopen on new misses without explicit instructor review.
      continue;
    }

    if (isEligible && !isDecayOnly) {
      const insertRes = await client.query<{ alert_id: string }>(
        `INSERT INTO alerts (
           cohort_id, enrollment_id, concept_id, detection_type, status,
           priority_rank, severity, summary_text, uncertainty_note,
           cooldown_until, notification_count
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'conceptual_gap', 'open',
           $4, $5, $6, $7,
           NOW() + INTERVAL '72 hours', $8
         )
         RETURNING alert_id`,
        [
          enr.cohort_id,
          enrollmentId,
          state.concept_id,
          priorityRank,
          severity,
          summaryText,
          uncertaintyNote,
          suppressNotifications ? 0 : 1,
        ],
      );
      const alertId = insertRes.rows[0]!.alert_id;

      for (const miss of nonSuspectMisses) {
        await client.query(
          `INSERT INTO alert_evidence (
             alert_id, evidence_type, reference_id, included_in_trigger,
             observation_text, interpretation_text
           ) VALUES (
             $1::uuid, 'item_response', $2, TRUE,
             $3, $4
           )
           ON CONFLICT (alert_id, evidence_type, reference_id) DO NOTHING`,
          [
            alertId,
            miss.response_pk,
            `Missed independent item family ${miss.item_family_id} at ${miss.occurred_at.toISOString()}`,
            `Included in conceptual_gap trigger for ${state.concept_name}.`,
          ],
        );
      }

      if (!suppressNotifications) {
        await client.query(
          `INSERT INTO alert_notifications (alert_id, delivery_key, status)
           VALUES ($1::uuid, $2, 'queued')
           ON CONFLICT (delivery_key) DO NOTHING`,
          [alertId, `open:${alertId}`],
        );
      }

      results.push({
        alertId,
        conceptId: state.concept_id,
        action: 'opened',
        status: 'open',
      });
    }
  }

  return results;
}
