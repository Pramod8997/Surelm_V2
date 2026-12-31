import { POOL_LIMITS } from '../config/env.js';
import type { DbPools } from '../db/pools.js';
import { withRlsTransaction } from '../db/rls.js';
import { executeWorkerJob, type WorkerHooks, type WorkerJobRow } from './handlers.js';

export interface WorkerTickResult {
  readonly processed: boolean;
  readonly jobId?: string;
  readonly status?: 'completed' | 'failed' | 'poisoned' | 'cancelled_revoked';
}

export interface WorkerLoopHandle {
  readonly stop: () => Promise<void>;
}

/**
 * Claims and executes at most one ready job using `FOR UPDATE SKIP LOCKED`
 * and per-enrollment row serialization.
 */
export async function runWorkerTick(
  pools: DbPools,
  hooks: WorkerHooks = {},
): Promise<WorkerTickResult> {
  return withRlsTransaction(pools.worker, { role: 'worker' }, async (client) => {
    const claimRes = await client.query<WorkerJobRow>(
      `SELECT
         job_id,
         processing_key,
         job_type,
         enrollment_id,
         actor_account_id,
         payload,
         attempts,
         max_attempts
       FROM processing_jobs
       WHERE status IN ('pending', 'failed')
         AND next_retry_at <= NOW()
         AND (lease_until IS NULL OR lease_until < NOW())
       ORDER BY next_retry_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
    );

    const job = claimRes.rows[0];
    if (!job) {
      return { processed: false };
    }

    const nextAttempts = job.attempts + 1;
    await client.query(
      `UPDATE processing_jobs
       SET status = 'running',
           attempts = $2,
           lease_until = NOW() + INTERVAL '60 seconds',
           updated_at = NOW()
       WHERE job_id = $1::uuid`,
      [job.job_id, nextAttempts],
    );

    if (job.enrollment_id) {
      await client.query(
        `SELECT enrollment_id
         FROM enrollments
         WHERE enrollment_id = $1::uuid
         FOR UPDATE`,
        [job.enrollment_id],
      );
    }

    await client.query('SAVEPOINT job_exec');
    try {
      const outcome = await executeWorkerJob(client, job, hooks);
      await client.query('RELEASE SAVEPOINT job_exec');

      const finalStatus = outcome === 'cancelled_revoked' ? 'cancelled_revoked' : 'completed';
      await client.query(
        `UPDATE processing_jobs
         SET status = $2,
             lease_until = NULL,
             last_error = NULL,
             updated_at = NOW()
         WHERE job_id = $1::uuid`,
        [job.job_id, finalStatus],
      );

      return {
        processed: true,
        jobId: job.job_id,
        status: finalStatus,
      };
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT job_exec');
      await client.query('RELEASE SAVEPOINT job_exec');

      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (nextAttempts >= job.max_attempts) {
        await client.query(
          `UPDATE processing_jobs
           SET status = 'poisoned',
               poisoned_at = NOW(),
               lease_until = NULL,
               last_error = $2,
               updated_at = NOW()
           WHERE job_id = $1::uuid`,
          [job.job_id, errMsg],
        );
        return {
          processed: true,
          jobId: job.job_id,
          status: 'poisoned',
        };
      }

      const backoffSeconds = Math.min(60, Math.pow(2, nextAttempts));
      await client.query(
        `UPDATE processing_jobs
         SET status = 'failed',
             lease_until = NULL,
             next_retry_at = NOW() + ($2::text || ' seconds')::interval,
             last_error = $3,
             updated_at = NOW()
         WHERE job_id = $1::uuid`,
        [job.job_id, String(backoffSeconds), errMsg],
      );

      return {
        processed: true,
        jobId: job.job_id,
        status: 'failed',
      };
    }
  });
}

/**
 * Drains ready jobs up to `maxJobs` sequentially.
 */
export async function drainWorkerQueue(
  pools: DbPools,
  hooks: WorkerHooks = {},
  maxJobs = 100,
): Promise<number> {
  let count = 0;
  for (let i = 0; i < maxJobs; i += 1) {
    const res = await runWorkerTick(pools, hooks);
    if (!res.processed) {
      break;
    }
    count += 1;
  }
  return count;
}

/**
 * Starts the bounded background worker polling loop (`POOL_LIMITS.workerConcurrency = 2`).
 */
export function startWorkerLoop(
  pools: DbPools,
  hooks: WorkerHooks = {},
  intervalMs = 500,
): WorkerLoopHandle {
  let stopped = false;
  const activeWorkers: Array<Promise<void>> = [];

  const runLoop = async (): Promise<void> => {
    while (!stopped) {
      let processed = false;
      try {
        const res = await runWorkerTick(pools, hooks);
        processed = res.processed;
      } catch {
        // Keep bounded loop resilient across transient DB errors.
      }
      if (stopped) {
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, processed ? 50 : intervalMs);
      });
    }
  };

  for (let i = 0; i < POOL_LIMITS.workerConcurrency; i += 1) {
    activeWorkers.push(runLoop());
  }

  return {
    async stop(): Promise<void> {
      stopped = true;
      await Promise.all(activeWorkers);
    },
  };
}
