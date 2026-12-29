import type { ActorRole } from '@learntrace/shared';
import type { Pool, PoolClient } from 'pg';

export type RlsRole = ActorRole | 'worker' | 'auth_bootstrap';

export interface RlsContext {
  readonly role: RlsRole;
  readonly accountId?: string;
  readonly serviceId?: string;
}

/**
 * Executes a callback inside a PostgreSQL transaction with transaction-local
 * `SET LOCAL` / `set_config(..., true)` RLS context variables.
 */
export async function withRlsTransaction<T>(
  pool: Pool,
  ctx: RlsContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT
         set_config('app.role', $1, true),
         set_config('app.account_id', $2, true),
         set_config('app.service_id', $3, true)`,
      [ctx.role, ctx.accountId ?? '', ctx.serviceId ?? ''],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
