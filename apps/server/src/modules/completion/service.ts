import type { PoolClient } from 'pg';

export type CompletionStatus = 'in_progress' | 'pending_grade' | 'completed' | 'disputed_frozen';

export interface ChecklistEvaluationInput {
  readonly lessonsVerified: boolean;
  readonly quizPassed: boolean;
  readonly assignmentAccepted: boolean | 'pending';
}

export interface ChecklistSnapshot {
  readonly lessons_verified: boolean;
  readonly quiz_passed: boolean;
  readonly assignment_accepted: boolean | 'pending';
}

export interface EnrollmentCompletionResult {
  readonly enrollment_id: string;
  readonly requirement_version: number;
  readonly completion_status: CompletionStatus;
  readonly checklist: ChecklistSnapshot;
}

interface ChecklistSpec {
  readonly lesson_checkpoints?: readonly string[];
  readonly required_quizzes?: readonly string[];
  readonly required_assignments?: readonly string[];
}

const LOCAL_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/**
 * Pure deterministic evaluator for versioned course completion checklists.
 */
export function evaluateChecklist(
  input: ChecklistEvaluationInput,
): 'completed' | 'pending_grade' | 'in_progress' {
  if (input.lessonsVerified && input.quizPassed && input.assignmentAccepted === true) {
    return 'completed';
  }
  if (input.lessonsVerified && input.quizPassed && input.assignmentAccepted === 'pending') {
    return 'pending_grade';
  }
  return 'in_progress';
}

function formatPartsInTimeZone(
  utcMs: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const lookup = new Map(parts.map((p) => [p.type, Number(p.value)]));
  return {
    year: lookup.get('year') ?? 0,
    month: lookup.get('month') ?? 1,
    day: lookup.get('day') ?? 1,
    hour: lookup.get('hour') ?? 0,
    minute: lookup.get('minute') ?? 0,
    second: lookup.get('second') ?? 0,
  };
}

