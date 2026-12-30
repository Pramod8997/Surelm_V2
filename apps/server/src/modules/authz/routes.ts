import type * as http from 'node:http';
import type * as https from 'node:https';
import type {
  ActorRole,
  AppEnv,
  ErrorEnvelope,
  LoginResponse,
  MeResponse,
  OpsStatusResponse,
} from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { recordAuditLog } from './audit.js';
import { decryptTotpSecret } from './crypto.js';
import { createAuthMiddleware, type AuthMiddleware } from './middleware.js';
import {
  SESSION_COOKIE_NAME,
  createSession,
  revokeSession,
  revokeSessionByToken,
} from './session.js';
import { verifyPassword, verifyTotp } from './totp.js';

interface LoginBody {
  readonly alias: string;
  readonly password: string;
  readonly totp_code: string;
}

interface AccountAuthRow {
  readonly account_id: string;
  readonly alias: string;
  readonly account_type: string;
  readonly status: string;
  readonly demo_password_hash: string | null;
  readonly demo_totp_secret: string | null;
}

interface FailureWindow {
  count: number;
  resetAt: number;
}

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;

const LOGIN_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['alias', 'password', 'totp_code'],
  properties: {
    alias: { type: 'string', minLength: 1, maxLength: 64 },
    password: { type: 'string', minLength: 1, maxLength: 256 },
    totp_code: { type: 'string', pattern: '^\\d{6}$' },
  },
} as const;

export interface RegisterAuthRoutesOptions {
  readonly appEnv: AppEnv;
  readonly pools: DbPools;
  readonly demoTotpEncryptionKey?: string;
  readonly sessionHashPepper: string;
  readonly tlsEnabled: boolean;
}

function createFailureLimiter() {
  const failures = new Map<string, FailureWindow>();

  const prune = (now: number): void => {
    if (failures.size <= 1000) {
      return;
    }
    for (const [key, entry] of failures.entries()) {
      if (entry.resetAt <= now) {
        failures.delete(key);
      }
    }
  };

  return {
    checkBlocked(key: string, now: number): number | null {
      const entry = failures.get(key);
      if (!entry) {
        return null;
      }
      if (entry.resetAt <= now) {
        failures.delete(key);
        return null;
      }
      if (entry.count >= LOGIN_MAX_FAILURES) {
        return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      }
      return null;
    },
    recordFailure(key: string, now: number): void {
      prune(now);
      const entry = failures.get(key);
      if (!entry || entry.resetAt <= now) {
        failures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      } else {
        entry.count += 1;
      }
    },
    clear(key: string): void {
      failures.delete(key);
    },
  };
}

/**
 * Registers core auth, session, and operator status routes.
 */
