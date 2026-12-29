import { Pool, type PoolConfig } from 'pg';
import { POOL_LIMITS } from '../config/env.js';

export interface DbPools {
  readonly academicWrites: Pool;
  readonly interactiveReads: Pool;
  readonly worker: Pool;
}

function buildPoolConfig(connectionString: string, max: number): PoolConfig {
  return {
    connectionString,
    max,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 10000,
  };
}

/**
 * Creates the three partitioned PostgreSQL connection pools (total max = 20).
 */
export function createPools(databaseUrl: string): DbPools {
  return {
    academicWrites: new Pool(buildPoolConfig(databaseUrl, POOL_LIMITS.academicWritesMax)),
    interactiveReads: new Pool(buildPoolConfig(databaseUrl, POOL_LIMITS.interactiveReadsMax)),
    worker: new Pool(buildPoolConfig(databaseUrl, POOL_LIMITS.workerMax)),
  };
}

/**
 * Gracefully drains and closes all partitioned PostgreSQL connection pools.
 */
export async function closePools(pools: DbPools): Promise<void> {
  await Promise.all([pools.academicWrites.end(), pools.interactiveReads.end(), pools.worker.end()]);
}
