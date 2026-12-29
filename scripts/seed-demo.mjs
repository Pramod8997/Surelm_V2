import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import argon2 from 'argon2';
import * as otplib from 'otplib';
import pg from 'pg';
import { redactDatabaseUrl } from './bootstrap-db.mjs';

const { Client } = pg;

const SEED_DEMO_LOCK_KEY = 4201902028;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

const BKT = {
  p0: 0.5,
  G: 0.25,
  S: 0.1,
  T: 0.1,
  R: 0.99,
  difficultyWeights: {
    basic: 1.0,
    intermediate: 0.75,
    advanced: 0.5,
  },
};

const IDS = {
  inst01: '10000000-0000-4000-8000-000000000001',
  inst02: '10000000-0000-4000-8000-000000000002',
  l027: '10000000-0000-4000-8000-000000000003',
  l028: '10000000-0000-4000-8000-000000000004',
  coOwner: '10000000-0000-4000-8000-000000000005',
  rev01: '10000000-0000-4000-8000-000000000006',
  lms01: '10000000-0000-4000-8000-000000000007',
  ops01: '10000000-0000-4000-8000-000000000008',
  lms02: '10000000-0000-4000-8000-000000000009',
  instRevoked: '10000000-0000-4000-8000-000000000010',
  instExpired: '10000000-0000-4000-8000-000000000011',
  instFuture: '10000000-0000-4000-8000-000000000012',

  ai101Course: '30000000-0000-4000-8000-000000000001',
  ml201Course: '30000000-0000-4000-8000-000000000002',
  ai101Version: '31000000-0000-4000-8000-000000000001',
  ml201Version: '31000000-0000-4000-8000-000000000002',
  ai101Cohort: '32000000-0000-4000-8000-000000000001',
  ml201Cohort: '32000000-0000-4000-8000-000000000002',

  enr027Ai101: '50000000-0000-4000-8000-000000000001',
  enr028Ml201: '50000000-0000-4000-8000-000000000002',
  enr027Ml201: '50000000-0000-4000-8000-000000000003',

  cRetrieval: '60000000-0000-4000-8000-000000000001',
  cEmbeddings: '60000000-0000-4000-8000-000000000002',
  cGradientDescent: '60000000-0000-4000-8000-000000000003',
  cVectorDb: '60000000-0000-4000-8000-000000000004',
  cRagFundamentals: '60000000-0000-4000-8000-000000000005',
  cAdvancedRag: '60000000-0000-4000-8000-000000000006',
  cSimilarityMetrics: '60000000-0000-4000-8000-000000000007',

  lRagBasics: '61000000-0000-4000-8000-000000000001',
  lOptimBasics: '61000000-0000-4000-8000-000000000002',
  lEmbeddings: '61000000-0000-4000-8000-000000000003',
  lVectorDb: '61000000-0000-4000-8000-000000000004',

  itemQ045: '62000000-0000-4000-8000-000000000001',
  itemQ101: '62000000-0000-4000-8000-000000000002',
  itemQ012: '62000000-0000-4000-8000-000000000003',
  itemRet1: '62000000-0000-4000-8000-000000000004',
  itemRet2: '62000000-0000-4000-8000-000000000005',
  itemRet3: '62000000-0000-4000-8000-000000000006',
  itemRet4: '62000000-0000-4000-8000-000000000007',
  itemVdb1: '62000000-0000-4000-8000-000000000008',
  itemVdb2: '62000000-0000-4000-8000-000000000009',

  alertL027: '80000000-0000-4000-8000-000000000001',
  alertL028Ml201: '80000000-0000-4000-8000-000000000002',
  alertL001Vdb: '80000000-0000-4000-8000-000000000003',
  alertL002Vdb: '80000000-0000-4000-8000-000000000004',
  alertL003Vdb: '80000000-0000-4000-8000-000000000005',
};

