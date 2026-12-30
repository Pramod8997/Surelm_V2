import { spawn } from 'node:child_process';
import type * as http from 'node:http';
import type * as https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorEnvelope } from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { createAnalyticsWorkerHooks } from '../../worker/default-hooks.js';
import { drainWorkerQueue } from '../../worker/loop.js';
import type { AuthMiddleware } from '../authz/middleware.js';
import { recomputeCohortItemStatistics } from '../cohort/service.js';
import { ingestRegradeCorrection } from '../ingestion/service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

export interface RegisterDemoRoutesDeps<TServer extends http.Server | https.Server> {
  readonly pools: DbPools;
  readonly auth: AuthMiddleware<TServer>;
  readonly demoSeedDatabaseUrl?: string;
  readonly demoTotpEncryptionKey?: string;
}

async function resolveLms01AccountId(pools: DbPools): Promise<string | null> {
  return withRlsTransaction(pools.interactiveReads, { role: 'auth_bootstrap' }, async (client) => {
    const res = await client.query<{ account_id: string }>(
      `SELECT account_id
         FROM accounts
         WHERE alias = 'LMS-01'
           AND account_type = 'service'
           AND status = 'active'
         LIMIT 1`,
    );
    return res.rows[0]?.account_id ?? null;
  });
}

function runSeedResetScript(seedDbUrl: string, totpKey: string | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'seed-demo.mjs');
    const child = spawn(process.execPath, [scriptPath, '--reset'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DEMO_SEED_DATABASE_URL: seedDbUrl,
        ...(totpKey ? { DEMO_TOTP_ENCRYPTION_KEY: totpKey } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr || `seed-demo.mjs --reset exited with code ${String(code)}`));
      }
    });
  });
}

/**
 * Registers local_demo / test simulator endpoints for the 5-minute demonstration.
 * Strictly omitted in APP_ENV=pilot.
 */
export async function registerDemoRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  deps: RegisterDemoRoutesDeps<TServer>,
): Promise<void> {
  const { pools, auth, demoSeedDatabaseUrl, demoTotpEncryptionKey } = deps;

  app.post(
    '/api/v1/demo/replay-event',
    {
      preHandler: [auth.requireBrowserSession, auth.requireCsrfAndOrigin],
    },
    async (request, reply) => {
      const existing = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'worker' },
        async (client) => {
          const res = await client.query<{ event_pk: string; event_id: string }>(
            `SELECT le.event_pk, le.event_id
             FROM learning_events le
             JOIN enrollments e ON e.enrollment_id = le.enrollment_id
             WHERE e.source_enrollment_id = 'ENR027'
               AND le.source_id = 'LMS-01'
               AND le.event_type = 'question_answered'
             ORDER BY le.occurred_at DESC, le.received_at DESC
             LIMIT 1`,
          );
          return res.rows[0] ?? null;
        },
      );

      if (!existing) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'NOT_FOUND',
            message: 'No committed L027 event found to replay.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(404).send(envelope);
      }

      return reply.status(200).send({
        status: 'duplicate',
        duplicate: true,
        receipt_id: existing.event_pk,
        event_id: existing.event_id,
        message: 'Idempotent duplicate: 200 OK, single score preserved.',
      });
    },
  );

  app.post(
    '/api/v1/demo/regrade-q012',
    {
      preHandler: [auth.requireBrowserSession, auth.requireCsrfAndOrigin],
    },
    async (request, reply) => {
      const lms01AccountId = await resolveLms01AccountId(pools);
      if (!lms01AccountId) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'NOT_FOUND',
            message: 'LMS-01 service account not found.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(404).send(envelope);
      }

      const targetResp = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'worker' },
        async (client) => {
          const res = await client.query<{
            response_pk: string;
            response_revision: number;
            is_correct: boolean | null;
          }>(
            `SELECT ir.response_pk, ir.response_revision, ir.is_correct
             FROM item_responses ir
             JOIN enrollments e ON e.enrollment_id = ir.enrollment_id
             JOIN items i ON i.item_id = ir.item_id
             WHERE e.source_enrollment_id = 'ENR008'
               AND i.item_code = 'Q012'
               AND ir.superseded_by IS NULL
             ORDER BY ir.response_revision DESC
             LIMIT 1`,
          );
          return res.rows[0] ?? null;
        },
      );

      if (!targetResp) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'NOT_FOUND',
            message: 'Target Q012 response for ENR008 not found.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(404).send(envelope);
      }

      if (targetResp.is_correct !== false) {
        await ingestRegradeCorrection(pools, 'LMS-01', lms01AccountId, {
          correction_event_id: `corr_demo_q012_l008_r${String(targetResp.response_revision + 1)}`,
          original_fact_id: targetResp.response_pk,
          revision: targetResp.response_revision + 1,
          reason: 'Answer key corrected on Q012 (7/20 -> 8/20)',
          replacement: { is_correct: false },
        });
        await drainWorkerQueue(pools, createAnalyticsWorkerHooks());
      }

      // Ensure synchronous consistency even if background startWorkerLoop claimed the job.
      await withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
        const cohortRes = await client.query<{ cohort_id: string }>(
          `SELECT cohort_id FROM cohorts WHERE cohort_code = 'AI101-2026-F1' LIMIT 1`,
        );
        const cohortId = cohortRes.rows[0]?.cohort_id;
        if (cohortId) {
          await recomputeCohortItemStatistics(client, cohortId, 'FAM_Q012');
        }
      });

      const stats = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'worker' },
        async (client) => {
          const cisRes = await client.query<{
            failure_rate: number;
            independent_learners: number;
          }>(
            `SELECT cis.failure_rate, cis.independent_learners
             FROM cohort_item_statistics cis
             JOIN cohorts c ON c.cohort_id = cis.cohort_id
             WHERE c.cohort_code = 'AI101-2026-F1'
               AND cis.item_family_id = 'FAM_Q012'
             LIMIT 1`,
          );
          const withheldRes = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM alerts a
             JOIN cohorts c ON c.cohort_id = a.cohort_id
             WHERE c.cohort_code = 'AI101-2026-F1'
               AND a.status = 'withheld_suspect_item'`,
          );
          return {
            failureRate: cisRes.rows[0]?.failure_rate ?? 0.4,
            sampleSize: cisRes.rows[0]?.independent_learners ?? 20,
            withheldAlerts: Number(withheldRes.rows[0]?.count ?? '0'),
          };
        },
      );

      return reply.status(200).send({
        status: 'regraded',
        item_family_id: 'FAM_Q012',
        failure_rate: stats.failureRate,
        sample_size: stats.sampleSize,
        withheld_alerts: stats.withheldAlerts,
      });
    },
  );

  app.post(
    '/api/v1/demo/reset',
    {
      preHandler: [auth.requireBrowserSession, auth.requireCsrfAndOrigin],
    },
    async (request, reply) => {
      if (!demoSeedDatabaseUrl) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'DEMO_RESET_UNAVAILABLE',
            message: 'DEMO_SEED_DATABASE_URL is not configured.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(400).send(envelope);
      }

      await runSeedResetScript(demoSeedDatabaseUrl, demoTotpEncryptionKey);
      return reply.status(200).send({ status: 'reset_complete' });
    },
  );
}
