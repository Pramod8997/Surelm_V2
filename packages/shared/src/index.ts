export const APP_ENVS = ['local_demo', 'pilot', 'test'] as const;

export type AppEnv = (typeof APP_ENVS)[number];

export const ACTOR_ROLES = [
  'learner',
  'instructor',
  'course_owner',
  'academic_reviewer',
  'lms_service',
  'operator',
] as const;

export type ActorRole = (typeof ACTOR_ROLES)[number];

export interface InvalidField {
  readonly field: string;
  readonly reason: string;
}

export interface ErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly request_id: string;
    readonly invalid_fields: readonly InvalidField[];
  };
}

export interface CohortSummary {
  readonly cohort_id: string;
  readonly cohort_code: string;
}

export interface EnrollmentSummary {
  readonly enrollment_id: string;
  readonly source_enrollment_id: string;
  readonly course_code: string;
}

export interface MeResponse {
  readonly alias: string;
  readonly app_env: AppEnv;
  readonly roles: readonly ActorRole[];
  readonly cohorts: readonly CohortSummary[];
  readonly enrollments: readonly EnrollmentSummary[];
  readonly scopes: readonly string[];
  readonly csrf_token: string;
}

export interface LoginResponse {
  readonly alias: string;
  readonly role: ActorRole;
  readonly csrf_token: string;
}

export interface OpsStatusResponse {
  readonly status: 'ok';
  readonly database: 'connected';
  readonly queue_counts: Readonly<Record<string, number>>;
}

export const BKT_PARAMS = Object.freeze({
  p0: 0.5,
  G: 0.25,
  S: 0.1,
  T: 0.1,
  R: 0.99,
  difficultyWeights: Object.freeze({
    basic: 1.0,
    intermediate: 0.75,
    advanced: 0.5,
  } as const),
} as const);

export type BktParams = typeof BKT_PARAMS;

export const API_LIMITS = Object.freeze({
  maxEventBodyBytes: 65536,
  maxJsonNestingDepth: 16,
  defaultPageLimit: 25,
  maxPageLimit: 100,
  activityRenewalsPerMinute: 6,
  authenticatedReadsPerMinute: 60,
} as const);

export type ApiLimits = typeof API_LIMITS;
