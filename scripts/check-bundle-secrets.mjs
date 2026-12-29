import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FORBIDDEN_RULES = [
  { id: 'env_demo_totp_key', pattern: /DEMO_TOTP_ENCRYPTION_KEY/g },
  { id: 'env_lms_hmac_secret', pattern: /LMS_HMAC_SECRET/g },
  { id: 'env_migrator_db_url', pattern: /MIGRATOR_DATABASE_URL/g },
  { id: 'env_demo_seed_db_url', pattern: /DEMO_SEED_DATABASE_URL/g },
  { id: 'env_session_hash_pepper', pattern: /SESSION_HASH_PEPPER/g },
  { id: 'pem_private_key', pattern: /PRIVATE KEY/g },
  { id: 'schema_totp_secret', pattern: /totp_secret/g },
  { id: 'schema_demo_password_hash', pattern: /demo_password_hash/g },
  { id: 'db_role_migrator', pattern: /learntrace_migrator/g },
  { id: 'placeholder_app_pw', pattern: /REPLACE_LOCAL_APP_PW/g },
  { id: 'placeholder_mig_pw', pattern: /REPLACE_LOCAL_MIG_PW/g },
  { id: 'placeholder_hmac_secret', pattern: /REPLACE_LOCAL_HMAC_SECRET/g },
  { id: 'placeholder_pepper', pattern: /REPLACE_LOCAL_PEPPER/g },
  { id: 'placeholder_totp_hex', pattern: /REPLACE_32_BYTE_HEX/g },
  {
    id: 'postgres_uri_credentials',
    pattern: /postgres(?:ql)?:\/\/[^/\s'"`]+:[^@\s'"`]+@/gi,
  },
  { id: 'aws_access_key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'github_pat', pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
];

async function collectFiles(dirPath) {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files;
}

export async function scanBundleForSecrets(distDir) {
  const info = await stat(distDir).catch(() => null);
  if (!info || !info.isDirectory()) {
    throw new Error(`Web bundle directory does not exist: ${distDir}`);
  }

  const files = await collectFiles(distDir);
  if (files.length === 0) {
    throw new Error(`Web bundle directory is empty: ${distDir}`);
  }

  const findings = [];

  for (const filePath of files) {
    const content = await readFile(filePath, 'utf8');
    const relPath = path.relative(distDir, filePath).replaceAll('\\', '/');

    for (const rule of FORBIDDEN_RULES) {
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(content);
      if (match) {
        findings.push({
          file: relPath,
          rule: rule.id,
          index: match.index,
        });
      }
    }
  }

  if (findings.length > 0) {
    const details = findings.map((f) => `${f.file} (rule=${f.rule}, offset=${f.index})`).join('; ');
    throw new Error(`Secret scan detected forbidden patterns in web bundle: ${details}`);
  }

  return { scannedFiles: files.length, distDir };
}

function parseArgs(argv) {
  let targetDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dir') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--dir requires a path argument.');
      }
      targetDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { targetDir };
}

async function main() {
  const { targetDir } = parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const distDir = targetDir ?? path.join(repoRoot, 'apps', 'web', 'dist');

  const result = await scanBundleForSecrets(distDir);
  console.log(JSON.stringify({ status: 'ok', scannedFiles: result.scannedFiles }));
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
