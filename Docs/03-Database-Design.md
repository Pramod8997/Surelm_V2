# 03 — Database Design

**Database Engine:** PostgreSQL 16+  
**Driver & Migration Strategy:** `node-postgres` (`pg`) with parameterized SQL queries and versioned forward-only SQL migrations.  
**Core Isolation Principle:** `enrollments` is the strict academic isolation boundary; `activity_owner` is scoped strictly per `accounts` (one active study clock across all courses, tabs, and devices).

---

## 1. Data Modeling Principles

1. **Academic Isolation by Enrollment:** A learner enrolled in `AI101` and `ML201` holds two completely independent enrollment records. Withdrawing and re-enrolling creates a new enrollment UUID so grades, progress, and alerts never leak across attempts.
2. **PII Separation:** Learner legal names and emails (when present in pilot) live in an isolated identity mapping table; analytics, derived state, and audit logs reference pseudonymous `learner_alias` / UUID identifiers.
3. **Immutable Evidence & Compensating Corrections:** Raw validated `learning_events` (with JSONB payloads) are append-only for bounded deterministic replay. Regrades and disputes append compensating correction events referencing the original fact; cascading deletes on grades and awards are prohibited (`ON DELETE RESTRICT`).
4. **Universal Conventions:** UUIDv7/UUIDv4 primary keys, `TIMESTAMPTZ` stored exclusively in UTC, explicit foreign keys, composite keys to enforce course/requirement version alignment, and `CHECK` constraints for numeric bounds.

---

## 2. Entity-Relationship Overview

```mermaid
erDiagram
    ACCOUNTS ||--o{ GRANTS : holds
    ACCOUNTS ||--o{ SESSIONS : authenticates
    ACCOUNTS ||--o| ACTIVITY_OWNER : owns_single_clock
    ACCOUNTS ||--o{ ACTIVITY_INTERVALS : logs_time
    ACCOUNTS ||--o{ ENROLLMENTS : enrolls_as_learner

    COURSES ||--o{ COURSE_VERSIONS : versions
    COURSE_VERSIONS ||--o{ COHORTS : runs_in
    COURSE_VERSIONS ||--o{ CONCEPTS : defines
    COURSE_VERSIONS ||--o{ LESSONS : contains
    COURSE_VERSIONS ||--o{ ITEMS : assesses
    COURSE_VERSIONS ||--o{ COURSE_REQUIREMENTS : mandates

    COHORTS ||--o{ ENROLLMENTS : contains
    COHORTS ||--o{ COHORT_ITEM_STATISTICS : aggregates

    CONCEPTS ||--o{ CONCEPT_PREREQUISITES : prereq_edge
    ITEMS ||--o{ ITEM_CONCEPTS : maps_weights
    LESSONS ||--o{ LESSON_CONCEPTS : covers

    ENROLLMENTS ||--o{ LEARNING_EVENTS : generates
    ENROLLMENTS ||--o{ ASSESSMENT_ATTEMPTS : takes
    ASSESSMENT_ATTEMPTS ||--o{ ITEM_RESPONSES : records
    ENROLLMENTS ||--o{ LESSON_PROGRESS : tracks
    ENROLLMENTS ||--o{ COURSE_COMPLETION : earns
    ENROLLMENTS ||--o{ LEARNER_CONCEPT_STATE : estimates
    ENROLLMENTS ||--o{ LEARNER_ENGAGEMENT_STATE : summarizes
    ENROLLMENTS ||--o{ ALERTS : triggers

    ALERTS ||--o{ ALERT_EVIDENCE : justified_by
    ALERTS ||--o{ INTERVENTIONS : addressed_by
    INTERVENTIONS ||--o{ ALERT_FOLLOW_UPS : verified_by
```

---

## 3. Complete PostgreSQL Schema (DDL)

### 3.1 Identity, Access Grants & Sessions

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist; -- Required for non-overlapping active time exclusion constraints