export function registerAuthRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  options: RegisterAuthRoutesOptions,
): AuthMiddleware<TServer> {
  const { appEnv, pools, demoTotpEncryptionKey, sessionHashPepper, tlsEnabled } = options;
  const auth = createAuthMiddleware<TServer>(pools, sessionHashPepper, tlsEnabled);
  const loginLimiter = createFailureLimiter();

  app.get(
    '/api/v1/me',
    {
      preHandler: [auth.requireBrowserSession],
    },
    async (request): Promise<MeResponse> => {
      const ctx = request.auth!;
      const enrollments = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'auth_bootstrap' },
        async (client) => {
          const res = await client.query<{
            enrollment_id: string;
            source_enrollment_id: string;
            course_code: string;
          }>(
            `SELECT e.enrollment_id, e.source_enrollment_id, co.course_code
             FROM enrollments e
             JOIN course_versions cv ON cv.course_version_id = e.course_version_id
             JOIN courses co ON co.course_id = cv.course_id
             WHERE e.learner_account_id = $1::uuid
               AND e.status = 'active'
             ORDER BY e.source_enrollment_id ASC`,
            [ctx.accountId],
          );
          return res.rows;
        },
      );

      return {
        alias: ctx.alias,
        app_env: appEnv,
        roles: ctx.roles,
        cohorts: ctx.cohorts,
        enrollments,
        scopes: ctx.scopes,
        csrf_token: ctx.csrfToken,
      };
    },
  );

  app.post(
    '/api/v1/session/logout',
    {
      preHandler: [auth.requireBrowserSession, auth.requireCsrfAndOrigin],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      await withRlsTransaction(pools.academicWrites, { role: 'auth_bootstrap' }, async (client) => {
        await revokeSession(client, ctx.sessionId);
        await recordAuditLog(client, {
          requestId: request.id,
          actorAlias: ctx.alias,
          action: 'session.logout',
          resourceRef: `session:${ctx.sessionId}`,
          decision: 'allow',
          reasonCode: 'LOGOUT_OK',
        });
      });

      reply.clearCookie(SESSION_COOKIE_NAME, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
      });
      return reply.status(204).send();
    },
  );

  app.get(
    '/api/v1/ops/status',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['operator'])],
    },
    async (request): Promise<OpsStatusResponse> => {
      const ctx = request.auth!;
      const counts = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'operator', accountId: ctx.accountId },
        async (client) => {
          const res = await client.query<{ status: string; count: string }>(
            `SELECT status, COUNT(*)::text AS count
             FROM processing_jobs
             GROUP BY status`,
          );
          const map: Record<string, number> = {};
          for (const row of res.rows) {
            map[row.status] = Number(row.count);
          }
          return map;
        },
      );

      return {
        status: 'ok',
        database: 'connected',
        queue_counts: counts,
      };
    },
  );

  // Demo loopback login route: strictly omitted in pilot.
  if (appEnv === 'local_demo' || appEnv === 'test') {
    app.post<{ Body: LoginBody }>(
      '/api/v1/session/login',
      {
        schema: {
          body: LOGIN_BODY_SCHEMA,
        },
      },
      async (request, reply) => {
        const { alias, password, totp_code: totpCode } = request.body;
        const limiterKey = `${alias.toLowerCase()}:${request.ip}`;
        const now = Date.now();
        const retryAfter = loginLimiter.checkBlocked(limiterKey, now);

        if (retryAfter !== null) {
          const envelope: ErrorEnvelope = {
            error: {
              code: 'RATE_LIMITED',
              message: 'Too many failed login attempts. Retry later.',
              request_id: request.id,
              invalid_fields: [],
            },
          };
          return reply.header('Retry-After', String(retryAfter)).status(429).send(envelope);
        }

        if (!demoTotpEncryptionKey) {
          const envelope: ErrorEnvelope = {
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Demo authentication is not configured.',
              request_id: request.id,
              invalid_fields: [],
            },
          };
          return reply.status(500).send(envelope);
        }

        const priorSid = request.cookies[SESSION_COOKIE_NAME];

        const outcome = await withRlsTransaction(
          pools.academicWrites,
          { role: 'auth_bootstrap' },
          async (client) => {
            const acctRes = await client.query<AccountAuthRow>(
              `SELECT
                 account_id,
                 alias,
                 account_type,
                 status,
                 demo_password_hash,
                 demo_totp_secret
               FROM accounts
               WHERE alias = $1`,
              [alias],
            );
            const acct = acctRes.rows[0];
            if (
              !acct ||
              acct.account_type !== 'human' ||
              acct.status !== 'active' ||
              !acct.demo_password_hash ||
              !acct.demo_totp_secret
            ) {
              await recordAuditLog(client, {
                requestId: request.id,
                actorAlias: alias,
                action: 'session.login',
                resourceRef: `account:${alias}`,
                decision: 'deny',
                reasonCode: 'INVALID_CREDENTIALS',
              });
              return null;
            }

            const passwordOk = await verifyPassword(acct.demo_password_hash, password);
            let totpOk = false;
            if (passwordOk) {
              try {
                const secret = decryptTotpSecret(acct.demo_totp_secret, demoTotpEncryptionKey);
                totpOk = await verifyTotp(secret, totpCode);
              } catch {
                totpOk = false;
              }
            }

            if (!passwordOk || !totpOk) {
              await recordAuditLog(client, {
                requestId: request.id,
                actorAlias: acct.alias,
                action: 'session.login',
                resourceRef: `account:${acct.account_id}`,
                decision: 'deny',
                reasonCode: 'INVALID_CREDENTIALS',
              });
              return null;
            }

            const rolesRes = await client.query<{ role: ActorRole }>(
              `SELECT DISTINCT role
               FROM grants
               WHERE account_id = $1::uuid
                 AND revoked_at IS NULL
                 AND valid_from <= NOW()
                 AND (valid_until IS NULL OR valid_until > NOW())`,
              [acct.account_id],
            );
            const primaryRole = rolesRes.rows[0]?.role;
            if (!primaryRole) {
              await recordAuditLog(client, {
                requestId: request.id,
                actorAlias: acct.alias,
                action: 'session.login',
                resourceRef: `account:${acct.account_id}`,
                decision: 'deny',
                reasonCode: 'NO_ACTIVE_GRANT',
              });
              return null;
            }

            if (priorSid) {
              await revokeSessionByToken(client, priorSid, sessionHashPepper);
            }

            const created = await createSession(client, acct.account_id, sessionHashPepper);
            await recordAuditLog(client, {
              requestId: request.id,
              actorAlias: acct.alias,
              action: 'session.login',
              resourceRef: `session:${created.sessionId}`,
              decision: 'allow',
              reasonCode: 'LOGIN_OK',
            });

            return {
              alias: acct.alias,
              role: primaryRole,
              rawSid: created.rawSid,
              csrfToken: created.csrfToken,
            };
          },
        );

        if (!outcome) {
          loginLimiter.recordFailure(limiterKey, Date.now());
          const envelope: ErrorEnvelope = {
            error: {
              code: 'INVALID_CREDENTIALS',
              message: 'Invalid alias, password, or verification code.',
              request_id: request.id,
              invalid_fields: [],
            },
          };
          return reply.status(401).send(envelope);
        }

        loginLimiter.clear(limiterKey);

        reply.setCookie(SESSION_COOKIE_NAME, outcome.rawSid, {
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
        });

        const body: LoginResponse = {
          alias: outcome.alias,
          role: outcome.role,
          csrf_token: outcome.csrfToken,
        };
        return reply.status(200).send(body);
      },
    );
  }

  return auth;
}
