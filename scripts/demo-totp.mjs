import { createDecipheriv } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as otplib from 'otplib';
import pg from 'pg';

const { Client } = pg;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function decryptSecret(encryptedValue, keyHex) {
  const parts = encryptedValue.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted TOTP secret format.');
  }
  const [, ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new Error('Incomplete encrypted TOTP secret components.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(keyHex, 'hex'),
    Buffer.from(ivB64, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

async function main() {
  const appEnv = process.env.APP_ENV || 'local_demo';
  if (appEnv !== 'local_demo' && appEnv !== 'test') {
    throw new Error(`Refusing to print demo TOTP codes under APP_ENV="${appEnv}".`);
  }
  const connectionString = process.env.DEMO_SEED_DATABASE_URL || process.env.MIGRATOR_DATABASE_URL;
  const keyHex = process.env.DEMO_TOTP_ENCRYPTION_KEY;
  if (!connectionString) {
    throw new Error('DEMO_SEED_DATABASE_URL or MIGRATOR_DATABASE_URL must be set.');
  }
  if (!keyHex || !HEX_64_RE.test(keyHex)) {
    throw new Error('DEMO_TOTP_ENCRYPTION_KEY must be a 64-character hex string.');
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    const res = await client.query(
      `SELECT alias, demo_totp_secret
       FROM accounts
       WHERE alias IN ('INST01', 'INST02', 'L027', 'OPS01')
         AND demo_totp_secret IS NOT NULL
       ORDER BY alias ASC`,
    );
    for (const row of res.rows) {
      const secret = decryptSecret(row.demo_totp_secret, keyHex);
      const code = await otplib.generate({ secret });
      console.log(`${row.alias}  code=${code}  secret=${secret}`);
    }
  } finally {
    await client.end();
  }
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