-- Core principal identity (separated from legal PII)
CREATE TABLE accounts (
    account_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    issuer              TEXT NOT NULL,               -- e.g., 'demo-local' or institutional OIDC issuer URL
    subject             TEXT NOT NULL,               -- Stable external IdP subject
    alias               TEXT NOT NULL UNIQUE,        -- Pseudonymous analytics handle e.g., 'L027', 'INST01'
    account_type        TEXT NOT NULL CHECK (account_type IN ('human', 'service')),
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'offboarded')),
    -- Demo loopback auth fields ONLY (dropped/null in OIDC pilot)
    demo_password_hash  TEXT,
    demo_totp_secret    TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (issuer, subject)
);

-- Isolated PII table (empty/synthetic in demo; tightly restricted in pilot)
CREATE TABLE account_pii (
    account_id          UUID PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
    display_name        TEXT NOT NULL,
    email               TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fine-grained RBAC + ABAC scoped grants
CREATE TABLE grants (
    grant_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id          UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    role                TEXT NOT NULL CHECK (role IN (
                            'learner', 'instructor', 'course_owner',
                            'academic_reviewer', 'lms_service', 'operator'
                        )),
    institution_id      TEXT NOT NULL DEFAULT 'surelm',
    cohort_id           UUID,                        -- Scoped cohort for instructors (NULL for global/service roles)
    course_id           UUID,                        -- Scoped course for course_owner / lms_service
    permitted_actions   TEXT[] NOT NULL,             -- e.g., {'alerts:read','interventions:write'}
    valid_from          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    valid_until         TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Server-side sessions (digest stored; raw cookie token never stored)
CREATE TABLE sessions (
    session_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id          UUID NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    token_hash          BYTEA NOT NULL UNIQUE,       -- SHA-256 of opaque session handle
    csrf_token_hash     BYTEA NOT NULL,              -- Session-bound CSRF token digest
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_auth_activity  TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- Heartbeats NEVER update this column
    idle_expires_at     TIMESTAMPTZ NOT NULL,        -- +30 min sliding on interactive user actions only
    absolute_expires_at TIMESTAMPTZ NOT NULL,        -- +8 hours hard ceiling
    revoked_at          TIMESTAMPTZ
);
```

### 3.2 Curriculum, Versioned Concept DAG & Enrollments

```sql
CREATE TABLE courses (
    course_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_code         TEXT NOT NULL UNIQUE,        -- e.g., 'AI101', 'ML201'
    title               TEXT NOT NULL,
    timezone            TEXT NOT NULL DEFAULT 'UTC', -- Course deadline evaluation timezone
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
    cohort_code         TEXT NOT NULL UNIQUE,        -- e.g., 'AI101-2026-F1'
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    schedule_json       JSONB NOT NULL DEFAULT '{}'::jsonb, -- Milestones, holidays, pacing
    start_at            TIMESTAMPTZ NOT NULL,
    end_at              TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Academic isolation boundary: one row per learner enrollment attempt
CREATE TABLE enrollments (
    enrollment_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_enrollment_id TEXT NOT NULL UNIQUE,       -- e.g., 'ENR027' from LMS
    learner_account_id  UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    cohort_id           UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    requirement_version INTEGER NOT NULL,            -- Pinned at enrollment time
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'withdrawn', 'transferred')),
    accommodations_json JSONB NOT NULL DEFAULT '{}'::jsonb, -- Approved deadline extensions (NO medical/personal reasons)
    enrolled_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    withdrawn_at        TIMESTAMPTZ
);

-- Versioned Concepts & Directed Acyclic Prerequisite Graph
CREATE TABLE concepts (
    concept_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    concept_key         TEXT NOT NULL,               -- e.g., 'retrieval_strategies', 'embeddings'
    concept_version     INTEGER NOT NULL DEFAULT 1,
    display_name        TEXT NOT NULL,
    UNIQUE (course_version_id, concept_key, concept_version)
);

CREATE TABLE concept_prerequisites (
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    prerequisite_id     UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    PRIMARY KEY (concept_id, prerequisite_id),
    CHECK (concept_id <> prerequisite_id)            -- Full cycle validation enforced at publication via DFS/Kahn
);

-- Versioned Lessons & Assessment Items
CREATE TABLE lessons (
    lesson_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    lesson_key          TEXT NOT NULL,
    lesson_version      INTEGER NOT NULL DEFAULT 1,
    title               TEXT NOT NULL,
    equivalence_group   TEXT,                        -- NULL unless approved cross-course equivalence exists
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
    item_code           TEXT NOT NULL,               -- e.g., 'Q045'
    item_version        INTEGER NOT NULL DEFAULT 1,
    item_family_id      TEXT NOT NULL,               -- Groups equivalent item versions for independence & cohort stats
    difficulty          TEXT NOT NULL CHECK (difficulty IN ('basic', 'intermediate', 'advanced')),
    expected_fail_rate  DOUBLE PRECISION NOT NULL DEFAULT 0.20 CHECK (expected_fail_rate >= 0 AND expected_fail_rate <= 1),
    mapping_status      TEXT NOT NULL DEFAULT 'approved' CHECK (mapping_status IN ('pending', 'approved', 'quarantined')),
    UNIQUE (course_version_id, item_code, item_version)
);

CREATE TABLE item_concepts (
    item_id             UUID NOT NULL REFERENCES items(item_id) ON DELETE RESTRICT,
    concept_id          UUID NOT NULL REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    weight              DOUBLE PRECISION NOT NULL CHECK (weight > 0 AND weight <= 1.0),
    PRIMARY KEY (item_id, concept_id)                -- Sum of weights = 1.0 enforced before item publication
);
```

### 3.3 Authoritative Ingestion, Attempts & Activity Ownership

```sql
-- Append-only durable event log
CREATE TABLE learning_events (
    event_pk            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id           TEXT NOT NULL,               -- Authenticated LMS / Grader service ID
    event_id            TEXT NOT NULL,               -- Caller-supplied unique event ID e.g., 'evt_98231'
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    event_type          TEXT NOT NULL,               -- e.g., 'question_answered', 'lesson_launched', 'regrade_correction'
    schema_version      INTEGER NOT NULL,
    occurred_at         TIMESTAMPTZ NOT NULL,        -- Source occurrence UTC timestamp
    received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- Server authoritative UTC receipt timestamp
    provenance          TEXT NOT NULL,               -- 'lms_verified', 'instructor_feedback', 'system_correction'
    payload_sha256      BYTEA NOT NULL,              -- Canonical JSON digest for 409 conflict detection
    payload             JSONB NOT NULL,
    references_event_pk UUID REFERENCES learning_events(event_pk) ON DELETE RESTRICT, -- For compensating corrections
    processed_at        TIMESTAMPTZ,                 -- Set atomically with derived state update
    UNIQUE (source_id, event_id)
);

-- Logical assessment attempts & deduplicated responses
CREATE TABLE assessment_attempts (
    attempt_pk          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    assessment_version  TEXT NOT NULL,
    source_attempt_id   TEXT NOT NULL,               -- e.g., 'A003'
    status              TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'finalized', 'disputed')),
    reported_total      DOUBLE PRECISION,            -- Reporting only; NEVER fed into BKT
    finalized_at        TIMESTAMPTZ,
    UNIQUE (enrollment_id, assessment_version, source_attempt_id)
);

