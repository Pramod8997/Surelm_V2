-- Milestone 1: Performance Indexes, Fail-Closed RLS Helpers & Zero-Recursion RLS Policies

-- ============================================================================
-- 1. Performance Indexes (Docs/03-Database-Design.md §4 + operational indexes)
-- ============================================================================

CREATE INDEX idx_grants_active_cohort
    ON grants (account_id, cohort_id)
    WHERE revoked_at IS NULL;

CREATE INDEX idx_events_enrollment_order
    ON learning_events (enrollment_id, occurred_at, received_at, event_pk);

CREATE INDEX idx_responses_cohort_item
    ON item_responses (item_id, enrollment_id)
    WHERE is_independent = TRUE AND superseded_by IS NULL;

CREATE INDEX idx_alerts_cohort_queue
    ON alerts (cohort_id, status, priority_rank DESC, updated_at DESC);

CREATE INDEX idx_jobs_ready
    ON processing_jobs (next_retry_at, created_at)
    WHERE status IN ('pending', 'failed');

CREATE INDEX idx_activity_compaction
    ON activity_intervals (learner_account_id, compacted)
    WHERE compacted = FALSE;

CREATE INDEX idx_lms_nonces_expires
    ON lms_nonces (expires_at);

CREATE INDEX idx_sessions_account
    ON sessions (account_id, revoked_at);

