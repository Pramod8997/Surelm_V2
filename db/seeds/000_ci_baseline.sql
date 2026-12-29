-- Deterministic, idempotent CI baseline fixtures (applied as learntrace_migrator before tests run as learntrace_app)

-- ============================================================================
-- 1. Accounts (6 actors + inactive/revoked/expired edge-case accounts)
-- ============================================================================
INSERT INTO accounts (account_id, issuer, subject, alias, account_type, status)
VALUES
    ('10000000-0000-4000-8000-000000000001', 'ci-baseline', 'sub_inst01', 'INST01', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000002', 'ci-baseline', 'sub_inst02', 'INST02', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000003', 'ci-baseline', 'sub_l027', 'L027', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000004', 'ci-baseline', 'sub_l028', 'L028', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000005', 'ci-baseline', 'sub_co_owner', 'CO_OWNER', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000006', 'ci-baseline', 'sub_rev01', 'REV01', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000007', 'ci-baseline', 'sub_lms01', 'LMS-01', 'service', 'active'),
    ('10000000-0000-4000-8000-000000000008', 'ci-baseline', 'sub_ops01', 'OPS01', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000009', 'ci-baseline', 'sub_lms02', 'LMS-02', 'service', 'active'),
    ('10000000-0000-4000-8000-000000000010', 'ci-baseline', 'sub_inst_revoked', 'INST_REVOKED', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000011', 'ci-baseline', 'sub_inst_expired', 'INST_EXPIRED', 'human', 'active'),
    ('10000000-0000-4000-8000-000000000012', 'ci-baseline', 'sub_inst_future', 'INST_FUTURE', 'human', 'active')
ON CONFLICT (account_id) DO NOTHING;

-- ============================================================================
-- 2. Isolated Account PII & Sessions
-- ============================================================================
INSERT INTO account_pii (account_id, display_name, email)
VALUES
    ('10000000-0000-4000-8000-000000000003', 'Synthetic Learner 027', 'l027@ci.invalid'),
    ('10000000-0000-4000-8000-000000000004', 'Synthetic Learner 028', 'l028@ci.invalid')
ON CONFLICT (account_id) DO NOTHING;

INSERT INTO sessions (
    session_id, account_id, token_hash, csrf_token_hash,
    idle_expires_at, absolute_expires_at
)
VALUES
    (
        '20000000-0000-4000-8000-000000000001',
        '10000000-0000-4000-8000-000000000003',
        decode('1111111111111111111111111111111111111111111111111111111111111111', 'hex'),
        decode('2222222222222222222222222222222222222222222222222222222222222222', 'hex'),
        NOW() + interval '30 minutes',
        NOW() + interval '8 hours'
    ),
    (
        '20000000-0000-4000-8000-000000000002',
        '10000000-0000-4000-8000-000000000004',
        decode('3333333333333333333333333333333333333333333333333333333333333333', 'hex'),
        decode('4444444444444444444444444444444444444444444444444444444444444444', 'hex'),
        NOW() + interval '30 minutes',
        NOW() + interval '8 hours'
    )
ON CONFLICT (session_id) DO NOTHING;

-- ============================================================================
-- 3. Courses, Versions, Cohorts & Scoped Grants
-- ============================================================================
INSERT INTO courses (course_id, course_code, title, timezone)
VALUES
    ('30000000-0000-4000-8000-000000000001', 'AI101', 'AI Engineering Foundations', 'UTC'),
    ('30000000-0000-4000-8000-000000000002', 'ML201', 'Applied Machine Learning', 'America/New_York')
ON CONFLICT (course_id) DO NOTHING;

INSERT INTO course_versions (course_version_id, course_id, version_number, requirement_version, status, published_at)
VALUES
    ('31000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 1, 1, 'published', '2026-08-15T00:00:00Z'),
    ('31000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000002', 1, 1, 'published', '2026-08-15T00:00:00Z')
ON CONFLICT (course_version_id) DO NOTHING;

INSERT INTO cohorts (cohort_id, cohort_code, course_version_id, start_at, end_at)
VALUES
    ('32000000-0000-4000-8000-000000000001', 'AI101-2026-F1', '31000000-0000-4000-8000-000000000001', '2026-09-01T00:00:00Z', '2026-12-31T23:59:59Z'),
    ('32000000-0000-4000-8000-000000000002', 'ML201-2026-F1', '31000000-0000-4000-8000-000000000002', '2026-09-01T00:00:00Z', '2026-12-31T23:59:59Z')
ON CONFLICT (cohort_id) DO NOTHING;

INSERT INTO grants (grant_id, account_id, role, cohort_id, course_id, permitted_actions, valid_from, valid_until, revoked_at)
VALUES
    ('40000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'instructor', '32000000-0000-4000-8000-000000000001', NULL, ARRAY['alerts:read', 'alerts:decide', 'interventions:write', 'heatmap:read'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', 'instructor', '32000000-0000-4000-8000-000000000002', NULL, ARRAY['alerts:read', 'alerts:decide', 'interventions:write', 'heatmap:read'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003', 'learner', NULL, NULL, ARRAY['progress:read', 'activity:write'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000004', 'learner', NULL, NULL, ARRAY['progress:read', 'activity:write'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000005', 'course_owner', NULL, '30000000-0000-4000-8000-000000000001', ARRAY['curriculum:read', 'curriculum:write'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000006', 'academic_reviewer', '32000000-0000-4000-8000-000000000001', NULL, ARRAY['reviews:read', 'cohort_stats:write'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000007', 'lms_service', NULL, '30000000-0000-4000-8000-000000000001', ARRAY['events:ingest', 'receipts:read'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000008', 'operator', NULL, NULL, ARRAY['ops:read'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000009', 'lms_service', NULL, '30000000-0000-4000-8000-000000000002', ARRAY['events:ingest', 'receipts:read'], '2026-08-01T00:00:00Z', NULL, NULL),
    ('40000000-0000-4000-8000-000000000010', '10000000-0000-4000-8000-000000000010', 'instructor', '32000000-0000-4000-8000-000000000001', NULL, ARRAY['alerts:read'], '2026-08-01T00:00:00Z', NULL, '2026-08-10T00:00:00Z'),
    ('40000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000011', 'instructor', '32000000-0000-4000-8000-000000000001', NULL, ARRAY['alerts:read'], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', NULL),
    ('40000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000012', 'instructor', '32000000-0000-4000-8000-000000000001', NULL, ARRAY['alerts:read'], '2099-01-01T00:00:00Z', NULL, NULL)
ON CONFLICT (grant_id) DO NOTHING;

-- ============================================================================
-- 4. Enrollments, Concept DAG, Lessons, Items & Requirements
-- ============================================================================
INSERT INTO enrollments (
    enrollment_id, source_enrollment_id, learner_account_id,
    cohort_id, course_version_id, requirement_version, status
)
VALUES
    ('50000000-0000-4000-8000-000000000001', 'ENR027', '10000000-0000-4000-8000-000000000003', '32000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000001', 1, 'active'),
    ('50000000-0000-4000-8000-000000000002', 'ENR028_ML201', '10000000-0000-4000-8000-000000000004', '32000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000002', 1, 'active')
ON CONFLICT (enrollment_id) DO NOTHING;

INSERT INTO concepts (concept_id, course_version_id, concept_key, concept_version, display_name)
VALUES
    ('60000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000001', 'retrieval_strategies', 1, 'Retrieval strategies'),
    ('60000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000001', 'embeddings', 1, 'Embeddings'),
    ('60000000-0000-4000-8000-000000000003', '31000000-0000-4000-8000-000000000002', 'gradient_descent', 1, 'Gradient descent'),
    ('60000000-0000-4000-8000-000000000004', '31000000-0000-4000-8000-000000000001', 'vector_db', 1, 'Vector DB')
ON CONFLICT (concept_id) DO NOTHING;

INSERT INTO concept_prerequisites (course_version_id, concept_id, prerequisite_id)
VALUES
    ('31000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000004', '60000000-0000-4000-8000-000000000002'),
    ('31000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000004')
ON CONFLICT (concept_id, prerequisite_id) DO NOTHING;

INSERT INTO lessons (lesson_id, course_version_id, lesson_key, lesson_version, title)
VALUES
    ('61000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000001', 'rag_basics', 1, 'RAG Foundations'),
    ('61000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000002', 'optim_basics', 1, 'Optimization Foundations')
ON CONFLICT (lesson_id) DO NOTHING;

INSERT INTO lesson_concepts (lesson_id, concept_id)
VALUES
    ('61000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001'),
    ('61000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000003')
ON CONFLICT (lesson_id, concept_id) DO NOTHING;

INSERT INTO items (item_id, course_version_id, item_code, item_version, item_family_id, difficulty)
VALUES
    ('62000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000001', 'Q045', 1, 'FAM_Q045', 'basic'),
    ('62000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000002', 'Q101', 1, 'FAM_Q101', 'basic')
ON CONFLICT (item_id) DO NOTHING;

INSERT INTO item_concepts (item_id, concept_id, weight)
VALUES
    ('62000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', 1.0),
    ('62000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000003', 1.0)
ON CONFLICT (item_id, concept_id) DO NOTHING;

INSERT INTO course_requirements (requirement_id, course_version_id, requirement_version, checklist_spec)
VALUES
    ('63000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000001', 1, '{"lesson_checkpoints":["rag_basics"],"required_quizzes":["Q045"]}'::jsonb),
    ('63000000-0000-4000-8000-000000000002', '31000000-0000-4000-8000-000000000002', 1, '{"lesson_checkpoints":["optim_basics"],"required_quizzes":["Q101"]}'::jsonb)
ON CONFLICT (requirement_id) DO NOTHING;

-- ============================================================================
-- 5. Baseline Events, Nonces, Attempts, Responses & Progress
-- ============================================================================
INSERT INTO learning_events (
    event_pk, source_id, event_id, enrollment_id, event_type,
    schema_version, occurred_at, provenance, payload_sha256, payload
)
VALUES
    (
        '70000000-0000-4000-8000-000000000001',
        'LMS-01',
        'evt_ci_ai101_q045',
        '50000000-0000-4000-8000-000000000001',
        'question_answered',
        1,
        '2026-12-19T10:30:00Z',
        'lms_verified',
        decode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'hex'),
        '{"question_id":"Q045","is_correct":false}'::jsonb
    ),
    (
        '70000000-0000-4000-8000-000000000002',
        'LMS-02',
        'evt_ci_ml201_q101',
        '50000000-0000-4000-8000-000000000002',
        'question_answered',
        1,
        '2026-12-19T10:35:00Z',
        'lms_verified',
        decode('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'hex'),
        '{"question_id":"Q101","is_correct":true}'::jsonb
    )
ON CONFLICT (event_pk) DO NOTHING;

INSERT INTO lms_nonces (source_id, nonce, expires_at)
VALUES
    ('LMS-01', 'ci_baseline_nonce_1', NOW() + interval '1 hour'),
    ('LMS-02', 'ci_baseline_nonce_2', NOW() + interval '1 hour')
ON CONFLICT (source_id, nonce) DO NOTHING;

INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status)
VALUES
    ('71000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', 'v1', 'A001', 'finalized'),
    ('71000000-0000-4000-8000-000000000002', '50000000-0000-4000-8000-000000000002', 'v1', 'A001', 'finalized')
ON CONFLICT (attempt_pk) DO NOTHING;

INSERT INTO item_responses (
    response_pk, attempt_pk, enrollment_id, item_id, response_revision,
    is_correct, response_time_sec, hints_used, answer_revealed, feedback_given,
    session_id, is_independent, source_event_pk, occurred_at
)
VALUES
    (
        '72000000-0000-4000-8000-000000000001',
        '71000000-0000-4000-8000-000000000001',
        '50000000-0000-4000-8000-000000000001',
        '62000000-0000-4000-8000-000000000001',
        1,
        FALSE,
        85,
        0,
        FALSE,
        TRUE,
        'S101',
        TRUE,
        '70000000-0000-4000-8000-000000000001',
        '2026-12-19T10:30:00Z'
    ),
    (
        '72000000-0000-4000-8000-000000000002',
        '71000000-0000-4000-8000-000000000002',
        '50000000-0000-4000-8000-000000000002',
        '62000000-0000-4000-8000-000000000002',
        1,
        TRUE,
        45,
        0,
        FALSE,
        TRUE,
        'S201',
        TRUE,
        '70000000-0000-4000-8000-000000000002',
        '2026-12-19T10:35:00Z'
    )
ON CONFLICT (response_pk) DO NOTHING;

INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at, checkpoint_verified)
VALUES
    ('50000000-0000-4000-8000-000000000001', '61000000-0000-4000-8000-000000000001', '2026-12-18T10:00:00Z', TRUE),
    ('50000000-0000-4000-8000-000000000002', '61000000-0000-4000-8000-000000000002', '2026-12-18T11:00:00Z', FALSE)
ON CONFLICT (enrollment_id, lesson_id) DO NOTHING;

INSERT INTO course_completion (award_id, enrollment_id, requirement_version, status)
VALUES
    ('73000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', 1, 'in_progress'),
    ('73000000-0000-4000-8000-000000000002', '50000000-0000-4000-8000-000000000002', 1, 'pending_grade')
ON CONFLICT (award_id) DO NOTHING;

INSERT INTO learner_concept_state (
    enrollment_id, concept_id, mastery_p, state_label,
    exposure_count, independent_count, distinct_missed_cnt
)
VALUES
    ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', 0.28, 'struggling', 3, 3, 3),
    ('50000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000003', 0.72, 'proficient', 3, 3, 0)
ON CONFLICT (enrollment_id, concept_id) DO NOTHING;

INSERT INTO learner_engagement_state (enrollment_id, total_valid_seconds)
VALUES
    ('50000000-0000-4000-8000-000000000001', 600),
    ('50000000-0000-4000-8000-000000000002', 420)
ON CONFLICT (enrollment_id) DO NOTHING;

INSERT INTO cohort_item_statistics (
    cohort_id, item_family_id, independent_learners,
    failure_count, failure_rate, baseline_status
)
VALUES
    ('32000000-0000-4000-8000-000000000001', 'FAM_Q045', 20, 8, 0.40, 'suspect_content'),
    ('32000000-0000-4000-8000-000000000002', 'FAM_Q101', 20, 2, 0.10, 'normal')
ON CONFLICT (cohort_id, item_family_id) DO NOTHING;

-- ============================================================================
-- 6. Baseline Alerts, Evidence, Notifications, Interventions, Jobs & Audit
-- ============================================================================
INSERT INTO alerts (
    alert_id, cohort_id, enrollment_id, concept_id,
    detection_type, status, severity, summary_text, uncertainty_note
)
VALUES
    (
        '80000000-0000-4000-8000-000000000001',
        '32000000-0000-4000-8000-000000000001',
        '50000000-0000-4000-8000-000000000001',
        '60000000-0000-4000-8000-000000000001',
        'conceptual_gap',
        'open',
        'high',
        'L027 struggling on Retrieval strategies in AI101',
        '3 independent misses across 2 sessions'
    ),
    (
        '80000000-0000-4000-8000-000000000002',
        '32000000-0000-4000-8000-000000000002',
        '50000000-0000-4000-8000-000000000002',
        '60000000-0000-4000-8000-000000000003',
        'conceptual_gap',
        'open',
        'medium',
        'L028 review item on Gradient descent in ML201',
        '3 independent observations across 2 sessions'
    )
ON CONFLICT (alert_id) DO NOTHING;

INSERT INTO alert_evidence (alert_id, evidence_type, reference_id, observation_text, interpretation_text)
VALUES
    ('80000000-0000-4000-8000-000000000001', 'cohort_stat', 'FAM_Q045', '8/20 failed', 'Possible shared content issue'),
    ('80000000-0000-4000-8000-000000000002', 'cohort_stat', 'FAM_Q101', '2/20 failed', 'Normal item baseline')
ON CONFLICT (alert_id, evidence_type, reference_id) DO NOTHING;

INSERT INTO alert_notifications (notification_id, alert_id, delivery_key, status)
VALUES
    ('81000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'ci:digest:ai101:1', 'queued'),
    ('81000000-0000-4000-8000-000000000002', '80000000-0000-4000-8000-000000000002', 'ci:digest:ml201:1', 'queued')
ON CONFLICT (notification_id) DO NOTHING;

INSERT INTO interventions (intervention_id, alert_id, instructor_id, action_type, rationale)
VALUES
    ('82000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'acknowledge', 'Baseline acknowledged review')
ON CONFLICT (intervention_id) DO NOTHING;

INSERT INTO processing_jobs (job_id, processing_key, job_type, enrollment_id, actor_account_id, status)
VALUES
    ('90000000-0000-4000-8000-000000000001', 'ci:job:enr027', 'replay_enrollment', '50000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'pending'),
    ('90000000-0000-4000-8000-000000000002', 'ci:job:enr028', 'replay_enrollment', '50000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', 'pending')
ON CONFLICT (job_id) DO NOTHING;

INSERT INTO audit_logs (request_id, actor_alias, action, resource_ref, decision, reason_code)
SELECT
    '91000000-0000-4000-8000-000000000001'::uuid,
    'CI_SEED',
    'seed.baseline',
    'cohort:AI101-2026-F1',
    'allow',
    'SEED_INIT'
WHERE NOT EXISTS (
    SELECT 1
    FROM audit_logs
    WHERE request_id = '91000000-0000-4000-8000-000000000001'::uuid
);

INSERT INTO deletion_tombstones (tombstone_id, entity_type, entity_id, authorized_by)
VALUES
    ('92000000-0000-4000-8000-000000000001', 'account', '99999999-9999-4999-8999-999999999999', 'CI_PRIVACY_SEED')
ON CONFLICT (tombstone_id) DO NOTHING;

INSERT INTO assignment_evaluations (
    eval_id, enrollment_id, submission_id, submission_revision,
    rubric_version, model_version, prompt_version, extracted_json
)
VALUES
    (
        '93000000-0000-4000-8000-000000000001',
        '50000000-0000-4000-8000-000000000001',
        'sub_ci_01',
        1,
        'rubric_v1',
        'synthetic_demo',
        'prompt_v1',
        '{"concept":"retrieval_strategies","evidence":"increase chunk overlap"}'::jsonb
    )
ON CONFLICT (eval_id) DO NOTHING;