function parseArgs(argv) {
  let reset = false;
  let printSetup = false;

  for (const arg of argv) {
    if (arg === '--reset') {
      reset = true;
    } else if (arg === '--print-setup') {
      printSetup = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { reset, printSetup };
}

function deterministicUuid(prefix8, index) {
  return `${prefix8}-0000-4000-8001-${String(index).padStart(12, '0')}`;
}

function learnerAccountId(index) {
  if (index === 27) {
    return IDS.l027;
  }
  if (index === 28) {
    return IDS.l028;
  }
  return deterministicUuid('10000000', index);
}

function learnerAi101EnrollmentId(index) {
  if (index === 27) {
    return IDS.enr027Ai101;
  }
  return deterministicUuid('50000001', index);
}

function learnerAlias(index) {
  return `L${String(index).padStart(3, '0')}`;
}

function computeBktStep(prevP, elapsedDays, isCorrect, difficulty, feedbackGiven) {
  const prior = prevP * Math.pow(BKT.R, elapsedDays);
  const odds = prior / (1 - prior);
  const wd = BKT.difficultyWeights[difficulty];
  const newOdds = isCorrect
    ? odds * ((1 - BKT.S) / BKT.G)
    : odds * Math.pow(BKT.S / (1 - BKT.G), wd);
  const obsP = newOdds / (1 + newOdds);
  return feedbackGiven ? obsP + (1 - obsP) * BKT.T : obsP;
}

function computeL027RetrievalMastery() {
  const p1 = computeBktStep(BKT.p0, 0, true, 'basic', true);
  const p2 = computeBktStep(p1, 0, false, 'basic', true);
  const p3 = computeBktStep(p2, 1, false, 'advanced', true);
  const p4 = computeBktStep(p3, 0, false, 'basic', true);
  return p4;
}

function encryptTotpSecret(secret, keyHex) {
  const key = Buffer.from(keyHex, 'hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

function sha256Bytes(input) {
  return createHash('sha256').update(input).digest();
}

async function truncateAllTables(client) {
  await client.query(`
    TRUNCATE TABLE
      alert_follow_ups,
      interventions,
      alert_notifications,
      alert_evidence,
      alerts,
      cohort_item_statistics,
      learner_engagement_state,
      learner_concept_state,
      course_completion,
      lesson_progress,
      course_requirements,
      activity_intervals,
      activity_owner,
      item_responses,
      assessment_attempts,
      lms_nonces,
      learning_events,
      item_concepts,
      items,
      lesson_concepts,
      lessons,
      concept_prerequisites,
      concepts,
      enrollments,
      cohorts,
      course_versions,
      courses,
      sessions,
      grants,
      account_pii,
      accounts,
      processing_jobs,
      audit_logs,
      deletion_tombstones,
      assignment_evaluations
    RESTART IDENTITY
  `);
}

export async function seedDemoDatabase({
  connectionString,
  totpEncryptionKey,
  appEnv = 'local_demo',
  reset = false,
  printSetup = false,
}) {
  if (appEnv !== 'local_demo' && appEnv !== 'test') {
    throw new Error(
      `Refusing to run demo seed under APP_ENV="${appEnv}". Only "local_demo" or "test" is allowed.`,
    );
  }
  if (!connectionString) {
    throw new Error('DEMO_SEED_DATABASE_URL or MIGRATOR_DATABASE_URL must be set.');
  }
  if (!totpEncryptionKey || !HEX_64_RE.test(totpEncryptionKey)) {
    throw new Error(
      'DEMO_TOTP_ENCRYPTION_KEY must be a 64-character hex string (32 bytes) to encrypt demo TOTP secrets.',
    );
  }

  const demoAccounts = [
    { alias: 'INST01', password: 'Demo!Inst01#2026', role: 'instructor' },
    { alias: 'INST02', password: 'Demo!Inst02#2026', role: 'instructor' },
    { alias: 'L027', password: 'Demo!Learner027#2026', role: 'learner' },
    { alias: 'OPS01', password: 'Demo!Ops01#2026', role: 'operator' },
  ];

  const demoSecrets = new Map();
  for (const acct of demoAccounts) {
    const secret = otplib.generateSecret();
    demoSecrets.set(acct.alias, {
      password: acct.password,
      passwordHash: await argon2.hash(acct.password, { type: argon2.argon2id }),
      totpSecret: secret,
      encryptedTotp: encryptTotpSecret(secret, totpEncryptionKey),
      otpauthUri: otplib.generateURI({
        issuer: 'SureLM-LearnTrace',
        label: acct.alias,
        secret,
      }),
    });
  }

  const defaultLearnerPasswordHash = await argon2.hash('Demo!Learner#2026', {
    type: argon2.argon2id,
  });

  const client = new Client({ connectionString });
  await client.connect();
  let locked = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_DEMO_LOCK_KEY]);
    locked = true;
    await client.query('BEGIN');

    if (reset) {
      await truncateAllTables(client);
    }

    // 1. Seed Staff, Service, and Edge-Case Accounts
    const staffAccounts = [
      [IDS.inst01, 'sub_inst01', 'INST01', 'human', demoSecrets.get('INST01')],
      [IDS.inst02, 'sub_inst02', 'INST02', 'human', demoSecrets.get('INST02')],
      [IDS.coOwner, 'sub_co_owner', 'CO_OWNER', 'human', null],
      [IDS.rev01, 'sub_rev01', 'REV01', 'human', null],
      [IDS.lms01, 'sub_lms01', 'LMS-01', 'service', null],
      [IDS.ops01, 'sub_ops01', 'OPS01', 'human', demoSecrets.get('OPS01')],
      [IDS.lms02, 'sub_lms02', 'LMS-02', 'service', null],
      [IDS.instRevoked, 'sub_inst_revoked', 'INST_REVOKED', 'human', null],
      [IDS.instExpired, 'sub_inst_expired', 'INST_EXPIRED', 'human', null],
      [IDS.instFuture, 'sub_inst_future', 'INST_FUTURE', 'human', null],
    ];

    for (const [accountId, subject, alias, accountType, creds] of staffAccounts) {
      await client.query(
        `INSERT INTO accounts (
           account_id, issuer, subject, alias, account_type, status,
           demo_password_hash, demo_totp_secret
         )
         VALUES ($1, 'demo-local', $2, $3, $4, 'active', $5, $6)
         ON CONFLICT (account_id) DO UPDATE
           SET demo_password_hash = COALESCE(accounts.demo_password_hash, EXCLUDED.demo_password_hash),
               demo_totp_secret = COALESCE(accounts.demo_totp_secret, EXCLUDED.demo_totp_secret)`,
        [
          accountId,
          subject,
          alias,
          accountType,
          creds?.passwordHash ?? null,
          creds?.encryptedTotp ?? null,
        ],
      );
    }

    // 2. Seed 100 Learners (L001-L100)
    for (let i = 1; i <= 100; i += 1) {
      const accountId = learnerAccountId(i);
      const alias = learnerAlias(i);
      const creds = demoSecrets.get(alias);
      const pwHash = creds?.passwordHash ?? defaultLearnerPasswordHash;
      const totpEnc =
        creds?.encryptedTotp ?? encryptTotpSecret(otplib.generateSecret(), totpEncryptionKey);

      await client.query(
        `INSERT INTO accounts (
           account_id, issuer, subject, alias, account_type, status,
           demo_password_hash, demo_totp_secret
         )
         VALUES ($1, 'demo-local', $2, $3, 'human', 'active', $4, $5)
         ON CONFLICT (account_id) DO UPDATE
           SET demo_password_hash = COALESCE(accounts.demo_password_hash, EXCLUDED.demo_password_hash),
               demo_totp_secret = COALESCE(accounts.demo_totp_secret, EXCLUDED.demo_totp_secret)`,
        [accountId, `sub_${alias.toLowerCase()}`, alias, pwHash, totpEnc],
      );
    }

    // 3. Synthetic PII & Baseline Sessions
    await client.query(
      `INSERT INTO account_pii (account_id, display_name, email)
       VALUES ($1, 'Synthetic Learner 027', 'l027@demo.invalid'),
              ($2, 'Synthetic Learner 028', 'l028@demo.invalid')
       ON CONFLICT (account_id) DO NOTHING`,
      [IDS.l027, IDS.l028],
    );

    await client.query(
      `INSERT INTO sessions (
         session_id, account_id, token_hash, csrf_token_hash,
         idle_expires_at, absolute_expires_at
       )
       VALUES
         ('20000000-0000-4000-8000-000000000001', $1, $2, $3, NOW() + interval '30 minutes', NOW() + interval '8 hours'),
         ('20000000-0000-4000-8000-000000000002', $4, $5, $6, NOW() + interval '30 minutes', NOW() + interval '8 hours')
       ON CONFLICT (session_id) DO NOTHING`,
      [
        IDS.l027,
        sha256Bytes('demo_session_l027'),
        sha256Bytes('demo_csrf_l027'),
        IDS.l028,
        sha256Bytes('demo_session_l028'),
        sha256Bytes('demo_csrf_l028'),
      ],
    );

    // 4. Courses, Versions & Cohorts
    await client.query(
      `INSERT INTO courses (course_id, course_code, title, timezone)
       VALUES ($1, 'AI101', 'AI Engineering Foundations', 'UTC'),
              ($2, 'ML201', 'Applied Machine Learning', 'America/New_York')
       ON CONFLICT (course_id) DO NOTHING`,
      [IDS.ai101Course, IDS.ml201Course],
    );

    await client.query(
      `INSERT INTO course_versions (course_version_id, course_id, version_number, requirement_version, status, published_at)
       VALUES ($1, $2, 1, 1, 'published', '2026-08-15T00:00:00Z'),
              ($3, $4, 1, 1, 'published', '2026-08-15T00:00:00Z')
       ON CONFLICT (course_version_id) DO NOTHING`,
      [IDS.ai101Version, IDS.ai101Course, IDS.ml201Version, IDS.ml201Course],
    );

    await client.query(
      `INSERT INTO cohorts (cohort_id, cohort_code, course_version_id, start_at, end_at)
       VALUES ($1, 'AI101-2026-F1', $2, '2026-09-01T00:00:00Z', '2026-12-31T23:59:59Z'),
              ($3, 'ML201-2026-F1', $4, '2026-09-01T00:00:00Z', '2026-12-31T23:59:59Z')
       ON CONFLICT (cohort_id) DO NOTHING`,
      [IDS.ai101Cohort, IDS.ai101Version, IDS.ml201Cohort, IDS.ml201Version],
    );

    // 5. Scoped Grants (staff + 100 learners + edge cases)
    await client.query(
      `INSERT INTO grants (grant_id, account_id, role, cohort_id, course_id, permitted_actions, valid_from, valid_until, revoked_at)
       VALUES
         ('40000000-0000-4000-8000-000000000001', $1, 'instructor', $2, NULL, ARRAY['alerts:read','alerts:decide','interventions:write','heatmap:read'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000002', $3, 'instructor', $4, NULL, ARRAY['alerts:read','alerts:decide','interventions:write','heatmap:read'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000005', $5, 'course_owner', NULL, $6, ARRAY['curriculum:read','curriculum:write'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000006', $7, 'academic_reviewer', $2, NULL, ARRAY['reviews:read','cohort_stats:write'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000007', $8, 'lms_service', NULL, $6, ARRAY['events:ingest','receipts:read'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000008', $9, 'operator', NULL, NULL, ARRAY['ops:read'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000009', $10, 'lms_service', NULL, $11, ARRAY['events:ingest','receipts:read'], '2026-08-01T00:00:00Z', NULL, NULL),
         ('40000000-0000-4000-8000-000000000010', $12, 'instructor', $2, NULL, ARRAY['alerts:read'], '2026-08-01T00:00:00Z', NULL, '2026-08-10T00:00:00Z'),
         ('40000000-0000-4000-8000-000000000011', $13, 'instructor', $2, NULL, ARRAY['alerts:read'], '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', NULL),
         ('40000000-0000-4000-8000-000000000012', $14, 'instructor', $2, NULL, ARRAY['alerts:read'], '2099-01-01T00:00:00Z', NULL, NULL)
       ON CONFLICT (grant_id) DO NOTHING`,
      [
        IDS.inst01,
        IDS.ai101Cohort,
        IDS.inst02,
        IDS.ml201Cohort,
        IDS.coOwner,
        IDS.ai101Course,
        IDS.rev01,
        IDS.lms01,
        IDS.ops01,
        IDS.lms02,
        IDS.ml201Course,
        IDS.instRevoked,
        IDS.instExpired,
        IDS.instFuture,
      ],
    );

    for (let i = 1; i <= 100; i += 1) {
      const grantId =
        i === 27
          ? '40000000-0000-4000-8000-000000000003'
          : i === 28
            ? '40000000-0000-4000-8000-000000000004'
            : deterministicUuid('40000001', i);
      await client.query(
        `INSERT INTO grants (grant_id, account_id, role, permitted_actions, valid_from)
         VALUES ($1, $2, 'learner', ARRAY['progress:read','activity:write'], '2026-08-01T00:00:00Z')
         ON CONFLICT (grant_id) DO NOTHING`,
        [grantId, learnerAccountId(i)],
      );
    }

    // 6. Enrollments: ENR001-ENR100 in AI101 + ENR027_ML201 & ENR028_ML201 in ML201
    for (let i = 1; i <= 100; i += 1) {
      const enrId = learnerAi101EnrollmentId(i);
      const srcId = `ENR${String(i).padStart(3, '0')}`;
      await client.query(
        `INSERT INTO enrollments (
           enrollment_id, source_enrollment_id, learner_account_id,
           cohort_id, course_version_id, requirement_version, status
         )
         VALUES ($1, $2, $3, $4, $5, 1, 'active')
         ON CONFLICT (enrollment_id) DO NOTHING`,
        [enrId, srcId, learnerAccountId(i), IDS.ai101Cohort, IDS.ai101Version],
      );
    }

    await client.query(
      `INSERT INTO enrollments (
         enrollment_id, source_enrollment_id, learner_account_id,
         cohort_id, course_version_id, requirement_version, status
       )
       VALUES
         ($1, 'ENR027_ML201', $2, $3, $4, 1, 'active'),
         ($5, 'ENR028_ML201', $6, $3, $4, 1, 'active')
       ON CONFLICT (enrollment_id) DO NOTHING`,
      [IDS.enr027Ml201, IDS.l027, IDS.ml201Cohort, IDS.ml201Version, IDS.enr028Ml201, IDS.l028],
    );

    // 7. Concepts & Acyclic Prerequisite DAG
    await client.query(
      `INSERT INTO concepts (concept_id, course_version_id, concept_key, concept_version, display_name)
       VALUES
         ($1, $8, 'retrieval_strategies', 1, 'Retrieval strategies'),
         ($2, $8, 'embeddings', 1, 'Embeddings'),
         ($3, $9, 'gradient_descent', 1, 'Gradient descent'),
         ($4, $8, 'vector_db', 1, 'Vector DB'),
         ($5, $8, 'rag_fundamentals', 1, 'RAG Fundamentals'),
         ($6, $8, 'advanced_rag', 1, 'Advanced RAG'),
         ($7, $8, 'similarity_metrics', 1, 'Similarity metrics')
       ON CONFLICT (concept_id) DO NOTHING`,
      [
        IDS.cRetrieval,
        IDS.cEmbeddings,
        IDS.cGradientDescent,
        IDS.cVectorDb,
        IDS.cRagFundamentals,
        IDS.cAdvancedRag,
        IDS.cSimilarityMetrics,
        IDS.ai101Version,
        IDS.ml201Version,
      ],
    );

    await client.query(
      `INSERT INTO concept_prerequisites (course_version_id, concept_id, prerequisite_id)
       VALUES
         ($1, $3, $2),
         ($1, $4, $3),
         ($1, $5, $4),
         ($1, $6, $5),
         ($1, $4, $7)
       ON CONFLICT (concept_id, prerequisite_id) DO NOTHING`,
      [
        IDS.ai101Version,
        IDS.cEmbeddings,
        IDS.cVectorDb,
        IDS.cRetrieval,
        IDS.cRagFundamentals,
        IDS.cAdvancedRag,
        IDS.cSimilarityMetrics,
      ],
    );

    // 8. Lessons, Items & Course Requirements
    await client.query(
      `INSERT INTO lessons (lesson_id, course_version_id, lesson_key, lesson_version, title)
       VALUES
         ($1, $5, 'rag_basics', 1, 'RAG Foundations'),
         ($2, $6, 'optim_basics', 1, 'Optimization Foundations'),
         ($3, $5, 'embeddings_intro', 1, 'Embeddings Introduction'),
         ($4, $5, 'vector_db_intro', 1, 'Vector Databases')
       ON CONFLICT (lesson_id) DO NOTHING`,
      [
        IDS.lRagBasics,
        IDS.lOptimBasics,
        IDS.lEmbeddings,
        IDS.lVectorDb,
        IDS.ai101Version,
        IDS.ml201Version,
      ],
    );

    await client.query(
      `INSERT INTO lesson_concepts (lesson_id, concept_id)
       VALUES
         ($1, $5),
         ($2, $6),
         ($3, $7),
         ($4, $8)
       ON CONFLICT (lesson_id, concept_id) DO NOTHING`,
      [
        IDS.lRagBasics,
        IDS.lOptimBasics,
        IDS.lEmbeddings,
        IDS.lVectorDb,
        IDS.cRetrieval,
        IDS.cGradientDescent,
        IDS.cEmbeddings,
        IDS.cVectorDb,
      ],
    );

    await client.query(
      `INSERT INTO items (item_id, course_version_id, item_code, item_version, item_family_id, difficulty, expected_fail_rate)
       VALUES
         ($1, $10, 'Q045', 1, 'FAM_Q045', 'basic', 0.20),
         ($2, $11, 'Q101', 1, 'FAM_Q101', 'basic', 0.20),
         ($3, $10, 'Q012', 1, 'FAM_Q012', 'basic', 0.20),
         ($4, $10, 'RET_Q1', 1, 'FAM_RET_01', 'basic', 0.15),
         ($5, $10, 'RET_Q2', 1, 'FAM_RET_02', 'basic', 0.20),
         ($6, $10, 'RET_Q3', 1, 'FAM_RET_03', 'advanced', 0.30),
         ($7, $10, 'RET_Q4', 1, 'FAM_RET_04', 'basic', 0.20),
         ($8, $10, 'VDB_Q1', 1, 'FAM_VDB_01', 'basic', 0.20),
         ($9, $10, 'VDB_Q2', 1, 'FAM_VDB_02', 'basic', 0.20)
       ON CONFLICT (item_id) DO NOTHING`,
      [
        IDS.itemQ045,
        IDS.itemQ101,
        IDS.itemQ012,
        IDS.itemRet1,
        IDS.itemRet2,
        IDS.itemRet3,
        IDS.itemRet4,
        IDS.itemVdb1,
        IDS.itemVdb2,
        IDS.ai101Version,
        IDS.ml201Version,
      ],
    );

    await client.query(
      `INSERT INTO item_concepts (item_id, concept_id, weight)
       VALUES
         ($1, $10, 1.0),
         ($2, $11, 1.0),
         ($3, $12, 1.0),
         ($4, $10, 1.0),
         ($5, $10, 1.0),
         ($6, $10, 1.0),
         ($7, $10, 1.0),
         ($8, $12, 1.0),
         ($9, $12, 1.0)
       ON CONFLICT (item_id, concept_id) DO NOTHING`,
      [
        IDS.itemQ045,
        IDS.itemQ101,
        IDS.itemQ012,
        IDS.itemRet1,
        IDS.itemRet2,
        IDS.itemRet3,
        IDS.itemRet4,
        IDS.itemVdb1,
        IDS.itemVdb2,
        IDS.cRetrieval,
        IDS.cGradientDescent,
        IDS.cVectorDb,
      ],
    );

    await client.query(
      `INSERT INTO course_requirements (requirement_id, course_version_id, requirement_version, checklist_spec)
       VALUES
         (
           '63000000-0000-4000-8000-000000000001',
           $1,
           1,
           '{"lesson_checkpoints":["embeddings_intro","vector_db_intro","rag_basics"],"required_quizzes":["RET_Q1","RET_Q2","RET_Q3","RET_Q4","Q012"],"required_assignments":["sub_rag_01"]}'::jsonb
         ),
         (
           '63000000-0000-4000-8000-000000000002',
           $2,
           1,
           '{"lesson_checkpoints":["optim_basics"],"required_quizzes":["Q101"],"required_assignments":["sub_optim_01"]}'::jsonb
         )
       ON CONFLICT (requirement_id) DO NOTHING`,
      [IDS.ai101Version, IDS.ml201Version],
    );

    // 9. L027 Worked Example Events, Attempts, 4 Eligible + 2 Excluded Responses
    const l027Events = [
      {
        eventPk: '70000000-0000-4000-8000-000000000001',
        eventId: 'evt_demo_l027_ret_q1',
        occurredAt: '2026-12-17T10:00:00.000Z',
        itemId: IDS.itemRet1,
        attemptPk: '71000000-0000-4000-8000-000000000001',
        attemptId: 'A_L027_S1',
        rev: 1,
        isCorrect: true,
        hintsUsed: 0,
        isIndependent: true,
        sessionId: 'S_L027_1',
        responsePk: '72000000-0000-4000-8000-000000000001',
        payload: { question_id: 'RET_Q1', is_correct: true },
      },
      {
        eventPk: '70000000-0000-4000-8000-000000000003',
        eventId: 'evt_demo_l027_ret_q2',
        occurredAt: '2026-12-17T10:05:00.000Z',
        itemId: IDS.itemRet2,
        attemptPk: '71000000-0000-4000-8000-000000000001',
        attemptId: 'A_L027_S1',
        rev: 1,
        isCorrect: false,
        hintsUsed: 0,
        isIndependent: true,
        sessionId: 'S_L027_1',
        responsePk: '72000000-0000-4000-8000-000000000003',
        payload: { question_id: 'RET_Q2', is_correct: false },
      },
      {
        eventPk: '70000000-0000-4000-8000-000000000004',
        eventId: 'evt_demo_l027_ret_q2_retake',
        occurredAt: '2026-12-17T10:15:00.000Z',
        itemId: IDS.itemRet2,
        attemptPk: '71000000-0000-4000-8000-000000000001',
        attemptId: 'A_L027_S1',
        rev: 2,
        isCorrect: true,
        hintsUsed: 0,
        isIndependent: false,
        sessionId: 'S_L027_1',
        responsePk: '72000000-0000-4000-8000-000000000004',
        payload: { question_id: 'RET_Q2', is_correct: true, retake: true },
      },
      {
        eventPk: '70000000-0000-4000-8000-000000000005',
        eventId: 'evt_demo_l027_ret_q3',
        occurredAt: '2026-12-18T10:00:00.000Z',
        itemId: IDS.itemRet3,
        attemptPk: '71000000-0000-4000-8000-000000000003',
        attemptId: 'A_L027_S2',
        rev: 1,
        isCorrect: false,
        hintsUsed: 0,
        isIndependent: true,
        sessionId: 'S_L027_2',
        responsePk: '72000000-0000-4000-8000-000000000005',
        payload: { question_id: 'RET_Q3', is_correct: false },
      },
      {
        eventPk: '70000000-0000-4000-8000-000000000006',
        eventId: 'evt_demo_l027_ret_q4',
        occurredAt: '2026-12-18T10:05:00.000Z',
        itemId: IDS.itemRet4,
        attemptPk: '71000000-0000-4000-8000-000000000003',
        attemptId: 'A_L027_S2',
        rev: 1,
        isCorrect: false,
        hintsUsed: 0,
        isIndependent: true,
        sessionId: 'S_L027_2',
        responsePk: '72000000-0000-4000-8000-000000000006',
        payload: { question_id: 'RET_Q4', is_correct: false },
      },
      {
        eventPk: '70000000-0000-4000-8000-000000000007',
        eventId: 'evt_demo_l027_ret_q4_assisted',
        occurredAt: '2026-12-18T10:12:00.000Z',
        itemId: IDS.itemRet4,
        attemptPk: '71000000-0000-4000-8000-000000000003',
        attemptId: 'A_L027_S2',
        rev: 2,
        isCorrect: true,
        hintsUsed: 1,
        isIndependent: false,
        sessionId: 'S_L027_2',
        responsePk: '72000000-0000-4000-8000-000000000007',
        payload: { question_id: 'RET_Q4', is_correct: true, hints_used: 1 },
      },
    ];

    for (const ev of l027Events) {
      const payloadJson = JSON.stringify(ev.payload);
      await client.query(
        `INSERT INTO learning_events (
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload, processed_at
         )
         VALUES ($1, 'LMS-01', $2, $3, 'question_answered', 1, $4, 'lms_verified', $5, $6::jsonb, $4)
         ON CONFLICT (event_pk) DO NOTHING`,
        [
          ev.eventPk,
          ev.eventId,
          IDS.enr027Ai101,
          ev.occurredAt,
          sha256Bytes(payloadJson),
          payloadJson,
        ],
      );

      await client.query(
        `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
         VALUES ($1, $2, 'v1', $3, 'finalized', $4)
         ON CONFLICT (attempt_pk) DO NOTHING`,
        [ev.attemptPk, IDS.enr027Ai101, ev.attemptId, ev.occurredAt],
      );

      await client.query(
        `INSERT INTO item_responses (
           response_pk, attempt_pk, enrollment_id, item_id, response_revision,
           is_correct, response_time_sec, hints_used, answer_revealed, feedback_given,
           session_id, is_independent, source_event_pk, occurred_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 65, $7, FALSE, TRUE, $8, $9, $10, $11)
         ON CONFLICT (response_pk) DO NOTHING`,
        [
          ev.responsePk,
          ev.attemptPk,
          IDS.enr027Ai101,
          ev.itemId,
          ev.rev,
          ev.isCorrect,
          ev.hintsUsed,
          ev.sessionId,
          ev.isIndependent,
          ev.eventPk,
          ev.occurredAt,
        ],
      );
    }

    // ML201 baseline event & response for L028
    await client.query(
      `INSERT INTO learning_events (
         event_pk, source_id, event_id, enrollment_id, event_type,
         schema_version, occurred_at, provenance, payload_sha256, payload, processed_at
       )
       VALUES (
         '70000000-0000-4000-8000-000000000002',
         'LMS-02',
         'evt_demo_l028_q101',
         $1,
         'question_answered',
         1,
         '2026-12-18T11:00:00.000Z',
         'lms_verified',
         $2,
         '{"question_id":"Q101","is_correct":true}'::jsonb,
         '2026-12-18T11:00:00.000Z'
       )
       ON CONFLICT (event_pk) DO NOTHING`,
      [IDS.enr028Ml201, sha256Bytes('{"question_id":"Q101","is_correct":true}')],
    );

    await client.query(
      `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
       VALUES ('71000000-0000-4000-8000-000000000002', $1, 'v1', 'A001', 'finalized', '2026-12-18T11:00:00.000Z')
       ON CONFLICT (attempt_pk) DO NOTHING`,
      [IDS.enr028Ml201],
    );

    await client.query(
      `INSERT INTO item_responses (
         response_pk, attempt_pk, enrollment_id, item_id, response_revision,
         is_correct, response_time_sec, hints_used, answer_revealed, feedback_given,
         session_id, is_independent, source_event_pk, occurred_at
       )
       VALUES (
         '72000000-0000-4000-8000-000000000002',
         '71000000-0000-4000-8000-000000000002',
         $1,
         $2,
         1,
         TRUE,
         45,
         0,
         FALSE,
         TRUE,
         'S201',
         TRUE,
         '70000000-0000-4000-8000-000000000002',
         '2026-12-18T11:00:00.000Z'
       )
       ON CONFLICT (response_pk) DO NOTHING`,
      [IDS.enr028Ml201, IDS.itemQ101],
    );

    // 10. Shared Item Q012 (FAM_Q012): 20 independent learners (L001-L007 incorrect = 7/20 = 35%, L008-L020 correct)
    const q012RespIds = new Map();
    for (let i = 1; i <= 20; i += 1) {
      const enrId = learnerAi101EnrollmentId(i);
      const isCorrect = i > 7;
      const evtPk = deterministicUuid('70000002', i);
      const attPk = deterministicUuid('71000002', i);
      const respPk = deterministicUuid('72000002', i);
      q012RespIds.set(i, respPk);

      const payloadJson = JSON.stringify({ question_id: 'Q012', is_correct: isCorrect });
      await client.query(
        `INSERT INTO learning_events (
           event_pk, source_id, event_id, enrollment_id, event_type,
           schema_version, occurred_at, provenance, payload_sha256, payload, processed_at
         )
         VALUES ($1, 'LMS-01', $2, $3, 'question_answered', 1, '2026-12-18T12:00:00.000Z', 'lms_verified', $4, $5::jsonb, '2026-12-18T12:00:00.000Z')
         ON CONFLICT (event_pk) DO NOTHING`,
        [
          evtPk,
          `evt_demo_q012_l${String(i).padStart(3, '0')}`,
          enrId,
          sha256Bytes(payloadJson),
          payloadJson,
        ],
      );

      await client.query(
        `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
         VALUES ($1, $2, 'v1', 'A_VDB_Q012', 'finalized', '2026-12-18T12:00:00.000Z')
         ON CONFLICT (attempt_pk) DO NOTHING`,
        [attPk, enrId],
      );

      await client.query(
        `INSERT INTO item_responses (
           response_pk, attempt_pk, enrollment_id, item_id, response_revision,
           is_correct, response_time_sec, hints_used, answer_revealed, feedback_given,
           session_id, is_independent, source_event_pk, occurred_at
         )
         VALUES ($1, $2, $3, $4, 1, $5, 55, 0, FALSE, TRUE, $6, TRUE, $7, '2026-12-18T12:00:00.000Z')
         ON CONFLICT (response_pk) DO NOTHING`,
        [respPk, attPk, enrId, IDS.itemQ012, isCorrect, `S_Q012_${i}`, evtPk],
      );
    }

    // 11. L001-L003 vector_db responses (2 earlier misses + Q012 as 3rd error)
    for (const i of [1, 2, 3]) {
      const enrId = learnerAi101EnrollmentId(i);
      const attPk = deterministicUuid('71000003', i);
      await client.query(
        `INSERT INTO assessment_attempts (attempt_pk, enrollment_id, assessment_version, source_attempt_id, status, finalized_at)
         VALUES ($1, $2, 'v1', 'A_VDB_BASE', 'finalized', '2026-12-17T09:00:00.000Z')
         ON CONFLICT (attempt_pk) DO NOTHING`,
        [attPk, enrId],
      );

      for (const [slot, itemId] of [
        [1, IDS.itemVdb1],
        [2, IDS.itemVdb2],
      ]) {
        const evtPk = deterministicUuid(`7000001${slot}`, i);
        const respPk = deterministicUuid(`7200001${slot}`, i);
        const payloadJson = JSON.stringify({ question_id: `VDB_Q${slot}`, is_correct: false });
        await client.query(
          `INSERT INTO learning_events (
             event_pk, source_id, event_id, enrollment_id, event_type,
             schema_version, occurred_at, provenance, payload_sha256, payload, processed_at
           )
           VALUES ($1, 'LMS-01', $2, $3, 'question_answered', 1, '2026-12-17T09:00:00.000Z', 'lms_verified', $4, $5::jsonb, '2026-12-17T09:00:00.000Z')
           ON CONFLICT (event_pk) DO NOTHING`,
          [evtPk, `evt_demo_vdb${slot}_l${i}`, enrId, sha256Bytes(payloadJson), payloadJson],
        );
        await client.query(
          `INSERT INTO item_responses (
             response_pk, attempt_pk, enrollment_id, item_id, response_revision,
             is_correct, response_time_sec, hints_used, answer_revealed, feedback_given,
             session_id, is_independent, source_event_pk, occurred_at
           )
           VALUES ($1, $2, $3, $4, 1, FALSE, 50, 0, FALSE, TRUE, $5, TRUE, $6, '2026-12-17T09:00:00.000Z')
           ON CONFLICT (response_pk) DO NOTHING`,
          [respPk, attPk, enrId, itemId, `S_VDB_${i}_1`, evtPk],
        );
      }
    }

    // 12. Progress, Completion, Concept States, Engagement & Cohort Item Stats
    await client.query(
      `INSERT INTO lesson_progress (enrollment_id, lesson_id, first_exposed_at, checkpoint_verified)
       VALUES
         ($1, $2, '2026-12-17T09:30:00Z', TRUE),
         ($3, $4, '2026-12-18T11:00:00Z', FALSE)
       ON CONFLICT (enrollment_id, lesson_id) DO NOTHING`,
      [IDS.enr027Ai101, IDS.lRagBasics, IDS.enr028Ml201, IDS.lOptimBasics],
    );

    await client.query(
      `INSERT INTO course_completion (award_id, enrollment_id, requirement_version, status)
       VALUES
         ('73000000-0000-4000-8000-000000000001', $1, 1, 'in_progress'),
         ('73000000-0000-4000-8000-000000000002', $2, 1, 'pending_grade')
       ON CONFLICT (award_id) DO NOTHING`,
      [IDS.enr027Ai101, IDS.enr028Ml201],
    );

    const l027RetrievalMastery = computeL027RetrievalMastery();
    await client.query(
      `INSERT INTO learner_concept_state (
         enrollment_id, concept_id, mastery_p, state_label,
         exposure_count, independent_count, distinct_missed_cnt, assisted_count, last_observed_at
       )
       VALUES
         ($1, $2, $3, 'struggling', 4, 4, 3, 1, '2026-12-18T10:05:00Z'),
         ($1, $4, 0.85, 'mastered', 3, 3, 0, 0, '2026-12-16T10:00:00Z'),
         ($5, $6, 0.72, 'proficient', 3, 3, 0, 0, '2026-12-18T11:00:00Z'),
         ($7, $8, 0.28, 'struggling', 3, 3, 3, 0, '2026-12-18T12:00:00Z'),
         ($9, $8, 0.28, 'struggling', 3, 3, 3, 0, '2026-12-18T12:00:00Z'),
         ($10, $8, 0.28, 'struggling', 3, 3, 3, 0, '2026-12-18T12:00:00Z')
       ON CONFLICT (enrollment_id, concept_id) DO NOTHING`,
      [
        IDS.enr027Ai101,
        IDS.cRetrieval,
        l027RetrievalMastery,
        IDS.cEmbeddings,
        IDS.enr028Ml201,
        IDS.cGradientDescent,
        learnerAi101EnrollmentId(1),
        IDS.cVectorDb,
        learnerAi101EnrollmentId(2),
        learnerAi101EnrollmentId(3),
      ],
    );

    await client.query(
      `INSERT INTO learner_engagement_state (enrollment_id, total_valid_seconds, last_active_at)
       VALUES
         ($1, 1800, '2026-12-18T10:15:00Z'),
         ($2, 420, '2026-12-18T11:00:00Z')
       ON CONFLICT (enrollment_id) DO NOTHING`,
      [IDS.enr027Ai101, IDS.enr028Ml201],
    );

    await client.query(
      `INSERT INTO cohort_item_statistics (
         cohort_id, item_family_id, independent_learners,
         failure_count, failure_rate, baseline_status
       )
       VALUES
         ($1, 'FAM_Q012', 20, 7, 0.35, 'normal'),
         ($1, 'FAM_RET_01', 100, 8, 0.08, 'normal'),
         ($1, 'FAM_RET_02', 100, 8, 0.08, 'normal'),
         ($1, 'FAM_RET_03', 100, 8, 0.08, 'normal'),
         ($1, 'FAM_RET_04', 100, 8, 0.08, 'normal'),
         ($1, 'FAM_Q045', 100, 8, 0.08, 'normal'),
         ($2, 'FAM_Q101', 20, 2, 0.10, 'normal')
       ON CONFLICT (cohort_id, item_family_id) DO NOTHING`,
      [IDS.ai101Cohort, IDS.ml201Cohort],
    );

    // 13. Alerts, Evidence, Notifications, Interventions, Jobs, Audit, Tombstone & Synthetic Excerpt
    await client.query(
      `INSERT INTO alerts (
         alert_id, cohort_id, enrollment_id, concept_id,
         detection_type, status, priority_rank, severity, summary_text, uncertainty_note
       )
       VALUES
         (
           $1, $2, $3, $4, 'conceptual_gap', 'open', 95, 'high',
           'L027 is at 14.5% estimated mastery on Retrieval strategies (3 of 4 independent items missed across 2 days; cohort failure 8%).',
           'Confidence is limited by four observations. A fresh unassisted question can distinguish chunk overlap vs top-k.'
         ),
         (
           $5, $6, $7, $8, 'conceptual_gap', 'open', 50, 'medium',
           'L028 review item on Gradient descent in ML201.',
           '3 independent observations across 2 sessions.'
         ),
         (
           $9, $2, $10, $11, 'conceptual_gap', 'open', 70, 'medium',
           'L001 struggling on Vector DB (3 misses including Q012).',
           'Includes Q012 shared item evidence pending cohort review.'
         ),
         (
           $12, $2, $13, $11, 'conceptual_gap', 'open', 70, 'medium',
           'L002 struggling on Vector DB (3 misses including Q012).',
           'Includes Q012 shared item evidence pending cohort review.'
         ),
         (
           $14, $2, $15, $11, 'conceptual_gap', 'open', 70, 'medium',
           'L003 struggling on Vector DB (3 misses including Q012).',
           'Includes Q012 shared item evidence pending cohort review.'
         )
       ON CONFLICT (alert_id) DO NOTHING`,
      [
        IDS.alertL027,
        IDS.ai101Cohort,
        IDS.enr027Ai101,
        IDS.cRetrieval,
        IDS.alertL028Ml201,
        IDS.ml201Cohort,
        IDS.enr028Ml201,
        IDS.cGradientDescent,
        IDS.alertL001Vdb,
        learnerAi101EnrollmentId(1),
        IDS.cVectorDb,
        IDS.alertL002Vdb,
        learnerAi101EnrollmentId(2),
        IDS.alertL003Vdb,
        learnerAi101EnrollmentId(3),
      ],
    );

    await client.query(
      `INSERT INTO alert_evidence (alert_id, evidence_type, reference_id, included_in_trigger, observation_text, interpretation_text)
       VALUES
         ($1, 'item_response', '72000000-0000-4000-8000-000000000001', TRUE, 'RET_Q1 correct (basic)', 'Initial exposure succeeded'),
         ($1, 'item_response', '72000000-0000-4000-8000-000000000003', TRUE, 'RET_Q2 incorrect (basic)', 'First miss on Day 1'),
         ($1, 'item_response', '72000000-0000-4000-8000-000000000005', TRUE, 'RET_Q3 incorrect (advanced)', 'Persistent miss on Day 2'),
         ($1, 'item_response', '72000000-0000-4000-8000-000000000006', TRUE, 'RET_Q4 incorrect (basic)', 'Confirmed persistent gap on Day 2'),
         ($1, 'prerequisite_state', $2, TRUE, 'Embeddings at 85%', 'Prerequisite mastered; check retrieval first'),
         ($1, 'reviewed_excerpt', 'sub_l027_rag_01', TRUE, 'Increase chunk overlap', 'Synthetic reviewed excerpt: check confusion with top-k'),
         ($1, 'cohort_stat', 'FAM_RET_04', TRUE, '8/100 cohort failure (8%)', 'Normal item baseline'),
         ($3, 'cohort_stat', 'FAM_Q101', TRUE, '2/20 failed', 'Normal item baseline'),
         ($4, 'item_response', $5, TRUE, 'Q012 (FAM_Q012) incorrect', '3rd error relies on Q012'),
         ($6, 'item_response', $7, TRUE, 'Q012 (FAM_Q012) incorrect', '3rd error relies on Q012'),
         ($8, 'item_response', $9, TRUE, 'Q012 (FAM_Q012) incorrect', '3rd error relies on Q012')
       ON CONFLICT (alert_id, evidence_type, reference_id) DO NOTHING`,
      [
        IDS.alertL027,
        IDS.cEmbeddings,
        IDS.alertL028Ml201,
        IDS.alertL001Vdb,
        q012RespIds.get(1),
        IDS.alertL002Vdb,
        q012RespIds.get(2),
        IDS.alertL003Vdb,
        q012RespIds.get(3),
      ],
    );

    await client.query(
      `INSERT INTO alert_notifications (notification_id, alert_id, delivery_key, status)
       VALUES
         ('81000000-0000-4000-8000-000000000001', $1, 'demo:digest:ai101:1', 'queued'),
         ('81000000-0000-4000-8000-000000000002', $2, 'demo:digest:ml201:1', 'queued')
       ON CONFLICT (notification_id) DO NOTHING`,
      [IDS.alertL027, IDS.alertL028Ml201],
    );

    await client.query(
      `INSERT INTO interventions (intervention_id, alert_id, instructor_id, action_type, rationale)
       VALUES
         ('82000000-0000-4000-8000-000000000001', $1, $2, 'acknowledge', 'Baseline acknowledged review')
       ON CONFLICT (intervention_id) DO NOTHING`,
      [IDS.alertL027, IDS.inst01],
    );

    await client.query(
      `INSERT INTO processing_jobs (job_id, processing_key, job_type, enrollment_id, actor_account_id, status)
       VALUES
         ('90000000-0000-4000-8000-000000000001', 'demo:job:enr027', 'replay_enrollment', $1, $2, 'pending'),
         ('90000000-0000-4000-8000-000000000002', 'demo:job:enr028', 'replay_enrollment', $3, $4, 'pending')
       ON CONFLICT (job_id) DO NOTHING`,
      [IDS.enr027Ai101, IDS.inst01, IDS.enr028Ml201, IDS.inst02],
    );

    await client.query(
      `INSERT INTO audit_logs (request_id, actor_alias, action, resource_ref, decision, reason_code)
       SELECT
         '91000000-0000-4000-8000-000000000001'::uuid,
         'DEMO_SEED',
         'seed.demo',
         'cohort:AI101-2026-F1',
         'allow',
         'SEED_INIT'
       WHERE NOT EXISTS (
         SELECT 1 FROM audit_logs WHERE request_id = '91000000-0000-4000-8000-000000000001'::uuid
       )`,
    );

    await client.query(
      `INSERT INTO deletion_tombstones (tombstone_id, entity_type, entity_id, authorized_by)
       VALUES ('92000000-0000-4000-8000-000000000001', 'account', '99999999-9999-4999-8999-999999999999', 'DEMO_PRIVACY_SEED')
       ON CONFLICT (tombstone_id) DO NOTHING`,
    );

    await client.query(
      `INSERT INTO assignment_evaluations (
         eval_id, enrollment_id, submission_id, submission_revision,
         rubric_version, model_version, prompt_version, extracted_json,
         excerpt_verified, review_status
       )
       VALUES (
         '93000000-0000-4000-8000-000000000001',
         $1,
         'sub_l027_rag_01',
         1,
         'rubric_v1',
         'synthetic_demo',
         'prompt_v1',
         '{"concept":"retrieval_strategies","evidence":"Increase chunk overlap","synthetic":true}'::jsonb,
         TRUE,
         'approved'
       )
       ON CONFLICT (eval_id) DO NOTHING`,
      [IDS.enr027Ai101],
    );

    await client.query(
      `INSERT INTO lms_nonces (source_id, nonce, expires_at)
       VALUES ('LMS-01', 'demo_baseline_nonce_1', NOW() + interval '1 hour'),
              ('LMS-02', 'demo_baseline_nonce_2', NOW() + interval '1 hour')
       ON CONFLICT (source_id, nonce) DO NOTHING`,
    );

    await client.query('COMMIT');

    if (printSetup) {
      for (const acct of demoAccounts) {
        const creds = demoSecrets.get(acct.alias);
        console.log(
          `[demo-setup] alias=${acct.alias} role=${acct.role} password=${creds.password} totp_secret=${creds.totpSecret} otpauth_uri=${creds.otpauthUri}`,
        );
      }
    }

    return {
      target: redactDatabaseUrl(connectionString),
      reset,
      learnersSeeded: 100,
      l027RetrievalMastery,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock($1)', [SEED_DEMO_LOCK_KEY]).catch(() => {});
    }
    await client.end().catch(() => {});
  }
}

async function main() {
  const { reset, printSetup } = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DEMO_SEED_DATABASE_URL || process.env.MIGRATOR_DATABASE_URL;
  const totpEncryptionKey = process.env.DEMO_TOTP_ENCRYPTION_KEY;
  const appEnv = process.env.APP_ENV || 'local_demo';

  const summary = await seedDemoDatabase({
    connectionString,
    totpEncryptionKey,
    appEnv,
    reset,
    printSetup,
  });

  console.log(JSON.stringify({ status: 'ok', ...summary }));
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