-- ============================================================================
-- 2. Acyclic Fail-Closed RLS Helper Functions
--    Keeping cross-table lookups inside STABLE SQL functions avoids O(k^d)
--    policy AST expansion and LLVM JIT slowdowns on joined queries.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.app_current_account_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('app.account_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION public.app_current_role()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(current_setting('app.role', true), '');
$$;

CREATE OR REPLACE FUNCTION public.app_current_service_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(current_setting('app.service_id', true), '');
$$;

CREATE OR REPLACE FUNCTION public.app_has_active_grant(
    p_role TEXT,
    p_cohort_id UUID DEFAULT NULL,
    p_course_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.grants g
        WHERE g.account_id = public.app_current_account_id()
          AND g.role = p_role
          AND g.revoked_at IS NULL
          AND g.valid_from <= NOW()
          AND (g.valid_until IS NULL OR g.valid_until > NOW())
          AND (p_cohort_id IS NULL OR g.cohort_id = p_cohort_id)
          AND (
              p_course_id IS NULL
              OR (
                  CASE
                      WHEN p_role = 'lms_service' THEN (g.course_id IS NULL OR g.course_id = p_course_id)
                      ELSE g.course_id = p_course_id
                  END
              )
          )
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_has_scope(
    p_cohort_id UUID DEFAULT NULL,
    p_course_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.grants g
        WHERE g.account_id = public.app_current_account_id()
          AND g.role = 'academic_reviewer'
          AND g.revoked_at IS NULL
          AND g.valid_from <= NOW()
          AND (g.valid_until IS NULL OR g.valid_until > NOW())
          AND (
              (
                  p_cohort_id IS NOT NULL
                  AND g.cohort_id = p_cohort_id
                  AND (g.course_id IS NULL OR p_course_id IS NULL OR g.course_id = p_course_id)
              )
              OR (g.cohort_id IS NULL AND p_course_id IS NOT NULL AND g.course_id = p_course_id)
              OR (g.cohort_id IS NULL AND g.course_id IS NULL)
          )
    );
$$;

CREATE OR REPLACE FUNCTION public.app_role_has_version_course_grant(
    p_role TEXT,
    p_course_version_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        WHERE cv.course_version_id = p_course_version_id
          AND public.app_has_active_grant(p_role, NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_version(p_course_version_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        WHERE cv.course_version_id = p_course_version_id
          AND public.app_reviewer_has_scope(NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_cohort_version(
    p_cohort_id UUID,
    p_course_version_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        WHERE cv.course_version_id = p_course_version_id
          AND public.app_reviewer_has_scope(p_cohort_id, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_cohort(p_cohort_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.cohorts c
        JOIN public.course_versions cv ON cv.course_version_id = c.course_version_id
        WHERE c.cohort_id = p_cohort_id
          AND public.app_reviewer_has_scope(c.cohort_id, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_learner_enrolled_in_version(p_course_version_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        WHERE e.course_version_id = p_course_version_id
          AND e.learner_account_id = public.app_current_account_id()
          AND public.app_has_active_grant('learner')
    );
$$;

CREATE OR REPLACE FUNCTION public.app_learner_enrolled_in_cohort(p_cohort_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        WHERE e.cohort_id = p_cohort_id
          AND e.learner_account_id = public.app_current_account_id()
          AND public.app_has_active_grant('learner')
    );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_assigned_to_version(p_course_version_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.cohorts c
        WHERE c.course_version_id = p_course_version_id
          AND public.app_has_active_grant('instructor', c.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_learner_enrolled_in_course(p_course_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        JOIN public.enrollments e ON e.course_version_id = cv.course_version_id
        WHERE cv.course_id = p_course_id
          AND e.learner_account_id = public.app_current_account_id()
          AND public.app_has_active_grant('learner')
    );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_assigned_to_course(p_course_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        JOIN public.cohorts c ON c.course_version_id = cv.course_version_id
        WHERE cv.course_id = p_course_id
          AND public.app_has_active_grant('instructor', c.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_course(p_course_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT public.app_reviewer_has_scope(NULL, p_course_id)
        OR EXISTS (
            SELECT 1
            FROM public.course_versions cv
            JOIN public.cohorts c ON c.course_version_id = cv.course_version_id
            WHERE cv.course_id = p_course_id
              AND public.app_reviewer_has_scope(c.cohort_id, p_course_id)
        );
$$;

CREATE OR REPLACE FUNCTION public.app_course_owner_owns_prereq(
    p_course_version_id UUID,
    p_concept_id UUID,
    p_prerequisite_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.course_versions cv
        JOIN public.concepts c1 ON c1.course_version_id = cv.course_version_id
        JOIN public.concepts c2 ON c2.course_version_id = cv.course_version_id
        WHERE cv.course_version_id = p_course_version_id
          AND c1.concept_id = p_concept_id
          AND c2.concept_id = p_prerequisite_id
          AND public.app_has_active_grant('course_owner', NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_role_can_access_lesson(p_role TEXT, p_lesson_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.lessons l
        WHERE l.lesson_id = p_lesson_id
          AND (
              (p_role = 'learner' AND public.app_learner_enrolled_in_version(l.course_version_id))
              OR (p_role = 'instructor' AND public.app_instructor_assigned_to_version(l.course_version_id))
              OR (p_role = 'academic_reviewer' AND public.app_reviewer_can_access_version(l.course_version_id))
              OR (p_role IN ('lms_service', 'course_owner') AND public.app_role_has_version_course_grant(p_role, l.course_version_id))
          )
    );
$$;

CREATE OR REPLACE FUNCTION public.app_course_owner_owns_lesson_concept(
    p_lesson_id UUID,
    p_concept_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.lessons l
        JOIN public.concepts c ON c.course_version_id = l.course_version_id
        JOIN public.course_versions cv ON cv.course_version_id = l.course_version_id
        WHERE l.lesson_id = p_lesson_id
          AND c.concept_id = p_concept_id
          AND public.app_has_active_grant('course_owner', NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_role_can_access_item(p_role TEXT, p_item_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.items i
        WHERE i.item_id = p_item_id
          AND (
              (p_role = 'learner' AND public.app_learner_enrolled_in_version(i.course_version_id))
              OR (p_role = 'instructor' AND public.app_instructor_assigned_to_version(i.course_version_id))
              OR (p_role = 'academic_reviewer' AND public.app_reviewer_can_access_version(i.course_version_id))
              OR (p_role IN ('lms_service', 'course_owner') AND public.app_role_has_version_course_grant(p_role, i.course_version_id))
          )
    );
$$;

CREATE OR REPLACE FUNCTION public.app_course_owner_owns_item_concept(
    p_item_id UUID,
    p_concept_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.items i
        JOIN public.concepts c ON c.course_version_id = i.course_version_id
        JOIN public.course_versions cv ON cv.course_version_id = i.course_version_id
        WHERE i.item_id = p_item_id
          AND c.concept_id = p_concept_id
          AND public.app_has_active_grant('course_owner', NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_enrollment(p_enrollment_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        JOIN public.course_versions cv ON cv.course_version_id = e.course_version_id
        WHERE e.enrollment_id = p_enrollment_id
          AND public.app_reviewer_has_scope(e.cohort_id, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_lms_can_access_enrollment(p_enrollment_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        JOIN public.course_versions cv ON cv.course_version_id = e.course_version_id
        WHERE e.enrollment_id = p_enrollment_id
          AND public.app_has_active_grant('lms_service', NULL, cv.course_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_lms_owns_attempt_response(
    p_attempt_pk UUID,
    p_enrollment_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT public.app_lms_can_access_enrollment(p_enrollment_id)
        AND EXISTS (
            SELECT 1
            FROM public.assessment_attempts aa
            WHERE aa.attempt_pk = p_attempt_pk
              AND aa.enrollment_id = p_enrollment_id
        );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_can_access_enrollment(p_enrollment_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        WHERE e.enrollment_id = p_enrollment_id
          AND public.app_has_active_grant('instructor', e.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_learner_owns_enrollment(p_enrollment_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.enrollments e
        WHERE e.enrollment_id = p_enrollment_id
          AND e.learner_account_id = public.app_current_account_id()
          AND public.app_has_active_grant('learner')
    );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_can_access_alert(p_alert_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.alerts al
        WHERE al.alert_id = p_alert_id
          AND public.app_has_active_grant('instructor', al.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_reviewer_can_access_alert(p_alert_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.alerts al
        WHERE al.alert_id = p_alert_id
          AND public.app_reviewer_can_access_cohort(al.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_can_access_intervention(p_intervention_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.interventions iv
        JOIN public.alerts al ON al.alert_id = iv.alert_id
        WHERE iv.intervention_id = p_intervention_id
          AND public.app_has_active_grant('instructor', al.cohort_id)
    );
$$;

CREATE OR REPLACE FUNCTION public.app_instructor_owns_cohort_text(p_cohort_id_text TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.grants g
        WHERE g.account_id = public.app_current_account_id()
          AND g.role = 'instructor'
          AND g.revoked_at IS NULL
          AND g.valid_from <= NOW()
          AND (g.valid_until IS NULL OR g.valid_until > NOW())
          AND g.cohort_id::text = p_cohort_id_text
    );
$$;

CREATE OR REPLACE FUNCTION public.app_lms_can_access_cohort_text(p_cohort_id_text TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.cohorts c
        JOIN public.course_versions cv ON cv.course_version_id = c.course_version_id
        WHERE c.cohort_id::text = p_cohort_id_text
          AND public.app_has_active_grant('lms_service', NULL, cv.course_id)
    );
$$;

-- ============================================================================
-- 3. Enable and Force Row-Level Security on ALL 35 Schema Tables
-- ============================================================================

ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE account_pii ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_pii FORCE ROW LEVEL SECURITY;

ALTER TABLE grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants FORCE ROW LEVEL SECURITY;

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;

ALTER TABLE courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE courses FORCE ROW LEVEL SECURITY;

ALTER TABLE course_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE course_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE cohorts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cohorts FORCE ROW LEVEL SECURITY;

ALTER TABLE enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollments FORCE ROW LEVEL SECURITY;

ALTER TABLE concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE concepts FORCE ROW LEVEL SECURITY;

ALTER TABLE concept_prerequisites ENABLE ROW LEVEL SECURITY;
ALTER TABLE concept_prerequisites FORCE ROW LEVEL SECURITY;

ALTER TABLE lessons ENABLE ROW LEVEL SECURITY;
ALTER TABLE lessons FORCE ROW LEVEL SECURITY;

ALTER TABLE lesson_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE lesson_concepts FORCE ROW LEVEL SECURITY;

ALTER TABLE items ENABLE ROW LEVEL SECURITY;
ALTER TABLE items FORCE ROW LEVEL SECURITY;

ALTER TABLE item_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_concepts FORCE ROW LEVEL SECURITY;

ALTER TABLE learning_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning_events FORCE ROW LEVEL SECURITY;

ALTER TABLE lms_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE lms_nonces FORCE ROW LEVEL SECURITY;

ALTER TABLE assessment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_attempts FORCE ROW LEVEL SECURITY;

ALTER TABLE item_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_responses FORCE ROW LEVEL SECURITY;

ALTER TABLE activity_owner ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_owner FORCE ROW LEVEL SECURITY;

ALTER TABLE activity_intervals ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_intervals FORCE ROW LEVEL SECURITY;

ALTER TABLE course_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE course_requirements FORCE ROW LEVEL SECURITY;

ALTER TABLE lesson_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE lesson_progress FORCE ROW LEVEL SECURITY;

ALTER TABLE course_completion ENABLE ROW LEVEL SECURITY;
ALTER TABLE course_completion FORCE ROW LEVEL SECURITY;

ALTER TABLE learner_concept_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE learner_concept_state FORCE ROW LEVEL SECURITY;

ALTER TABLE learner_engagement_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE learner_engagement_state FORCE ROW LEVEL SECURITY;

ALTER TABLE cohort_item_statistics ENABLE ROW LEVEL SECURITY;
ALTER TABLE cohort_item_statistics FORCE ROW LEVEL SECURITY;

ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts FORCE ROW LEVEL SECURITY;

ALTER TABLE alert_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_evidence FORCE ROW LEVEL SECURITY;

ALTER TABLE alert_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_notifications FORCE ROW LEVEL SECURITY;

ALTER TABLE interventions ENABLE ROW LEVEL SECURITY;
ALTER TABLE interventions FORCE ROW LEVEL SECURITY;

ALTER TABLE alert_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_follow_ups FORCE ROW LEVEL SECURITY;

ALTER TABLE processing_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE processing_jobs FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

ALTER TABLE deletion_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE deletion_tombstones FORCE ROW LEVEL SECURITY;

ALTER TABLE assignment_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE assignment_evaluations FORCE ROW LEVEL SECURITY;

-- ============================================================================
-- 4. Migrator/Seed Role Policies (strictly bound to DB role learntrace_migrator)
--    Because learntrace_migrator has NOBYPASSRLS and FORCE ROW LEVEL SECURITY
--    is active, seed scripts running as learntrace_migrator need explicit role
--    policies. learntrace_app is NOT a member of learntrace_migrator.
-- ============================================================================

DO $$
DECLARE
    v_table TEXT;
    v_tables TEXT[] := ARRAY[
        'accounts', 'account_pii', 'grants', 'sessions',
        'courses', 'course_versions', 'cohorts', 'enrollments',
        'concepts', 'concept_prerequisites', 'lessons', 'lesson_concepts',
        'items', 'item_concepts', 'learning_events', 'lms_nonces',
        'assessment_attempts', 'item_responses', 'activity_owner', 'activity_intervals',
        'course_requirements', 'lesson_progress', 'course_completion',
        'learner_concept_state', 'learner_engagement_state', 'cohort_item_statistics',
        'alerts', 'alert_evidence', 'alert_notifications', 'interventions', 'alert_follow_ups',
        'processing_jobs', 'audit_logs', 'deletion_tombstones', 'assignment_evaluations'
    ];
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learntrace_migrator') THEN
        FOREACH v_table IN ARRAY v_tables LOOP
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO learntrace_migrator USING (true) WITH CHECK (true)',
                v_table || '_migrator_all',
                v_table
            );
        END LOOP;
    END IF;
END
$$;

-- ============================================================================
-- 5. Zero-Recursion Acyclic Runtime RLS Policies (6 Actors + 2 Internal Roles)
-- ============================================================================

-- accounts
CREATE POLICY accounts_auth_bootstrap_select ON accounts
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY accounts_worker_select ON accounts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY accounts_self_select ON accounts
    FOR SELECT
    USING (
        public.app_current_role() IN (
            'learner', 'instructor', 'course_owner',
            'academic_reviewer', 'lms_service', 'operator'
        )
        AND account_id = public.app_current_account_id()
    );

-- account_pii
CREATE POLICY account_pii_learner_self_select ON account_pii
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND account_id = public.app_current_account_id()
        AND public.app_has_active_grant('learner')
    );

-- grants (zero self-reference; referenced by app_has_active_grant)
CREATE POLICY grants_auth_bootstrap_select ON grants
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY grants_worker_select ON grants
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY grants_self_select ON grants
    FOR SELECT
    USING (
        public.app_current_role() IN (
            'learner', 'instructor', 'course_owner',
            'academic_reviewer', 'lms_service', 'operator'
        )
        AND account_id = public.app_current_account_id()
    );

-- sessions
CREATE POLICY sessions_auth_bootstrap_select ON sessions
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY sessions_auth_bootstrap_insert ON sessions
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY sessions_auth_bootstrap_update ON sessions
    FOR UPDATE
    USING (public.app_current_role() = 'auth_bootstrap')
    WITH CHECK (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY sessions_learner_self_select ON sessions
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND account_id = public.app_current_account_id()
        AND public.app_has_active_grant('learner')
    );

-- course_versions
CREATE POLICY course_versions_auth_bootstrap_select ON course_versions
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY course_versions_worker_select ON course_versions
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY course_versions_learner_select ON course_versions
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND status = 'published'
        AND public.app_has_active_grant('learner')
    );

CREATE POLICY course_versions_instructor_select ON course_versions
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor')
    );

CREATE POLICY course_versions_reviewer_select ON course_versions
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_has_active_grant('academic_reviewer')
    );

CREATE POLICY course_versions_lms_service_select ON course_versions
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_has_active_grant('lms_service', NULL, course_versions.course_id)
    );

CREATE POLICY course_versions_course_owner_select ON course_versions
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, course_versions.course_id)
    );

CREATE POLICY course_versions_course_owner_insert ON course_versions
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, course_versions.course_id)
    );

CREATE POLICY course_versions_course_owner_update ON course_versions
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, course_versions.course_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, course_versions.course_id)
    );

-- enrollments
CREATE POLICY enrollments_worker_select ON enrollments
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY enrollments_worker_update ON enrollments
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY enrollments_learner_select ON enrollments
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND learner_account_id = public.app_current_account_id()
        AND public.app_has_active_grant('learner')
    );

CREATE POLICY enrollments_instructor_select ON enrollments
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', enrollments.cohort_id)
    );

CREATE POLICY enrollments_reviewer_select ON enrollments
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort_version(enrollments.cohort_id, enrollments.course_version_id)
    );

CREATE POLICY enrollments_lms_service_select ON enrollments
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', enrollments.course_version_id)
    );

CREATE POLICY enrollments_lms_service_insert ON enrollments
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', enrollments.course_version_id)
    );

CREATE POLICY enrollments_lms_service_update ON enrollments
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', enrollments.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', enrollments.course_version_id)
    );

-- cohorts
CREATE POLICY cohorts_auth_bootstrap_select ON cohorts
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY cohorts_worker_select ON cohorts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY cohorts_learner_select ON cohorts
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_cohort(cohorts.cohort_id)
    );

CREATE POLICY cohorts_instructor_select ON cohorts
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', cohorts.cohort_id)
    );

CREATE POLICY cohorts_reviewer_select ON cohorts
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort_version(cohorts.cohort_id, cohorts.course_version_id)
    );

CREATE POLICY cohorts_lms_service_select ON cohorts
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', cohorts.course_version_id)
    );

CREATE POLICY cohorts_course_owner_select ON cohorts
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', cohorts.course_version_id)
    );

CREATE POLICY cohorts_course_owner_insert ON cohorts
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', cohorts.course_version_id)
    );

CREATE POLICY cohorts_course_owner_update ON cohorts
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', cohorts.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', cohorts.course_version_id)
    );

-- concepts
CREATE POLICY concepts_worker_select ON concepts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY concepts_learner_select ON concepts
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_version(concepts.course_version_id)
    );

CREATE POLICY concepts_instructor_select ON concepts
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_version(concepts.course_version_id)
    );

CREATE POLICY concepts_reviewer_select ON concepts
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_version(concepts.course_version_id)
    );

CREATE POLICY concepts_lms_service_select ON concepts
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', concepts.course_version_id)
    );

CREATE POLICY concepts_course_owner_select ON concepts
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concepts.course_version_id)
    );

