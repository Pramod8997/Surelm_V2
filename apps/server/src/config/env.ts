import { APP_ENVS, type AppEnv } from '@learntrace/shared';
import { z } from 'zod';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/;

export const POOL_LIMITS = Object.freeze({
  academicWritesMax: 8,
  interactiveReadsMax: 8,
  workerMax: 4,
  workerConcurrency: 2,
} as const);

export type PoolLimits = typeof POOL_LIMITS;

export interface ServerConfig {
  readonly appEnv: AppEnv;
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly demoTotpEncryptionKey?: string;
  readonly lmsHmacSecretLms01?: string;
  readonly lmsHmacSecretLms02?: string;
  readonly lmsSecrets: Readonly<Record<string, string>>;
  readonly demoSeedDatabaseUrl?: string;
  readonly sessionHashPepper?: string;
  readonly dockerLoopbackPublish?: string;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly pools: PoolLimits;
}

const rawEnvSchema = z.object({
  APP_ENV: z.enum(APP_ENVS),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) {
        return 8443;
      }
      const trimmed = val.trim();
      if (trimmed.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'PORT must not be empty',
        });
        return z.NEVER;
      }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        ctx.addIssue({
          code: 'custom',
          message: 'PORT must be an integer between 1 and 65535',
        });
        return z.NEVER;
      }
      return parsed;
    }),
  DATABASE_URL: z
    .string()
    .trim()
    .refine(
      (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
      'DATABASE_URL must be a postgres:// or postgresql:// connection URI',
    ),
  DEMO_TOTP_ENCRYPTION_KEY: z.string().trim().optional(),
  DEMO_SEED_DATABASE_URL: z.string().optional(),
  LMS_HMAC_SECRET_LMS01: z.string().trim().min(1).optional(),
  LMS_HMAC_SECRET_LMS02: z.string().trim().min(1).optional(),
  SESSION_HASH_PEPPER: z.string().trim().min(1).optional(),
  DOCKER_LOOPBACK_PUBLISH: z.string().trim().optional(),
  TLS_CERT_PATH: z.string().trim().min(1).optional(),
  TLS_KEY_PATH: z.string().trim().min(1).optional(),
});

/**
 * Validates server runtime environment variables and enforces fail-fast safety invariants.
 */
export function parseServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const result = rawEnvSchema.safeParse(env);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid server configuration: ${summary}`);
  }

  const parsed = result.data;

  if (parsed.APP_ENV === 'local_demo') {
    if (!LOOPBACK_HOSTS.has(parsed.HOST) && parsed.DOCKER_LOOPBACK_PUBLISH !== '127.0.0.1') {
      throw new Error(
        'APP_ENV=local_demo requires loopback HOST (127.0.0.1, ::1, localhost) unless DOCKER_LOOPBACK_PUBLISH=127.0.0.1',
      );
    }

    if (
      parsed.DEMO_TOTP_ENCRYPTION_KEY === undefined ||
      !HEX_64_PATTERN.test(parsed.DEMO_TOTP_ENCRYPTION_KEY)
    ) {
      throw new Error(
        'APP_ENV=local_demo requires DEMO_TOTP_ENCRYPTION_KEY to be a 64-character hex string (32 bytes)',
      );
    }
  } else if (
    parsed.DEMO_SEED_DATABASE_URL !== undefined &&
    parsed.DEMO_SEED_DATABASE_URL.trim().length > 0
  ) {
    throw new Error('DEMO_SEED_DATABASE_URL is forbidden when APP_ENV is not local_demo');
  }

  const hasCertPath = parsed.TLS_CERT_PATH !== undefined;
  const hasKeyPath = parsed.TLS_KEY_PATH !== undefined;
  if (hasCertPath !== hasKeyPath) {
    throw new Error('TLS_CERT_PATH and TLS_KEY_PATH must both be set together or both omitted');
  }

  const lmsSecrets: Record<string, string> = {};
  if (parsed.LMS_HMAC_SECRET_LMS01) {
    lmsSecrets['LMS-01'] = parsed.LMS_HMAC_SECRET_LMS01;
  }
  if (parsed.LMS_HMAC_SECRET_LMS02) {
    lmsSecrets['LMS-02'] = parsed.LMS_HMAC_SECRET_LMS02;
  }

  return {
    appEnv: parsed.APP_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    demoTotpEncryptionKey: parsed.DEMO_TOTP_ENCRYPTION_KEY,
    lmsHmacSecretLms01: parsed.LMS_HMAC_SECRET_LMS01,
    lmsHmacSecretLms02: parsed.LMS_HMAC_SECRET_LMS02,
    lmsSecrets,
    demoSeedDatabaseUrl: parsed.DEMO_SEED_DATABASE_URL,
    sessionHashPepper: parsed.SESSION_HASH_PEPPER,
    dockerLoopbackPublish: parsed.DOCKER_LOOPBACK_PUBLISH,
    tlsCertPath: parsed.TLS_CERT_PATH,
    tlsKeyPath: parsed.TLS_KEY_PATH,
    pools: POOL_LIMITS,
  };
}
