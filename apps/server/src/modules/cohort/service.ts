import type { PoolClient } from 'pg';
import { evaluateConceptualGapAlerts } from '../detection/service.js';
import { recomputeEnrollmentMastery } from '../mastery/service.js';

export type CohortBaselineStatus = 'uncertain' | 'normal' | 'suspect_content';

export interface CohortItemClassification {
  readonly baselineStatus: CohortBaselineStatus;
  readonly failureRate: number;
}

export interface CohortItemStatResult {
  readonly cohortId: string;
  readonly itemFamilyId: string;
  readonly independentLearners: number;
  readonly failureCount: number;
  readonly failureRate: number;
  readonly baselineStatus: CohortBaselineStatus;
  readonly clearedByReviewer: boolean;
  readonly reconciledEnrollments: number;
}

/**
 * Pure cohort item baseline classifier (Tests 52 & 53):
 * - N < 20 -> 'uncertain'
 * - N >= 20 and failure_rate > max(0.35, expected_fail_rate) (strict >) -> 'suspect_content'
 *   unless cleared_by_reviewer is true
 * - otherwise -> 'normal'
 */
export function classifyCohortItemBaseline(
  independentLearners: number,
  failureCount: number,
  expectedFailRate: number,
  clearedByReviewer = false,
): CohortItemClassification {
  if (independentLearners <= 0) {
    return { baselineStatus: 'uncertain', failureRate: 0 };
  }
  const failureRate = failureCount / independentLearners;
  if (independentLearners < 20) {
    return { baselineStatus: 'uncertain', failureRate };
  }
  if (clearedByReviewer) {
    return { baselineStatus: 'normal', failureRate };
  }
  const threshold = Math.max(0.35, expectedFailRate);
  const baselineStatus: CohortBaselineStatus =
    failureRate > threshold ? 'suspect_content' : 'normal';
  return { baselineStatus, failureRate };
}

/**
 * Recomputes `cohort_item_statistics` from the first independent attempt per unique
 * `learner_account_id` in the cohort, manages `cohort_content_issue` alerts, and
 * reconciles affected learner `conceptual_gap` alerts (Test 54).
 */