CREATE TABLE item_responses (
    response_pk         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_pk          UUID NOT NULL REFERENCES assessment_attempts(attempt_pk) ON DELETE RESTRICT,
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    item_id             UUID NOT NULL REFERENCES items(item_id) ON DELETE RESTRICT,
    response_revision   INTEGER NOT NULL CHECK (response_revision > 0),
    is_correct          BOOLEAN,                     -- NULL if pending grade
    response_time_sec   INTEGER CHECK (response_time_sec >= 0),
    hints_used          INTEGER NOT NULL DEFAULT 0 CHECK (hints_used >= 0),
    answer_revealed     BOOLEAN NOT NULL DEFAULT FALSE,
    feedback_given      BOOLEAN NOT NULL DEFAULT FALSE,
    session_id          TEXT NOT NULL,
    is_independent      BOOLEAN NOT NULL DEFAULT FALSE, -- First finalized, unassisted response per item_family_id
    superseded_by       UUID REFERENCES item_responses(response_pk) ON DELETE RESTRICT,
    source_event_pk     UUID NOT NULL REFERENCES learning_events(event_pk) ON DELETE RESTRICT,
    occurred_at         TIMESTAMPTZ NOT NULL,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (attempt_pk, item_id, response_revision)
);

-- Single server-authoritative activity owner per learner account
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

