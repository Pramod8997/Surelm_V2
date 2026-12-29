import { spawnSync } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const OPENSSL_CONFIG = `[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = localhost
O = SureLM LearnTrace Local Demo

[v3_req]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = localhost
IP.1 = 127.0.0.1
IP.2 = ::1
`;

function parseArgs(argv) {
  let force = false;
  let certsDir = path.join(REPO_ROOT, 'certs');

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--dir requires a path argument.');
      }
      certsDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { force, certsDir };
}

function validateCertPair(certPem, keyPem) {
  const cert = new X509Certificate(certPem);
  const key = createPrivateKey(keyPem);

  const minExpiryMs = Date.now() + 24 * 60 * 60 * 1000;
  if (cert.validToDate.getTime() <= minExpiryMs) {
    return { valid: false, reason: 'Certificate is expired or expires within 24 hours.' };
  }

  if (!cert.checkPrivateKey(key)) {
    return { valid: false, reason: 'Certificate public key does not match private key.' };
  }

  const san = cert.subjectAltName ?? '';
  const hasDns = san.includes('DNS:localhost');
  const hasIpv4 = san.includes('IP Address:127.0.0.1');
  const hasIpv6 = san.includes('IP Address:0:0:0:0:0:0:0:1') || san.includes('IP Address:::1');

  if (!hasDns || !hasIpv4 || !hasIpv6) {
    return {
      valid: false,
      reason: `Certificate SAN missing required loopback entries (got "${san}").`,
    };
  }

  return { valid: true, san, validTo: cert.validTo };
}

async function readExistingValidCert(certPath, keyPath) {
  try {
    const [certPem, keyPem] = await Promise.all([readFile(certPath), readFile(keyPath)]);
    const check = validateCertPair(certPem, keyPem);
    return check.valid ? check : null;
  } catch {
    return null;
  }
}

function findOpensslRunner() {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe',
    );
  }

  for (const bin of candidates) {
    const probe = spawnSync(bin, ['version'], { encoding: 'utf8', stdio: 'pipe' });
    if (probe.status === 0) {
      return {
        type: 'native',
        run: (args) => spawnSync(bin, args, { encoding: 'utf8', stdio: 'pipe' }),
      };
    }
  }

  if (process.platform === 'win32') {
    const wslProbe = spawnSync('wsl', ['-d', 'Ubuntu', '-u', 'root', 'openssl', 'version'], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (wslProbe.status === 0) {
      return {
        type: 'wsl',
        toRunnerPath: (winPath) => {
          const conv = spawnSync('wsl', ['-d', 'Ubuntu', '-u', 'root', 'wslpath', '-a', winPath], {
            encoding: 'utf8',
            stdio: 'pipe',
          });
          if (conv.status !== 0) {
            throw new Error(`wslpath conversion failed for ${winPath}`);
          }
          return conv.stdout.trim();
        },
        run: (args) =>
          spawnSync('wsl', ['-d', 'Ubuntu', '-u', 'root', 'openssl', ...args], {
            encoding: 'utf8',
            stdio: 'pipe',
          }),
      };
    }
  }

  throw new Error(
    'OpenSSL executable not found in PATH, Git for Windows, or WSL Ubuntu. Install OpenSSL to generate local TLS certificates.',
  );
}

export async function generateLocalCerts({ certsDir, force = false }) {
  const certPath = path.join(certsDir, 'localhost.crt');
  const keyPath = path.join(certsDir, 'localhost.key');

  if (!force) {
    const existing = await readExistingValidCert(certPath, keyPath);
    if (existing) {
      return {
        action: 'skipped_valid',
        certPath,
        keyPath,
        san: existing.san,
        validTo: existing.validTo,
      };
    }
  }

  const openssl = findOpensslRunner();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'learntrace-certs-'));

  try {
    const tempConf = path.join(tempDir, 'openssl.cnf');
    const tempCert = path.join(tempDir, 'localhost.crt');
    const tempKey = path.join(tempDir, 'localhost.key');

    await writeFile(tempConf, OPENSSL_CONFIG, 'utf8');

    const mapPath = (p) => (openssl.type === 'wsl' ? openssl.toRunnerPath(p) : p);
    const res = openssl.run([
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-sha256',
      '-days',
      '365',
      '-nodes',
      '-keyout',
      mapPath(tempKey),
      '-out',
      mapPath(tempCert),
      '-config',
      mapPath(tempConf),
      '-extensions',
      'v3_req',
    ]);

    if (res.status !== 0) {
      throw new Error(`OpenSSL certificate generation failed: ${res.stderr || res.stdout}`);
    }

    const [certPem, keyPem] = await Promise.all([readFile(tempCert), readFile(tempKey)]);
    const verification = validateCertPair(certPem, keyPem);
    if (!verification.valid) {
      throw new Error(`Generated certificate failed validation: ${verification.reason}`);
    }

    await mkdir(certsDir, { recursive: true });
    await writeFile(keyPath, keyPem);
    await writeFile(certPath, certPem);
    await chmod(keyPath, 0o600).catch(() => {});
    await chmod(certPath, 0o644).catch(() => {});

    return {
      action: 'generated',
      certPath,
      keyPath,
      san: verification.san,
      validTo: verification.validTo,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const { force, certsDir } = parseArgs(process.argv.slice(2));
  const result = await generateLocalCerts({ certsDir, force });
  console.log(JSON.stringify({ status: 'ok', ...result }));
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
