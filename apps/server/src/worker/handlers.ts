import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { compactActivityIntervals } from '../modules/activity/compaction.js';
import { recordAuditLog } from '../modules/authz/audit.js';
import { evaluateEnrollmentCompletion } from '../modules/completion/service.js';

export type WorkerJobType =
  | 'process_event'
  | 'replay_enrollment'
  | 'recompute_cohort_item'
  | 'compact_activity'
  | 'generate_digest_preview'
  | 'ai_rubric_eval';

export interface WorkerJobRow {
  readonly job_id: string;
  readonly processing_key: string;
  readonly job_type: WorkerJobType;
  readonly enrollment_id: string | null;
  readonly actor_account_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly max_attempts: number;
}

export interface LearningEventRow {
  readonly event_pk: string;
  readonly source_id: string;
  readonly event_id: string;
  readonly enrollment_id: string;
  readonly event_type: string;
  readonly schema_version: number;
  readonly occurred_at: Date;
  readonly received_at: Date;
  readonly payload: Record<string, unknown>;
  readonly references_event_pk: string | null;
  readonly processed_at: Date | null;
}

export interface WorkerHooks {
  readonly onProcessEvent?: (
    client: PoolClient,
    event: LearningEventRow,
    job: WorkerJobRow,
  ) => Promise<void>;
  readonly onReplayEnrollment?: (
    client: PoolClient,
    events: readonly LearningEventRow[],
    job: WorkerJobRow,
  ) => Promise<void>;
  readonly onRecomputeCohortItem?: (client: PoolClient, job: WorkerJobRow) => Promise<void>;
}

async function hasActiveActorGrant(
  client: PoolClient,
  actorAccountId: string,
  enrollmentId: string | null,
): Promise<boolean> {
  if (enrollmentId) {
    const enrRes = await client.query<{ cohort_id: string }>(
      `SELECT cohort_id
       FROM enrollments
       WHERE enrollment_id = $1::uuid
       LIMIT 1`,
      [enrollmentId],
    );
    const cohortId = enrRes.rows[0]?.cohort_id ?? null;

    const grantRes = await client.query<{ grant_id: string }>(
      `SELECT g.grant_id
       FROM grants g
       WHERE g.account_id = $1::uuid
         AND g.revoked_at IS NULL
         AND g.valid_from <= NOW()
         AND (g.valid_until IS NULL OR g.valid_until > NOW())
         AND (
           g.role <> 'instructor'
           OR ($2::uuid IS NOT NULL AND g.cohort_id = $2::uuid)
         )
       LIMIT 1`,
      [actorAccountId, cohortId],
    );
    return (grantRes.rowCount ?? 0) > 0;
  }

  const grantRes = await client.query<{ grant_id: string }>(
    `SELECT grant_id
     FROM grants
     WHERE account_id = $1::uuid
       AND revoked_at IS NULL
       AND valid_from <= NOW()
       AND (valid_until IS NULL OR valid_until > NOW())
     LIMIT 1`,
    [actorAccountId],
  );
  return (grantRes.rowCount ?? 0) > 0;
}

/**
 * Executes a single claimed worker job inside an RLS `worker` transaction.
 * Rechecks active grants when `actor_account_id` is set (Test 19).
 */
export async function executeWorkerJob(
  client: PoolClient,
  job: WorkerJobRow,
  hooks: WorkerHooks = {},
): Promise<'completed' | 'cancelled_revoked'> {
  if (job.actor_account_id) {
    const active = await hasActiveActorGrant(client, job.actor_account_id, job.enrollment_id);
    if (!active) {
      await recordAuditLog(client, {
        requestId: randomUUID(),
        actorAlias: job.actor_account_id,
        action: 'worker.execute_job',
        resourceRef: `job:${job.job_id}`,
        decision: 'deny',
        reasonCode: 'GRANT_REVOKED',
      });
      return 'cancelled_revoked';
    }
  }

  switch (job.job_type) {
    case 'process_event': {
      const eventPkFromPayload =
        typeof job.payload['event_pk'] === 'string' ? job.payload['event_pk'] : null;
      const eventPkFromKey = job.processing_key.startsWith('event:')
        ? job.processing_key.slice('event:'.length)
        : null;
      const eventPk = eventPkFromPayload ?? eventPkFromKey;

      if (!eventPk) {
        throw new Error(`Missing event_pk for process_event job ${job.job_id}`);
      }

      const eventRes = await client.query<LearningEventRow>(
        `SELECT
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, received_at, payload,
           references_event_pk, processed_at
         FROM learning_events
         WHERE event_pk = $1::uuid
         LIMIT 1`,
        [eventPk],
      );
      const event = eventRes.rows[0];
      if (!event) {
        throw new Error(`Referenced learning_event not found: ${eventPk}`);
      }

      if (hooks.onProcessEvent) {
        await hooks.onProcessEvent(client, event, job);
      }

      await evaluateEnrollmentCompletion(client, event.enrollment_id);

      await client.query(
        `UPDATE learning_events
         SET processed_at = COALESCE(processed_at, NOW())
         WHERE event_pk = $1::uuid`,
        [event.event_pk],
      );
      break;
    }

    case 'replay_enrollment': {
      if (!job.enrollment_id) {
        throw new Error(`Missing enrollment_id for replay_enrollment job ${job.job_id}`);
      }

      const eventsRes = await client.query<LearningEventRow>(
        `SELECT
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, received_at, payload,
           references_event_pk, processed_at
         FROM learning_events
         WHERE enrollment_id = $1::uuid
         ORDER BY occurred_at ASC, received_at ASC, event_pk ASC`,
        [job.enrollment_id],
      );

      if (hooks.onReplayEnrollment) {
        await hooks.onReplayEnrollment(client, eventsRes.rows, job);
      }

      await evaluateEnrollmentCompletion(client, job.enrollment_id);

      await client.query(
        `UPDATE learning_events
         SET processed_at = COALESCE(processed_at, NOW())
         WHERE enrollment_id = $1::uuid
           AND processed_at IS NULL`,
        [job.enrollment_id],
      );
      break;
    }

    case 'recompute_cohort_item': {
      if (hooks.onRecomputeCohortItem) {
        await hooks.onRecomputeCohortItem(client, job);
      }
      if (job.enrollment_id) {
        await evaluateEnrollmentCompletion(client, job.enrollment_id);
      }
      break;
    }

    case 'compact_activity': {
      const learnerAccountId =
        typeof job.payload['learner_account_id'] === 'string'
          ? job.payload['learner_account_id']
          : undefined;
      await compactActivityIntervals(client, learnerAccountId);
      break;
    }

    case 'generate_digest_preview':
    case 'ai_rubric_eval': {
      break;
    }
  }

  return 'completed';
}
