export type AppEnv = 'local_demo' | 'pilot' | 'test';

export interface MePayload {
  readonly alias: string;
  readonly app_env: AppEnv;
  readonly roles: readonly string[];
  readonly cohorts: ReadonlyArray<{ readonly cohort_id: string; readonly cohort_code: string }>;
  readonly enrollments: ReadonlyArray<{
    readonly enrollment_id: string;
    readonly source_enrollment_id: string;
    readonly course_code: string;
  }>;
  readonly scopes: readonly string[];
  readonly csrf_token: string;
}

export interface SharedContentIssue {
  readonly alert_id: string;
  readonly item_family_id: string;
  readonly failure_rate: number;
  readonly sample_size: number;
  readonly status: string;
}

export interface QueueCaseItem {
  readonly alert_id: string;
  readonly learner_alias: string;
  readonly concept_id: string | null;
  readonly concept_name: string;
  readonly detection_type: string;
  readonly priority: 'low' | 'medium' | 'high';
  readonly status: string;
  readonly mastery_estimate: number;
  readonly distinct_missed: number;
  readonly distinct_total: number;
  readonly cohort_failure_rate: number;
  readonly pending_recompute: boolean;
  readonly updated_at: string;
}

export interface CohortAlertsResponse {
  readonly cohort_id: string;
  readonly shared_content_issues: readonly SharedContentIssue[];
  readonly cases: readonly QueueCaseItem[];
  readonly next_cursor: string | null;
}

export interface AlertDetailResponse {
  readonly alert_id: string;
  readonly cohort_id: string;
  readonly learner_alias: string | null;
  readonly concept_id: string | null;
  readonly concept_name: string | null;
  readonly detection_type: string;
  readonly status: string;
  readonly priority: 'low' | 'medium' | 'high';
  readonly version: number;
  readonly etag: string;
  readonly mastery_estimate: number;
  readonly distinct_missed: number;
  readonly distinct_total: number;
  readonly cohort_failure_rate: number;
  readonly eligible_evidence: ReadonlyArray<{
    readonly response_pk: string;
    readonly item_code: string;
    readonly item_family_id: string;
    readonly difficulty: string;
    readonly is_correct: boolean | null;
    readonly occurred_at: string;
  }>;
  readonly excluded_evidence: ReadonlyArray<{
    readonly response_pk: string;
    readonly item_code: string;
    readonly item_family_id: string;
    readonly reason: string;
    readonly occurred_at: string;
  }>;
  readonly prerequisites: ReadonlyArray<{
    readonly concept_id: string;
    readonly concept_name: string;
    readonly mastery_p: number;
    readonly state_label: string;
  }>;
  readonly reviewed_excerpt: {
    readonly text: string;
    readonly submission_id: string;
    readonly submission_revision: number;
    readonly review_status: string;
    readonly synthetic: boolean;
  } | null;
  readonly uncertainty_note: string;
  readonly suggested_intervention: {
    readonly summary: string;
    readonly recommended_action: string;
    readonly rationale: string;
    readonly synthetic: boolean;
    readonly pending_ai_interpretation: boolean;
  };
  readonly decisions_history: ReadonlyArray<{
    readonly intervention_id: string;
    readonly action_type: string;
    readonly prescribed_activity: string | null;
    readonly rationale: string;
    readonly dismissal_reason: string | null;
    readonly follow_up_due_at: string | null;
    readonly created_at: string;
  }>;
  readonly interventions: ReadonlyArray<{
    readonly intervention_id: string;
    readonly prescribed_activity: string | null;
    readonly rationale: string;
    readonly follow_up_due_at: string | null;
    readonly created_at: string;
  }>;
}

export interface CohortHeatmapResponse {
  readonly cohort_id: string;
  readonly concepts: ReadonlyArray<{
    readonly concept_id: string;
    readonly concept_key: string;
    readonly display_name: string;
    readonly concept_version: number;
  }>;
  readonly learners: ReadonlyArray<{
    readonly enrollment_id: string;
    readonly learner_alias: string;
    readonly cells: ReadonlyArray<{
      readonly concept_id: string;
      readonly mastery_p: number;
      readonly state_label: string;
      readonly independent_count: number;
    }>;
  }>;
  readonly shared_content_issues: ReadonlyArray<{
    readonly item_family_id: string;
    readonly failure_rate: number;
    readonly independent_learners: number;
    readonly baseline_status: string;
  }>;
}

export interface DigestPreviewResponse {
  readonly cohort_id: string;
  readonly cohort_code: string;
  readonly generated_at: string;
  readonly cases: ReadonlyArray<{
    readonly alert_id: string;
    readonly learner_alias: string;
    readonly concept_name: string;
    readonly mastery_p: number;
    readonly status: string;
    readonly priority: string;
  }>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: string;

  constructor(status: number, code: string, message: string, retryAfter?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function requestJson<T>(
  url: string,
  options: {
    readonly method?: string;
    readonly body?: unknown;
    readonly csrfToken?: string;
    readonly ifMatch?: string;
  } = {},
): Promise<{ data: T; etag: string | null }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.csrfToken) {
    headers['X-CSRF-Token'] = options.csrfToken;
  }
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }

  const res = await fetch(url, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 204) {
    return { data: undefined as T, etag: res.headers.get('etag') };
  }

  const text = await res.text();
  const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (!res.ok) {
    const errObj =
      typeof parsed['error'] === 'object' && parsed['error'] !== null
        ? (parsed['error'] as Record<string, unknown>)
        : {};
    const code = typeof errObj['code'] === 'string' ? errObj['code'] : `HTTP_${String(res.status)}`;
    const message = typeof errObj['message'] === 'string' ? errObj['message'] : 'Request failed.';
    const retryAfter = res.headers.get('retry-after') ?? undefined;
    throw new ApiError(res.status, code, message, retryAfter);
  }

  return { data: parsed as T, etag: res.headers.get('etag') };
}

