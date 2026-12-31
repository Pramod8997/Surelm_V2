import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootstrapDatabase } from './bootstrap-db.mjs';
import { generateLocalCerts } from './gen-local-certs.mjs';
import { runMigrations } from './migrate.mjs';
import { runSeeds } from './seed-db.mjs';

const { Client } = pg;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function runCommand(command, args, { env = process.env, capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.error) {
    throw result.error;
  }
  return result;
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
        toContainerPath: (winPath) => {
          const normalized = winPath.replaceAll('\\', '/');
          const conv = runCommand(
            'wsl',
            ['-d', 'Ubuntu', '-u', 'root', 'wslpath', '-a', normalized],
            {
              capture: true,
            },
          );
          if (conv.status === 0 && conv.stdout.trim()) {
            return conv.stdout.trim();
          }
          const m = /^([A-Za-z]):\/(.*)$/.exec(normalized);
          if (m) {
            return `/mnt/${m[1].toLowerCase()}/${m[2]}`;
          }
          throw new Error(`wslpath failed for ${winPath}: ${conv.stderr || ''}`);
        },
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
      isWsl: false,
      toContainerPath: (p) => p,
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
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForPostgres(connectionString) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 1500 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch {
      await client.end().catch(() => {});
      await delay(500);
    }
  }
  throw new Error('Timed out waiting for PostgreSQL 16.');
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

async function createLoadTestSessions(appUrl, pepper) {
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  const learners = {};
  let instructor = null;

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.role', 'auth_bootstrap', true)");

    const accountsRes = await client.query(
      `SELECT account_id, alias
       FROM accounts
       WHERE alias = 'INST01' OR alias LIKE 'L___'
       ORDER BY alias ASC`,
    );

    for (const acc of accountsRes.rows) {
      const sid = randomBytes(32).toString('base64url');
      const tokenHash = createHash('sha256').update(`${pepper}:${sid}`, 'utf8').digest();
      const csrf = createHmac('sha256', pepper).update(`csrf:${sid}`, 'utf8').digest('base64url');
      const csrfHash = createHash('sha256').update(csrf, 'utf8').digest();

      await client.query(
        `INSERT INTO sessions (
           account_id, token_hash, csrf_token_hash,
           idle_expires_at, absolute_expires_at
         )
         VALUES ($1::uuid, $2, $3, NOW() + interval '60 minutes', NOW() + interval '8 hours')`,
        [acc.account_id, tokenHash, csrfHash],
      );

      if (acc.alias === 'INST01') {
        instructor = { sid, csrf };
      } else {
        learners[acc.alias] = { sid, csrf };
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }

  return { instructor, learners };
}

async function waitForWorkerDrain(appUrl, timeoutMs = 120_000) {
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.role', 'worker', true)");
      const res = await client.query(
        `SELECT COUNT(*)::text AS remaining
         FROM processing_jobs
         WHERE status IN ('pending', 'running')`,
      );
      await client.query('COMMIT');

      const remaining = Number(res.rows[0]?.remaining ?? '0');
      if (remaining === 0) {
        return;
      }
      await delay(500);
    }
    throw new Error(`Worker queue did not drain within ${timeoutMs}ms.`);
  } finally {
    await client.end();
  }
}

