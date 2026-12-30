import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

function getDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required for seed integration tests');
  }
  return url;
}

async function setLocalRole(
  client: Client,
  role: string,
  accountId = '',
  serviceId = '',
): Promise<void> {
  await client.query(
    `SELECT set_config('app.role', $1, true),
            set_config('app.account_id', $2, true),
            set_config('app.service_id', $3, true)`,
    [role, accountId, serviceId],
  );
}

describe('Milestone 1 Feature 3: 100-learner synthetic demo seed verification', () => {
  const client = new Client({ connectionString: getDatabaseUrl() });

  beforeAll(async () => {
    await client.connect();
    const roleRes = await client.query<{ current_user: string }>('SELECT current_user');
    expect(roleRes.rows[0]?.current_user).toBe('learntrace_app');
  });

  afterAll(async () => {
    await client.end();
  });

  it('seeds 100 learners (L001-L100), staff/service accounts, and AES-256-GCM encrypted TOTP secrets', async () => {
    await client.query('BEGIN');
    try {
      await setLocalRole(client, 'worker');

      const learnersRes = await client.query<{
        alias: string;
        demo_password_hash: string | null;
        demo_totp_secret: string | null;
      }>(
        `SELECT alias, demo_password_hash, demo_totp_secret
         FROM accounts
         WHERE alias ~ '^L[0-9]{3}$'
         ORDER BY alias ASC`,
      );
      expect(learnersRes.rows).toHaveLength(100);
      expect(learnersRes.rows[0]?.alias).toBe('L001');
      expect(learnersRes.rows[99]?.alias).toBe('L100');

      const staffRes = await client.query<{
        alias: string;
        demo_password_hash: string | null;
        demo_totp_secret: string | null;
      }>(
        `SELECT alias, demo_password_hash, demo_totp_secret
         FROM accounts
         WHERE alias IN ('INST01', 'INST02', 'L027')
         ORDER BY alias ASC`,
      );
      expect(staffRes.rows).toHaveLength(3);
      for (const row of staffRes.rows) {
        expect(row.demo_password_hash).toMatch(/^\$argon2id\$/);
        expect(row.demo_totp_secret).toMatch(/^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
      }
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  });

  it('seeds 2 courses, 2 isolated cohorts, acyclic concept DAG, and L027/L028 dual enrollments', async () => {
    await client.query('BEGIN');
    try {
      await setLocalRole(client, 'worker');

      const coursesRes = await client.query<{ course_code: string; timezone: string }>(
        `SELECT course_code, timezone FROM courses ORDER BY course_code ASC`,
      );
      expect(coursesRes.rows).toEqual([
        { course_code: 'AI101', timezone: 'UTC' },
        { course_code: 'ML201', timezone: 'America/New_York' },
      ]);

      const cohortsRes = await client.query<{ cohort_code: string }>(
        `SELECT cohort_code FROM cohorts ORDER BY cohort_code ASC`,
      );
      expect(cohortsRes.rows).toEqual([
        { cohort_code: 'AI101-2026-F1' },
        { cohort_code: 'ML201-2026-F1' },
      ]);

      const aiEnrollCountRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM enrollments e
         JOIN cohorts c ON c.cohort_id = e.cohort_id
         WHERE c.cohort_code = 'AI101-2026-F1'`,
      );
      expect(Number(aiEnrollCountRes.rows[0]?.cnt)).toBe(100);

      const dualRes = await client.query<{
        alias: string;
        source_enrollment_id: string;
        cohort_code: string;
      }>(
        `SELECT a.alias, e.source_enrollment_id, c.cohort_code
         FROM enrollments e
         JOIN accounts a ON a.account_id = e.learner_account_id
         JOIN cohorts c ON c.cohort_id = e.cohort_id
         WHERE a.alias IN ('L027', 'L028')
         ORDER BY a.alias ASC, c.cohort_code ASC`,
      );
      expect(dualRes.rows).toEqual([
        { alias: 'L027', source_enrollment_id: 'ENR027', cohort_code: 'AI101-2026-F1' },
        { alias: 'L027', source_enrollment_id: 'ENR027_ML201', cohort_code: 'ML201-2026-F1' },
        { alias: 'L028', source_enrollment_id: 'ENR028', cohort_code: 'AI101-2026-F1' },
        { alias: 'L028', source_enrollment_id: 'ENR028_ML201', cohort_code: 'ML201-2026-F1' },
      ]);

      // Verify AI101 concept DAG edges exist and are acyclic
      const dagRes = await client.query<{ concept_key: string; prereq_key: string }>(
        `SELECT c1.concept_key AS concept_key, c2.concept_key AS prereq_key
         FROM concept_prerequisites cp
         JOIN concepts c1 ON c1.concept_id = cp.concept_id
         JOIN concepts c2 ON c2.concept_id = cp.prerequisite_id
         ORDER BY c1.concept_key ASC, c2.concept_key ASC`,
      );
      expect(dagRes.rows).toEqual([
        { concept_key: 'advanced_rag', prereq_key: 'rag_fundamentals' },
        { concept_key: 'rag_fundamentals', prereq_key: 'retrieval_strategies' },
        { concept_key: 'retrieval_strategies', prereq_key: 'similarity_metrics' },
        { concept_key: 'retrieval_strategies', prereq_key: 'vector_db' },
        { concept_key: 'vector_db', prereq_key: 'embeddings' },
      ]);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  });

  it('seeds L027 worked example (14.5% retrieval, 85% embeddings, 4 eligible + 2 excluded, synthetic excerpt) and Q012 7/20 normal baseline', async () => {
    await client.query('BEGIN');
    try {
      await setLocalRole(client, 'worker');

      const l027States = await client.query<{
        concept_key: string;
        mastery_p: number;
        state_label: string;
        independent_count: number;
        distinct_missed_cnt: number;
        assisted_count: number;
      }>(
        `SELECT c.concept_key, lcs.mastery_p, lcs.state_label,
                lcs.independent_count, lcs.distinct_missed_cnt, lcs.assisted_count
         FROM learner_concept_state lcs
         JOIN enrollments e ON e.enrollment_id = lcs.enrollment_id
         JOIN concepts c ON c.concept_id = lcs.concept_id
         WHERE e.source_enrollment_id = 'ENR027'
           AND c.concept_key IN ('embeddings', 'retrieval_strategies')
         ORDER BY c.concept_key ASC`,
      );
      expect(l027States.rows).toHaveLength(2);
      expect(l027States.rows[0]).toMatchObject({
        concept_key: 'embeddings',
        mastery_p: 0.85,
        state_label: 'mastered',
        independent_count: 3,
      });
      expect(l027States.rows[1]?.concept_key).toBe('retrieval_strategies');
      expect(l027States.rows[1]?.state_label).toBe('struggling');
      expect(l027States.rows[1]?.independent_count).toBe(4);
      expect(l027States.rows[1]?.distinct_missed_cnt).toBe(3);
      expect(l027States.rows[1]?.assisted_count).toBe(1);
      expect(l027States.rows[1]?.mastery_p).toBeCloseTo(0.145386327, 6);

      const l027Responses = await client.query<{ is_independent: boolean }>(
        `SELECT ir.is_independent
         FROM item_responses ir
         JOIN enrollments e ON e.enrollment_id = ir.enrollment_id
         JOIN items i ON i.item_id = ir.item_id
         WHERE e.source_enrollment_id = 'ENR027'
           AND i.item_family_id LIKE 'FAM_RET_%'`,
      );
      const eligibleCount = l027Responses.rows.filter((r) => r.is_independent).length;
      const excludedCount = l027Responses.rows.filter((r) => !r.is_independent).length;
      expect(eligibleCount).toBe(4);
      expect(excludedCount).toBe(2);

      const evalRes = await client.query<{
        extracted_json: { evidence?: string; synthetic?: boolean };
        review_status: string;
      }>(
        `SELECT ae.extracted_json, ae.review_status
         FROM assignment_evaluations ae
         JOIN enrollments e ON e.enrollment_id = ae.enrollment_id
         WHERE e.source_enrollment_id = 'ENR027'`,
      );
      expect(evalRes.rows[0]).toMatchObject({
        review_status: 'approved',
        extracted_json: {
          evidence: 'Increase chunk overlap',
          synthetic: true,
        },
      });

      const q012Stat = await client.query<{
        independent_learners: number;
        failure_count: number;
        failure_rate: number;
        baseline_status: string;
      }>(
        `SELECT independent_learners, failure_count, failure_rate, baseline_status
         FROM cohort_item_statistics
         WHERE item_family_id = 'FAM_Q012'`,
      );
      expect(q012Stat.rows[0]).toEqual({
        independent_learners: 20,
        failure_count: 7,
        failure_rate: 0.35,
        baseline_status: 'normal',
      });

      const vdbAlerts = await client.query<{ source_enrollment_id: string }>(
        `SELECT e.source_enrollment_id
         FROM alerts al
         JOIN enrollments e ON e.enrollment_id = al.enrollment_id
         JOIN concepts c ON c.concept_id = al.concept_id
         WHERE c.concept_key = 'vector_db'
           AND al.detection_type = 'conceptual_gap'
           AND e.source_enrollment_id IN ('ENR001', 'ENR002', 'ENR003')
         ORDER BY e.source_enrollment_id ASC`,
      );
      expect(vdbAlerts.rows.map((r) => r.source_enrollment_id)).toEqual([
        'ENR001',
        'ENR002',
        'ENR003',
      ]);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  });
});
