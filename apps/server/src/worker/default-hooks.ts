import type { PoolClient } from 'pg';
import { recomputeCohortItemStatistics } from '../modules/cohort/service.js';
import { evaluateConceptualGapAlerts } from '../modules/detection/service.js';
import { recomputeEnrollmentMastery } from '../modules/mastery/service.js';
import type { WorkerHooks } from './handlers.js';

async function loadSuspectItemFamilies(
  client: PoolClient,
  cohortId: string,
): Promise<ReadonlySet<string>> {
  const res = await client.query<{ item_family_id: string }>(
    `SELECT item_family_id
     FROM cohort_item_statistics
     WHERE cohort_id = $1::uuid
       AND baseline_status = 'suspect_content'
       AND cleared_by_reviewer = FALSE`,
    [cohortId],
  );
  return new Set(res.rows.map((r) => r.item_family_id));
}

async function loadEnrollmentCohortId(
  client: PoolClient,
  enrollmentId: string,
): Promise<string | null> {
  const res = await client.query<{ cohort_id: string }>(
    `SELECT cohort_id FROM enrollments WHERE enrollment_id = $1::uuid LIMIT 1`,
    [enrollmentId],
  );
  return res.rows[0]?.cohort_id ?? null;
}

/**
 * Creates the production worker hooks wiring BKT mastery recomputation,
 * cohort item normalization, and conceptual-gap alert evaluation into
 * `process_event`, `replay_enrollment`, and `recompute_cohort_item`.
 */
const COHORT_RECOMPUTE_THROTTLE_MS = 2_000;

export function createAnalyticsWorkerHooks(): WorkerHooks {
  const lastCohortRecompute = new Map<string, number>();

  return {
    onProcessEvent: async (client, event) => {
      const cohortId = await loadEnrollmentCohortId(client, event.enrollment_id);
      if (!cohortId) {
        return;
      }

      if (
        event.event_type === 'question_answered' ||
        event.event_type === 'regrade_correction' ||
        event.event_type === 'lesson_launched'
      ) {
        const suspectFamilies = await loadSuspectItemFamilies(client, cohortId);
        await recomputeEnrollmentMastery(client, event.enrollment_id, {
          excludedItemFamilyIds: suspectFamilies,
        });
        await evaluateConceptualGapAlerts(client, event.enrollment_id, {
          triggerEventType: event.event_type,
          suppressNotifications: false,
        });
      }

      if (event.event_type === 'question_answered' || event.event_type === 'regrade_correction') {
        const familiesRes = await client.query<{ item_family_id: string }>(
          `SELECT DISTINCT i.item_family_id
           FROM item_responses ir
           JOIN items i ON i.item_id = ir.item_id
           WHERE ir.source_event_pk = $1::uuid
              OR ($2::uuid IS NOT NULL AND ir.source_event_pk = $2::uuid)`,
          [event.event_pk, event.references_event_pk],
        );
        const now = Date.now();
        for (const fam of familiesRes.rows) {
          const cacheKey = `${cohortId}:${fam.item_family_id}`;
          const lastAt = lastCohortRecompute.get(cacheKey) ?? 0;
          if (
            event.event_type === 'regrade_correction' ||
            now - lastAt >= COHORT_RECOMPUTE_THROTTLE_MS
          ) {
            lastCohortRecompute.set(cacheKey, now);
            await recomputeCohortItemStatistics(client, cohortId, fam.item_family_id);
          }
        }
      }
    },

    onReplayEnrollment: async (client, events, job) => {
      const enrollmentId = job.enrollment_id ?? events[0]?.enrollment_id;
      if (!enrollmentId) {
        return;
      }
      const cohortId = await loadEnrollmentCohortId(client, enrollmentId);
      if (!cohortId) {
        return;
      }

      const suspectFamilies = await loadSuspectItemFamilies(client, cohortId);
      await recomputeEnrollmentMastery(client, enrollmentId, {
        excludedItemFamilyIds: suspectFamilies,
      });
      await evaluateConceptualGapAlerts(client, enrollmentId, {
        triggerEventType: 'replay_enrollment',
        suppressNotifications: true,
      });
    },

    onRecomputeCohortItem: async (client, job) => {
      const cohortId =
        typeof job.payload['cohort_id'] === 'string' ? job.payload['cohort_id'] : null;
      const itemFamilyId =
        typeof job.payload['item_family_id'] === 'string' ? job.payload['item_family_id'] : null;
      if (!cohortId || !itemFamilyId) {
        throw new Error(
          `Missing cohort_id or item_family_id for recompute_cohort_item ${job.job_id}`,
        );
      }
      await recomputeCohortItemStatistics(client, cohortId, itemFamilyId);
    },
  };
}
