import { BKT_PARAMS } from '@learntrace/shared';
import type { PoolClient } from 'pg';
import {
  classifyConceptState,
  computeElapsedDays,
  stepBkt,
  type ConceptStateLabel,
  type ItemDifficulty,
} from './bkt.js';

export interface RecomputedConceptSummary {
  readonly conceptId: string;
  readonly conceptKey: string;
  readonly masteryP: number;
  readonly stateLabel: ConceptStateLabel;
  readonly exposureCount: number;
  readonly independentCount: number;
  readonly distinctMissedCount: number;
  readonly assistedCount: number;
  readonly lastObservedAt: Date | null;
}

export interface RecomputeMasteryOptions {
  readonly excludedItemFamilyIds?: ReadonlySet<string>;
}

interface ConceptRow {
  concept_id: string;
  concept_key: string;
}

interface ExposureRow {
  concept_id: string;
  exposure_count: string;
}

interface ResponseWithConceptRow {
  response_pk: string;
  item_family_id: string;
  difficulty: ItemDifficulty;
  mapping_status: string;
  is_correct: boolean | null;
  hints_used: number;
  answer_revealed: boolean;
  feedback_given: boolean;
  is_independent: boolean;
  superseded_by: string | null;
  occurred_at: Date;
  concept_id: string;
  weight: number;
}

interface ConceptAccumulator {
  readonly conceptId: string;
  readonly conceptKey: string;
  masteryP: number;
  exposureCount: number;
  independentCount: number;
  assistedCount: number;
  lastObservedAt: Date | null;
  readonly missedFamilies: Set<string>;
}

/**
 * Deterministically recomputes weighted BKT mastery state for every concept in an enrollment.
 */
export async function recomputeEnrollmentMastery(
  client: PoolClient,
  enrollmentId: string,
  options: RecomputeMasteryOptions = {},
): Promise<RecomputedConceptSummary[]> {
  const enrRes = await client.query<{ course_version_id: string }>(
    'SELECT course_version_id FROM enrollments WHERE enrollment_id = $1::uuid',
    [enrollmentId],
  );
  const courseVersionId = enrRes.rows[0]?.course_version_id;
  if (!courseVersionId) {
    return [];
  }

  const conceptsRes = await client.query<ConceptRow>(
    `SELECT concept_id, concept_key
     FROM concepts
     WHERE course_version_id = $1::uuid
     ORDER BY concept_key ASC`,
    [courseVersionId],
  );

  const states = new Map<string, ConceptAccumulator>();
  for (const c of conceptsRes.rows) {
    states.set(c.concept_id, {
      conceptId: c.concept_id,
      conceptKey: c.concept_key,
      masteryP: BKT_PARAMS.p0,
      exposureCount: 0,
      independentCount: 0,
      assistedCount: 0,
      lastObservedAt: null,
      missedFamilies: new Set<string>(),
    });
  }

  if (states.size === 0) {
    return [];
  }

  const exposuresRes = await client.query<ExposureRow>(
    `SELECT lc.concept_id, COUNT(*)::text AS exposure_count
     FROM lesson_progress lp
     JOIN lesson_concepts lc ON lc.lesson_id = lp.lesson_id
     WHERE lp.enrollment_id = $1::uuid
     GROUP BY lc.concept_id`,
    [enrollmentId],
  );
  for (const row of exposuresRes.rows) {
    const acc = states.get(row.concept_id);
    if (acc) {
      acc.exposureCount = Number(row.exposure_count);
    }
  }

  const responsesRes = await client.query<ResponseWithConceptRow>(
    `SELECT
       ir.response_pk,
       i.item_family_id,
       i.difficulty,
       i.mapping_status,
       ir.is_correct,
       ir.hints_used,
       ir.answer_revealed,
       ir.feedback_given,
       ir.is_independent,
       ir.superseded_by,
       ir.occurred_at,
       ic.concept_id,
       ic.weight
     FROM item_responses ir
     JOIN learning_events le ON le.event_pk = ir.source_event_pk
     JOIN items i ON i.item_id = ir.item_id
     JOIN item_concepts ic ON ic.item_id = i.item_id
     WHERE ir.enrollment_id = $1::uuid
     ORDER BY ir.occurred_at ASC, le.received_at ASC, le.event_pk ASC`,
    [enrollmentId],
  );

  const excluded = options.excludedItemFamilyIds;

  for (const row of responsesRes.rows) {
    const acc = states.get(row.concept_id);
    if (!acc) {
      continue;
    }

    const isAssisted = row.hints_used > 0 || row.answer_revealed;
    if (isAssisted && row.superseded_by === null) {
      acc.assistedCount += 1;
    }

    const isEligible =
      row.is_independent &&
      row.superseded_by === null &&
      row.is_correct !== null &&
      !isAssisted &&
      row.mapping_status === 'approved' &&
      !(excluded?.has(row.item_family_id) ?? false);

    if (!isEligible) {
      continue;
    }

    const occurredAt = new Date(row.occurred_at);
    const elapsedDays = computeElapsedDays(acc.lastObservedAt, occurredAt);
    const step = stepBkt(acc.masteryP, {
      isCorrect: row.is_correct!,
      conceptWeight: row.weight,
      difficulty: row.difficulty,
      feedbackGiven: row.feedback_given,
      elapsedDays,
    });

    acc.masteryP = step.nextMastery;
    acc.independentCount += 1;
    acc.lastObservedAt = occurredAt;
    if (!row.is_correct) {
      acc.missedFamilies.add(row.item_family_id);
    }
  }

  const summaries: RecomputedConceptSummary[] = [];

  for (const acc of states.values()) {
    const stateLabel = classifyConceptState(acc.masteryP, acc.exposureCount, acc.independentCount);
    const distinctMissedCount = acc.missedFamilies.size;

    await client.query(
      `INSERT INTO learner_concept_state (
         enrollment_id, concept_id, mastery_p, state_label,
         exposure_count, independent_count, distinct_missed_cnt,
         assisted_count, last_observed_at, algo_version, updated_at
       )
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, 'bkt_v2_weighted', NOW())
       ON CONFLICT (enrollment_id, concept_id) DO UPDATE SET
         mastery_p = EXCLUDED.mastery_p,
         state_label = EXCLUDED.state_label,
         exposure_count = EXCLUDED.exposure_count,
         independent_count = EXCLUDED.independent_count,
         distinct_missed_cnt = EXCLUDED.distinct_missed_cnt,
         assisted_count = EXCLUDED.assisted_count,
         last_observed_at = EXCLUDED.last_observed_at,
         algo_version = EXCLUDED.algo_version,
         updated_at = NOW()`,
      [
        enrollmentId,
        acc.conceptId,
        acc.masteryP,
        stateLabel,
        acc.exposureCount,
        acc.independentCount,
        distinctMissedCount,
        acc.assistedCount,
        acc.lastObservedAt,
      ],
    );

    summaries.push({
      conceptId: acc.conceptId,
      conceptKey: acc.conceptKey,
      masteryP: acc.masteryP,
      stateLabel,
      exposureCount: acc.exposureCount,
      independentCount: acc.independentCount,
      distinctMissedCount,
      assistedCount: acc.assistedCount,
      lastObservedAt: acc.lastObservedAt,
    });
  }

  return summaries;
}