-- Bounded, non-overlapping credited active time intervals (compacted to 5-min windows)
CREATE TABLE activity_intervals (
    interval_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    learner_account_id  UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    session_id          UUID NOT NULL,
    generation          BIGINT NOT NULL,
    active_range        TSTZRANGE NOT NULL,          -- Half-open [start, end)
    credited_seconds    INTEGER NOT NULL CHECK (credited_seconds >= 0 AND credited_seconds <= 300),
    signal_quality      TEXT NOT NULL CHECK (signal_quality IN ('verified_interaction', 'approved_media', 'accessible_checkpoint')),
    compacted           BOOLEAN NOT NULL DEFAULT FALSE,
    EXCLUDE USING gist (learner_account_id WITH =, active_range WITH &&) -- Guarantees zero overlapping credited time per account
);
```

### 3.4 Progress, Completion, Derived Analytics & Alerts

```sql
CREATE TABLE course_requirements (
    requirement_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_version_id   UUID NOT NULL REFERENCES course_versions(course_version_id) ON DELETE RESTRICT,
    requirement_version INTEGER NOT NULL,
    checklist_spec      JSONB NOT NULL,              -- e.g., {"lesson_checkpoints": [...], "required_quizzes": [...], "required_assignments": [...]}
    UNIQUE (course_version_id, requirement_version)
);

CREATE TABLE lesson_progress (
    enrollment_id       UUID NOT NULL REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    lesson_id           UUID NOT NULL REFERENCES lessons(lesson_id) ON DELETE RESTRICT,
    first_exposed_at    TIMESTAMPTZ NOT NULL,
    checkpoint_verified BOOLEAN NOT NULL DEFAULT FALSE,
    checkpoint_at       TIMESTAMPTZ,
    verified_media_ranges JSONB NOT NULL DEFAULT '[]'::jsonb, -- Deduplicated [start_sec, end_sec] ranges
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

-- Derived BKT mastery state per enrollment & concept version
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

-- Cohort item normalization statistics (first independent attempt per learner per item_family_id)
CREATE TABLE cohort_item_statistics (
    cohort_id           UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    item_family_id      TEXT NOT NULL,
    independent_learners INTEGER NOT NULL DEFAULT 0,
    failure_count       INTEGER NOT NULL DEFAULT 0,
    failure_rate        DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    baseline_status     TEXT NOT NULL CHECK (baseline_status IN ('uncertain', 'normal', 'suspect_content')),
    cleared_by_reviewer BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (cohort_id, item_family_id)
);

-- Prioritized alerts & lifecycle
CREATE TABLE alerts (
    alert_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cohort_id           UUID NOT NULL REFERENCES cohorts(cohort_id) ON DELETE RESTRICT,
    enrollment_id       UUID REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT, -- NULL for cohort_content_issue
    concept_id          UUID REFERENCES concepts(concept_id) ON DELETE RESTRICT,
    item_family_id      TEXT,                                                         -- Populated for cohort_content_issue
    detection_type      TEXT NOT NULL CHECK (detection_type IN (
                            'conceptual_gap', 'cohort_content_issue', 'misconception',
                            'learning_friction', 'disengagement', 'prerequisite_decline'
                        )),
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
                            'open', 'acknowledged', 'intervention_assigned',
                            'snoozed', 'resolved', 'dismissed', 'withheld_suspect_item'
                        )),
    prior_active_status TEXT,                        -- Restored when snooze expires
    priority_rank       INTEGER NOT NULL DEFAULT 50,
    severity            TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    policy_version      TEXT NOT NULL DEFAULT 'v2_pilot_1',
    summary_text        TEXT NOT NULL,               -- Deterministic rule-based brief (or validated AI brief in pilot)
    uncertainty_note    TEXT NOT NULL,
    snoozed_until       TIMESTAMPTZ,
    cooldown_until      TIMESTAMPTZ,                 -- 72-hour notification cooldown
    version             INTEGER NOT NULL DEFAULT 1,  -- Used for ETag / If-Match optimistic concurrency
    opened_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce exactly one active alert per (enrollment, concept, detection_type)