async function runPostLoadSqlAudit(appUrl) {
  const client = new Client({ connectionString: appUrl });
  await client.connect();

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.role', 'worker', true)");

    const unprocRes = await client.query(
      `SELECT COUNT(*)::text AS cnt
       FROM learning_events
       WHERE event_id LIKE 'evt_load_%' AND processed_at IS NULL`,
    );
    const totalLoadEventsRes = await client.query(
      `SELECT COUNT(*)::text AS cnt
       FROM learning_events
       WHERE event_id LIKE 'evt_load_%'`,
    );
    const dupRespRes = await client.query(
      `SELECT COUNT(*)::text AS cnt
       FROM (
         SELECT attempt_pk, item_id, response_revision
         FROM item_responses
         GROUP BY attempt_pk, item_id, response_revision
         HAVING COUNT(*) > 1
       ) dups`,
    );
    const overlapIntervalsRes = await client.query(
      `SELECT COUNT(*)::text AS cnt
       FROM activity_intervals a
       JOIN activity_intervals b
         ON a.learner_account_id = b.learner_account_id
        AND a.interval_id < b.interval_id
        AND a.active_range && b.active_range`,
    );
    const failedJobsRes = await client.query(
      `SELECT COUNT(*)::text AS cnt
       FROM processing_jobs
       WHERE status IN ('failed', 'poisoned')`,
    );
    const lagRes = await client.query(
      `SELECT MAX(EXTRACT(EPOCH FROM (processed_at - received_at)))::float8 AS max_lag_sec
       FROM learning_events
       WHERE event_id LIKE 'evt_load_%' AND processed_at IS NOT NULL`,
    );

    await client.query('COMMIT');

    const audit = {
      totalLoadEvents: Number(totalLoadEventsRes.rows[0]?.cnt ?? '0'),
      lostOrUnprocessedEvents: Number(unprocRes.rows[0]?.cnt ?? '0'),
      duplicateItemResponses: Number(dupRespRes.rows[0]?.cnt ?? '0'),
      overlappingActivityIntervals: Number(overlapIntervalsRes.rows[0]?.cnt ?? '0'),
      failedOrPoisonedJobs: Number(failedJobsRes.rows[0]?.cnt ?? '0'),
      maxEventLagSeconds: lagRes.rows[0]?.max_lag_sec ?? 0,
    };

    if (
      audit.totalLoadEvents < 500 ||
      audit.lostOrUnprocessedEvents !== 0 ||
      audit.duplicateItemResponses !== 0 ||
      audit.overlappingActivityIntervals !== 0 ||
      audit.failedOrPoisonedJobs !== 0 ||
      audit.maxEventLagSeconds > 120
    ) {
      throw new Error(`Post-load SQL integrity audit failed: ${JSON.stringify(audit)}`);
    }

    return audit;
  } finally {
    await client.end();
  }
}

function hasNativeK6() {
  try {
    return runCommand('k6', ['version'], { capture: true }).status === 0;
  } catch {
    return false;
  }
}

function runK6({ dockerRunner, baseUrl, lmsSecret, mode, sessionsRelPath, summaryRelPath }) {
  if (hasNativeK6()) {
    const res = runCommand(
      'k6',
      [
        'run',
        '--insecure-skip-tls-verify',
        `--summary-export=${summaryRelPath}`,
        'tests/load/release-gate-100u.js',
      ],
      {
        env: {
          ...process.env,
          BASE_URL: baseUrl,
          LMS_SECRET: lmsSecret,
          K6_MODE: mode,
          K6_SESSIONS_FILE: sessionsRelPath,
        },
      },
    );
    if (res.status !== 0) {
      throw new Error(`k6 exited with code ${res.status ?? 'unknown'}.`);
    }
    return;
  }

  if (!dockerRunner) {
    throw new Error('Neither native k6 nor Docker is available to run k6.');
  }

  const mountPath = dockerRunner.toContainerPath(REPO_ROOT);
  const res = dockerRunner.exec([
    'run',
    '--rm',
    '--network=host',
    '-v',
    `${mountPath}:/work`,
    '-w',
    '/work',
    '-e',
    `BASE_URL=${baseUrl}`,
    '-e',
    `LMS_SECRET=${lmsSecret}`,
    '-e',
    `K6_MODE=${mode}`,
    '-e',
    `K6_SESSIONS_FILE=/work/${sessionsRelPath.replaceAll('\\', '/')}`,
    'grafana/k6:latest',
    'run',
    '--insecure-skip-tls-verify',
    `--summary-export=/work/${summaryRelPath.replaceAll('\\', '/')}`,
    '/work/tests/load/release-gate-100u.js',
  ]);
  if (res.status !== 0) {
    throw new Error(`Docker k6 exited with code ${res.status ?? 'unknown'}.`);
  }
}

