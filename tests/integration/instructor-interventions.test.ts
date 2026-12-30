import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../apps/server/src/app.js';
import { closePools, createPools, type DbPools } from '../../apps/server/src/db/pools.js';
import { withRlsTransaction } from '../../apps/server/src/db/rls.js';
import { buildDeterministicBrief } from '../../apps/server/src/modules/ai_advisory/service.js';
import { decryptTotpSecret } from '../../apps/server/src/modules/authz/crypto.js';
import { generateTotp } from '../../apps/server/src/modules/authz/totp.js';

const L027_ALERT_ID = '80000000-0000-4000-8000-000000000001';
const L002_ALERT_ID = '80000000-0000-4000-8000-000000000004';
const L003_ALERT_ID = '80000000-0000-4000-8000-000000000005';

function getEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`${name} environment variable is required`);
  }
  return val;
}

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader ?? ''];
  for (const item of list) {
    if (item.startsWith(`${name}=`)) {
      return item.split(';')[0] ?? '';
    }
  }
  throw new Error(`Cookie ${name} not found`);
}

async function loginAs(
  app: AppInstance,
  pools: DbPools,
  totpKey: string,
  alias: string,
  password: string,
): Promise<{ cookie: string; csrfToken: string }> {
  const encrypted = await withRlsTransaction(
    pools.interactiveReads,
    { role: 'auth_bootstrap' },
    async (client) => {
      const res = await client.query<{ demo_totp_secret: string }>(
        `SELECT demo_totp_secret FROM accounts WHERE alias = $1`,
        [alias],
      );
      return res.rows[0]?.demo_totp_secret ?? null;
    },
  );
  if (!encrypted) {
    throw new Error(`Missing demo_totp_secret for ${alias}`);
  }
  const secret = decryptTotpSecret(encrypted, totpKey);
  const totpCode = await generateTotp(secret);
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/session/login',
    payload: { alias, password, totp_code: totpCode },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json<{ csrf_token: string }>();
  return {
    cookie: extractCookie(res.headers['set-cookie'], 'lt_sid'),
    csrfToken: body.csrf_token,
  };
}

