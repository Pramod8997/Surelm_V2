import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { redactDatabaseUrl } from './bootstrap-db.mjs';

const { Client } = pg;

const SEED_LOCK_KEY = 4201902027;

function parseArgs(argv) {
  let seedsDir = null;
  let reset = false;
  let printSetup = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--dir requires a path argument.');
      }
      seedsDir = path.resolve(next);
      i += 1;
    } else if (arg === '--reset') {
      reset = true;
    } else if (arg === '--print-setup') {
      printSetup = true;
    } else if (arg === '--demo') {
      // Kept for backwards compatibility; seed-demo.mjs runs automatically when present.
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { seedsDir, reset, printSetup };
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

async function listSortedSqlFiles(dirPath) {
  const info = await stat(dirPath).catch(() => null);
  if (!info || !info.isDirectory()) {
    return [];
  }

  const entries = await readdir(dirPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort(compareCodepoints);
}

async function fileExists(filePath) {
  const info = await stat(filePath).catch(() => null);
  return Boolean(info && info.isFile());
}

async function applySqlSeedFiles(connectionString, seedsDir) {
  const files = await listSortedSqlFiles(seedsDir);
  if (files.length === 0) {
    return [];
  }

  const applied = [];
  const client = new Client({ connectionString });
  await client.connect();
  let locked = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);
    locked = true;
    await client.query('BEGIN');

    try {
      for (const filename of files) {
        const fullPath = path.join(seedsDir, filename);
        const sqlText = await readFile(fullPath, 'utf8');
        await client.query(sqlText);
        applied.push(filename);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Seed execution failed and was rolled back: ${msg}`);
    }
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]).catch(() => {});
    }
    await client.end().catch(() => {});
  }

  return applied;
}

/**
 * Applies SQL seeds in db/seeds and executes scripts/seed-demo.mjs when present.
 */
export async function runSeeds({
  connectionString,
  seedsDir,
  demoScriptPath,
  reset = false,
  printSetup = false,
}) {
  if (!connectionString) {
    throw new Error('MIGRATOR_DATABASE_URL (or DEMO_SEED_DATABASE_URL) must be set.');
  }

  const hasDemoScript = Boolean(demoScriptPath && (await fileExists(demoScriptPath)));

  // Apply SQL baseline before demo seeding (or after reset so baseline-only rows stay intact).
  let applied = [];
  if (!reset) {
    applied = await applySqlSeedFiles(connectionString, seedsDir);
  }

  let ranDemoScript = false;
  if (hasDemoScript) {
    const demoArgs = [demoScriptPath];
    if (reset) {
      demoArgs.push('--reset');
    }
    if (printSetup) {
      demoArgs.push('--print-setup');
    }
    execFileSync(process.execPath, demoArgs, {
      stdio: 'inherit',
      env: {
        ...process.env,
        MIGRATOR_DATABASE_URL: connectionString,
        DEMO_SEED_DATABASE_URL: connectionString,
      },
    });
    ranDemoScript = true;
  }

  if (reset) {
    applied = await applySqlSeedFiles(connectionString, seedsDir);
  }

  return {
    target: redactDatabaseUrl(connectionString),
    applied,
    ranDemoScript,
    skipped: applied.length === 0 && !ranDemoScript,
  };
}

async function main() {
  const { seedsDir, reset, printSetup } = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const resolvedDir = seedsDir ?? path.join(repoRoot, 'db', 'seeds');
  const demoScriptPath = path.join(repoRoot, 'scripts', 'seed-demo.mjs');
  const connectionString = process.env.MIGRATOR_DATABASE_URL || process.env.DEMO_SEED_DATABASE_URL;

  const summary = await runSeeds({
    connectionString,
    seedsDir: resolvedDir,
    demoScriptPath,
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