async function main() {
  const mode = process.env.K6_MODE === 'full' ? 'full' : 'gate';
  const dockerRunner = detectDockerRunner();
  const hasProvidedDb = Boolean(process.env.DATABASE_URL && process.env.MIGRATOR_DATABASE_URL);

  let containerName = null;
  let serverContainerName = null;
  let keepaliveProc = null;
  let serverProc = null;

  const totpKey = process.env.DEMO_TOTP_ENCRYPTION_KEY || randomBytes(32).toString('hex');
  const lmsSecret = process.env.LMS_HMAC_SECRET_LMS01 || randomBytes(24).toString('hex');
  const pepper = process.env.SESSION_HASH_PEPPER || randomBytes(24).toString('hex');

  let adminUrl = process.env.ADMIN_DATABASE_URL;
  let migratorUrl = process.env.MIGRATOR_DATABASE_URL;
  let appUrl = process.env.DATABASE_URL;

  const resultsDir = path.join(REPO_ROOT, 'test-results');
  await mkdir(resultsDir, { recursive: true });
  const sessionsRelPath = 'test-results/k6-sessions.json';
  const summaryRelPath = 'test-results/k6-summary.json';
  const sessionsAbsPath = path.join(REPO_ROOT, sessionsRelPath);

  try {
    if (!hasProvidedDb) {
      if (!dockerRunner) {
        throw new Error(
          'PostgreSQL 16 is required: set DATABASE_URL + MIGRATOR_DATABASE_URL or start Docker.',
        );
      }

      const pgPort = await allocateLoopbackPort();
      containerName = `learntrace-load-pg-${process.pid}-${Date.now()}`;
      const adminPw = randomBytes(20).toString('hex');
      const migPw = randomBytes(20).toString('hex');
      const appPw = randomBytes(20).toString('hex');

      adminUrl = `postgres://postgres:${adminPw}@127.0.0.1:${pgPort}/learntrace`;
      migratorUrl = `postgres://learntrace_migrator:${migPw}@127.0.0.1:${pgPort}/learntrace`;
      appUrl = `postgres://learntrace_app:${appPw}@127.0.0.1:${pgPort}/learntrace`;

      if (dockerRunner.isWsl) {
        keepaliveProc = spawn('wsl', ['-d', 'Ubuntu', '-u', 'root', 'sleep', '600'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      }

      const startRes = dockerRunner.exec(
        [
          'run',
          '--rm',
          '-d',
          '--name',
          containerName,
          '--tmpfs',
          '/var/lib/postgresql/data:rw,size=512m',
          '-p',
          `127.0.0.1:${pgPort}:5432`,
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
        throw new Error(`Failed to start PG16: ${startRes.stderr || startRes.stdout}`);
      }
      await waitForPostgres(adminUrl);
      await bootstrapDatabase({ adminUrl, migratorUrl, appUrl });
      await runMigrations({
        connectionString: migratorUrl,
        migrationsDir: path.join(REPO_ROOT, 'db', 'migrations'),
        verifyRoles: true,
      });
    }

    process.env.APP_ENV = 'local_demo';
    process.env.DEMO_TOTP_ENCRYPTION_KEY = totpKey;
    await runSeeds({
      connectionString: migratorUrl,
      seedsDir: path.join(REPO_ROOT, 'db', 'seeds'),
      demoScriptPath: path.join(REPO_ROOT, 'scripts', 'seed-demo.mjs'),
      reset: true,
    });

    await generateLocalCerts({ certsDir: path.join(REPO_ROOT, 'certs') });

    const sessions = await createLoadTestSessions(appUrl, pepper);
    await writeFile(sessionsAbsPath, JSON.stringify(sessions), 'utf8');

    const useDockerServer = !hasNativeK6() && Boolean(dockerRunner?.isWsl);
    const serverPort = await allocateLoopbackPort();
    const pgPortMatch = /:(\d+)\//.exec(appUrl);
    const pgPort = pgPortMatch ? pgPortMatch[1] : '5432';

    if (useDockerServer) {
      const mountPath = dockerRunner.toContainerPath(REPO_ROOT);
      const sharedMountPath = dockerRunner.toContainerPath(
        path.join(REPO_ROOT, 'packages', 'shared'),
      );
      const dockerAppUrl = appUrl.replace(`127.0.0.1:${pgPort}`, `127.0.0.1:${pgPort}`);
      const dockerMigratorUrl = migratorUrl.replace(`127.0.0.1:${pgPort}`, `127.0.0.1:${pgPort}`);
      serverContainerName = `learntrace-load-srv-${process.pid}-${Date.now()}`;
      const srvStartRes = dockerRunner.exec(
        [
          'run',
          '--rm',
          '-d',
          '--name',
          serverContainerName,
          '--network=host',
          '-v',
          `${mountPath}:/work`,
          '-v',
          `${sharedMountPath}:/work/node_modules/@learntrace/shared`,
          '-w',
          '/work',
          '-e',
          'APP_ENV=local_demo',
          '-e',
          'HOST=127.0.0.1',
          '-e',
          `PORT=${serverPort}`,
          '-e',
          'TLS_CERT_PATH=/work/certs/localhost.crt',
          '-e',
          'TLS_KEY_PATH=/work/certs/localhost.key',
          '-e',
          `DATABASE_URL=${dockerAppUrl}`,
          '-e',
          `DEMO_SEED_DATABASE_URL=${dockerMigratorUrl}`,
          '-e',
          `DEMO_TOTP_ENCRYPTION_KEY=${totpKey}`,
          '-e',
          `LMS_HMAC_SECRET_LMS01=${lmsSecret}`,
          '-e',
          `SESSION_HASH_PEPPER=${pepper}`,
          'node:24-alpine',
          'node',
          'apps/server/dist/server.js',
        ],
        { capture: true },
      );
      if (srvStartRes.status !== 0) {
        throw new Error(
          `Failed to start Docker server: ${srvStartRes.stderr || srvStartRes.stdout}`,
        );
      }
    } else {
      const serverEnv = {
        ...process.env,
        APP_ENV: 'local_demo',
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        TLS_CERT_PATH: path.join(REPO_ROOT, 'certs', 'localhost.crt'),
        TLS_KEY_PATH: path.join(REPO_ROOT, 'certs', 'localhost.key'),
        DATABASE_URL: appUrl,
        DEMO_SEED_DATABASE_URL: migratorUrl,
        DEMO_TOTP_ENCRYPTION_KEY: totpKey,
        LMS_HMAC_SECRET_LMS01: lmsSecret,
        SESSION_HASH_PEPPER: pepper,
      };
      delete serverEnv.ADMIN_DATABASE_URL;
      delete serverEnv.MIGRATOR_DATABASE_URL;

      serverProc = spawn(
        process.execPath,
        [path.join(REPO_ROOT, 'apps', 'server', 'dist', 'server.js')],
        {
          cwd: REPO_ROOT,
          env: serverEnv,
          stdio: 'ignore',
        },
      );
    }
    try {
      await waitForReadyzHttps(serverPort);
    } catch (err) {
      if (serverContainerName && dockerRunner) {
        const logs = dockerRunner.exec(['logs', '--tail', '40', serverContainerName], {
          capture: true,
        });
        console.error(logs.stdout || logs.stderr || '(no server container logs)');
      }
      throw err;
    }

    runK6({
      dockerRunner,
      baseUrl: `https://127.0.0.1:${serverPort}`,
      lmsSecret,
      mode,
      sessionsRelPath,
      summaryRelPath,
    });

    await waitForWorkerDrain(appUrl, 120_000);
    const sqlAudit = await runPostLoadSqlAudit(appUrl);
    const summaryRaw = JSON.parse(await readFile(path.join(REPO_ROOT, summaryRelPath), 'utf8'));

    const ingestDuration = summaryRaw.metrics?.['http_req_duration{endpoint:ingest}']?.values;
    const dashboardDuration = summaryRaw.metrics?.['http_req_duration{endpoint:dashboard}']?.values;
    const ingestFailed = summaryRaw.metrics?.['http_req_failed{endpoint:ingest}']?.values;
    const dashboardFailed = summaryRaw.metrics?.['http_req_failed{endpoint:dashboard}']?.values;

    console.log(
      JSON.stringify(
        {
          status: 'ok',
          mode,
          hostSpecs: {
            platform: process.platform,
            cpuCores: os.cpus().length,
            totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
          },
          k6Slis: {
            ingestP95Ms: ingestDuration?.['p(95)'] ?? null,
            dashboardP95Ms: dashboardDuration?.['p(95)'] ?? null,
            ingestFailRate: ingestFailed?.rate ?? null,
            dashboardFailRate: dashboardFailed?.rate ?? null,
          },
          sqlAudit,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(sessionsAbsPath, { force: true }).catch(() => {});
    if (serverProc) {
      serverProc.kill();
    }
    if (serverContainerName && dockerRunner) {
      dockerRunner.exec(['rm', '-f', serverContainerName], { capture: true });
    }
    if (containerName && dockerRunner) {
      dockerRunner.exec(['rm', '-f', containerName], { capture: true });
    }
    if (keepaliveProc) {
      keepaliveProc.kill();
    }
  }
}

main().catch((err) => {
  console.error(`[run-load-test] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
