import pg from 'pg';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const { Client } = pg;

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Redacts the password from a PostgreSQL connection URL for safe logging.
 * @param {string} urlStr
 * @returns {string}
 */
export function redactDatabaseUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '<invalid-database-url>';
  }
}

/**
 * Parses and validates a PostgreSQL connection URL.
 * @param {string} urlStr
 * @param {string} label
 */
export function parsePgUrl(urlStr, label) {
  if (!urlStr) {
    throw new Error(`${label} is required.`);
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`${label} must use postgres:// or postgresql:// protocol.`);
  }
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

  if (!IDENTIFIER_RE.test(username)) {
    throw new Error(`${label} contains an invalid PostgreSQL role name.`);
  }
  if (!IDENTIFIER_RE.test(dbName)) {
    throw new Error(`${label} contains an invalid PostgreSQL database name.`);
  }
  if (!password || password.includes('\0')) {
    throw new Error(`${label} must include a valid non-empty password.`);
  }

  return { parsed, username, password, dbName };
}

function escapeSqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function escapeSqlIdentifier(identifier) {
  if (!IDENTIFIER_RE.test(identifier)) {
    throw new Error(`Unsafe SQL identifier rejected: ${identifier}`);
  }
  return `"${identifier}"`;
}

async function ensureRole(client, roleName, password) {
  const safeIdent = escapeSqlIdentifier(roleName);
  const safePw = escapeSqlLiteral(password);
  const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
  const roleAttrs = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${safePw}`;

  if (rowCount === 0) {
    await client.query(`CREATE ROLE ${safeIdent} WITH ${roleAttrs}`);
  } else {
    await client.query(`ALTER ROLE ${safeIdent} WITH ${roleAttrs}`);
  }
}

/**
 * Verifies that learntrace_migrator and learntrace_app exist with least-privilege flags.
 * @param {import('pg').Client} client
 */
export async function verifyDatabaseRoles(client) {
  const { rows } = await client.query(
    `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin
     FROM pg_roles
     WHERE rolname = ANY($1::text[])
     ORDER BY rolname ASC`,
    [['learntrace_app', 'learntrace_migrator']],
  );

  const byName = new Map(rows.map((row) => [row.rolname, row]));
  const failures = [];

  for (const requiredRole of ['learntrace_app', 'learntrace_migrator']) {
    const row = byName.get(requiredRole);
    if (!row) {
      failures.push(`Role "${requiredRole}" does not exist.`);
      continue;
    }
    if (!row.rolcanlogin) {
      failures.push(`Role "${requiredRole}" must have LOGIN enabled.`);
    }
    if (row.rolsuper) {
      failures.push(`Role "${requiredRole}" must have NOSUPERUSER.`);
    }
    if (row.rolcreatedb) {
      failures.push(`Role "${requiredRole}" must have NOCREATEDB.`);
    }
    if (row.rolcreaterole) {
      failures.push(`Role "${requiredRole}" must have NOCREATEROLE.`);
    }
    if (row.rolbypassrls) {
      failures.push(`Role "${requiredRole}" must have NOBYPASSRLS.`);
    }
  }

  if (byName.has('learntrace_app')) {
    const privRes = await client.query(
      `SELECT
         has_schema_privilege('learntrace_app', 'public', 'USAGE') AS app_usage,
         has_schema_privilege('learntrace_app', 'public', 'CREATE') AS app_create`,
    );
    const priv = privRes.rows[0];
    if (!priv?.app_usage) {
      failures.push('Role "learntrace_app" must have USAGE privilege on schema public.');
    }
    if (priv?.app_create) {
      failures.push('Role "learntrace_app" must NOT have CREATE privilege on schema public.');
    }
  }

  if (failures.length > 0) {
    throw new Error(`Role verification failed:\n- ${failures.join('\n- ')}`);
  }

  return rows;
}

async function connectWithFallback(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.end().catch(() => {});
    if (err && typeof err === 'object' && err.code === '3D000') {
      const fallbackUrl = new URL(adminUrl);
      fallbackUrl.pathname = '/postgres';
      const fallbackClient = new Client({ connectionString: fallbackUrl.toString() });
      await fallbackClient.connect();
      return fallbackClient;
    }
    throw err;
  }
}

export async function bootstrapDatabase({ adminUrl, migratorUrl, appUrl }) {
  const migrator = parsePgUrl(migratorUrl, 'MIGRATOR_DATABASE_URL');
  const app = parsePgUrl(appUrl, 'DATABASE_URL');

  if (migrator.username !== 'learntrace_migrator') {
    throw new Error(
      `MIGRATOR_DATABASE_URL user must be "learntrace_migrator", got "${migrator.username}".`,
    );
  }
  if (app.username !== 'learntrace_app') {
    throw new Error(`DATABASE_URL user must be "learntrace_app", got "${app.username}".`);
  }
  if (migrator.dbName !== app.dbName) {
    throw new Error(
      `MIGRATOR_DATABASE_URL db (${migrator.dbName}) and DATABASE_URL db (${app.dbName}) must match.`,
    );
  }

  const targetDb = migrator.dbName;
  const safeDbIdent = escapeSqlIdentifier(targetDb);
  const adminClient = await connectWithFallback(adminUrl);

  try {
    await ensureRole(adminClient, 'learntrace_migrator', migrator.password);
    await ensureRole(adminClient, 'learntrace_app', app.password);

    const dbRes = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      targetDb,
    ]);
    if (dbRes.rowCount === 0) {
      await adminClient.query(`CREATE DATABASE ${safeDbIdent} OWNER learntrace_migrator`);
    } else {
      await adminClient.query(`ALTER DATABASE ${safeDbIdent} OWNER TO learntrace_migrator`);
    }

    await adminClient.query(
      `GRANT ALL PRIVILEGES ON DATABASE ${safeDbIdent} TO learntrace_migrator`,
    );
    await adminClient.query(`GRANT CONNECT ON DATABASE ${safeDbIdent} TO learntrace_app`);
  } finally {
    await adminClient.end();
  }

  const targetAdminUrl = new URL(adminUrl);
  targetAdminUrl.pathname = `/${targetDb}`;
  const dbAdminClient = new Client({ connectionString: targetAdminUrl.toString() });

  try {
    await dbAdminClient.connect();
    await dbAdminClient.query('ALTER SCHEMA public OWNER TO learntrace_migrator');
    await dbAdminClient.query('GRANT ALL ON SCHEMA public TO learntrace_migrator');
    await dbAdminClient.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await dbAdminClient.query('REVOKE CREATE ON SCHEMA public FROM learntrace_app');
    await dbAdminClient.query('GRANT USAGE ON SCHEMA public TO learntrace_app');

    await dbAdminClient.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE learntrace_migrator IN SCHEMA public
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO learntrace_app`,
    );
    await dbAdminClient.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE learntrace_migrator IN SCHEMA public
       GRANT USAGE, SELECT ON SEQUENCES TO learntrace_app`,
    );

    const { rows: tables } = await dbAdminClient.query(
      `SELECT tablename
       FROM pg_tables
       WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
    );
    for (const { tablename } of tables) {
      const safeTable = escapeSqlIdentifier(tablename);
      if (tablename === 'audit_logs' || tablename === 'deletion_tombstones') {
        await dbAdminClient.query(
          `GRANT SELECT, INSERT ON TABLE public.${safeTable} TO learntrace_app`,
        );
      } else if (tablename === 'learning_events') {
        await dbAdminClient.query(
          `GRANT SELECT, INSERT, UPDATE ON TABLE public.${safeTable} TO learntrace_app`,
        );
      } else {
        await dbAdminClient.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${safeTable} TO learntrace_app`,
        );
      }
    }

    const roles = await verifyDatabaseRoles(dbAdminClient);
    return { targetDb, roles };
  } finally {
    await dbAdminClient.end();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const verifyRoles = args.has('--verify-roles');
  const verifyOnly = args.has('--verify-only');

  const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.POSTGRES_ADMIN_URL;
  const migratorUrl = process.env.MIGRATOR_DATABASE_URL;
  const appUrl = process.env.DATABASE_URL;

  if (!verifyOnly && adminUrl && migratorUrl && appUrl) {
    const result = await bootstrapDatabase({ adminUrl, migratorUrl, appUrl });
    console.log(
      JSON.stringify({
        status: 'ok',
        action: 'bootstrap_and_verify',
        database: result.targetDb,
        roles: result.roles.map((r) => r.rolname),
      }),
    );
    return;
  }

  if (verifyRoles || verifyOnly) {
    const verifyUrl = migratorUrl || appUrl || adminUrl;
    if (!verifyUrl) {
      throw new Error(
        'Cannot verify roles: set MIGRATOR_DATABASE_URL, DATABASE_URL, or ADMIN_DATABASE_URL.',
      );
    }
    const client = new Client({ connectionString: verifyUrl });
    try {
      await client.connect();
      const roles = await verifyDatabaseRoles(client);
      console.log(
        JSON.stringify({
          status: 'ok',
          action: 'verify_roles',
          target: redactDatabaseUrl(verifyUrl),
          roles: roles.map((r) => r.rolname),
        }),
      );
      return;
    } finally {
      await client.end().catch(() => {});
    }
  }

  throw new Error(
    'Missing required configuration: set ADMIN_DATABASE_URL, MIGRATOR_DATABASE_URL, and DATABASE_URL (or pass --verify-roles with MIGRATOR_DATABASE_URL / DATABASE_URL).',
  );
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