function localWallClockToUtcMs(localIso: string, timeZone: string): number {
  if (localIso.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(localIso)) {
    const parsed = Date.parse(localIso);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid deadline timestamp: ${localIso}`);
    }
    return parsed;
  }

  const match = LOCAL_ISO_RE.exec(localIso);
  if (!match) {
    throw new Error(`Invalid local ISO deadline: ${localIso}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const ms = Number((match[7] ?? '0').padEnd(3, '0'));

  const targetLocalMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  let utcGuessMs = targetLocalMs;

  for (let i = 0; i < 3; i += 1) {
    const zoned = formatPartsInTimeZone(utcGuessMs, timeZone);
    const zonedLocalMs = Date.UTC(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second,
      ms,
    );
    const diff = targetLocalMs - zonedLocalMs;
    utcGuessMs += diff;
    if (diff === 0) {
      break;
    }
  }

  return utcGuessMs;
}

/**
 * Evaluates whether a UTC timestamp falls on or before a course-timezone deadline
 * (or an approved accommodation extension in UTC).
 */
export function isBeforeCourseDeadline(
  occurredAtUtc: Date,
  deadlineLocalIso: string,
  timeZone: string,
  extensionUtc?: Date | null,
): boolean {
  const deadlineUtcMs = localWallClockToUtcMs(deadlineLocalIso, timeZone);
  const effectiveMs = extensionUtc
    ? Math.max(deadlineUtcMs, extensionUtc.getTime())
    : deadlineUtcMs;
  return occurredAtUtc.getTime() <= effectiveMs;
}

/**
 * Evaluates and persists pinned-version completion status for an enrollment.
 * Preserves existing earned awards across mid-term curriculum updates (Test 14).
 */
export async function evaluateEnrollmentCompletion(
  client: PoolClient,
  enrollmentId: string,
): Promise<EnrollmentCompletionResult> {
  const enrRes = await client.query<{
    enrollment_id: string;
    learner_account_id: string;
    course_version_id: string;
    requirement_version: number;
    status: string;
  }>(
    `SELECT
       enrollment_id,
       learner_account_id,
       course_version_id,
       requirement_version,
       status
     FROM enrollments
     WHERE enrollment_id = $1::uuid
     LIMIT 1`,
    [enrollmentId],
  );

  const enr = enrRes.rows[0];
  if (!enr) {
    throw new Error(`Enrollment not found: ${enrollmentId}`);
  }

  if (enr.status === 'withdrawn') {
    await client.query(
      `DELETE FROM activity_owner
       WHERE learner_account_id = $1::uuid
         AND enrollment_id = $2::uuid`,
      [enr.learner_account_id, enr.enrollment_id],
    );
  }

  const existingCompletionRes = await client.query<{
    status: CompletionStatus;
    award_source: string | null;
    checklist_snapshot: Partial<ChecklistSnapshot>;
  }>(
    `SELECT status, award_source, checklist_snapshot
     FROM course_completion
     WHERE enrollment_id = $1::uuid
       AND requirement_version = $2
     LIMIT 1`,
    [enr.enrollment_id, enr.requirement_version],
  );
  const existingCompletion = existingCompletionRes.rows[0];

  const reqRes = await client.query<{ checklist_spec: ChecklistSpec }>(
    `SELECT checklist_spec
     FROM course_requirements
     WHERE course_version_id = $1::uuid
       AND requirement_version = $2
     LIMIT 1`,
    [enr.course_version_id, enr.requirement_version],
  );
  const spec = reqRes.rows[0]?.checklist_spec ?? {};
  const requiredLessons = spec.lesson_checkpoints ?? [];
  const requiredQuizzes = spec.required_quizzes ?? [];
  const requiredAssignments = spec.required_assignments ?? [];

  let lessonsVerified = true;
  if (requiredLessons.length > 0) {
    const lessonRes = await client.query<{ lesson_key: string }>(
      `SELECT DISTINCT l_req.lesson_key
       FROM lessons l_req
       WHERE l_req.course_version_id = $1::uuid
         AND l_req.lesson_key = ANY($2::text[])
         AND (
           EXISTS (
             SELECT 1
             FROM lesson_progress lp
             WHERE lp.enrollment_id = $3::uuid
               AND lp.lesson_id = l_req.lesson_id
               AND lp.checkpoint_verified = TRUE
           )
           OR (
             l_req.equivalence_group IS NOT NULL
             AND EXISTS (
               SELECT 1
               FROM lesson_progress lp2
               JOIN lessons l2 ON l2.lesson_id = lp2.lesson_id
               JOIN enrollments e2 ON e2.enrollment_id = lp2.enrollment_id
               WHERE e2.learner_account_id = $4::uuid
                 AND l2.equivalence_group = l_req.equivalence_group
                 AND lp2.checkpoint_verified = TRUE
             )
           )
         )`,
      [enr.course_version_id, [...requiredLessons], enr.enrollment_id, enr.learner_account_id],
    );
    const verifiedKeys = new Set(lessonRes.rows.map((r) => r.lesson_key));
    lessonsVerified = requiredLessons.every((k) => verifiedKeys.has(k));
  }

  const attemptsRes = await client.query<{
    status: string;
    reported_total: number | null;
  }>(
    `SELECT status, reported_total
     FROM assessment_attempts
     WHERE enrollment_id = $1::uuid`,
    [enr.enrollment_id],
  );
  const hasPendingAttempt = attemptsRes.rows.some(
    (a) => a.status === 'in_progress' && a.reported_total === null,
  );

  const nullScoreRes = await client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM item_responses
     WHERE enrollment_id = $1::uuid
       AND superseded_by IS NULL
       AND is_correct IS NULL`,
    [enr.enrollment_id],
  );
  const hasNullScore = Number(nullScoreRes.rows[0]?.count ?? '0') > 0;

  let quizPassed = true;
  if (requiredQuizzes.length > 0) {
    const passedItemsRes = await client.query<{ item_code: string }>(
      `SELECT DISTINCT i.item_code
       FROM item_responses ir
       JOIN items i ON i.item_id = ir.item_id
       WHERE ir.enrollment_id = $1::uuid
         AND ir.superseded_by IS NULL
         AND ir.is_correct = TRUE
         AND i.item_code = ANY($2::text[])`,
      [enr.enrollment_id, [...requiredQuizzes]],
    );
    const passedCodes = new Set(passedItemsRes.rows.map((r) => r.item_code));
    quizPassed = requiredQuizzes.every((code) => passedCodes.has(code));
  }

  let assignmentAccepted: boolean | 'pending' = true;
  if (requiredAssignments.length > 0) {
    const evalRes = await client.query<{ submission_id: string; review_status: string }>(
      `SELECT submission_id, review_status
       FROM assignment_evaluations
       WHERE enrollment_id = $1::uuid
         AND submission_id = ANY($2::text[])`,
      [enr.enrollment_id, [...requiredAssignments]],
    );
    const bySubmission = new Map(evalRes.rows.map((r) => [r.submission_id, r.review_status]));
    const allApproved = requiredAssignments.every((id) => bySubmission.get(id) === 'approved');
    if (allApproved) {
      assignmentAccepted = true;
    } else if (
      requiredAssignments.some((id) => bySubmission.get(id) === 'pending_review') ||
      existingCompletion?.status === 'pending_grade' ||
      hasPendingAttempt ||
      hasNullScore
    ) {
      assignmentAccepted = 'pending';
    } else {
      assignmentAccepted = false;
    }
  } else if (hasPendingAttempt || hasNullScore) {
    assignmentAccepted = 'pending';
  }

  const checklist: ChecklistSnapshot = {
    lessons_verified: lessonsVerified,
    quiz_passed: quizPassed && !hasPendingAttempt && !hasNullScore,
    assignment_accepted: assignmentAccepted,
  };

  if (existingCompletion?.status === 'completed') {
    return {
      enrollment_id: enr.enrollment_id,
      requirement_version: enr.requirement_version,
      completion_status: 'completed',
      checklist: {
        lessons_verified: existingCompletion.checklist_snapshot.lessons_verified ?? true,
        quiz_passed: existingCompletion.checklist_snapshot.quiz_passed ?? true,
        assignment_accepted: existingCompletion.checklist_snapshot.assignment_accepted ?? true,
      },
    };
  }

  let nextStatus: CompletionStatus;
  if (existingCompletion?.status === 'disputed_frozen') {
    nextStatus = 'disputed_frozen';
  } else if (lessonsVerified && (hasPendingAttempt || hasNullScore)) {
    nextStatus = 'pending_grade';
  } else {
    nextStatus = evaluateChecklist({
      lessonsVerified: checklist.lessons_verified,
      quizPassed: checklist.quiz_passed,
      assignmentAccepted: checklist.assignment_accepted,
    });
  }

  await client.query(
    `INSERT INTO course_completion (
       enrollment_id,
       requirement_version,
       status,
       award_source,
       checklist_snapshot,
       awarded_at
     ) VALUES (
       $1::uuid,
       $2,
       $3,
       CASE WHEN $3 = 'completed' THEN 'server_checklist' ELSE NULL END,
       $4::jsonb,
       CASE WHEN $3 = 'completed' THEN NOW() ELSE NULL END
     )
     ON CONFLICT (enrollment_id, requirement_version) DO UPDATE
       SET status = CASE
             WHEN course_completion.status = 'completed' THEN 'completed'
             ELSE EXCLUDED.status
           END,
           award_source = CASE
             WHEN course_completion.status = 'completed' THEN course_completion.award_source
             WHEN EXCLUDED.status = 'completed' THEN 'server_checklist'
             ELSE course_completion.award_source
           END,
           checklist_snapshot = CASE
             WHEN course_completion.status = 'completed' THEN course_completion.checklist_snapshot
             ELSE EXCLUDED.checklist_snapshot
           END,
           awarded_at = CASE
             WHEN course_completion.status = 'completed' THEN course_completion.awarded_at
             WHEN EXCLUDED.status = 'completed' THEN NOW()
             ELSE course_completion.awarded_at
           END`,
    [enr.enrollment_id, enr.requirement_version, nextStatus, JSON.stringify(checklist)],
  );

  return {
    enrollment_id: enr.enrollment_id,
    requirement_version: enr.requirement_version,
    completion_status: nextStatus,
    checklist,
  };
}