CREATE POLICY concepts_course_owner_insert ON concepts
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concepts.course_version_id)
    );

CREATE POLICY concepts_course_owner_update ON concepts
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concepts.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concepts.course_version_id)
    );

-- concept_prerequisites
CREATE POLICY concept_prerequisites_worker_select ON concept_prerequisites
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY concept_prerequisites_learner_select ON concept_prerequisites
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_version(concept_prerequisites.course_version_id)
    );

CREATE POLICY concept_prerequisites_instructor_select ON concept_prerequisites
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_version(concept_prerequisites.course_version_id)
    );

CREATE POLICY concept_prerequisites_reviewer_select ON concept_prerequisites
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_version(concept_prerequisites.course_version_id)
    );

CREATE POLICY concept_prerequisites_lms_service_select ON concept_prerequisites
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', concept_prerequisites.course_version_id)
    );

CREATE POLICY concept_prerequisites_course_owner_select ON concept_prerequisites
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concept_prerequisites.course_version_id)
    );

CREATE POLICY concept_prerequisites_course_owner_insert ON concept_prerequisites
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_prereq(
            concept_prerequisites.course_version_id,
            concept_prerequisites.concept_id,
            concept_prerequisites.prerequisite_id
        )
    );

CREATE POLICY concept_prerequisites_course_owner_update ON concept_prerequisites
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', concept_prerequisites.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_prereq(
            concept_prerequisites.course_version_id,
            concept_prerequisites.concept_id,
            concept_prerequisites.prerequisite_id
        )
    );

