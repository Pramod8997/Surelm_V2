-- Milestone 1: Authoritative PostgreSQL 16 Schema (Docs/03-Database-Design.md §3.1-§3.5)

-- ============================================================================
-- §3.1 Identity, Access Grants & Sessions
-- ============================================================================

CREATE TABLE accounts (
    account_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    issuer              TEXT NOT NULL,
    subject             TEXT NOT NULL,
    alias               TEXT NOT NULL UNIQUE,
    account_type        TEXT NOT NULL CHECK (account_type IN ('human', 'service')),
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'offboarded')),
    demo_password_hash  TEXT,
    demo_totp_secret    TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (issuer, subject)
);

CREATE TABLE account_pii (
    account_id          UUID PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
    display_name        TEXT NOT NULL,
    email               TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE grants (
    grant_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id          UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    role                TEXT NOT NULL CHECK (role IN (
                            'learner', 'instructor', 'course_owner',
                            'academic_reviewer', 'lms_service', 'operator'
                        )),
    institution_id      TEXT NOT NULL DEFAULT 'surelm',
    cohort_id           UUID,
    course_id           UUID,
    permitted_actions   TEXT[] NOT NULL,
    valid_from          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    valid_until         TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE sessions (
    session_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id          UUID NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    token_hash          BYTEA NOT NULL UNIQUE,
    csrf_token_hash     BYTEA NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_auth_activity  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    idle_expires_at     TIMESTAMPTZ NOT NULL,
    absolute_expires_at TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ
);

-- ============================================================================
-- §3.2 Curriculum, Versioned Concept DAG & Enrollments
-- ============================================================================

CREATE TABLE courses (
    course_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_code         TEXT NOT NULL UNIQUE,
    title               TEXT NOT NULL,
    timezone            TEXT NOT NULL DEFAULT 'UTC',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE course_versions (
    course_version_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_id           UUID NOT NULL REFERENCES courses(course_id) ON DELETE RESTRICT,
    version_number      INTEGER NOT NULL CHECK (version_number > 0),
    requirement_version INTEGER NOT NULL CHECK (requirement_version > 0),
    status              TEXT NOT NULL CHECK (status IN ('draft', 'published', 'retired')),
    published_at        TIMESTAMPTZ,
    UNIQUE (course_id, version_number)
);

CREATE TABLE cohorts (
    cohort_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cohort_code         TEXT NOT NULL UNIQUE,
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    schedule_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    start_at            TIMESTAMPTZ NOT NULL,
    end_at              TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE grants
    ADD CONSTRAINT fk_grants_cohort
        FOREIGN KEY (cohort_id) REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    ADD CONSTRAINT fk_grants_course
        FOREIGN KEY (course_id) REFERENCES courses(course_id) ON DELETE RESTRICT;

CREATE TABLE enrollments (
    enrollment_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_enrollment_id TEXT NOT NULL UNIQUE,
    learner_account_id   UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    cohort_id            UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    course_version_id    UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    requirement_version  INTEGER NOT NULL,
    status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'withdrawn', 'transferred')),
    accommodations_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    enrolled_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    withdrawn_at         TIMESTAMPTZ
);

CREATE TABLE concepts (
    concept_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    concept_key         TEXT NOT NULL,
    concept_version     INTEGER NOT NULL DEFAULT 1,
    display_name        TEXT NOT NULL,
    UNIQUE (course_version_id, concept_key, concept_version)
);

CREATE TABLE concept_prerequisites (
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    prerequisite_id     UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    PRIMARY KEY (concept_id, prerequisite_id),
    CHECK (concept_id <> prerequisite_id)
);

CREATE TABLE lessons (
    lesson_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    lesson_key          TEXT NOT NULL,
    lesson_version      INTEGER NOT NULL DEFAULT 1,
    title               TEXT NOT NULL,
    equivalence_group   TEXT,
    UNIQUE (course_version_id, lesson_key, lesson_version)
);

CREATE TABLE lesson_concepts (
    lesson_id           UUID NOT NULL REFERENCES lessons(lesson_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    PRIMARY KEY (lesson_id, concept_id)
);

CREATE TABLE items (
    item_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    item_code           TEXT NOT NULL,
    item_version        INTEGER NOT NULL DEFAULT 1,
    item_family_id      TEXT NOT NULL,
    difficulty          TEXT NOT NULL CHECK (difficulty IN ('basic', 'intermediate', 'advanced')),
    expected_fail_rate  DOUBLE PRECISION NOT NULL DEFAULT 0.20 CHECK (expected_fail_rate >= 0 AND expected_fail_rate <= 1),
    mapping_status      TEXT NOT NULL DEFAULT 'approved' CHECK (mapping_status IN ('pending', 'approved', 'quarantined')),
    UNIQUE (course_version_id, item_code, item_version)
);

CREATE TABLE item_concepts (
    item_id             UUID NOT NULL REFERENCES items(item_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    weight              DOUBLE PRECISION NOT NULL CHECK (weight > 0 AND weight <= 1.0),
    PRIMARY KEY (item_id, concept_id)
);

-- ============================================================================
-- §3.3 Authoritative Ingestion, Attempts & Activity Ownership
-- ============================================================================

CREATE TABLE learning_events (
    event_pk            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id           TEXT NOT NULL,
    event_id            TEXT NOT NULL,
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    event_type          TEXT NOT NULL,
    schema_version      INTEGER NOT NULL,
    occurred_at         TIMESTAMPTZ NOT NULL,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    provenance          TEXT NOT NULL,
    payload_sha256      BYTEA NOT NULL,
    payload             JSONB NOT NULL,
    references_event_pk UUID REFERENCES learning_events(event_pk) ON DELETE RESTRICT,
    processed_at        TIMESTAMPTZ,
    UNIQUE (source_id, event_id)
);

CREATE TABLE lms_nonces (
    source_id           TEXT NOT NULL,
    nonce               TEXT NOT NULL,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (source_id, nonce)
);

CREATE TABLE assessment_attempts (
    attempt_pk          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    assessment_version  TEXT NOT NULL,
    source_attempt_id   TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'finalized', 'disputed')),
    reported_total      DOUBLE PRECISION,
    finalized_at        TIMESTAMPTZ,
    UNIQUE (enrollment_id, assessment_version, source_attempt_id)
);

CREATE TABLE item_responses (
    response_pk         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_pk          UUID NOT NULL REFERENCES assessment_attempts(attempt_pk) ON DELETE RESTRICT,
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    item_id             UUID NOT NULL REFERENCES items(item_id) ON DELETE RESTRICT,
    response_revision   INTEGER NOT NULL CHECK (response_revision > 0),
    is_correct          BOOLEAN,
    response_time_sec   INTEGER CHECK (response_time_sec >= 0),
    hints_used          INTEGER NOT NULL DEFAULT 0 CHECK (hints_used >= 0),
    answer_revealed     BOOLEAN NOT NULL DEFAULT FALSE,
    feedback_given      BOOLEAN NOT NULL DEFAULT FALSE,
    session_id          TEXT NOT NULL,
    is_independent      BOOLEAN NOT NULL DEFAULT FALSE,
    superseded_by       UUID REFERENCES item_responses(response_pk) ON DELETE RESTRICT,
    source_event_pk     UUID NOT NULL REFERENCES learning_events(event_pk) ON DELETE RESTRICT,
    occurred_at         TIMESTAMPTZ NOT NULL,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (attempt_pk, item_id, response_revision)
);

CREATE TABLE activity_owner (
    learner_account_id  UUID PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
    lease_id            UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    session_id          UUID NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    tab_id              TEXT NOT NULL,
    generation          BIGINT NOT NULL DEFAULT 1 CHECK (generation > 0),
    last_sequence       BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
    acquired_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_renewed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL
);

CREATE TABLE activity_intervals (
    interval_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    learner_account_id  UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    session_id          UUID NOT NULL,
    generation          BIGINT NOT NULL,
    active_range        TSTZRANGE NOT NULL,
    credited_seconds    INTEGER NOT NULL CHECK (credited_seconds >= 0 AND credited_seconds <= 300),
    signal_quality      TEXT NOT NULL CHECK (signal_quality IN ('verified_interaction', 'approved_media', 'accessible_checkpoint')),
    compacted           BOOLEAN NOT NULL DEFAULT FALSE,
    EXCLUDE USING gist (learner_account_id WITH =, active_range WITH &&)
);

-- ============================================================================
-- §3.4 Progress, Completion, Derived Analytics & Alerts
-- ============================================================================

CREATE TABLE course_requirements (
    requirement_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    requirement_version INTEGER NOT NULL,
    checklist_spec      JSONB NOT NULL,
    UNIQUE (course_version_id, requirement_version)
);

CREATE TABLE lesson_progress (
    enrollment_id         UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    lesson_id             UUID NOT NULL REFERENCES lessons(lesson_id) ON DELETE RESTRICT,
    first_exposed_at      TIMESTAMPTZ NOT NULL,
    checkpoint_verified   BOOLEAN NOT NULL DEFAULT FALSE,
    checkpoint_at         TIMESTAMPTZ,
    verified_media_ranges JSONB NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (enrollment_id, lesson_id)
);

CREATE TABLE course_completion (
    award_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    requirement_version INTEGER NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('in_progress', 'pending_grade', 'completed', 'disputed_frozen')),
    award_source        TEXT CHECK (award_source IN ('lms_trusted_award', 'server_checklist')),
    checklist_snapshot  JSONB NOT NULL DEFAULT '{}'::jsonb,
    awarded_at          TIMESTAMPTZ,
    UNIQUE (enrollment_id, requirement_version)
);

CREATE TABLE learner_concept_state (
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    mastery_p           DOUBLE PRECISION NOT NULL DEFAULT 0.50 CHECK (mastery_p >= 0.0 AND mastery_p <= 1.0),
    state_label         TEXT NOT NULL CHECK (state_label IN (
                            'unencountered', 'insufficient_evidence',
                            'struggling', 'developing', 'proficient', 'mastered'
                        )),
    exposure_count      INTEGER NOT NULL DEFAULT 0,
    independent_count   INTEGER NOT NULL DEFAULT 0,
    distinct_missed_cnt INTEGER NOT NULL DEFAULT 0,
    assisted_count      INTEGER NOT NULL DEFAULT 0,
    last_observed_at    TIMESTAMPTZ,
    algo_version        TEXT NOT NULL DEFAULT 'bkt_v2_weighted',
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (enrollment_id, concept_id)
);

CREATE TABLE learner_engagement_state (
    enrollment_id       UUID PRIMARY KEY REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    total_valid_seconds INTEGER NOT NULL DEFAULT 0,
    missing_signal_flag BOOLEAN NOT NULL DEFAULT FALSE,
    last_active_at      TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE cohort_item_statistics (
    cohort_id            UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    item_family_id       TEXT NOT NULL,
    independent_learners INTEGER NOT NULL DEFAULT 0,
    failure_count        INTEGER NOT NULL DEFAULT 0,
    failure_rate         DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    baseline_status      TEXT NOT NULL CHECK (baseline_status IN ('uncertain', 'normal', 'suspect_content')),
    cleared_by_reviewer  BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (cohort_id, item_family_id)
);

CREATE TABLE alerts (
    alert_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cohort_id           UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    enrollment_id       UUID REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    concept_id          UUID REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    item_family_id      TEXT,
    detection_type      TEXT NOT NULL CHECK (detection_type IN (
                            'conceptual_gap', 'cohort_content_issue', 'misconception',
                            'learning_friction', 'disengagement', 'prerequisite_decline'
                        )),
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
                            'open', 'acknowledged', 'intervention_assigned',
                            'snoozed', 'resolved', 'dismissed', 'withheld_suspect_item'
                        )),
    prior_active_status TEXT,
    priority_rank       INTEGER NOT NULL DEFAULT 50,
    severity            TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    policy_version      TEXT NOT NULL DEFAULT 'v2_pilot_1',
    summary_text        TEXT NOT NULL,
    uncertainty_note    TEXT NOT NULL,
    snoozed_until       TIMESTAMPTZ,
    cooldown_until      TIMESTAMPTZ,
    notification_count  INTEGER NOT NULL DEFAULT 0 CHECK (notification_count >= 0),
    version             INTEGER NOT NULL DEFAULT 1,
    opened_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_active_learner_alert
    ON alerts (enrollment_id, concept_id, detection_type)
    WHERE enrollment_id IS NOT NULL
      AND status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed');

CREATE UNIQUE INDEX uq_active_cohort_content_alert
    ON alerts (cohort_id, item_family_id)
    WHERE detection_type = 'cohort_content_issue'
      AND status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed');

CREATE TABLE alert_evidence (
    alert_id            UUID NOT NULL REFERENCES alerts(alert_id) ON DELETE CASCADE,
    evidence_type       TEXT NOT NULL CHECK (evidence_type IN (
                            'item_response', 'prerequisite_state', 'reviewed_excerpt',
                            'cohort_stat', 'engagement_summary'
                        )),
    reference_id        TEXT NOT NULL,
    included_in_trigger BOOLEAN NOT NULL DEFAULT TRUE,
    observation_text    TEXT NOT NULL,
    interpretation_text TEXT NOT NULL,
    PRIMARY KEY (alert_id, evidence_type, reference_id)
);

CREATE TABLE alert_notifications (
    notification_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    alert_id            UUID NOT NULL REFERENCES alerts(alert_id) ON DELETE CASCADE,
    delivery_key        TEXT NOT NULL UNIQUE,
    status              TEXT NOT NULL CHECK (status IN (
                            'queued', 'sent', 'suppressed_cooldown', 'cancelled_revoked'
                        )),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE interventions (
    intervention_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    alert_id            UUID NOT NULL REFERENCES alerts(alert_id) ON DELETE RESTRICT,
    instructor_id       UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    action_type         TEXT NOT NULL CHECK (action_type IN (
                            'assign_intervention', 'acknowledge', 'snooze',
                            'dismiss', 'resolve', 'reopen'
                        )),
    prescribed_activity TEXT,
    rationale           TEXT NOT NULL,
    dismissal_reason    TEXT,
    follow_up_due_at    TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE alert_follow_ups (
    follow_up_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intervention_id     UUID NOT NULL REFERENCES interventions(intervention_id) ON DELETE RESTRICT,
    instructor_id       UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    outcome_status      TEXT NOT NULL CHECK (outcome_status IN (
                            'recovered', 'persisting', 'missing_follow_up', 'reassigned'
                        )),
    mastery_delta_pp    DOUBLE PRECISION,
    evidence_ids        JSONB NOT NULL DEFAULT '[]'::jsonb,
    alert_useful        BOOLEAN,
    notes               TEXT,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- §3.5 Transactional Job Queue, Audit Logs & Deletion Tombstones
-- ============================================================================

CREATE TABLE processing_jobs (
    job_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    processing_key      TEXT NOT NULL UNIQUE,
    job_type            TEXT NOT NULL CHECK (job_type IN (
                            'process_event', 'replay_enrollment', 'recompute_cohort_item',
                            'compact_activity', 'generate_digest_preview', 'ai_rubric_eval'
                        )),
    enrollment_id       UUID REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    actor_account_id    UUID REFERENCES accounts(account_id) ON DELETE RESTRICT,
    payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                            'pending', 'running', 'completed', 'failed', 'poisoned', 'cancelled_revoked'
                        )),
    attempts            INTEGER NOT NULL DEFAULT 0,
    max_attempts        INTEGER NOT NULL DEFAULT 5,
    lease_until         TIMESTAMPTZ,
    next_retry_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error          TEXT,
    poisoned_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE audit_logs (
    audit_id            BIGSERIAL PRIMARY KEY,
    occurred_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    request_id          UUID NOT NULL,
    actor_alias         TEXT NOT NULL,
    action              TEXT NOT NULL,
    resource_ref        TEXT NOT NULL,
    decision            TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'conflict', 'error')),
    reason_code         TEXT NOT NULL
);

CREATE TABLE deletion_tombstones (
    tombstone_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type         TEXT NOT NULL,
    entity_id           UUID NOT NULL,
    authorized_by       TEXT NOT NULL,
    legal_hold_cleared  BOOLEAN NOT NULL DEFAULT TRUE,
    erased_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (entity_type, entity_id)
);

CREATE TABLE assignment_evaluations (
    eval_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    submission_id       TEXT NOT NULL,
    submission_revision INTEGER NOT NULL,
    rubric_version      TEXT NOT NULL,
    model_version       TEXT NOT NULL,
    prompt_version      TEXT NOT NULL,
    extracted_json      JSONB NOT NULL,
    excerpt_verified    BOOLEAN NOT NULL DEFAULT FALSE,
    review_status       TEXT NOT NULL DEFAULT 'pending_review' CHECK (review_status IN (
                            'pending_review', 'approved', 'rejected', 'superseded'
                        )),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (enrollment_id, submission_id, submission_revision, rubric_version, model_version, prompt_version)
);

-- ============================================================================
-- Append-Only Privilege Enforcement for learntrace_app
-- ============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learntrace_app') THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM learntrace_app;
        REVOKE UPDATE, DELETE, TRUNCATE ON TABLE deletion_tombstones FROM learntrace_app;
        REVOKE DELETE, TRUNCATE ON TABLE learning_events FROM learntrace_app;
        REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM learntrace_app;
    END IF;
END
$$;
