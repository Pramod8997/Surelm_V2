import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parsePgUrl } from './bootstrap-db.mjs';

const { Client } = pg;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function parseArgs(argv) {
  let withDb = false;
  let skipDb = false;
  let withE2e = false;

  for (const arg of argv) {
    if (arg === '--with-db') {
      withDb = true;
    } else if (arg === '--skip-db') {
      skipDb = true;
    } else if (arg === '--with-e2e') {
      withE2e = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (withDb && skipDb) {
    throw new Error('Cannot combine --with-db and --skip-db.');
  }
  if (skipDb && withE2e) {
    throw new Error('Cannot combine --skip-db and --with-e2e.');
  }

  return { withDb, skipDb, withE2e };
}

function runCommand(command, args, { env = process.env, shell = false, capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    env,
    shell,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });

  if (result.error) {
    throw result.error;
  }
  return result;
}

function runStepOrFail(label, command, args, options = {}) {
  console.log(`\n==> ${label}`);
  const result = runCommand(command, args, options);
  if (result.status !== 0) {
    throw new Error(`Step failed (${label}) with exit code ${result.status ?? 'unknown'}.`);
  }
}

function runNpmStep(label, npmArgs, env = process.env) {
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && npmExecPath.endsWith('.js')) {
    runStepOrFail(label, process.execPath, [npmExecPath, ...npmArgs], { env });
    return;
  }
  if (process.platform === 'win32') {
    runStepOrFail(label, 'cmd.exe', ['/d', '/c', 'npm', ...npmArgs], { env });
    return;
  }
  runStepOrFail(label, 'npm', npmArgs, { env });
}

function runNodeScript(label, scriptRelPath, scriptArgs = [], env = process.env) {
  runStepOrFail(label, process.execPath, [path.join(REPO_ROOT, scriptRelPath), ...scriptArgs], {
    env,
  });
}

function detectDockerRunner() {
  if (process.platform === 'win32') {
    const wslProbe = runCommand(
      'wsl',
      ['-d', 'Ubuntu', '-u', 'root', 'docker', 'info', '--format', '{{.ServerVersion}}'],
      { capture: true },
    );
    if (wslProbe.status === 0) {
      return {
        label: 'WSL Ubuntu Docker',
        isWsl: true,
        exec: (dockerArgs, opts = {}) =>
          runCommand('wsl', ['-d', 'Ubuntu', '-u', 'root', 'docker', ...dockerArgs], opts),
      };
    }
  }

  const nativeProbe = runCommand('docker', ['info', '--format', '{{.ServerVersion}}'], {
    capture: true,
  });
  if (nativeProbe.status === 0) {
    return {
      label: 'Docker',
      exec: (dockerArgs, opts = {}) => runCommand('docker', dockerArgs, opts),
    };
  }

  return null;
}

async function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback TCP port.')));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function probePostgresQuery(connectionString) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

async function waitForPostgres(dockerRunner, containerName, port, adminUrl) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const ready = dockerRunner.exec(
      [
        'exec',
        containerName,
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        'learntrace',
      ],
      { capture: true },
    );
    if (ready.status === 0 && (await probePostgresQuery(adminUrl))) {
      return;
    }
    await delay(500);
  }
  throw new Error(
    `Timed out waiting for PostgreSQL 16 container "${containerName}" on port ${port}.`,
  );
}

function buildSeedEnv(baseEnv, migratorUrl, totpKey) {
  return {
    ...baseEnv,
    MIGRATOR_DATABASE_URL: migratorUrl,
    DEMO_SEED_DATABASE_URL: migratorUrl,
    APP_ENV: baseEnv.APP_ENV || 'test',
    DEMO_TOTP_ENCRYPTION_KEY: totpKey,
  };
}

function runSeedPhase(seedEnv) {
  runNodeScript(
    'Apply database seeds (as learntrace_migrator)',
    'scripts/seed-db.mjs',
    [],
    seedEnv,
  );
  if (existsSync(path.join(REPO_ROOT, 'scripts', 'seed-demo.mjs'))) {
    runNodeScript(
      'Verify seed-demo clean reset idempotency (--reset)',
      'scripts/seed-demo.mjs',
      ['--reset'],
      seedEnv,
    );
    runNodeScript('Verify seed-demo re-run idempotency', 'scripts/seed-demo.mjs', [], seedEnv);
  }
}