-- lessons
CREATE POLICY lessons_worker_select ON lessons
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY lessons_learner_select ON lessons
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_version(lessons.course_version_id)
    );

CREATE POLICY lessons_instructor_select ON lessons
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_version(lessons.course_version_id)
    );

CREATE POLICY lessons_reviewer_select ON lessons
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_version(lessons.course_version_id)
    );

CREATE POLICY lessons_lms_service_select ON lessons
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', lessons.course_version_id)
    );

CREATE POLICY lessons_course_owner_select ON lessons
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', lessons.course_version_id)
    );

CREATE POLICY lessons_course_owner_insert ON lessons
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', lessons.course_version_id)
    );

CREATE POLICY lessons_course_owner_update ON lessons
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', lessons.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', lessons.course_version_id)
    );

-- lesson_concepts
CREATE POLICY lesson_concepts_worker_select ON lesson_concepts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY lesson_concepts_role_select ON lesson_concepts
    FOR SELECT
    USING (
        public.app_current_role() IN ('learner', 'instructor', 'academic_reviewer', 'lms_service', 'course_owner')
        AND public.app_role_can_access_lesson(public.app_current_role(), lesson_concepts.lesson_id)
    );

CREATE POLICY lesson_concepts_course_owner_insert ON lesson_concepts
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_lesson_concept(lesson_concepts.lesson_id, lesson_concepts.concept_id)
    );