describe('Instructor queue, heatmap, case detail & intervention workflow', () => {
  let pools: DbPools;
  let app: AppInstance;
  let totpKey: string;

  beforeAll(async () => {
    const databaseUrl = getEnv('DATABASE_URL');
    totpKey = getEnv('DEMO_TOTP_ENCRYPTION_KEY');
    const pepper = process.env['SESSION_HASH_PEPPER'] ?? 'test-interventions-pepper';
    pools = createPools(databaseUrl);
    app = await buildApp({
      logger: false,
      appEnv: 'test',
      pools,
      demoTotpEncryptionKey: totpKey,
      sessionHashPepper: pepper,
    });
  });

  afterAll(async () => {
    await app.close();
    await closePools(pools);
  });

  it('serves INST01 queue, heatmap, and L027 case detail while denying INST02 (Test 18)', async () => {
    const inst01 = await loginAs(app, pools, totpKey, 'INST01', 'Demo!Inst01#2026');
    const inst02 = await loginAs(app, pools, totpKey, 'INST02', 'Demo!Inst02#2026');

    const queueRes = await app.inject({
      method: 'GET',
      url: '/api/v1/cohorts/AI101-2026-F1/alerts',
      headers: { cookie: inst01.cookie },
    });
    expect(queueRes.statusCode).toBe(200);
    const queue = queueRes.json<{
      cases: Array<{ alert_id: string; learner_alias: string; mastery_estimate: number }>;
    }>();
    const l027Case = queue.cases.find((c) => c.alert_id === L027_ALERT_ID);
    expect(l027Case).toBeDefined();
    expect(l027Case?.learner_alias).toBe('L027');
    expect(l027Case?.mastery_estimate).toBeCloseTo(0.145386, 4);

    const heatmapRes = await app.inject({
      method: 'GET',
      url: '/api/v1/cohorts/AI101-2026-F1/heatmap',
      headers: { cookie: inst01.cookie },
    });
    expect(heatmapRes.statusCode).toBe(200);
    const heatmap = heatmapRes.json<{
      concepts: Array<{ concept_key: string }>;
      learners: Array<{ learner_alias: string }>;
    }>();
    expect(heatmap.concepts.length).toBeGreaterThanOrEqual(5);
    expect(heatmap.learners.length).toBe(100);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/alerts/${L027_ALERT_ID}`,
      headers: { cookie: inst01.cookie },
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.headers['etag']).toMatch(/^W\/"v\d+"$/);
    const detail = detailRes.json<{
      learner_alias: string;
      mastery_estimate: number;
      eligible_evidence: Array<{ item_family_id: string }>;
      excluded_evidence: Array<{ item_family_id: string }>;
      prerequisites: Array<{ concept_name: string; mastery_p: number }>;
      reviewed_excerpt: { text: string; synthetic: boolean } | null;
      suggested_intervention: { synthetic: boolean; pending_ai_interpretation: boolean };
    }>();
    expect(detail.learner_alias).toBe('L027');
    expect((detail.mastery_estimate * 100).toFixed(1)).toBe('14.5');
    expect(
      detail.eligible_evidence.filter((e) => e.item_family_id.startsWith('FAM_RET_')).length,
    ).toBe(4);
    expect(
      detail.excluded_evidence.filter((e) => e.item_family_id.startsWith('FAM_RET_')).length,
    ).toBe(2);
    expect(
      detail.prerequisites.some(
        (p) => p.concept_name === 'Embeddings' && typeof p.mastery_p === 'number',
      ),
    ).toBe(true);
    expect(detail.reviewed_excerpt).toMatchObject({
      text: 'Increase chunk overlap',
      synthetic: true,
    });
    expect(detail.suggested_intervention.synthetic).toBe(true);
    expect(detail.suggested_intervention.pending_ai_interpretation).toBe(false);

    // Test 18: INST02 denied (404) across queue, heatmap, detail, and digest-preview
    for (const url of [
      '/api/v1/cohorts/AI101-2026-F1/alerts',
      '/api/v1/cohorts/AI101-2026-F1/heatmap',
      `/api/v1/alerts/${L027_ALERT_ID}`,
      '/api/v1/cohorts/AI101-2026-F1/digest-preview',
    ]) {
      const denied = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: inst02.cookie },
      });
      expect(denied.statusCode).toBe(404);
    }
  });

  it('enforces ETag/If-Match (Test 65), intervention & follow-up lifecycle, and digest-preview (Test 59)', async () => {
    const inst01 = await loginAs(app, pools, totpKey, 'INST01', 'Demo!Inst01#2026');

    const initialDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/alerts/${L002_ALERT_ID}`,
      headers: { cookie: inst01.cookie },
    });
    expect(initialDetail.statusCode).toBe(200);
    const v1Etag = String(initialDetail.headers['etag']);

    // Missing If-Match -> 428
    const missingMatch = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${L002_ALERT_ID}/decisions`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
      },
      payload: { decision: 'acknowledge', reason: 'Reviewing case' },
    });
    expect(missingMatch.statusCode).toBe(428);

    // Acknowledge with valid If-Match
    const ackRes = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${L002_ALERT_ID}/decisions`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
        'if-match': v1Etag,
      },
      payload: { decision: 'acknowledge', reason: 'Triaged in queue' },
    });
    expect(ackRes.statusCode).toBe(200);
    const v2Etag = String(ackRes.headers['etag']);
    expect(v2Etag).not.toBe(v1Etag);

    // Test 65: Stale If-Match -> 412 Precondition Failed
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${L002_ALERT_ID}/decisions`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
        'if-match': v1Etag,
      },
      payload: { decision: 'dismiss', reason: 'Stale edit' },
    });
    expect(staleRes.statusCode).toBe(412);

    // Assign intervention
    const assignRes = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${L002_ALERT_ID}/interventions`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
        'if-match': v2Etag,
      },
      payload: {
        prescribed_activity: 'Complete Vector DB indexing lab',
        rationale: 'Targeted practice needed',
      },
    });
    expect(assignRes.statusCode).toBe(201);
    const { intervention_id: interventionId } = assignRes.json<{ intervention_id: string }>();

    // Record recovered follow-up -> resolves alert
    const followUpRes = await app.inject({
      method: 'POST',
      url: `/api/v1/interventions/${interventionId}/follow-ups`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
      },
      payload: {
        outcome_status: 'recovered',
        evidence_ids: ['resp_fresh_1'],
        alert_useful: true,
        mastery_delta_pp: 22.5,
        notes: 'Passed fresh unassisted check',
      },
    });
    expect(followUpRes.statusCode).toBe(201);
    expect(followUpRes.json<{ alert_status: string }>().alert_status).toBe('resolved');

    // Test 59: Resolved L002 alert is omitted from digest-preview
    const digestRes = await app.inject({
      method: 'GET',
      url: '/api/v1/cohorts/AI101-2026-F1/digest-preview',
      headers: { cookie: inst01.cookie },
    });
    expect(digestRes.statusCode).toBe(200);
    const digest = digestRes.json<{ cases: Array<{ alert_id: string }> }>();
    expect(digest.cases.some((c) => c.alert_id === L002_ALERT_ID)).toBe(false);

    // Record missing_follow_up on L003
    const l003Detail = await app.inject({
      method: 'GET',
      url: `/api/v1/alerts/${L003_ALERT_ID}`,
      headers: { cookie: inst01.cookie },
    });
    const l003Assign = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${L003_ALERT_ID}/interventions`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
        'if-match': String(l003Detail.headers['etag']),
      },
      payload: {
        prescribed_activity: 'Vector DB refresher',
        rationale: 'Schedule check-in',
      },
    });
    expect(l003Assign.statusCode).toBe(201);
    const l003Fu = await app.inject({
      method: 'POST',
      url: `/api/v1/interventions/${l003Assign.json<{ intervention_id: string }>().intervention_id}/follow-ups`,
      headers: {
        host: 'localhost:8443',
        cookie: inst01.cookie,
        origin: 'https://localhost:8443',
        'x-csrf-token': inst01.csrfToken,
      },
      payload: {
        outcome_status: 'missing_follow_up',
        evidence_ids: [],
        alert_useful: true,
      },
    });
    expect(l003Fu.statusCode).toBe(201);
  });

  it('produces deterministic fallback brief on AI outage (Test 41) and omits digest-preview in pilot', async () => {
    const fallback = buildDeterministicBrief({
      conceptName: 'Retrieval strategies',
      masteryP: 0.145386,
      distinctMissed: 3,
      prerequisiteSummary: 'Embeddings: 85%',
      cohortFailRate: 0.08,
      syntheticExcerpt: 'Increase chunk overlap\u0000\u0007',
      aiProviderFailed: true,
    });
    expect(fallback.synthetic).toBe(true);
    expect(fallback.pending_ai_interpretation).toBe(true);
    expect(fallback.summary).toContain('Increase chunk overlap');
    expect(fallback.summary).not.toContain('\u0000');

    const pilotApp = await buildApp({
      logger: false,
      appEnv: 'pilot',
      pools,
      sessionHashPepper: 'pilot-test-pepper',
    });
    try {
      const digestRes = await pilotApp.inject({
        method: 'GET',
        url: '/api/v1/cohorts/AI101-2026-F1/digest-preview',
      });
      expect(digestRes.statusCode).toBe(404);
    } finally {
      await pilotApp.close();
    }
  });
});