function buildAppRuntimeEnv(baseEnv, databaseUrl, totpKey) {
  const parsed = parsePgUrl(databaseUrl, 'DATABASE_URL');
  if (parsed.username !== 'learntrace_app') {
    throw new Error(
      `Integration and security tests must connect strictly as "learntrace_app", got "${parsed.username}".`,
    );
  }

  const runtimeEnv = { ...baseEnv };
  delete runtimeEnv.ADMIN_DATABASE_URL;
  delete runtimeEnv.POSTGRES_ADMIN_URL;
  delete runtimeEnv.MIGRATOR_DATABASE_URL;
  delete runtimeEnv.DEMO_SEED_DATABASE_URL;

  runtimeEnv.DATABASE_URL = databaseUrl;
  runtimeEnv.APP_ENV = runtimeEnv.APP_ENV || 'test';
  runtimeEnv.HOST = runtimeEnv.HOST || '127.0.0.1';
  runtimeEnv.DEMO_TOTP_ENCRYPTION_KEY = totpKey;
  runtimeEnv.LMS_HMAC_SECRET_LMS01 =
    runtimeEnv.LMS_HMAC_SECRET_LMS01 || randomBytes(24).toString('hex');
  runtimeEnv.SESSION_HASH_PEPPER =
    runtimeEnv.SESSION_HASH_PEPPER || randomBytes(24).toString('hex');

  return runtimeEnv;
}

async function waitForReadyzHttps(port) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = https.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/readyz',
          rejectUnauthorized: false,
          timeout: 1500,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) {
      return;
    }
    await delay(400);
  }
  throw new Error(`Timed out waiting for HTTPS /readyz on 127.0.0.1:${port}`);
}

async function runE2eGate({ appEnv, seedEnv }) {
  runNodeScript('Reset demo dataset before E2E', 'scripts/seed-demo.mjs', ['--reset'], seedEnv);
  runNodeScript('Ensure local loopback TLS certificates', 'scripts/gen-local-certs.mjs');

  const e2ePort = await allocateLoopbackPort();
  const serverEnv = {
    ...appEnv,
    APP_ENV: 'local_demo',
    HOST: '127.0.0.1',
    PORT: String(e2ePort),
    TLS_CERT_PATH: path.join(REPO_ROOT, 'certs', 'localhost.crt'),
    TLS_KEY_PATH: path.join(REPO_ROOT, 'certs', 'localhost.key'),
    DEMO_SEED_DATABASE_URL: seedEnv.MIGRATOR_DATABASE_URL,
  };

  console.log(`\n==> Starting local HTTPS server for E2E on https://127.0.0.1:${e2ePort}`);
  const serverProc = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'apps', 'server', 'dist', 'server.js')],
    {
      cwd: REPO_ROOT,
      env: serverEnv,
      stdio: 'inherit',
    },
  );

  try {
    await waitForReadyzHttps(e2ePort);
    const e2eEnv = {
      ...appEnv,
      E2E_BASE_URL: `https://127.0.0.1:${e2ePort}`,
    };
    runNpmStep('Run Playwright E2E and WCAG 2.2 AA suite', ['run', 'test:e2e'], e2eEnv);
  } finally {
    serverProc.kill();
  }
}

