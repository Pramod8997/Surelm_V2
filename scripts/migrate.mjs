import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { redactDatabaseUrl, verifyDatabaseRoles } from './bootstrap-db.mjs';

const { Client } = pg;

const MIGRATION_LOCK_KEY = 4201902026;

function parseArgs(argv) {
  let verifyRoles = false;
  let migrationsDir = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify-roles') {
      verifyRoles = true;
    } else if (arg === '--dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--dir requires a path argument.');
      }
      migrationsDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { verifyRoles, migrationsDir };
}

function compareCodepoints(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

async function listSortedMigrations(migrationsDir) {
  const dirInfo = await stat(migrationsDir).catch(() => null);
  if (!dirInfo || !dirInfo.isDirectory()) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort(compareCodepoints);
}

export async function runMigrations({ connectionString, migrationsDir, verifyRoles = false }) {
  if (!connectionString) {
    throw new Error('MIGRATOR_DATABASE_URL (or DATABASE_URL) must be set.');
  }

  const files = await listSortedMigrations(migrationsDir);
  if (files.length === 0) {
    throw new Error(`No .sql migration files found in ${migrationsDir}`);
  }

  const client = new Client({ connectionString });
  const applied = [];
  const skipped = [];

  await client.connect();
  let locked = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learntrace_app') THEN
          REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE schema_migrations FROM learntrace_app;
        END IF;
      END
      $$;
    `);

    const existingRes = await client.query(
      'SELECT filename, sha256 FROM schema_migrations ORDER BY filename ASC',
    );
    const existingMap = new Map(existingRes.rows.map((row) => [row.filename, row.sha256]));
    const diskSet = new Set(files);

    for (const appliedName of existingMap.keys()) {
      if (!diskSet.has(appliedName)) {
        throw new Error(
          `Applied migration "${appliedName}" is missing from ${migrationsDir}. Forward-only migrations cannot be deleted.`,
        );
      }
    }

    for (const filename of files) {
      const fullPath = path.join(migrationsDir, filename);
      const rawBytes = await readFile(fullPath);
      const sha256 = createHash('sha256').update(rawBytes).digest('hex');

      if (existingMap.has(filename)) {
        const expectedSha = existingMap.get(filename);
        if (expectedSha !== sha256) {
          throw new Error(
            `Checksum mismatch for already-applied migration "${filename}": expected ${expectedSha}, found ${sha256}.`,
          );
        }
        skipped.push(filename);
        continue;
      }

      const sqlText = rawBytes.toString('utf8');
      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query('INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)', [
          filename,
          sha256,
        ]);
        await client.query('COMMIT');
        applied.push(filename);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Migration "${filename}" failed and was rolled back: ${msg}`);
      }
    }

    if (verifyRoles) {
      await verifyDatabaseRoles(client);
    }

    return {
      target: redactDatabaseUrl(connectionString),
      applied,
      skipped,
      rolesVerified: verifyRoles,
    };
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    }
    await client.end().catch(() => {});
  }
}

async function main() {
  const { verifyRoles, migrationsDir } = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const resolvedDir = migrationsDir ?? path.join(repoRoot, 'db', 'migrations');
  const connectionString = process.env.MIGRATOR_DATABASE_URL || process.env.DATABASE_URL;

  const summary = await runMigrations({
    connectionString,
    migrationsDir: resolvedDir,
    verifyRoles,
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