CREATE UNIQUE INDEX uq_active_learner_alert
    ON alerts (enrollment_id, concept_id, detection_type)
    WHERE enrollment_id IS NOT NULL
      AND status IN ('open', 'acknowledged', 'intervention_assigned', 'snoozed');

-- Enforce one active shared-content alert per (cohort, item_family_id)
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
    reference_id        TEXT NOT NULL,               -- UUID or item_family_id
    included_in_trigger BOOLEAN NOT NULL DEFAULT TRUE,
    observation_text    TEXT NOT NULL,
    interpretation_text TEXT NOT NULL,
    PRIMARY KEY (alert_id, evidence_type, reference_id)
);

CREATE TABLE interventions (
    intervention_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    alert_id            UUID NOT NULL REFERENCES alerts(alert_id) ON DELETE RESTRICT,
    instructor_id       UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    action_type         TEXT NOT NULL CHECK (action_type IN ('assign_intervention', 'acknowledge', 'snooze', 'dismiss', 'resolve')),
    prescribed_activity TEXT,
    rationale           TEXT NOT NULL,
    dismissal_reason    TEXT,
    follow_up_due_at    TIMESTAMPTZ,                 -- Default +7 days for assigned interventions
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE alert_follow_ups (
    follow_up_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intervention_id     UUID NOT NULL REFERENCES interventions(intervention_id) ON DELETE RESTRICT,
    instructor_id       UUID NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
    outcome_status      TEXT NOT NULL CHECK (outcome_status IN ('recovered', 'persisting', 'missing_follow_up', 'reassigned')),
    mastery_delta_pp    DOUBLE PRECISION,            -- Recorded percentage point shift
    evidence_ids        JSONB NOT NULL DEFAULT '[]'::jsonb,
    alert_useful        BOOLEAN,
    notes               TEXT,
    recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### 3.5 Transactional Job Queue, Audit Logs & Deletion Tombstones

```sql
CREATE TABLE processing_jobs (
    job_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    processing_key      TEXT NOT NULL UNIQUE,        -- Idempotency key e.g., 'event:<event_pk>' or 'replay:<cohort>:<ts>'
    job_type            TEXT NOT NULL CHECK (job_type IN (
                            'process_event', 'replay_enrollment', 'recompute_cohort_item',
                            'compact_activity', 'generate_digest_preview', 'ai_rubric_eval'
                        )),
    enrollment_id       UUID REFERENCES enrollments(enrollment_id) ON DELETE RESTRICT,
    actor_account_id    UUID REFERENCES accounts(account_id) ON DELETE RESTRICT, -- Rechecked before execution!
    payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'poisoned', 'cancelled_revoked')),
    attempts            INTEGER NOT NULL DEFAULT 0,
    max_attempts        INTEGER NOT NULL DEFAULT 5,
    lease_until         TIMESTAMPTZ,
    next_retry_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error          TEXT,
    poisoned_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Tamper-resistant pseudonymous audit log (NEVER store answers, tokens, emails, or raw prompts)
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

-- Re-applied automatically after any backup restoration (Acceptance Test 30)
CREATE TABLE deletion_tombstones (
    tombstone_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type         TEXT NOT NULL,
    entity_id           UUID NOT NULL,
    authorized_by       TEXT NOT NULL,
    legal_hold_cleared  BOOLEAN NOT NULL DEFAULT TRUE,
    erased_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (entity_type, entity_id)
);

-- Deferred Pilot Table (enabled only when external LLM & file uploads are approved)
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
    review_status       TEXT NOT NULL DEFAULT 'pending_review' CHECK (review_status IN ('pending_review', 'approved', 'rejected', 'superseded')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (enrollment_id, submission_id, submission_revision, rubric_version, model_version, prompt_version)
);
```

---

## 4. Indexing Strategy

| Index | Columns / Predicate | Purpose |
| :--- | :--- | :--- |
| `idx_grants_active_cohort` | `grants (account_id, cohort_id) WHERE revoked_at IS NULL` | Fast RBAC/ABAC & RLS lookup on every instructor request. |
| `idx_events_enrollment_order` | `learning_events (enrollment_id, occurred_at, received_at, event_pk)` | Deterministic enrollment-ordered replay and tie-breaking. |
| `idx_responses_cohort_item` | `item_responses (item_id, enrollment_id) WHERE is_independent = TRUE AND superseded_by IS NULL` | Fast first-attempt cohort normalization statistics. |
| `idx_alerts_cohort_queue` | `alerts (cohort_id, status, priority_rank DESC, updated_at DESC)` | Sub-10ms cursor-paginated instructor Review Queue queries. |
| `idx_jobs_ready` | `processing_jobs (next_retry_at, created_at) WHERE status IN ('pending', 'failed')` | Fast `FOR UPDATE SKIP LOCKED` worker claim scan. |
| `idx_activity_compaction` | `activity_intervals (learner_account_id, compacted) WHERE compacted = FALSE` | Efficient 5-minute interval compaction sweeps. |

---

## 5. PostgreSQL Row-Level Security (RLS) Design

The runtime Node.js application connects as a non-superuser role (`learntrace_app`) that cannot bypass RLS (`NOBYPASSRLS`). Every scoped transaction sets local request context via **`SET LOCAL`** (never session-level `SET`, preventing cross-request leakage in `pg` connection pools):

```sql
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts FORCE ROW LEVEL SECURITY;

CREATE POLICY instructor_cohort_alerts_policy ON alerts
    USING (
        EXISTS (
            SELECT 1 FROM grants g
            WHERE g.account_id = current_setting('app.account_id', true)::uuid
              AND g.role = 'instructor'
              AND g.cohort_id = alerts.cohort_id
              AND g.revoked_at IS NULL
              AND (g.valid_until IS NULL OR g.valid_until > NOW())
        )
    );
```

Equivalent RLS policies protect `enrollments`, `learner_concept_state`, `item_responses`, `interventions`, and `alert_follow_ups`, ensuring defense-in-depth even if an application query omits a `WHERE cohort_id = $1` clause.

---

## 6. Retention, Compaction & Replay Policy

- **Heartbeat Compaction:** Raw 30-second heartbeat intervals are merged into 5-minute summary intervals (`compacted = TRUE`) on a scheduled job, reducing monthly rows from ~720,000 to ~72,000 (~90% reduction) before raw ticks expire under institutional retention rules.
- **Bounded Replay:** Rebuilding state after a regrade or bug fix replays `learning_events` ordered by `(occurred_at, received_at, event_pk)` from the latest verified checkpoint. Historical notifications are strictly suppressed during replay.
- **Backup Restore Tombstone Enforcement:** Restore scripts automatically execute a post-restore sweep against `deletion_tombstones` before reopening network ingress, guaranteeing previously erased learner records never resurrect.
