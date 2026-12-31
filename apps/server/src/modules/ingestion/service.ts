import { timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { HttpStatusError } from '../../app.js';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { recordAuditLog } from '../authz/audit.js';
import { canonicalPayloadSha256 } from './canonical.js';

export const SUPPORTED_EVENT_TYPES = [
  'lesson_launched',
  'lesson_checkpoint_verified',
  'question_answered',
  'assessment_finalized',
  'course_award_issued',
  'enrollment_status_changed',
] as const;

export type IngestionEventType = (typeof SUPPORTED_EVENT_TYPES)[number];

export interface IngestionEventInput {
  readonly event_id: string;
  readonly event_type: IngestionEventType;
  readonly enrollment_id: string;
  readonly course_id: string;
  readonly session_id: string;
  readonly occurred_at: string;
  readonly schema_version: number;
  readonly payload: Record<string, unknown>;
}

export interface IngestEventResult {
  readonly statusCode: 200 | 202;
  readonly body: {
    readonly receipt_id: string;
    readonly event_id: string;
    readonly received_at: string;
    readonly status: string;
    readonly duplicate?: true;
  };
}

export interface ReceiptResponse {
  readonly receipt_id: string;
  readonly status: string;
  readonly revision: number;
  readonly processed_at: string | null;
  readonly error_code: string | null;
}

export interface CorrectionInput {
  readonly correction_event_id: string;
  readonly original_fact_id: string;
  readonly revision: number;
  readonly reason: string;
  readonly replacement: {
    readonly is_correct: boolean;
  };
}

export interface CorrectionResult {
  readonly statusCode: 200 | 202;
  readonly body: {
    readonly receipt_id: string;
    readonly rebuild_status: 'queued' | 'completed';
    readonly affected_enrollments: number;
  };
}

const lessonLaunchedPayloadSchema = z
  .object({
    lesson_id: z.string().min(1).max(128),
    lesson_version: z.number().int().positive().optional(),
  })
  .strict();

const lessonCheckpointPayloadSchema = z
  .object({
    lesson_id: z.string().min(1).max(128),
    lesson_version: z.number().int().positive().optional(),
    checkpoint_key: z.string().min(1).max(128).optional(),
  })
  .strict();

const questionAnsweredPayloadSchema = z
  .object({
    question_id: z.string().min(1).max(128),
    question_version: z.number().int().positive().default(1),
    attempt_id: z.string().min(1).max(128),
    assessment_version: z.string().min(1).max(64).default('v1'),
    response_revision: z.number().int().positive().default(1),
    is_correct: z.boolean(),
    response_time_seconds: z.number().int().min(0).optional(),
    hints_used: z.number().int().min(0).default(0),
    answer_revealed: z.boolean().default(false),
    feedback_given: z.boolean().default(true),
  })
  .strict();

const assessmentFinalizedPayloadSchema = z
  .object({
    attempt_id: z.string().min(1).max(128),
    assessment_version: z.string().min(1).max(64).default('v1'),
    reported_total: z.number().min(0).max(100),
  })
  .strict();

const courseAwardPayloadSchema = z
  .object({
    requirement_version: z.number().int().positive().optional(),
  })
  .strict();

const enrollmentStatusPayloadSchema = z
  .object({
    status: z.enum(['active', 'completed', 'withdrawn', 'transferred']),
  })
  .strict();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseValidatedPayload(eventType: IngestionEventType, rawPayload: Record<string, unknown>) {
  switch (eventType) {
    case 'lesson_launched':
      return {
        type: 'lesson_launched' as const,
        data: lessonLaunchedPayloadSchema.parse(rawPayload),
      };
    case 'lesson_checkpoint_verified':
      return {
        type: 'lesson_checkpoint_verified' as const,
        data: lessonCheckpointPayloadSchema.parse(rawPayload),
      };
    case 'question_answered':
      return {
        type: 'question_answered' as const,
        data: questionAnsweredPayloadSchema.parse(rawPayload),
      };
    case 'assessment_finalized':
      return {
        type: 'assessment_finalized' as const,
        data: assessmentFinalizedPayloadSchema.parse(rawPayload),
      };
    case 'course_award_issued':
      return {
        type: 'course_award_issued' as const,
        data: courseAwardPayloadSchema.parse(rawPayload),
      };
    case 'enrollment_status_changed':
      return {
        type: 'enrollment_status_changed' as const,
        data: enrollmentStatusPayloadSchema.parse(rawPayload),
      };
  }
}

async function resolveLessonId(
  client: PoolClient,
  courseVersionId: string,
  lessonRef: string,
  lessonVersion?: number,
): Promise<string> {
  const res = await client.query<{ lesson_id: string }>(
    `SELECT lesson_id
     FROM lessons
     WHERE course_version_id = $1::uuid
       AND (lesson_id::text = $2 OR lesson_key = $2)
       AND ($3::integer IS NULL OR lesson_version = $3)
     ORDER BY lesson_version DESC
     LIMIT 1`,
    [courseVersionId, lessonRef, lessonVersion ?? null],
  );
  const lessonId = res.rows[0]?.lesson_id;
  if (!lessonId) {
    throw new HttpStatusError(422, 'UNKNOWN_LESSON', 'Referenced lesson does not exist in course.');
  }
  return lessonId;
}

async function resolveDuplicateOrConflict(
  client: PoolClient,
  serviceId: string,
  eventId: string,
  payloadSha256: Buffer,
  requestId: string,
): Promise<IngestEventResult> {
  const existingRes = await client.query<{
    event_pk: string;
    received_at: Date;
    processed_at: Date | null;
    payload_sha256: Buffer;
  }>(
    `SELECT event_pk, received_at, processed_at, payload_sha256
     FROM learning_events
     WHERE source_id = $1 AND event_id = $2
     LIMIT 1`,
    [serviceId, eventId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new Error('Conflict detected on learning_events without existing row');
  }

  const samePayload =
    existing.payload_sha256.length === payloadSha256.length &&
    timingSafeEqual(existing.payload_sha256, payloadSha256);

  if (samePayload) {
    return {
      statusCode: 200,
      body: {
        receipt_id: existing.event_pk,
        event_id: eventId,
        received_at: existing.received_at.toISOString(),
        status: existing.processed_at ? 'processed' : 'queued',
        duplicate: true,
      },
    };
  }

  await recordAuditLog(client, {
    requestId,
    actorAlias: serviceId,
    action: 'ingestion.event',
    resourceRef: `event:${eventId}`,
    decision: 'conflict',
    reasonCode: 'CONFLICT_PAYLOAD_MISMATCH',
  });

  return {
    statusCode: 200,
    body: {
      receipt_id: '__CONFLICT__',
      event_id: eventId,
      received_at: '',
      status: 'conflict',
    },
  };
}

/**
 * Persists an authoritative LMS event and its corresponding academic fact + outbox job
 * in one ACID transaction.
 */
export async function ingestLmsEvent(
  pools: DbPools,
  serviceId: string,
  serviceAccountId: string,
  requestId: string,
  input: IngestionEventInput,
): Promise<IngestEventResult> {
  if (input.schema_version !== 1) {
    throw new HttpStatusError(
      422,
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported schema_version: ${String(input.schema_version)}.`,
    );
  }

  let validatedPayload: ReturnType<typeof parseValidatedPayload>;
  try {
    validatedPayload = parseValidatedPayload(input.event_type, input.payload);
  } catch {
    throw new HttpStatusError(400, 'VALIDATION_ERROR', 'Invalid event payload for event_type.');
  }

  const payloadSha256 = canonicalPayloadSha256(input);

  return withRlsTransaction(
    pools.academicWrites,
    { role: 'lms_service', accountId: serviceAccountId, serviceId },
    async (client) => {
      if (validatedPayload.type === 'question_answered') {
        const d = validatedPayload.data;
        const qaRes = await client.query<{
          enrollment_id: string | null;
          item_id: string | null;
          event_pk: string | null;
          received_at: Date | null;
          attempt_pk: string | null;
        }>(
          `WITH enr AS (
             SELECT e.enrollment_id, e.course_version_id
             FROM enrollments e
             JOIN course_versions cv ON cv.course_version_id = e.course_version_id
             JOIN courses co ON co.course_id = cv.course_id
             WHERE (e.enrollment_id::text = $1 OR e.source_enrollment_id = $1)
               AND (co.course_id::text = $2 OR co.course_code = $2)
             LIMIT 1
           ),
           itm AS (
             SELECT i.item_id
             FROM enr
             JOIN items i ON i.course_version_id = enr.course_version_id
             WHERE (i.item_id::text = $3 OR i.item_code = $3)
               AND i.item_version = $4
             LIMIT 1
           ),
           ins_event AS (
             INSERT INTO learning_events (
               source_id,
               event_id,
               enrollment_id,
               event_type,
               schema_version,
               occurred_at,
               provenance,
               payload_sha256,
               payload
             )
             SELECT $5, $6, enr.enrollment_id, $7, $8, $9::timestamptz, 'lms_verified', $10, $11::jsonb
             FROM enr, itm
             ON CONFLICT (source_id, event_id) DO NOTHING
             RETURNING event_pk, received_at, enrollment_id
           ),
           ins_attempt AS (
             INSERT INTO assessment_attempts (
               enrollment_id, assessment_version, source_attempt_id, status
             )
             SELECT ins_event.enrollment_id, $12, $13, 'in_progress'
             FROM ins_event
             ON CONFLICT (enrollment_id, assessment_version, source_attempt_id) DO UPDATE
               SET source_attempt_id = EXCLUDED.source_attempt_id
             RETURNING attempt_pk
           )
           SELECT
             (SELECT enrollment_id FROM enr) AS enrollment_id,
             (SELECT item_id FROM itm) AS item_id,
             (SELECT event_pk FROM ins_event) AS event_pk,
             (SELECT received_at FROM ins_event) AS received_at,
             (SELECT attempt_pk FROM ins_attempt) AS attempt_pk`,
          [
            input.enrollment_id,
            input.course_id,
            d.question_id,
            d.question_version,
            serviceId,
            input.event_id,
            input.event_type,
            input.schema_version,
            input.occurred_at,
            payloadSha256,
            JSON.stringify(input.payload),
            d.assessment_version,
            d.attempt_id,
          ],
        );

        const row = qaRes.rows[0];
        if (!row?.enrollment_id) {
          throw new HttpStatusError(
            403,
            'FORBIDDEN_ENROLLMENT',
            'Enrollment does not exist or is outside authorized course.',
          );
        }
        if (!row.item_id) {
          throw new HttpStatusError(
            422,
            'UNKNOWN_ITEM',
            'Referenced item does not exist in course.',
          );
        }
        if (!row.event_pk || !row.received_at || !row.attempt_pk) {
          return resolveDuplicateOrConflict(
            client,
            serviceId,
            input.event_id,
            payloadSha256,
            requestId,
          );
        }

        await client.query(
          `WITH ins_resp AS (
             INSERT INTO item_responses (
               attempt_pk,
               enrollment_id,
               item_id,
               response_revision,
               is_correct,
               response_time_sec,
               hints_used,
               answer_revealed,
               feedback_given,
               session_id,
               is_independent,
               source_event_pk,
               occurred_at
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, FALSE, $11::uuid, $12::timestamptz)
             ON CONFLICT (attempt_pk, item_id, response_revision) DO NOTHING
           )
           INSERT INTO processing_jobs (
             processing_key,
             job_type,
             enrollment_id,
             actor_account_id,
             payload,
             status
           )
           VALUES (
             $13,
             'process_event',
             $2::uuid,
             $14::uuid,
             $15::jsonb,
             'pending'
           )`,
          [
            row.attempt_pk,
            row.enrollment_id,
            row.item_id,
            d.response_revision,
            d.is_correct,
            d.response_time_seconds ?? null,
            d.hints_used,
            d.answer_revealed,
            d.feedback_given,
            input.session_id,
            row.event_pk,
            input.occurred_at,
            `event:${row.event_pk}`,
            serviceAccountId,
            JSON.stringify({ event_pk: row.event_pk, event_type: input.event_type }),
          ],
        );

        return {
          statusCode: 202,
          body: {
            receipt_id: row.event_pk,
            event_id: input.event_id,
            received_at: row.received_at.toISOString(),
            status: 'queued',
          },
        };
      }

      const preflightRes = await client.query<{
        enrollment_id: string;
        course_version_id: string;
        requirement_version: number;
      }>(
        `SELECT e.enrollment_id, e.course_version_id, e.requirement_version
         FROM enrollments e
         JOIN course_versions cv ON cv.course_version_id = e.course_version_id
         JOIN courses co ON co.course_id = cv.course_id
         WHERE (e.enrollment_id::text = $1 OR e.source_enrollment_id = $1)
           AND (co.course_id::text = $2 OR co.course_code = $2)
         LIMIT 1`,
        [input.enrollment_id, input.course_id],
      );
      const enrollment = preflightRes.rows[0];
      if (!enrollment) {
        throw new HttpStatusError(
          403,
          'FORBIDDEN_ENROLLMENT',
          'Enrollment does not exist or is outside authorized course.',
        );
      }

      const insertEventRes = await client.query<{ event_pk: string; received_at: Date }>(
        `INSERT INTO learning_events (
           source_id,
           event_id,
           enrollment_id,
           event_type,
           schema_version,
           occurred_at,
           provenance,
           payload_sha256,
           payload
         ) VALUES ($1, $2, $3::uuid, $4, $5, $6::timestamptz, 'lms_verified', $7, $8::jsonb)
         ON CONFLICT (source_id, event_id) DO NOTHING
         RETURNING event_pk, received_at`,
        [
          serviceId,
          input.event_id,
          enrollment.enrollment_id,
          input.event_type,
          input.schema_version,
          input.occurred_at,
          payloadSha256,
          JSON.stringify(input.payload),
        ],
      );
      const insertedEvent = insertEventRes.rows[0];
      if (!insertedEvent) {
        return resolveDuplicateOrConflict(
          client,
          serviceId,
          input.event_id,
          payloadSha256,
          requestId,
        );
      }

      switch (validatedPayload.type) {
        case 'lesson_launched': {
          const lessonId = await resolveLessonId(
            client,
            enrollment.course_version_id,
            validatedPayload.data.lesson_id,
            validatedPayload.data.lesson_version,
          );
          await client.query(
            `INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at)
             VALUES ($1::uuid, $2::uuid, $3::timestamptz)
             ON CONFLICT (enrollment_id, lesson_id) DO NOTHING`,
            [enrollment.enrollment_id, lessonId, input.occurred_at],
          );
          break;
        }
        case 'lesson_checkpoint_verified': {
          const lessonId = await resolveLessonId(
            client,
            enrollment.course_version_id,
            validatedPayload.data.lesson_id,
            validatedPayload.data.lesson_version,
          );
          await client.query(
            `INSERT INTO lesson_progress (
               enrollment_id, lesson_id, first_exposed_at, checkpoint_verified, checkpoint_at
             ) VALUES ($1::uuid, $2::uuid, $3::timestamptz, TRUE, $3::timestamptz)
             ON CONFLICT (enrollment_id, lesson_id) DO UPDATE
               SET checkpoint_verified = TRUE,
                   checkpoint_at = COALESCE(lesson_progress.checkpoint_at, EXCLUDED.checkpoint_at)`,
            [enrollment.enrollment_id, lessonId, input.occurred_at],
          );
          break;
        }
        case 'assessment_finalized': {
          const d = validatedPayload.data;
          const insertAttemptRes = await client.query<{ attempt_pk: string }>(
            `INSERT INTO assessment_attempts (
               enrollment_id,
               assessment_version,
               source_attempt_id,
               status,
               reported_total,
               finalized_at
             ) VALUES ($1::uuid, $2, $3, 'finalized', $4, $5::timestamptz)
             ON CONFLICT (enrollment_id, assessment_version, source_attempt_id) DO NOTHING
             RETURNING attempt_pk`,
            [
              enrollment.enrollment_id,
              d.assessment_version,
              d.attempt_id,
              d.reported_total,
              input.occurred_at,
            ],
          );

          if ((insertAttemptRes.rowCount ?? 0) === 0) {
            const lockRes = await client.query<{ attempt_pk: string; status: string }>(
              `SELECT attempt_pk, status
               FROM assessment_attempts
               WHERE enrollment_id = $1::uuid
                 AND assessment_version = $2
                 AND source_attempt_id = $3
               FOR UPDATE`,
              [enrollment.enrollment_id, d.assessment_version, d.attempt_id],
            );
            const locked = lockRes.rows[0];
            if (!locked) {
              throw new Error('Failed to lock assessment_attempts row');
            }
            if (locked.status === 'finalized') {
              throw new HttpStatusError(
                409,
                'CONFLICT_ALREADY_FINALIZED',
                'Assessment attempt is already finalized.',
              );
            }
            await client.query(
              `UPDATE assessment_attempts
               SET status = 'finalized',
                   reported_total = $2,
                   finalized_at = $3::timestamptz
               WHERE attempt_pk = $1::uuid`,
              [locked.attempt_pk, d.reported_total, input.occurred_at],
            );
          }
          break;
        }
        case 'course_award_issued': {
          const reqVersion =
            validatedPayload.data.requirement_version ?? enrollment.requirement_version;
          await client.query(
            `INSERT INTO course_completion (
               enrollment_id, requirement_version, status, award_source, awarded_at
             ) VALUES ($1::uuid, $2, 'completed', 'lms_trusted_award', $3::timestamptz)
             ON CONFLICT (enrollment_id, requirement_version) DO NOTHING`,
            [enrollment.enrollment_id, reqVersion, input.occurred_at],
          );
          break;
        }
        case 'enrollment_status_changed': {
          const newStatus = validatedPayload.data.status;
          await client.query(
            `UPDATE enrollments
             SET status = $2,
                 withdrawn_at = CASE
                   WHEN $2 = 'withdrawn' THEN COALESCE(withdrawn_at, $3::timestamptz)
                   ELSE withdrawn_at
                 END
             WHERE enrollment_id = $1::uuid`,
            [enrollment.enrollment_id, newStatus, input.occurred_at],
          );
          break;
        }
      }

      await client.query(
        `INSERT INTO processing_jobs (
           processing_key,
           job_type,
           enrollment_id,
           actor_account_id,
           payload,
           status
         ) VALUES ($1, 'process_event', $2::uuid, $3::uuid, $4::jsonb, 'pending')`,
        [
          `event:${insertedEvent.event_pk}`,
          enrollment.enrollment_id,
          serviceAccountId,
          JSON.stringify({ event_pk: insertedEvent.event_pk, event_type: input.event_type }),
        ],
      );

      return {
        statusCode: 202,
        body: {
          receipt_id: insertedEvent.event_pk,
          event_id: input.event_id,
          received_at: insertedEvent.received_at.toISOString(),
          status: 'queued',
        },
      };
    },
  );
}

/**
 * Fetches an ingestion receipt strictly for the original submitting LMS service.
 */
export async function getIngestionReceipt(
  pools: DbPools,
  serviceId: string,
  serviceAccountId: string,
  receiptId: string,
): Promise<ReceiptResponse | null> {
  if (!UUID_RE.test(receiptId)) {
    return null;
  }

  return withRlsTransaction(
    pools.interactiveReads,
    { role: 'lms_service', accountId: serviceAccountId, serviceId },
    async (client) => {
      const res = await client.query<{
        event_pk: string;
        processed_at: Date | null;
        job_status: string | null;
        last_error: string | null;
      }>(
        `SELECT
           le.event_pk,
           le.processed_at,
           pj.status AS job_status,
           pj.last_error
         FROM learning_events le
         LEFT JOIN processing_jobs pj ON pj.processing_key = ('event:' || le.event_pk::text)
         WHERE le.event_pk = $1::uuid
           AND le.source_id = $2
         LIMIT 1`,
        [receiptId, serviceId],
      );

      const row = res.rows[0];
      if (!row) {
        return null;
      }

      return {
        receipt_id: row.event_pk,
        status: row.processed_at ? 'processed' : (row.job_status ?? 'queued'),
        revision: 1,
        processed_at: row.processed_at ? row.processed_at.toISOString() : null,
        error_code: row.last_error,
      };
    },
  );
}

/**
 * Appends a compensating regrade correction event, supersedes the original item_response,
 * and queues replay + cohort item recomputation jobs atomically.
 */
export async function ingestRegradeCorrection(
  pools: DbPools,
  serviceId: string,
  serviceAccountId: string,
  input: CorrectionInput,
): Promise<CorrectionResult> {
  if (!UUID_RE.test(input.original_fact_id)) {
    throw new HttpStatusError(404, 'NOT_FOUND', 'Original fact not found.');
  }

  const payloadSha256 = canonicalPayloadSha256(input);

  return withRlsTransaction(
    pools.academicWrites,
    { role: 'lms_service', accountId: serviceAccountId, serviceId },
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        serviceId,
        input.correction_event_id,
      ]);

      const existingRes = await client.query<{ event_pk: string; payload_sha256: Buffer }>(
        `SELECT event_pk, payload_sha256
         FROM learning_events
         WHERE source_id = $1 AND event_id = $2
         LIMIT 1`,
        [serviceId, input.correction_event_id],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        const samePayload =
          existing.payload_sha256.length === payloadSha256.length &&
          timingSafeEqual(existing.payload_sha256, payloadSha256);
        if (!samePayload) {
          throw new HttpStatusError(
            409,
            'CONFLICT_PAYLOAD_MISMATCH',
            'Correction event ID already committed with a different payload.',
          );
        }
        return {
          statusCode: 200,
          body: {
            receipt_id: existing.event_pk,
            rebuild_status: 'queued',
            affected_enrollments: 1,
          },
        };
      }

      const origRes = await client.query<{
        response_pk: string;
        attempt_pk: string;
        enrollment_id: string;
        item_id: string;
        response_revision: number;
        response_time_sec: number | null;
        hints_used: number;
        answer_revealed: boolean;
        feedback_given: boolean;
        session_id: string;
        is_independent: boolean;
        source_event_pk: string;
        occurred_at: Date;
        cohort_id: string;
        item_family_id: string;
      }>(
        `SELECT
           ir.response_pk,
           ir.attempt_pk,
           ir.enrollment_id,
           ir.item_id,
           ir.response_revision,
           ir.response_time_sec,
           ir.hints_used,
           ir.answer_revealed,
           ir.feedback_given,
           ir.session_id,
           ir.is_independent,
           ir.source_event_pk,
           ir.occurred_at,
           e.cohort_id,
           i.item_family_id
         FROM item_responses ir
         JOIN enrollments e ON e.enrollment_id = ir.enrollment_id
         JOIN items i ON i.item_id = ir.item_id
         WHERE ir.response_pk = $1::uuid
         FOR UPDATE OF ir`,
        [input.original_fact_id],
      );
      const orig = origRes.rows[0];
      if (!orig) {
        throw new HttpStatusError(404, 'NOT_FOUND', 'Original fact not found.');
      }

      if (input.revision <= orig.response_revision) {
        throw new HttpStatusError(
          409,
          'CONFLICT_STALE_REVISION',
          'Correction revision must be greater than existing response revision.',
        );
      }

      const corrEventRes = await client.query<{ event_pk: string }>(
        `INSERT INTO learning_events (
           source_id,
           event_id,
           enrollment_id,
           event_type,
           schema_version,
           occurred_at,
           provenance,
           payload_sha256,
           payload,
           references_event_pk
         ) VALUES (
           $1, $2, $3::uuid, 'regrade_correction', 1, NOW(), 'grader_correction', $4, $5::jsonb, $6::uuid
         )
         RETURNING event_pk`,
        [
          serviceId,
          input.correction_event_id,
          orig.enrollment_id,
          payloadSha256,
          JSON.stringify(input),
          orig.source_event_pk,
        ],
      );
      const corrEventPk = corrEventRes.rows[0]?.event_pk;
      if (!corrEventPk) {
        throw new Error('Failed to insert correction learning_events row');
      }

      const newRespRes = await client.query<{ response_pk: string }>(
        `INSERT INTO item_responses (
           attempt_pk,
           enrollment_id,
           item_id,
           response_revision,
           is_correct,
           response_time_sec,
           hints_used,
           answer_revealed,
           feedback_given,
           session_id,
           is_independent,
           source_event_pk,
           occurred_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid, $13
         )
         RETURNING response_pk`,
        [
          orig.attempt_pk,
          orig.enrollment_id,
          orig.item_id,
          input.revision,
          input.replacement.is_correct,
          orig.response_time_sec,
          orig.hints_used,
          orig.answer_revealed,
          orig.feedback_given,
          orig.session_id,
          orig.is_independent,
          corrEventPk,
          orig.occurred_at,
        ],
      );
      const newResponsePk = newRespRes.rows[0]?.response_pk;
      if (!newResponsePk) {
        throw new Error('Failed to insert corrected item_responses row');
      }

      await client.query(
        `UPDATE item_responses
         SET superseded_by = $2::uuid
         WHERE response_pk = $1::uuid`,
        [orig.response_pk, newResponsePk],
      );

      await client.query(
        `INSERT INTO processing_jobs (
           processing_key, job_type, enrollment_id, actor_account_id, payload, status
         ) VALUES
           ($1, 'replay_enrollment', $2::uuid, $3::uuid, $4::jsonb, 'pending'),
           ($5, 'recompute_cohort_item', $2::uuid, $3::uuid, $6::jsonb, 'pending')`,
        [
          `replay:${corrEventPk}`,
          orig.enrollment_id,
          serviceAccountId,
          JSON.stringify({ correction_event_pk: corrEventPk, enrollment_id: orig.enrollment_id }),
          `cohort_item:${corrEventPk}`,
          JSON.stringify({
            correction_event_pk: corrEventPk,
            cohort_id: orig.cohort_id,
            item_family_id: orig.item_family_id,
          }),
        ],
      );

      return {
        statusCode: 202,
        body: {
          receipt_id: corrEventPk,
          rebuild_status: 'queued',
          affected_enrollments: 1,
        },
      };
    },
  );
}
