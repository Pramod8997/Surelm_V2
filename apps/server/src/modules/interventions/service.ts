import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { HttpStatusError } from '../../app.js';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { buildDeterministicBrief, toSafePlainText } from '../ai_advisory/service.js';
import { recordAuditLog } from '../authz/audit.js';
import { canonicalPayloadSha256 } from '../ingestion/canonical.js';

export type AlertDecision = 'acknowledge' | 'snooze' | 'dismiss' | 'reopen';
export type FollowUpOutcome = 'recovered' | 'persisting' | 'missing_follow_up' | 'reassigned';

export interface CohortAlertFilters {
  readonly status?: string;
  readonly type?: string;
  readonly conceptId?: string;
  readonly priority?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

interface AlertCursor {
  readonly priority_rank: number;
  readonly updated_at: string;
  readonly alert_id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ETAG_RE = /^(?:W\/)?"?v?(\d+)"?$/;

function parseIfMatchVersion(ifMatchHeader: string | string[] | undefined): number {
  const raw = Array.isArray(ifMatchHeader) ? ifMatchHeader[0] : ifMatchHeader;
  if (!raw || raw.trim().length === 0) {
    throw new HttpStatusError(
      428,
      'PRECONDITION_REQUIRED',
      'If-Match header is required for concurrent state updates.',
    );
  }
  const match = ETAG_RE.exec(raw.trim());
  if (!match?.[1]) {
    throw new HttpStatusError(412, 'PRECONDITION_FAILED', 'Invalid If-Match ETag header.');
  }
  return Number(match[1]);
}

function encodeCursor(cursor: AlertCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(rawCursor: string): AlertCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(rawCursor, 'base64url').toString('utf8'),
    ) as Partial<AlertCursor>;
    if (
      typeof parsed.priority_rank !== 'number' ||
      typeof parsed.updated_at !== 'string' ||
      typeof parsed.alert_id !== 'string' ||
      !UUID_RE.test(parsed.alert_id)
    ) {
      throw new Error('Invalid cursor fields');
    }
    return {
      priority_rank: parsed.priority_rank,
      updated_at: parsed.updated_at,
      alert_id: parsed.alert_id,
    };
  } catch {
    throw new HttpStatusError(400, 'INVALID_CURSOR', 'Invalid pagination cursor.');
  }
}

async function resolveInstructorCohort(
  client: PoolClient,
  cohortRef: string,
): Promise<{ cohort_id: string; cohort_code: string; course_version_id: string } | null> {
  const res = await client.query<{
    cohort_id: string;
    cohort_code: string;
    course_version_id: string;
  }>(
    `SELECT cohort_id, cohort_code, course_version_id
     FROM cohorts
     WHERE cohort_id::text = $1 OR cohort_code = $1
     LIMIT 1`,
    [cohortRef],
  );
  return res.rows[0] ?? null;
}

const accountAliasCache = new Map<string, string>();

interface OrderedConceptRow {
  concept_id: string;
  concept_key: string;
  display_name: string;
  concept_version: number;
}

const CONCEPTS_CACHE_TTL_MS = 60_000;
const courseVersionConceptsCache = new Map<
  string,
  { value: OrderedConceptRow[]; expiresAt: number }
>();

const DASHBOARD_CACHE_TTL_MS = 5_000;
const cohortAlertsCache = new Map<string, { value: unknown; expiresAt: number }>();
const cohortHeatmapCache = new Map<string, { value: unknown; expiresAt: number }>();

function invalidateCohortDashboardCache(): void {
  cohortAlertsCache.clear();
  cohortHeatmapCache.clear();
}

async function resolveAccountAliases(
  pools: DbPools,
  accountIds: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const missingIds: string[] = [];
  for (const id of new Set(accountIds)) {
    const cached = accountAliasCache.get(id);
    if (cached) {
      result.set(id, cached);
    } else {
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) {
    return result;
  }
  const fetched = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'auth_bootstrap' },
    async (client) => {
      const res = await client.query<{ account_id: string; alias: string }>(
        `SELECT account_id, alias
         FROM accounts
         WHERE account_id = ANY($1::uuid[])`,
        [missingIds],
      );
      return res.rows;
    },
  );
  for (const row of fetched) {
    accountAliasCache.set(row.account_id, row.alias);
    result.set(row.account_id, row.alias);
  }
  return result;
}