CREATE POLICY lesson_concepts_course_owner_update ON lesson_concepts
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_can_access_lesson('course_owner', lesson_concepts.lesson_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_lesson_concept(lesson_concepts.lesson_id, lesson_concepts.concept_id)
    );

-- items
CREATE POLICY items_worker_select ON items
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY items_learner_select ON items
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_version(items.course_version_id)
    );

CREATE POLICY items_instructor_select ON items
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_version(items.course_version_id)
    );

CREATE POLICY items_reviewer_select ON items
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_version(items.course_version_id)
    );

CREATE POLICY items_lms_service_select ON items
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', items.course_version_id)
    );

CREATE POLICY items_course_owner_select ON items
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', items.course_version_id)
    );

CREATE POLICY items_course_owner_insert ON items
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', items.course_version_id)
    );

CREATE POLICY items_course_owner_update ON items
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', items.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', items.course_version_id)
    );

-- item_concepts
CREATE POLICY item_concepts_worker_select ON item_concepts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY item_concepts_role_select ON item_concepts
    FOR SELECT
    USING (
        public.app_current_role() IN ('learner', 'instructor', 'academic_reviewer', 'lms_service', 'course_owner')
        AND public.app_role_can_access_item(public.app_current_role(), item_concepts.item_id)
    );

CREATE POLICY item_concepts_course_owner_insert ON item_concepts
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_item_concept(item_concepts.item_id, item_concepts.concept_id)
    );

CREATE POLICY item_concepts_course_owner_update ON item_concepts
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_can_access_item('course_owner', item_concepts.item_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_course_owner_owns_item_concept(item_concepts.item_id, item_concepts.concept_id)
    );

-- course_requirements
CREATE POLICY course_requirements_worker_select ON course_requirements
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY course_requirements_learner_select ON course_requirements
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_version(course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_instructor_select ON course_requirements
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_version(course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_reviewer_select ON course_requirements
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_version(course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_lms_service_select ON course_requirements
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_role_has_version_course_grant('lms_service', course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_course_owner_select ON course_requirements
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_course_owner_insert ON course_requirements
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', course_requirements.course_version_id)
    );

CREATE POLICY course_requirements_course_owner_update ON course_requirements
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', course_requirements.course_version_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_role_has_version_course_grant('course_owner', course_requirements.course_version_id)
    );

-- courses
CREATE POLICY courses_auth_bootstrap_select ON courses
    FOR SELECT
    USING (public.app_current_role() = 'auth_bootstrap');

CREATE POLICY courses_worker_select ON courses
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY courses_learner_select ON courses
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_enrolled_in_course(courses.course_id)
    );

CREATE POLICY courses_instructor_select ON courses
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_assigned_to_course(courses.course_id)
    );

