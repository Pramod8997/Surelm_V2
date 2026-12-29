import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required for PG integration tests');
  }
  return url;
}

describe('PostgreSQL 16 role & extensions integration', () => {
  const pool = new Pool({
    connectionString: getDatabaseUrl(),
  });

  afterAll(async () => {
    await pool.end();
  });

  it('connects as least-privilege learntrace_app without superuser or bypassrls', async () => {
    const userResult = await pool.query<{ current_user: string }>(
      'SELECT current_user AS "current_user"',
    );
    expect(userResult.rows[0]?.current_user).toBe('learntrace_app');

    const roleResult = await pool.query<{
      rolname: string;
      rolbypassrls: boolean;
      rolsuper: boolean;
    }>(
      `SELECT rolname, rolbypassrls, rolsuper
       FROM pg_roles
       WHERE rolname = current_user`,
    );
    const roleRow = roleResult.rows[0];
    expect(roleRow).toBeDefined();
    expect(roleRow?.rolname).toBe('learntrace_app');
    expect(roleRow?.rolbypassrls).toBe(false);
    expect(roleRow?.rolsuper).toBe(false);
  });

  it('verifies pgcrypto and btree_gist extensions are installed and active', async () => {
    const extResult = await pool.query<{ extname: string }>(
      `SELECT extname
       FROM pg_extension
       WHERE extname IN ('pgcrypto', 'btree_gist')
       ORDER BY extname`,
    );
    expect(extResult.rows.map((row) => row.extname)).toEqual(['btree_gist', 'pgcrypto']);

    const cryptoResult = await pool.query<{ uuid: string; sha256_hex: string }>(
      `SELECT gen_random_uuid()::text AS uuid,
              encode(digest('test', 'sha256'), 'hex') AS sha256_hex`,
    );
    const cryptoRow = cryptoResult.rows[0];
    expect(cryptoRow).toBeDefined();
    expect(cryptoRow?.uuid).toMatch(UUID_V4_PATTERN);
    const expectedHash = createHash('sha256').update('test').digest('hex');
    expect(cryptoRow?.sha256_hex).toBe(expectedHash);

    const gistResult = await pool.query<{ opcname: string }>(
      `SELECT opcname
       FROM pg_opclass
       WHERE opcname = 'gist_uuid_ops'`,
    );
    expect(gistResult.rows.length).toBeGreaterThan(0);
  });
});