async function emitInstructorFeedbackEvent(
  pools: DbPools,
  enrollmentId: string,
  instructorAlias: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const svc = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'auth_bootstrap' },
    async (client) => {
      const res = await client.query<{ account_id: string; alias: string }>(
        `SELECT a.account_id, a.alias
         FROM grants g
         JOIN accounts a ON a.account_id = g.account_id
         JOIN enrollments e ON e.enrollment_id = $1::uuid
         JOIN course_versions cv ON cv.course_version_id = e.course_version_id
         WHERE g.role = 'lms_service'
           AND g.revoked_at IS NULL
           AND g.valid_from <= NOW()
           AND (g.valid_until IS NULL OR g.valid_until > NOW())
           AND (g.course_id IS NULL OR g.course_id = cv.course_id)
           AND a.status = 'active'
         ORDER BY a.alias ASC
         LIMIT 1`,
        [enrollmentId],
      );
      return res.rows[0] ?? null;
    },
  );
  if (!svc) {
    return;
  }

  const eventId = `evt_fb_${randomUUID()}`;
  const fullPayload = { ...payload, instructor_alias: instructorAlias };
  const payloadSha256 = canonicalPayloadSha256(fullPayload);
  await withRlsTransaction(
    pools.worker,
    { role: 'lms_service', accountId: svc.account_id, serviceId: svc.alias },
    async (client) => {
      await client.query(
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
           processed_at
         ) VALUES (
           $1, $2, $3::uuid, 'instructor_feedback', 1, NOW(), 'instructor_ui', $4, $5::jsonb, NOW()
         )`,
        [svc.alias, eventId, enrollmentId, payloadSha256, JSON.stringify(fullPayload)],
      );
    },
  );
}

/**
 * Lists shared content issues and cursor-paginated learner cases for an instructor's cohort.
 */
export async function getCohortAlerts(
  pools: DbPools,
  accountId: string,
  cohortRef: string,
  filters: CohortAlertFilters,
) {
  const pageLimit = Math.min(Math.max(filters.limit ?? 25, 1), 100);
  const cursor = filters.cursor ? decodeCursor(filters.cursor) : null;

  const pageData = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'instructor', accountId },
    async (client) => {
      const cohort = await resolveInstructorCohort(client, cohortRef);
      if (!cohort) {
        return null;
      }

      const cacheKey = `${accountId}:${cohort.cohort_id}:${JSON.stringify({
        status: filters.status ?? null,
        type: filters.type ?? null,
        conceptId: filters.conceptId ?? null,
        priority: filters.priority ?? null,
        cursor: filters.cursor ?? null,
        limit: pageLimit,
      })}`;
      const cached = cohortAlertsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return {
          cachedResponse: cached.value,
          cacheKey,
          cohort_id: cohort.cohort_id,
          shared_content_issues: [] as Array<{
            alert_id: string;
            item_family_id: string;
            failure_rate: number;
            sample_size: number;
            status: string;
          }>,
          pageRows: [] as Array<{
            alert_id: string;
            learner_account_id: string;
            source_enrollment_id: string;
            concept_id: string | null;
            concept_name: string;
            detection_type: string;
            priority: string;
            priority_rank: number;
            status: string;
            mastery_estimate: number | null;
            distinct_missed: number | null;
            distinct_total: number | null;
            cohort_failure_rate: number | null;
            pending_recompute: boolean;
            updated_at: Date;
          }>,
          next_cursor: null as string | null,
        };
      }

      const sharedRes = await client.query<{
        alert_id: string;
        item_family_id: string;
        failure_rate: number | null;
        sample_size: number | null;
        status: string;
      }>(
        `SELECT
           a.alert_id,
           COALESCE(a.item_family_id, '') AS item_family_id,
           cis.failure_rate,
           cis.independent_learners AS sample_size,
           a.status
         FROM alerts a
         LEFT JOIN cohort_item_statistics cis
           ON cis.cohort_id = a.cohort_id AND cis.item_family_id = a.item_family_id
         WHERE a.cohort_id = $1::uuid
           AND a.detection_type = 'cohort_content_issue'
         ORDER BY a.opened_at DESC`,
        [cohort.cohort_id],
      );

      const params: unknown[] = [cohort.cohort_id];
      const conditions: string[] = ['a.cohort_id = $1::uuid', 'a.enrollment_id IS NOT NULL'];

      if (filters.status) {
        params.push(filters.status);
        conditions.push(`a.status = $${String(params.length)}`);
      }
      if (filters.type) {
        params.push(filters.type);
        conditions.push(`a.detection_type = $${String(params.length)}`);
      }
      if (filters.conceptId) {
        params.push(filters.conceptId);
        conditions.push(`a.concept_id::text = $${String(params.length)}`);
      }
      if (filters.priority) {
        params.push(filters.priority);
        conditions.push(`a.severity = $${String(params.length)}`);
      }
      if (cursor) {
        params.push(cursor.priority_rank, cursor.updated_at, cursor.alert_id);
        const pIdx = params.length - 2;
        const uIdx = params.length - 1;
        const aIdx = params.length;
        conditions.push(
          `(a.priority_rank, a.updated_at, a.alert_id) < ($${String(pIdx)}, $${String(uIdx)}::timestamptz, $${String(aIdx)}::uuid)`,
        );
      }

      params.push(pageLimit + 1);
      const limitParam = `$${String(params.length)}`;

      const casesRes = await client.query<{
        alert_id: string;
        learner_account_id: string;
        source_enrollment_id: string;
        concept_id: string | null;
        concept_name: string;
        detection_type: string;
        priority: string;
        priority_rank: number;
        status: string;
        mastery_estimate: number | null;
        distinct_missed: number | null;
        distinct_total: number | null;
        cohort_failure_rate: number | null;
        pending_recompute: boolean;
        updated_at: Date;
      }>(
        `WITH concept_rates AS (
           SELECT ic.concept_id, AVG(cis.failure_rate) AS cohort_failure_rate
           FROM cohort_item_statistics cis
           JOIN items i ON i.item_family_id = cis.item_family_id
           JOIN item_concepts ic ON ic.item_id = i.item_id
           WHERE cis.cohort_id = $1::uuid
           GROUP BY ic.concept_id
         ),
         pending_enrollments AS (
           SELECT DISTINCT pj.enrollment_id
           FROM processing_jobs pj
           JOIN enrollments pe ON pe.enrollment_id = pj.enrollment_id
           WHERE pe.cohort_id = $1::uuid
             AND pj.status IN ('pending', 'running', 'failed')
         )
         SELECT
           a.alert_id,
           e.learner_account_id,
           e.source_enrollment_id,
           a.concept_id,
           COALESCE(c.display_name, 'General') AS concept_name,
           a.detection_type,
           a.severity AS priority,
           a.priority_rank,
           a.status,
           lcs.mastery_p AS mastery_estimate,
           lcs.distinct_missed_cnt AS distinct_missed,
           lcs.independent_count AS distinct_total,
           COALESCE(cr.cohort_failure_rate, 0.08) AS cohort_failure_rate,
           (pend.enrollment_id IS NOT NULL) AS pending_recompute,
           a.updated_at
         FROM alerts a
         JOIN enrollments e ON e.enrollment_id = a.enrollment_id
         LEFT JOIN concepts c ON c.concept_id = a.concept_id
         LEFT JOIN learner_concept_state lcs
           ON lcs.enrollment_id = a.enrollment_id AND lcs.concept_id = a.concept_id
         LEFT JOIN concept_rates cr ON cr.concept_id = a.concept_id
         LEFT JOIN pending_enrollments pend ON pend.enrollment_id = a.enrollment_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY a.priority_rank DESC, a.updated_at DESC, a.alert_id DESC
         LIMIT ${limitParam}`,
        params,
      );

      const hasMore = casesRes.rows.length > pageLimit;
      const pageRows = hasMore ? casesRes.rows.slice(0, pageLimit) : casesRes.rows;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor =
        hasMore && lastRow
          ? encodeCursor({
              priority_rank: lastRow.priority_rank,
              updated_at: lastRow.updated_at.toISOString(),
              alert_id: lastRow.alert_id,
            })
          : null;

      return {
        cachedResponse: null as unknown,
        cacheKey,
        cohort_id: cohort.cohort_id,
        shared_content_issues: sharedRes.rows.map((r) => ({
          alert_id: r.alert_id,
          item_family_id: r.item_family_id,
          failure_rate: r.failure_rate ?? 0,
          sample_size: r.sample_size ?? 0,
          status: r.status,
        })),
        pageRows,
        next_cursor: nextCursor,
      };
    },
  );

  if (!pageData) {
    return null;
  }

  const buildAlertsResponse = (aliases: Map<string, string>) => ({
    cohort_id: pageData.cohort_id,
    shared_content_issues: pageData.shared_content_issues,
    cases: pageData.pageRows.map((r) => ({
      alert_id: r.alert_id,
      learner_alias: aliases.get(r.learner_account_id) ?? r.source_enrollment_id,
      concept_id: r.concept_id,
      concept_name: r.concept_name,
      detection_type: r.detection_type,
      priority: r.priority,
      status: r.status,
      mastery_estimate: r.mastery_estimate ?? 0.5,
      distinct_missed: r.distinct_missed ?? 0,
      distinct_total: r.distinct_total ?? 0,
      cohort_failure_rate: Number(r.cohort_failure_rate ?? 0),
      pending_recompute: r.pending_recompute,
      updated_at: r.updated_at.toISOString(),
    })),
    next_cursor: pageData.next_cursor,
  });

  if (pageData.cachedResponse) {
    return pageData.cachedResponse as ReturnType<typeof buildAlertsResponse>;
  }

  const aliases = await resolveAccountAliases(
    pools,
    pageData.pageRows.map((r) => r.learner_account_id),
  );

  const response = buildAlertsResponse(aliases);
  cohortAlertsCache.set(pageData.cacheKey, {
    value: response,
    expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS,
  });
  return response;
}

/**
 * Returns topologically ordered concepts and per-learner mastery cells for the Cohort Overview heatmap.
 */
export async function getCohortHeatmap(
  pools: DbPools,
  accountId: string,
  cohortRef: string,
  conceptVersion?: number,
) {
  const heatmapData = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'instructor', accountId },
    async (client) => {
      const cohort = await resolveInstructorCohort(client, cohortRef);
      if (!cohort) {
        return null;
      }

      const cacheKey = `${accountId}:${cohort.cohort_id}:${conceptVersion ?? 'all'}`;
      const cached = cohortHeatmapCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return {
          cachedResponse: cached.value,
          cacheKey,
          cohort_id: cohort.cohort_id,
          orderedConcepts: [] as OrderedConceptRow[],
          learnersRes: [] as Array<{
            enrollment_id: string;
            learner_account_id: string;
            source_enrollment_id: string;
          }>,
          stateLookup: new Map<
            string,
            {
              enrollment_id: string;
              concept_id: string;
              mastery_p: number;
              state_label: string;
              independent_count: number;
            }
          >(),
          shared_content_issues: [] as Array<{
            item_family_id: string;
            failure_rate: number;
            independent_learners: number;
            baseline_status: string;
          }>,
        };
      }

      const conceptCacheKey = `${cohort.course_version_id}:${conceptVersion ?? 'all'}`;
      const cachedConcepts = courseVersionConceptsCache.get(conceptCacheKey);
      let orderedConcepts: OrderedConceptRow[];
      if (cachedConcepts && cachedConcepts.expiresAt > Date.now()) {
        orderedConcepts = cachedConcepts.value;
      } else {
        const conceptsRes = await client.query<OrderedConceptRow>(
          `SELECT concept_id, concept_key, display_name, concept_version
           FROM concepts
           WHERE course_version_id = $1::uuid
             AND ($2::integer IS NULL OR concept_version = $2)
           ORDER BY concept_key ASC`,
          [cohort.course_version_id, conceptVersion ?? null],
        );

        const edgesRes = await client.query<{
          concept_id: string;
          prerequisite_id: string;
        }>(
          `SELECT concept_id, prerequisite_id
           FROM concept_prerequisites
           WHERE course_version_id = $1::uuid`,
          [cohort.course_version_id],
        );

        const conceptMap = new Map(conceptsRes.rows.map((c) => [c.concept_id, c]));
        const inDegree = new Map<string, number>();
        const dependents = new Map<string, string[]>();
        for (const c of conceptsRes.rows) {
          inDegree.set(c.concept_id, 0);
          dependents.set(c.concept_id, []);
        }
        for (const e of edgesRes.rows) {
          if (conceptMap.has(e.concept_id) && conceptMap.has(e.prerequisite_id)) {
            inDegree.set(e.concept_id, (inDegree.get(e.concept_id) ?? 0) + 1);
            dependents.get(e.prerequisite_id)?.push(e.concept_id);
          }
        }
        const queue = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
        orderedConcepts = [];
        while (queue.length > 0) {
          const id = queue.shift()!;
          const c = conceptMap.get(id);
          if (c) {
            orderedConcepts.push(c);
          }
          for (const dep of dependents.get(id) ?? []) {
            const next = (inDegree.get(dep) ?? 1) - 1;
            inDegree.set(dep, next);
            if (next === 0) {
              queue.push(dep);
            }
          }
        }
        for (const c of conceptsRes.rows) {
          if (!orderedConcepts.some((oc) => oc.concept_id === c.concept_id)) {
            orderedConcepts.push(c);
          }
        }
        if (orderedConcepts.length > 0) {
          courseVersionConceptsCache.set(conceptCacheKey, {
            value: orderedConcepts,
            expiresAt: Date.now() + CONCEPTS_CACHE_TTL_MS,
          });
        }
      }

      const learnerStatesRes = await client.query<{
        enrollment_id: string;
        learner_account_id: string;
        source_enrollment_id: string;
        concept_id: string | null;
        mastery_p: number | null;
        state_label: string | null;
        independent_count: number | null;
      }>(
        `SELECT e.enrollment_id,
                e.learner_account_id,
                e.source_enrollment_id,
                lcs.concept_id,
                lcs.mastery_p,
                lcs.state_label,
                lcs.independent_count
         FROM enrollments e
         LEFT JOIN learner_concept_state lcs ON lcs.enrollment_id = e.enrollment_id
         WHERE e.cohort_id = $1::uuid
         ORDER BY e.source_enrollment_id ASC`,
        [cohort.cohort_id],
      );

      const learnersMap = new Map<
        string,
        { enrollment_id: string; learner_account_id: string; source_enrollment_id: string }
      >();
      const stateLookup = new Map<
        string,
        {
          enrollment_id: string;
          concept_id: string;
          mastery_p: number;
          state_label: string;
          independent_count: number;
        }
      >();
      for (const row of learnerStatesRes.rows) {
        if (!learnersMap.has(row.enrollment_id)) {
          learnersMap.set(row.enrollment_id, {
            enrollment_id: row.enrollment_id,
            learner_account_id: row.learner_account_id,
            source_enrollment_id: row.source_enrollment_id,
          });
        }
        if (
          row.concept_id !== null &&
          row.mastery_p !== null &&
          row.state_label !== null &&
          row.independent_count !== null
        ) {
          stateLookup.set(`${row.enrollment_id}:${row.concept_id}`, {
            enrollment_id: row.enrollment_id,
            concept_id: row.concept_id,
            mastery_p: row.mastery_p,
            state_label: row.state_label,
            independent_count: row.independent_count,
          });
        }
      }

      const sharedRes = await client.query<{
        item_family_id: string;
        failure_rate: number;
        independent_learners: number;
        baseline_status: string;
      }>(
        `SELECT item_family_id, failure_rate, independent_learners, baseline_status
         FROM cohort_item_statistics
         WHERE cohort_id = $1::uuid
           AND baseline_status = 'suspect_content'`,
        [cohort.cohort_id],
      );

      return {
        cachedResponse: null as unknown,
        cacheKey,
        cohort_id: cohort.cohort_id,
        orderedConcepts,
        learnersRes: [...learnersMap.values()],
        stateLookup,
        shared_content_issues: sharedRes.rows,
      };
    },
  );

  if (!heatmapData) {
    return null;
  }

  const buildHeatmapResponse = (aliases: Map<string, string>) => ({
    cohort_id: heatmapData.cohort_id,
    concepts: heatmapData.orderedConcepts.map((c) => ({
      concept_id: c.concept_id,
      concept_key: c.concept_key,
      display_name: c.display_name,
      concept_version: c.concept_version,
    })),
    learners: heatmapData.learnersRes
      .map((l) => ({
        enrollment_id: l.enrollment_id,
        learner_alias: aliases.get(l.learner_account_id) ?? l.source_enrollment_id,
        cells: heatmapData.orderedConcepts.map((c) => {
          const st = heatmapData.stateLookup.get(`${l.enrollment_id}:${c.concept_id}`);
          return {
            concept_id: c.concept_id,
            mastery_p: st?.mastery_p ?? 0.5,
            state_label: st?.state_label ?? 'unencountered',
            independent_count: st?.independent_count ?? 0,
          };
        }),
      }))
      .sort((a, b) => a.learner_alias.localeCompare(b.learner_alias)),
    shared_content_issues: heatmapData.shared_content_issues,
  });

  if (heatmapData.cachedResponse) {
    return heatmapData.cachedResponse as ReturnType<typeof buildHeatmapResponse>;
  }

  const aliases = await resolveAccountAliases(
    pools,
    heatmapData.learnersRes.map((l) => l.learner_account_id),
  );

  const response = buildHeatmapResponse(aliases);
  cohortHeatmapCache.set(heatmapData.cacheKey, {
    value: response,
    expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS,
  });
  return response;
}

/**
 * Loads full case detail for a single alert, scoped strictly to assigned instructors.
 */
export async function getAlertDetail(pools: DbPools, accountId: string, alertId: string) {
  if (!UUID_RE.test(alertId)) {
    return null;
  }

  const detailData = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'instructor', accountId },
    async (client) => {
      const alertRes = await client.query<{
        alert_id: string;
        cohort_id: string;
        enrollment_id: string | null;
        concept_id: string | null;
        detection_type: string;
        status: string;
        severity: string;
        version: number;
        summary_text: string;
        uncertainty_note: string;
        opened_at: Date;
        updated_at: Date;
        learner_account_id: string | null;
        source_enrollment_id: string | null;
        concept_name: string | null;
        mastery_p: number | null;
        distinct_missed_cnt: number | null;
        independent_count: number | null;
        state_label: string | null;
      }>(
        `SELECT
           a.alert_id,
           a.cohort_id,
           a.enrollment_id,
           a.concept_id,
           a.detection_type,
           a.status,
           a.severity,
           a.version,
           a.summary_text,
           a.uncertainty_note,
           a.opened_at,
           a.updated_at,
           e.learner_account_id,
           e.source_enrollment_id,
           c.display_name AS concept_name,
           lcs.mastery_p,
           lcs.distinct_missed_cnt,
           lcs.independent_count,
           lcs.state_label
         FROM alerts a
         LEFT JOIN enrollments e ON e.enrollment_id = a.enrollment_id
         LEFT JOIN concepts c ON c.concept_id = a.concept_id
         LEFT JOIN learner_concept_state lcs
           ON lcs.enrollment_id = a.enrollment_id AND lcs.concept_id = a.concept_id
         WHERE a.alert_id = $1::uuid
         LIMIT 1`,
        [alertId],
      );
      const alert = alertRes.rows[0];
      if (!alert) {
        return null;
      }

      const eligibleEvidence: Array<{
        response_pk: string;
        item_code: string;
        item_family_id: string;
        difficulty: string;
        is_correct: boolean | null;
        occurred_at: string;
      }> = [];
      const excludedEvidence: Array<{
        response_pk: string;
        item_code: string;
        item_family_id: string;
        reason: string;
        occurred_at: string;
      }> = [];
      const prerequisites: Array<{
        concept_id: string;
        concept_name: string;
        mastery_p: number;
        state_label: string;
      }> = [];
      let reviewedExcerpt: {
        text: string;
        submission_id: string;
        submission_revision: number;
        review_status: string;
        synthetic: true;
      } | null = null;
      let cohortFailureRate = 0.08;

      if (alert.enrollment_id && alert.concept_id) {
        const respRes = await client.query<{
          response_pk: string;
          item_code: string;
          item_family_id: string;
          difficulty: string;
          is_correct: boolean | null;
          hints_used: number;
          answer_revealed: boolean;
          is_independent: boolean;
          superseded_by: string | null;
          occurred_at: Date;
        }>(
          `SELECT
             ir.response_pk,
             i.item_code,
             i.item_family_id,
             i.difficulty,
             ir.is_correct,
             ir.hints_used,
             ir.answer_revealed,
             ir.is_independent,
             ir.superseded_by,
             ir.occurred_at
           FROM item_responses ir
           JOIN items i ON i.item_id = ir.item_id
           JOIN item_concepts ic ON ic.item_id = i.item_id
           WHERE ir.enrollment_id = $1::uuid
             AND ic.concept_id = $2::uuid
           ORDER BY ir.occurred_at ASC, ir.received_at ASC`,
          [alert.enrollment_id, alert.concept_id],
        );

        for (const r of respRes.rows) {
          if (
            r.is_independent &&
            r.superseded_by === null &&
            r.hints_used === 0 &&
            !r.answer_revealed
          ) {
            eligibleEvidence.push({
              response_pk: r.response_pk,
              item_code: r.item_code,
              item_family_id: r.item_family_id,
              difficulty: r.difficulty,
              is_correct: r.is_correct,
              occurred_at: r.occurred_at.toISOString(),
            });
          } else {
            let reason = 'retake_or_non_independent';
            if (r.superseded_by !== null) {
              reason = 'superseded';
            } else if (r.answer_revealed) {
              reason = 'answer_revealed';
            } else if (r.hints_used > 0) {
              reason = 'assisted_hints';
            }
            excludedEvidence.push({
              response_pk: r.response_pk,
              item_code: r.item_code,
              item_family_id: r.item_family_id,
              reason,
              occurred_at: r.occurred_at.toISOString(),
            });
          }
        }

        const prereqRes = await client.query<{
          concept_id: string;
          concept_name: string;
          mastery_p: number | null;
          state_label: string | null;
        }>(
          `WITH RECURSIVE prereq_tree AS (
             SELECT cp.prerequisite_id
             FROM concept_prerequisites cp
             WHERE cp.concept_id = $2::uuid
             UNION
             SELECT cp2.prerequisite_id
             FROM concept_prerequisites cp2
             JOIN prereq_tree pt ON pt.prerequisite_id = cp2.concept_id
           )
           SELECT
             pt.prerequisite_id AS concept_id,
             c.display_name AS concept_name,
             lcs.mastery_p,
             lcs.state_label
           FROM prereq_tree pt
           JOIN concepts c ON c.concept_id = pt.prerequisite_id
           LEFT JOIN learner_concept_state lcs
             ON lcs.enrollment_id = $1::uuid AND lcs.concept_id = pt.prerequisite_id
           ORDER BY c.display_name ASC`,
          [alert.enrollment_id, alert.concept_id],
        );
        for (const p of prereqRes.rows) {
          prerequisites.push({
            concept_id: p.concept_id,
            concept_name: p.concept_name,
            mastery_p: p.mastery_p ?? 0.5,
            state_label: p.state_label ?? 'unencountered',
          });
        }

        const evalRes = await client.query<{
          submission_id: string;
          submission_revision: number;
          extracted_json: Record<string, unknown>;
          review_status: string;
        }>(
          `SELECT submission_id, submission_revision, extracted_json, review_status
           FROM assignment_evaluations
           WHERE enrollment_id = $1::uuid
           ORDER BY submission_revision DESC, created_at DESC
           LIMIT 1`,
          [alert.enrollment_id],
        );
        const ev = evalRes.rows[0];
        if (ev) {
          const rawExcerpt =
            typeof ev.extracted_json['evidence'] === 'string' ? ev.extracted_json['evidence'] : '';
          reviewedExcerpt = {
            text: toSafePlainText(rawExcerpt),
            submission_id: ev.submission_id,
            submission_revision: ev.submission_revision,
            review_status: ev.review_status,
            synthetic: true,
          };
        }

        const cisRes = await client.query<{ avg_rate: number | null }>(
          `SELECT AVG(cis.failure_rate) AS avg_rate
           FROM items i
           JOIN item_concepts ic ON ic.item_id = i.item_id
           JOIN cohort_item_statistics cis
             ON cis.cohort_id = $1::uuid AND cis.item_family_id = i.item_family_id
           WHERE ic.concept_id = $2::uuid`,
          [alert.cohort_id, alert.concept_id],
        );
        if (cisRes.rows[0]?.avg_rate !== null && cisRes.rows[0]?.avg_rate !== undefined) {
          cohortFailureRate = Number(cisRes.rows[0].avg_rate);
        }
      }

      const interventionsRes = await client.query<{
        intervention_id: string;
        action_type: string;
        prescribed_activity: string | null;
        rationale: string;
        dismissal_reason: string | null;
        follow_up_due_at: Date | null;
        created_at: Date;
      }>(
        `SELECT
           intervention_id,
           action_type,
           prescribed_activity,
           rationale,
           dismissal_reason,
           follow_up_due_at,
           created_at
         FROM interventions
         WHERE alert_id = $1::uuid
         ORDER BY created_at DESC`,
        [alert.alert_id],
      );

      const prereqSummary = prerequisites
        .map((p) => `${p.concept_name}: ${(p.mastery_p * 100).toFixed(0)}%`)
        .join(', ');

      const suggestedIntervention = buildDeterministicBrief({
        conceptName: alert.concept_name ?? 'Concept',
        masteryP: alert.mastery_p ?? 0.5,
        distinctMissed: alert.distinct_missed_cnt ?? 0,
        prerequisiteSummary: prereqSummary,
        cohortFailRate: cohortFailureRate,
        syntheticExcerpt: reviewedExcerpt?.text ?? null,
      });

      return {
        alert_id: alert.alert_id,
        cohort_id: alert.cohort_id,
        learner_account_id: alert.learner_account_id,
        source_enrollment_id: alert.source_enrollment_id,
        concept_id: alert.concept_id,
        concept_name: alert.concept_name,
        detection_type: alert.detection_type,
        status: alert.status,
        priority: alert.severity,
        version: alert.version,
        mastery_estimate: alert.mastery_p ?? 0.5,
        distinct_missed: alert.distinct_missed_cnt ?? 0,
        distinct_total: alert.independent_count ?? 0,
        cohort_failure_rate: cohortFailureRate,
        eligible_evidence: eligibleEvidence,
        excluded_evidence: excludedEvidence,
        prerequisites,
        reviewed_excerpt: reviewedExcerpt,
        uncertainty_note: alert.uncertainty_note,
        suggested_intervention: suggestedIntervention,
        decisions_history: interventionsRes.rows.map((i) => ({
          intervention_id: i.intervention_id,
          action_type: i.action_type,
          prescribed_activity: i.prescribed_activity,
          rationale: i.rationale,
          dismissal_reason: i.dismissal_reason,
          follow_up_due_at: i.follow_up_due_at ? i.follow_up_due_at.toISOString() : null,
          created_at: i.created_at.toISOString(),
        })),
        interventions: interventionsRes.rows
          .filter((i) => i.action_type === 'assign_intervention')
          .map((i) => ({
            intervention_id: i.intervention_id,
            prescribed_activity: i.prescribed_activity,
            rationale: i.rationale,
            follow_up_due_at: i.follow_up_due_at ? i.follow_up_due_at.toISOString() : null,
            created_at: i.created_at.toISOString(),
          })),
      };
    },
  );

  if (!detailData) {
    return null;
  }

  let learnerAlias: string | null = detailData.source_enrollment_id;
  if (detailData.learner_account_id) {
    const aliases = await resolveAccountAliases(pools, [detailData.learner_account_id]);
    learnerAlias = aliases.get(detailData.learner_account_id) ?? detailData.source_enrollment_id;
  }

  const { learner_account_id: _accId, source_enrollment_id: _srcId, ...rest } = detailData;
  return {
    ...rest,
    learner_alias: learnerAlias,
  };
}

/**
 * Transitions an alert state with optimistic concurrency (`If-Match`) and emits feedback.
 */
export async function decideAlert(
  pools: DbPools,
  accountId: string,
  alias: string,
  requestId: string,
  alertId: string,
  ifMatchHeader: string | string[] | undefined,
  body: {
    readonly decision: AlertDecision;
    readonly reason: string;
    readonly snooze_until?: string;
  },
) {
  if (!UUID_RE.test(alertId)) {
    throw new HttpStatusError(404, 'NOT_FOUND', 'Alert not found.');
  }

  const expectedVersion = parseIfMatchVersion(ifMatchHeader);
  let snoozeUntilDate: Date | null = null;
  if (body.decision === 'snooze') {
    if (!body.snooze_until) {
      throw new HttpStatusError(
        422,
        'INVALID_SNOOZE_UNTIL',
        'snooze_until is required for snooze.',
      );
    }
    snoozeUntilDate = new Date(body.snooze_until);
    if (Number.isNaN(snoozeUntilDate.getTime()) || snoozeUntilDate.getTime() <= Date.now()) {
      throw new HttpStatusError(
        422,
        'INVALID_SNOOZE_UNTIL',
        'snooze_until must be a valid future timestamp.',
      );
    }
  }

  const txResult = await withRlsTransaction(
    pools.academicWrites,
    { role: 'instructor', accountId },
    async (client) => {
      const alertRes = await client.query<{
        alert_id: string;
        enrollment_id: string | null;
        status: string;
        version: number;
      }>(
        `SELECT alert_id, enrollment_id, status, version
         FROM alerts
         WHERE alert_id = $1::uuid
         FOR UPDATE`,
        [alertId],
      );
      const alert = alertRes.rows[0];
      if (!alert) {
        throw new HttpStatusError(404, 'NOT_FOUND', 'Alert not found.');
      }

      if (alert.version !== expectedVersion) {
        throw new HttpStatusError(
          412,
          'PRECONDITION_FAILED',
          'Alert was modified concurrently; reload latest state.',
        );
      }

      if (body.decision === 'reopen' && alert.status !== 'dismissed') {
        throw new HttpStatusError(
          409,
          'INVALID_STATE_TRANSITION',
          'Only dismissed alerts can be explicitly reopened.',
        );
      }

      let nextStatus: string;
      let priorActiveStatus: string | null = null;
      switch (body.decision) {
        case 'acknowledge':
          nextStatus = 'acknowledged';
          break;
        case 'snooze':
          nextStatus = 'snoozed';
          priorActiveStatus =
            alert.status === 'open' ||
            alert.status === 'acknowledged' ||
            alert.status === 'intervention_assigned'
              ? alert.status
              : 'open';
          break;
        case 'dismiss':
          nextStatus = 'dismissed';
          break;
        case 'reopen':
          nextStatus = 'open';
          break;
      }

      const nextVersion = alert.version + 1;
      await client.query(
        `UPDATE alerts
         SET status = $2,
             prior_active_status = COALESCE($3, prior_active_status),
             snoozed_until = $4,
             version = $5,
             updated_at = NOW()
         WHERE alert_id = $1::uuid`,
        [alert.alert_id, nextStatus, priorActiveStatus, snoozeUntilDate, nextVersion],
      );

      await client.query(
        `INSERT INTO interventions (
           alert_id,
           instructor_id,
           action_type,
           rationale,
           dismissal_reason
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5)`,
        [
          alert.alert_id,
          accountId,
          body.decision,
          body.reason,
          body.decision === 'dismiss' ? body.reason : null,
        ],
      );

      await recordAuditLog(client, {
        requestId,
        actorAlias: alias,
        action: `alert.${body.decision}`,
        resourceRef: `alert:${alert.alert_id}`,
        decision: 'allow',
        reasonCode: 'DECISION_RECORDED',
      });

      return {
        alert_id: alert.alert_id,
        enrollment_id: alert.enrollment_id,
        status: nextStatus,
        version: nextVersion,
      };
    },
  );

  if (txResult.enrollment_id) {
    await emitInstructorFeedbackEvent(pools, txResult.enrollment_id, alias, {
      alert_id: txResult.alert_id,
      decision: body.decision,
      status: txResult.status,
    });
  }

  return {
    alert_id: txResult.alert_id,
    status: txResult.status,
    version: txResult.version,
  };
}

/**
 * Assigns an instructional intervention to an alert with optimistic concurrency (`If-Match`).
 */
export async function assignIntervention(
  pools: DbPools,
  accountId: string,
  alias: string,
  requestId: string,
  alertId: string,
  ifMatchHeader: string | string[] | undefined,
  body: {
    readonly prescribed_activity: string;
    readonly rationale: string;
    readonly follow_up_due_at?: string;
  },
) {
  if (!UUID_RE.test(alertId)) {
    throw new HttpStatusError(404, 'NOT_FOUND', 'Alert not found.');
  }
  const expectedVersion = parseIfMatchVersion(ifMatchHeader);

  const followUpDueAt = body.follow_up_due_at
    ? new Date(body.follow_up_due_at)
    : new Date(Date.now() + 7 * 86_400_000);
  if (Number.isNaN(followUpDueAt.getTime())) {
    throw new HttpStatusError(
      422,
      'INVALID_FOLLOW_UP_DUE_AT',
      'Invalid follow_up_due_at timestamp.',
    );
  }

  const txResult = await withRlsTransaction(
    pools.academicWrites,
    { role: 'instructor', accountId },
    async (client) => {
      const alertRes = await client.query<{
        alert_id: string;
        enrollment_id: string | null;
        version: number;
      }>(
        `SELECT alert_id, enrollment_id, version
         FROM alerts
         WHERE alert_id = $1::uuid
         FOR UPDATE`,
        [alertId],
      );
      const alert = alertRes.rows[0];
      if (!alert) {
        throw new HttpStatusError(404, 'NOT_FOUND', 'Alert not found.');
      }

      if (alert.version !== expectedVersion) {
        throw new HttpStatusError(
          412,
          'PRECONDITION_FAILED',
          'Alert was modified concurrently; reload latest state.',
        );
      }

      const nextVersion = alert.version + 1;
      await client.query(
        `UPDATE alerts
         SET status = 'intervention_assigned',
             version = $2,
             updated_at = NOW()
         WHERE alert_id = $1::uuid`,
        [alert.alert_id, nextVersion],
      );

      const intRes = await client.query<{ intervention_id: string }>(
        `INSERT INTO interventions (
           alert_id,
           instructor_id,
           action_type,
           prescribed_activity,
           rationale,
           follow_up_due_at
         ) VALUES ($1::uuid, $2::uuid, 'assign_intervention', $3, $4, $5)
         RETURNING intervention_id`,
        [alert.alert_id, accountId, body.prescribed_activity, body.rationale, followUpDueAt],
      );
      const interventionId = intRes.rows[0]?.intervention_id;
      if (!interventionId) {
        throw new Error('Failed to create intervention record');
      }

      await recordAuditLog(client, {
        requestId,
        actorAlias: alias,
        action: 'intervention.assign',
        resourceRef: `alert:${alert.alert_id}`,
        decision: 'allow',
        reasonCode: 'INTERVENTION_ASSIGNED',
      });

      return {
        intervention_id: interventionId,
        alert_id: alert.alert_id,
        enrollment_id: alert.enrollment_id,
        alert_status: 'intervention_assigned' as const,
        version: nextVersion,
      };
    },
  );

  if (txResult.enrollment_id) {
    await emitInstructorFeedbackEvent(pools, txResult.enrollment_id, alias, {
      alert_id: txResult.alert_id,
      intervention_id: txResult.intervention_id,
      action_type: 'assign_intervention',
    });
  }

  invalidateCohortDashboardCache();
  return {
    intervention_id: txResult.intervention_id,
    alert_status: txResult.alert_status,
    version: txResult.version,
  };
}

/**
 * Records a 7-day educational recovery follow-up outcome for an assigned intervention.
 */
export async function recordFollowUp(
  pools: DbPools,
  accountId: string,
  alias: string,
  requestId: string,
  interventionId: string,
  body: {
    readonly outcome_status: FollowUpOutcome;
    readonly evidence_ids: readonly string[];
    readonly alert_useful: boolean;
    readonly notes?: string;
    readonly mastery_delta_pp?: number;
  },
) {
  if (!UUID_RE.test(interventionId)) {
    throw new HttpStatusError(404, 'NOT_FOUND', 'Intervention not found.');
  }

  return withRlsTransaction(
    pools.academicWrites,
    { role: 'instructor', accountId },
    async (client) => {
      const intRes = await client.query<{
        intervention_id: string;
        alert_id: string;
        alert_status: string;
        version: number;
      }>(
        `SELECT i.intervention_id, i.alert_id, a.status AS alert_status, a.version
         FROM interventions i
         JOIN alerts a ON a.alert_id = i.alert_id
         WHERE i.intervention_id = $1::uuid
         FOR UPDATE OF a`,
        [interventionId],
      );
      const row = intRes.rows[0];
      if (!row) {
        throw new HttpStatusError(404, 'NOT_FOUND', 'Intervention not found.');
      }

      const fuRes = await client.query<{ follow_up_id: string }>(
        `INSERT INTO alert_follow_ups (
           intervention_id,
           instructor_id,
           outcome_status,
           mastery_delta_pp,
           evidence_ids,
           alert_useful,
           notes
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6, $7)
         RETURNING follow_up_id`,
        [
          row.intervention_id,
          accountId,
          body.outcome_status,
          body.mastery_delta_pp ?? null,
          JSON.stringify(body.evidence_ids),
          body.alert_useful,
          body.notes ?? null,
        ],
      );
      const followUpId = fuRes.rows[0]?.follow_up_id;
      if (!followUpId) {
        throw new Error('Failed to create follow-up record');
      }

      let nextAlertStatus = row.alert_status;
      if (body.outcome_status === 'recovered' && row.alert_status !== 'resolved') {
        nextAlertStatus = 'resolved';
        await client.query(
          `UPDATE alerts
           SET status = 'resolved',
               version = version + 1,
               updated_at = NOW()
           WHERE alert_id = $1::uuid`,
          [row.alert_id],
        );
      }

      await recordAuditLog(client, {
        requestId,
        actorAlias: alias,
        action: 'intervention.follow_up',
        resourceRef: `intervention:${row.intervention_id}`,
        decision: 'allow',
        reasonCode: 'FOLLOW_UP_RECORDED',
      });

      return {
        follow_up_id: followUpId,
        review_status: 'recorded' as const,
        alert_status: nextAlertStatus,
      };
    },
  );
}

/**
 * Generates an in-app digest preview with send-time grant and eligibility rechecks (Test 59).
 */
export async function getDigestPreview(pools: DbPools, accountId: string, cohortRef: string) {
  const previewData = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'instructor', accountId },
    async (client) => {
      const cohort = await resolveInstructorCohort(client, cohortRef);
      if (!cohort) {
        return null;
      }

      const eligibleRes = await client.query<{
        alert_id: string;
        learner_account_id: string;
        source_enrollment_id: string;
        concept_name: string;
        mastery_p: number;
        status: string;
        priority: string;
      }>(
        `SELECT
           a.alert_id,
           e.learner_account_id,
           e.source_enrollment_id,
           COALESCE(c.display_name, 'General') AS concept_name,
           lcs.mastery_p,
           a.status,
           a.severity AS priority
         FROM alerts a
         JOIN enrollments e ON e.enrollment_id = a.enrollment_id
         JOIN learner_concept_state lcs
           ON lcs.enrollment_id = a.enrollment_id AND lcs.concept_id = a.concept_id
         LEFT JOIN concepts c ON c.concept_id = a.concept_id
         WHERE a.cohort_id = $1::uuid
           AND a.detection_type = 'conceptual_gap'
           AND a.status IN ('open', 'acknowledged', 'intervention_assigned')
           AND lcs.mastery_p < 0.40
           AND lcs.independent_count >= 3
           AND lcs.distinct_missed_cnt >= 3
         ORDER BY a.priority_rank DESC, a.updated_at DESC`,
        [cohort.cohort_id],
      );

      return {
        cohort_id: cohort.cohort_id,
        cohort_code: cohort.cohort_code,
        rows: eligibleRes.rows,
      };
    },
  );

  if (!previewData) {
    return null;
  }

  const aliases = await resolveAccountAliases(
    pools,
    previewData.rows.map((r) => r.learner_account_id),
  );

  return {
    cohort_id: previewData.cohort_id,
    cohort_code: previewData.cohort_code,
    generated_at: new Date().toISOString(),
    cases: previewData.rows.map((r) => ({
      alert_id: r.alert_id,
      learner_alias: aliases.get(r.learner_account_id) ?? r.source_enrollment_id,
      concept_name: r.concept_name,
      mastery_p: r.mastery_p,
      status: r.status,
      priority: r.priority,
    })),
  };
}