async function runDatabaseGates({ withDb, skipDb, withE2e }) {
  if (skipDb) {
    console.log('\n==> Skipping database gates (--skip-db explicitly set).');
    return;
  }

  const ephemeralTotpKey = process.env.DEMO_TOTP_ENCRYPTION_KEY || randomBytes(32).toString('hex');

  const hasProvidedDb = Boolean(process.env.DATABASE_URL && process.env.MIGRATOR_DATABASE_URL);
  if (hasProvidedDb) {
    if (process.env.ADMIN_DATABASE_URL || process.env.POSTGRES_ADMIN_URL) {
      runNodeScript(
        'Bootstrap database roles (provided ADMIN_DATABASE_URL)',
        'scripts/bootstrap-db.mjs',
        ['--verify-roles'],
      );
    }
    runNodeScript('Run forward-only migrations & verify roles', 'scripts/migrate.mjs', [
      '--verify-roles',
    ]);
    runNodeScript('Verify migration idempotency (re-run)', 'scripts/migrate.mjs', [
      '--verify-roles',
    ]);

    const seedEnv = buildSeedEnv(process.env, process.env.MIGRATOR_DATABASE_URL, ephemeralTotpKey);
    runSeedPhase(seedEnv);

    const appEnv = buildAppRuntimeEnv(process.env, process.env.DATABASE_URL, ephemeralTotpKey);
    runNpmStep('Run integration tests (as learntrace_app)', ['run', 'test:integration'], appEnv);
    runNpmStep('Run security tests (as learntrace_app)', ['run', 'test:security'], appEnv);
    if (withE2e) {
      await runE2eGate({ appEnv, seedEnv });
    }
    return;
  }

  const dockerRunner = detectDockerRunner();
  if (!dockerRunner) {
    const modeNote = withDb
      ? '--with-db was requested'
      : 'DATABASE_URL/MIGRATOR_DATABASE_URL not set';
    throw new Error(
      `PostgreSQL 16 DB gates cannot run (${modeNote}, and Docker is unavailable). Set DATABASE_URL + MIGRATOR_DATABASE_URL, start Docker (WSL Ubuntu or local), or pass --skip-db for static-only checks.`,
    );
  }

  const port = await allocateLoopbackPort();
  const containerName = `learntrace-ci-pg-${process.pid}-${Date.now()}`;
  const adminPw = randomBytes(24).toString('hex');
  const migratorPw = randomBytes(24).toString('hex');
  const appPw = randomBytes(24).toString('hex');

  const adminUrl = `postgres://postgres:${adminPw}@127.0.0.1:${port}/learntrace`;
  const migratorUrl = `postgres://learntrace_migrator:${migratorPw}@127.0.0.1:${port}/learntrace`;
  const appUrl = `postgres://learntrace_app:${appPw}@127.0.0.1:${port}/learntrace`;

  const keepaliveProc = dockerRunner.isWsl
    ? spawn('wsl', ['-d', 'Ubuntu', '-u', 'root', 'sleep', '600'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    : null;

  console.log(
    `\n==> Starting ephemeral PG16 container via ${dockerRunner.label} on 127.0.0.1:${port}`,
  );
  const startRes = dockerRunner.exec(
    [
      'run',
      '--rm',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${port}:5432`,
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      `POSTGRES_PASSWORD=${adminPw}`,
      '-e',
      'POSTGRES_DB=learntrace',
      'postgres:16-alpine',
    ],
    { capture: true },
  );

  if (startRes.status !== 0) {
    if (keepaliveProc) {
      keepaliveProc.kill();
    }
    throw new Error(
      `Failed to start ephemeral postgres:16-alpine container: ${startRes.stderr || startRes.stdout}`,
    );
  }

  try {
    await waitForPostgres(dockerRunner, containerName, port, adminUrl);

    const migrationEnv = {
      ...process.env,
      ADMIN_DATABASE_URL: adminUrl,
      MIGRATOR_DATABASE_URL: migratorUrl,
      DATABASE_URL: appUrl,
    };

    runNodeScript(
      'Bootstrap PG16 roles (learntrace_migrator, learntrace_app)',
      'scripts/bootstrap-db.mjs',
      ['--verify-roles'],
      migrationEnv,
    );
    runNodeScript(
      'Apply migrations as learntrace_migrator',
      'scripts/migrate.mjs',
      ['--verify-roles'],
      migrationEnv,
    );
    runNodeScript(
      'Verify migration idempotency on re-run',
      'scripts/migrate.mjs',
      ['--verify-roles'],
      migrationEnv,
    );
    const seedEnv = buildSeedEnv(migrationEnv, migratorUrl, ephemeralTotpKey);
    runSeedPhase(seedEnv);

    const appEnv = buildAppRuntimeEnv(process.env, appUrl, ephemeralTotpKey);
    runNpmStep(
      'Run integration tests (strictly as learntrace_app)',
      ['run', 'test:integration'],
      appEnv,
    );
    runNpmStep('Run security tests (strictly as learntrace_app)', ['run', 'test:security'], appEnv);
    if (withE2e) {
      await runE2eGate({ appEnv, seedEnv });
    }
  } finally {
    console.log(`\n==> Cleaning up ephemeral container ${containerName}`);
    dockerRunner.exec(['rm', '-f', containerName], { capture: true });
    if (keepaliveProc) {
      keepaliveProc.kill();
    }
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));

  runNpmStep('Typecheck workspaces', ['run', 'typecheck']);
  runNpmStep('Lint workspace', ['run', 'lint']);
  runNpmStep('Check Prettier formatting', ['run', 'format:check']);
  runNpmStep('Run unit tests', ['run', 'test:unit']);
  runNpmStep('Build workspace', ['run', 'build']);
  runNodeScript('Scan web bundle for leaked secrets', 'scripts/check-bundle-secrets.mjs');

  await runDatabaseGates(flags);

  console.log('\n==> Local CI parity checks passed.');
}

main().catch((err) => {
  console.error(`\n[ci-local] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