CREATE POLICY courses_reviewer_select ON courses
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_course(courses.course_id)
    );

CREATE POLICY courses_lms_service_select ON courses
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_has_active_grant('lms_service', NULL, courses.course_id)
    );

CREATE POLICY courses_course_owner_select ON courses
    FOR SELECT
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, courses.course_id)
    );

CREATE POLICY courses_course_owner_insert ON courses
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, courses.course_id)
    );

CREATE POLICY courses_course_owner_update ON courses
    FOR UPDATE
    USING (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, courses.course_id)
    )
    WITH CHECK (
        public.app_current_role() = 'course_owner'
        AND public.app_has_active_grant('course_owner', NULL, courses.course_id)
    );

-- learning_events (DELETE/TRUNCATE revoked from learntrace_app)
CREATE POLICY learning_events_worker_select ON learning_events
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY learning_events_worker_update ON learning_events
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY learning_events_instructor_select ON learning_events
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(learning_events.enrollment_id)
    );

CREATE POLICY learning_events_reviewer_select ON learning_events
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_enrollment(learning_events.enrollment_id)
    );

CREATE POLICY learning_events_lms_service_select ON learning_events
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_lms_can_access_enrollment(learning_events.enrollment_id)
    );

CREATE POLICY learning_events_lms_service_insert ON learning_events
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_lms_can_access_enrollment(learning_events.enrollment_id)
    );

CREATE POLICY learning_events_lms_service_update ON learning_events
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_lms_can_access_enrollment(learning_events.enrollment_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_lms_can_access_enrollment(learning_events.enrollment_id)
    );

-- lms_nonces
CREATE POLICY lms_nonces_worker_all ON lms_nonces
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY lms_nonces_service_select ON lms_nonces
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_has_active_grant('lms_service')
    );

CREATE POLICY lms_nonces_service_insert ON lms_nonces
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_has_active_grant('lms_service')
    );

CREATE POLICY lms_nonces_service_update ON lms_nonces
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_has_active_grant('lms_service')
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_current_service_id() <> ''
        AND source_id = public.app_current_service_id()
        AND public.app_has_active_grant('lms_service')
    );

-- assessment_attempts
CREATE POLICY assessment_attempts_worker_select ON assessment_attempts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY assessment_attempts_worker_insert ON assessment_attempts
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY assessment_attempts_worker_update ON assessment_attempts
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY assessment_attempts_learner_select ON assessment_attempts
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(assessment_attempts.enrollment_id)
    );

CREATE POLICY assessment_attempts_instructor_select ON assessment_attempts
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(assessment_attempts.enrollment_id)
    );

CREATE POLICY assessment_attempts_reviewer_select ON assessment_attempts
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_enrollment(assessment_attempts.enrollment_id)
    );

CREATE POLICY assessment_attempts_lms_service_select ON assessment_attempts
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(assessment_attempts.enrollment_id)
    );

CREATE POLICY assessment_attempts_lms_service_insert ON assessment_attempts
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(assessment_attempts.enrollment_id)
    );

CREATE POLICY assessment_attempts_lms_service_update ON assessment_attempts
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(assessment_attempts.enrollment_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(assessment_attempts.enrollment_id)
    );

-- item_responses
CREATE POLICY item_responses_worker_select ON item_responses
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY item_responses_worker_insert ON item_responses
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY item_responses_worker_update ON item_responses
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY item_responses_learner_select ON item_responses
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(item_responses.enrollment_id)
    );

CREATE POLICY item_responses_instructor_select ON item_responses
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(item_responses.enrollment_id)
    );

CREATE POLICY item_responses_reviewer_select ON item_responses
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_enrollment(item_responses.enrollment_id)
    );

CREATE POLICY item_responses_lms_service_select ON item_responses
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(item_responses.enrollment_id)
    );

CREATE POLICY item_responses_lms_service_insert ON item_responses
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_owns_attempt_response(item_responses.attempt_pk, item_responses.enrollment_id)
    );

CREATE POLICY item_responses_lms_service_update ON item_responses
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(item_responses.enrollment_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_owns_attempt_response(item_responses.attempt_pk, item_responses.enrollment_id)
    );

-- activity_owner
CREATE POLICY activity_owner_worker_all ON activity_owner
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY activity_owner_learner_all ON activity_owner
    FOR ALL
    USING (
        public.app_current_role() = 'learner'
        AND learner_account_id = public.app_current_account_id()
        AND public.app_has_active_grant('learner')
    )
    WITH CHECK (
        public.app_current_role() = 'learner'
        AND learner_account_id = public.app_current_account_id()
        AND public.app_learner_owns_enrollment(activity_owner.enrollment_id)
    );