export async function fetchMe(): Promise<MePayload> {
  const { data } = await requestJson<MePayload>('/api/v1/me');
  return data;
}

export async function login(alias: string, password: string, totpCode: string): Promise<void> {
  await requestJson('/api/v1/session/login', {
    method: 'POST',
    body: { alias, password, totp_code: totpCode },
  });
}

export async function logout(csrfToken: string): Promise<void> {
  await requestJson('/api/v1/session/logout', {
    method: 'POST',
    csrfToken,
  });
}

export async function fetchCohortAlerts(
  cohortId: string,
  params: {
    readonly status?: string;
    readonly conceptId?: string;
    readonly priority?: string;
    readonly cursor?: string;
  } = {},
): Promise<CohortAlertsResponse> {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.conceptId) qs.set('concept_id', params.conceptId);
  if (params.priority) qs.set('priority', params.priority);
  if (params.cursor) qs.set('cursor', params.cursor);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const { data } = await requestJson<CohortAlertsResponse>(
    `/api/v1/cohorts/${encodeURIComponent(cohortId)}/alerts${suffix}`,
  );
  return data;
}

export async function fetchCohortHeatmap(cohortId: string): Promise<CohortHeatmapResponse> {
  const { data } = await requestJson<CohortHeatmapResponse>(
    `/api/v1/cohorts/${encodeURIComponent(cohortId)}/heatmap`,
  );
  return data;
}

export async function fetchAlertDetail(alertId: string): Promise<AlertDetailResponse> {
  const { data, etag } = await requestJson<Omit<AlertDetailResponse, 'etag'>>(
    `/api/v1/alerts/${encodeURIComponent(alertId)}`,
  );
  return {
    ...data,
    etag: etag ?? `W/"v${String(data.version)}"`,
  };
}

export async function submitAlertDecision(
  alertId: string,
  csrfToken: string,
  ifMatch: string,
  body: {
    readonly decision: 'acknowledge' | 'snooze' | 'dismiss' | 'reopen';
    readonly reason: string;
    readonly snooze_until?: string;
  },
): Promise<{ alert_id: string; status: string; version: number }> {
  const { data } = await requestJson<{ alert_id: string; status: string; version: number }>(
    `/api/v1/alerts/${encodeURIComponent(alertId)}/decisions`,
    { method: 'POST', csrfToken, ifMatch, body },
  );
  return data;
}

export async function submitIntervention(
  alertId: string,
  csrfToken: string,
  ifMatch: string,
  body: {
    readonly prescribed_activity: string;
    readonly rationale: string;
    readonly follow_up_due_at?: string;
  },
): Promise<{ intervention_id: string; alert_status: string; version: number }> {
  const { data } = await requestJson<{
    intervention_id: string;
    alert_status: string;
    version: number;
  }>(`/api/v1/alerts/${encodeURIComponent(alertId)}/interventions`, {
    method: 'POST',
    csrfToken,
    ifMatch,
    body,
  });
  return data;
}

export async function submitFollowUp(
  interventionId: string,
  csrfToken: string,
  body: {
    readonly outcome_status: 'recovered' | 'persisting' | 'missing_follow_up' | 'reassigned';
    readonly evidence_ids: readonly string[];
    readonly alert_useful: boolean;
    readonly notes?: string;
  },
): Promise<{ follow_up_id: string; review_status: string; alert_status: string }> {
  const { data } = await requestJson<{
    follow_up_id: string;
    review_status: string;
    alert_status: string;
  }>(`/api/v1/interventions/${encodeURIComponent(interventionId)}/follow-ups`, {
    method: 'POST',
    csrfToken,
    body,
  });
  return data;
}

export async function fetchDigestPreview(cohortId: string): Promise<DigestPreviewResponse> {
  const { data } = await requestJson<DigestPreviewResponse>(
    `/api/v1/cohorts/${encodeURIComponent(cohortId)}/digest-preview`,
  );
  return data;
}

export async function demoReplayEvent(
  csrfToken: string,
): Promise<{ status: string; duplicate: boolean; receipt_id: string; message: string }> {
  const { data } = await requestJson<{
    status: string;
    duplicate: boolean;
    receipt_id: string;
    message: string;
  }>('/api/v1/demo/replay-event', { method: 'POST', csrfToken });
  return data;
}

export async function demoRegradeQ012(csrfToken: string): Promise<{
  status: string;
  item_family_id: string;
  failure_rate: number;
  sample_size: number;
  withheld_alerts: number;
}> {
  const { data } = await requestJson<{
    status: string;
    item_family_id: string;
    failure_rate: number;
    sample_size: number;
    withheld_alerts: number;
  }>('/api/v1/demo/regrade-q012', { method: 'POST', csrfToken });
  return data;
}

export async function demoResetDataset(csrfToken: string): Promise<{ status: string }> {
  const { data } = await requestJson<{ status: string }>('/api/v1/demo/reset', {
    method: 'POST',
    csrfToken,
  });
  return data;
}