export async function recomputeCohortItemStatistics(
  client: PoolClient,
  cohortId: string,
  itemFamilyId: string,
): Promise<CohortItemStatResult> {
  const countsRes = await client.query<{
    independent_learners: number;
    failure_count: number;
    expected_fail_rate: number;
  }>(
    `WITH ranked AS (
       SELECT
         e.learner_account_id,
         ir.is_correct,
         i.expected_fail_rate,
         ROW_NUMBER() OVER (
           PARTITION BY e.learner_account_id
           ORDER BY ir.occurred_at ASC, ir.received_at ASC, ir.response_pk ASC
         ) AS rn
       FROM item_responses ir
       JOIN enrollments e ON e.enrollment_id = ir.enrollment_id
       JOIN items i ON i.item_id = ir.item_id
       WHERE e.cohort_id = $1::uuid
         AND i.item_family_id = $2
         AND ir.is_independent = TRUE
         AND ir.superseded_by IS NULL
     )
     SELECT
       COUNT(*)::int AS independent_learners,
       COUNT(*) FILTER (WHERE is_correct = FALSE)::int AS failure_count,
       COALESCE(MAX(expected_fail_rate), 0.20) AS expected_fail_rate
     FROM ranked
     WHERE rn = 1`,
    [cohortId, itemFamilyId],
  );
  const row = countsRes.rows[0] ?? {
    independent_learners: 0,
    failure_count: 0,
    expected_fail_rate: 0.2,
  };

  const prevRes = await client.query<{
    baseline_status: CohortBaselineStatus;
    cleared_by_reviewer: boolean;
  }>(
    `SELECT baseline_status, cleared_by_reviewer
     FROM cohort_item_statistics
     WHERE cohort_id = $1::uuid AND item_family_id = $2
     LIMIT 1`,
    [cohortId, itemFamilyId],
  );
  const clearedByReviewer = prevRes.rows[0]?.cleared_by_reviewer ?? false;
  const prevStatus = prevRes.rows[0]?.baseline_status ?? null;

  const { baselineStatus, failureRate } = classifyCohortItemBaseline(
    row.independent_learners,
    row.failure_count,
    row.expected_fail_rate,
    clearedByReviewer,
  );

  await client.query(
    `INSERT INTO cohort_item_statistics (
       cohort_id, item_family_id, independent_learners, failure_count,
       failure_rate, baseline_status, cleared_by_reviewer, updated_at
     ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (cohort_id, item_family_id) DO UPDATE
       SET independent_learners = EXCLUDED.independent_learners,
           failure_count = EXCLUDED.failure_count,
           failure_rate = EXCLUDED.failure_rate,
           baseline_status = EXCLUDED.baseline_status,
           updated_at = NOW()`,
    [
      cohortId,
      itemFamilyId,
      row.independent_learners,
      row.failure_count,
      failureRate,
      baselineStatus,
      clearedByReviewer,
    ],
  );

  const suspectRes = await client.query<{ item_family_id: string }>(
    `SELECT item_family_id
     FROM cohort_item_statistics
     WHERE cohort_id = $1::uuid
       AND baseline_status = 'suspect_content'
       AND cleared_by_reviewer = FALSE`,
    [cohortId],
  );
  const suspectFamilies = new Set(suspectRes.rows.map((r) => r.item_family_id));

  let reconciledEnrollments = 0;

  if (baselineStatus === 'suspect_content') {
    const pct = (failureRate * 100).toFixed(1);
    const summaryText = `Item family ${itemFamilyId} flagged as suspect_content (${row.failure_count}/${row.independent_learners} = ${pct}% independent failures).`;
    const uncertaintyNote = `Cohort-wide failure rate exceeds max(35%, ${(row.expected_fail_rate * 100).toFixed(1)}%) across N=${row.independent_learners} learners; dependent learner alerts are withheld pending review.`;

    await client.query(
      `INSERT INTO alerts (
         cohort_id, item_family_id, detection_type, status,
         priority_rank, severity, summary_text, uncertainty_note
       ) VALUES (
         $1::uuid, $2, 'cohort_content_issue', 'open',
         90, 'high', $3, $4
       )
       ON CONFLICT (cohort_id, item_family_id)
       WHERE detection_type = 'cohort_content_issue'
         AND status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed')
       DO UPDATE
         SET summary_text = EXCLUDED.summary_text,
             uncertainty_note = EXCLUDED.uncertainty_note,
             updated_at = NOW()`,
      [cohortId, itemFamilyId, summaryText, uncertaintyNote],
    );

    const affectedEnrRes = await client.query<{ enrollment_id: string }>(
      `SELECT DISTINCT a.enrollment_id
       FROM alerts a
       WHERE a.cohort_id = $1::uuid
         AND a.enrollment_id IS NOT NULL
         AND a.detection_type = 'conceptual_gap'
         AND a.status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed')`,
      [cohortId],
    );

    for (const enr of affectedEnrRes.rows) {
      await recomputeEnrollmentMastery(client, enr.enrollment_id, {
        excludedItemFamilyIds: suspectFamilies,
      });
      await evaluateConceptualGapAlerts(client, enr.enrollment_id, {
        triggerEventType: 'cohort_reconciliation',
        suppressNotifications: true,
      });
      reconciledEnrollments += 1;
    }
  } else {
    await client.query(
      `UPDATE alerts
       SET status = 'resolved',
           version = version + 1,
           updated_at = NOW()
       WHERE cohort_id = $1::uuid
         AND item_family_id = $2
         AND detection_type = 'cohort_content_issue'
         AND status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed')`,
      [cohortId, itemFamilyId],
    );

    if (prevStatus === 'suspect_content' || clearedByReviewer) {
      const withheldEnrRes = await client.query<{ enrollment_id: string }>(
        `SELECT DISTINCT a.enrollment_id
         FROM alerts a
         WHERE a.cohort_id = $1::uuid
           AND a.enrollment_id IS NOT NULL
           AND a.detection_type = 'conceptual_gap'
           AND a.status = 'withheld_suspect_item'`,
        [cohortId],
      );

      for (const enr of withheldEnrRes.rows) {
        await recomputeEnrollmentMastery(client, enr.enrollment_id, {
          excludedItemFamilyIds: suspectFamilies,
        });
        await evaluateConceptualGapAlerts(client, enr.enrollment_id, {
          triggerEventType: 'cohort_reconciliation',
          suppressNotifications: true,
        });
        reconciledEnrollments += 1;
      }
    }
  }

  return {
    cohortId,
    itemFamilyId,
    independentLearners: row.independent_learners,
    failureCount: row.failure_count,
    failureRate,
    baselineStatus,
    clearedByReviewer,
    reconciledEnrollments,
  };
}