-- activity_intervals
CREATE POLICY activity_intervals_worker_all ON activity_intervals
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY activity_intervals_learner_all ON activity_intervals
    FOR ALL
    USING (
        public.app_current_role() = 'learner'
        AND learner_account_id = public.app_current_account_id()
        AND public.app_has_active_grant('learner')
    )
    WITH CHECK (
        public.app_current_role() = 'learner'
        AND learner_account_id = public.app_current_account_id()
        AND public.app_learner_owns_enrollment(activity_intervals.enrollment_id)
    );

-- lesson_progress
CREATE POLICY lesson_progress_worker_select ON lesson_progress
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY lesson_progress_worker_insert ON lesson_progress
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY lesson_progress_worker_update ON lesson_progress
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY lesson_progress_learner_select ON lesson_progress
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(lesson_progress.enrollment_id)
    );

CREATE POLICY lesson_progress_instructor_select ON lesson_progress
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(lesson_progress.enrollment_id)
    );

CREATE POLICY lesson_progress_lms_service_select ON lesson_progress
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(lesson_progress.enrollment_id)
    );

CREATE POLICY lesson_progress_lms_service_insert ON lesson_progress
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(lesson_progress.enrollment_id)
    );

CREATE POLICY lesson_progress_lms_service_update ON lesson_progress
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(lesson_progress.enrollment_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(lesson_progress.enrollment_id)
    );

-- course_completion
CREATE POLICY course_completion_worker_select ON course_completion
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY course_completion_worker_insert ON course_completion
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY course_completion_worker_update ON course_completion
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY course_completion_learner_select ON course_completion
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(course_completion.enrollment_id)
    );

CREATE POLICY course_completion_instructor_select ON course_completion
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(course_completion.enrollment_id)
    );

CREATE POLICY course_completion_reviewer_select ON course_completion
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_enrollment(course_completion.enrollment_id)
    );

CREATE POLICY course_completion_lms_service_select ON course_completion
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(course_completion.enrollment_id)
    );

CREATE POLICY course_completion_lms_service_insert ON course_completion
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(course_completion.enrollment_id)
    );

CREATE POLICY course_completion_lms_service_update ON course_completion
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(course_completion.enrollment_id)
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND public.app_lms_can_access_enrollment(course_completion.enrollment_id)
    );

-- learner_concept_state
CREATE POLICY learner_concept_state_worker_all ON learner_concept_state
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY learner_concept_state_learner_select ON learner_concept_state
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(learner_concept_state.enrollment_id)
    );

CREATE POLICY learner_concept_state_instructor_select ON learner_concept_state
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(learner_concept_state.enrollment_id)
    );

-- learner_engagement_state
CREATE POLICY learner_engagement_state_worker_all ON learner_engagement_state
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY learner_engagement_state_learner_select ON learner_engagement_state
    FOR SELECT
    USING (
        public.app_current_role() = 'learner'
        AND public.app_learner_owns_enrollment(learner_engagement_state.enrollment_id)
    );

CREATE POLICY learner_engagement_state_instructor_select ON learner_engagement_state
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(learner_engagement_state.enrollment_id)
    );

-- cohort_item_statistics
CREATE POLICY cohort_item_statistics_worker_all ON cohort_item_statistics
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY cohort_item_statistics_instructor_select ON cohort_item_statistics
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', cohort_item_statistics.cohort_id)
    );

CREATE POLICY cohort_item_statistics_reviewer_select ON cohort_item_statistics
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort(cohort_item_statistics.cohort_id)
    );

CREATE POLICY cohort_item_statistics_reviewer_update ON cohort_item_statistics
    FOR UPDATE
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort(cohort_item_statistics.cohort_id)
    )
    WITH CHECK (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort(cohort_item_statistics.cohort_id)
    );

-- alerts
CREATE POLICY alerts_worker_select ON alerts
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY alerts_worker_insert ON alerts
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alerts_worker_update ON alerts
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alerts_instructor_select ON alerts
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', alerts.cohort_id)
    );

CREATE POLICY alerts_instructor_update ON alerts
    FOR UPDATE
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', alerts.cohort_id)
    )
    WITH CHECK (
        public.app_current_role() = 'instructor'
        AND public.app_has_active_grant('instructor', alerts.cohort_id)
    );

CREATE POLICY alerts_reviewer_select ON alerts
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_cohort(alerts.cohort_id)
    );

-- alert_evidence
CREATE POLICY alert_evidence_worker_all ON alert_evidence
    FOR ALL
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alert_evidence_instructor_select ON alert_evidence
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_alert(alert_evidence.alert_id)
    );

CREATE POLICY alert_evidence_reviewer_select ON alert_evidence
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_alert(alert_evidence.alert_id)
    );

-- alert_notifications
CREATE POLICY alert_notifications_worker_select ON alert_notifications
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY alert_notifications_worker_insert ON alert_notifications
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alert_notifications_worker_update ON alert_notifications
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alert_notifications_instructor_select ON alert_notifications
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_alert(alert_notifications.alert_id)
    );

-- interventions
CREATE POLICY interventions_worker_select ON interventions
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY interventions_instructor_select ON interventions
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_alert(interventions.alert_id)
    );

CREATE POLICY interventions_instructor_insert ON interventions
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'instructor'
        AND instructor_id = public.app_current_account_id()
        AND public.app_instructor_can_access_alert(interventions.alert_id)
    );

-- alert_follow_ups
CREATE POLICY alert_follow_ups_worker_select ON alert_follow_ups
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY alert_follow_ups_worker_insert ON alert_follow_ups
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY alert_follow_ups_instructor_select ON alert_follow_ups
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_intervention(alert_follow_ups.intervention_id)
    );

CREATE POLICY alert_follow_ups_instructor_insert ON alert_follow_ups
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'instructor'
        AND instructor_id = public.app_current_account_id()
        AND public.app_instructor_can_access_intervention(alert_follow_ups.intervention_id)
    );

-- processing_jobs
CREATE POLICY processing_jobs_worker_select ON processing_jobs
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY processing_jobs_worker_insert ON processing_jobs
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY processing_jobs_worker_update ON processing_jobs
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY processing_jobs_operator_select ON processing_jobs
    FOR SELECT
    USING (
        public.app_current_role() = 'operator'
        AND public.app_has_active_grant('operator')
    );

CREATE POLICY processing_jobs_instructor_select ON processing_jobs
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_instructor_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'generate_digest_preview'
                AND actor_account_id = public.app_current_account_id()
                AND public.app_instructor_owns_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    );

CREATE POLICY processing_jobs_instructor_insert ON processing_jobs
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'instructor'
        AND job_type IN ('generate_digest_preview', 'replay_enrollment')
        AND actor_account_id = public.app_current_account_id()
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_instructor_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'generate_digest_preview'
                AND public.app_instructor_owns_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    );

CREATE POLICY processing_jobs_lms_service_select ON processing_jobs
    FOR SELECT
    USING (
        public.app_current_role() = 'lms_service'
        AND (actor_account_id IS NULL OR actor_account_id = public.app_current_account_id())
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_lms_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'recompute_cohort_item'
                AND public.app_lms_can_access_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    );

CREATE POLICY processing_jobs_lms_service_insert ON processing_jobs
    FOR INSERT
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND (actor_account_id IS NULL OR actor_account_id = public.app_current_account_id())
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_lms_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'recompute_cohort_item'
                AND public.app_lms_can_access_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    );

CREATE POLICY processing_jobs_lms_service_update ON processing_jobs
    FOR UPDATE
    USING (
        public.app_current_role() = 'lms_service'
        AND (actor_account_id IS NULL OR actor_account_id = public.app_current_account_id())
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_lms_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'recompute_cohort_item'
                AND public.app_lms_can_access_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    )
    WITH CHECK (
        public.app_current_role() = 'lms_service'
        AND (actor_account_id IS NULL OR actor_account_id = public.app_current_account_id())
        AND (
            (
                enrollment_id IS NOT NULL
                AND public.app_lms_can_access_enrollment(processing_jobs.enrollment_id)
            )
            OR (
                enrollment_id IS NULL
                AND job_type = 'recompute_cohort_item'
                AND public.app_lms_can_access_cohort_text(processing_jobs.payload ->> 'cohort_id')
            )
        )
    );

-- audit_logs (UPDATE/DELETE/TRUNCATE revoked from learntrace_app)
CREATE POLICY audit_logs_all_active_roles_insert ON audit_logs
    FOR INSERT
    WITH CHECK (
        public.app_current_role() IN (
            'learner', 'instructor', 'course_owner', 'academic_reviewer',
            'lms_service', 'operator', 'worker', 'auth_bootstrap'
        )
    );

CREATE POLICY audit_logs_operator_select ON audit_logs
    FOR SELECT
    USING (
        public.app_current_role() = 'operator'
        AND public.app_has_active_grant('operator')
    );

CREATE POLICY audit_logs_reviewer_select ON audit_logs
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_has_active_grant('academic_reviewer')
    );

-- deletion_tombstones (UPDATE/DELETE/TRUNCATE revoked from learntrace_app)
CREATE POLICY deletion_tombstones_operator_select ON deletion_tombstones
    FOR SELECT
    USING (
        public.app_current_role() = 'operator'
        AND public.app_has_active_grant('operator')
    );

CREATE POLICY deletion_tombstones_worker_select ON deletion_tombstones
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY deletion_tombstones_worker_insert ON deletion_tombstones
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

-- assignment_evaluations
CREATE POLICY assignment_evaluations_worker_select ON assignment_evaluations
    FOR SELECT
    USING (public.app_current_role() = 'worker');

CREATE POLICY assignment_evaluations_worker_insert ON assignment_evaluations
    FOR INSERT
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY assignment_evaluations_worker_update ON assignment_evaluations
    FOR UPDATE
    USING (public.app_current_role() = 'worker')
    WITH CHECK (public.app_current_role() = 'worker');

CREATE POLICY assignment_evaluations_instructor_select ON assignment_evaluations
    FOR SELECT
    USING (
        public.app_current_role() = 'instructor'
        AND public.app_instructor_can_access_enrollment(assignment_evaluations.enrollment_id)
    );

CREATE POLICY assignment_evaluations_reviewer_select ON assignment_evaluations
    FOR SELECT
    USING (
        public.app_current_role() = 'academic_reviewer'
        AND public.app_reviewer_can_access_enrollment(assignment_evaluations.enrollment_id)
    );
