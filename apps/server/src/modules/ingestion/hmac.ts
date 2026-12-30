import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ErrorEnvelope } from '@learntrace/shared';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { SESSION_COOKIE_NAME } from '../authz/session.js';

export interface LmsAuthContext {
  readonly serviceId: string;
  readonly accountId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
    lmsAuth?: LmsAuthContext;
  }
}

const TIMESTAMP_WINDOW_SECONDS = 300;
const EPOCH_SECONDS_RE = /^\d+$/;
const SIGNATURE_RE = /^v1=([0-9a-f]{64})$/i;
const SERVICE_GRANT_CACHE_TTL_MS = 10_000;

function sendLmsError(
  reply: FastifyReply,
  request: FastifyRequest,
  statusCode: number,
  code: string,
  message: string,
) {
  const envelope: ErrorEnvelope = {
    error: {
      code,
      message,
      request_id: request.id,
      invalid_fields: [],
    },
  };
  return reply.status(statusCode).send(envelope);
}

function getSingleHeader(request: FastifyRequest, name: string): string | null {
  const val = request.headers[name];
  if (typeof val !== 'string' || val.trim().length === 0) {
    return null;
  }
  return val.trim();
}

/**
 * Builds the preHandler hook that enforces LMS service HMAC-SHA256 authentication,
 * ±300s timestamp freshness, and single-use nonce persistence in PostgreSQL.
 */
export function createLmsHmacMiddleware(
  pools: DbPools,
  lmsSecrets: Readonly<Record<string, string>>,
): preHandlerHookHandler {
  const serviceAccountCache = new Map<string, { accountId: string; expiresAt: number }>();

  return async (request, reply) => {
    if (request.cookies[SESSION_COOKIE_NAME]) {
      return sendLmsError(
        reply,
        request,
        403,
        'FORBIDDEN_BROWSER_AUTH',
        'Browser session authentication is not permitted on integration routes.',
      );
    }

    const serviceId = getSingleHeader(request, 'x-lms-service-id');
    const timestampRaw = getSingleHeader(request, 'x-lms-timestamp');
    const nonce = getSingleHeader(request, 'x-lms-nonce');
    const signatureRaw = getSingleHeader(request, 'x-lms-signature');

    if (!serviceId || !timestampRaw || !nonce || !signatureRaw || nonce.length > 128) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_SERVICE',
        'Missing or malformed LMS authentication headers.',
      );
    }

    if (!EPOCH_SECONDS_RE.test(timestampRaw)) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_TIMESTAMP',
        'Invalid LMS timestamp header.',
      );
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const requestTs = Number(timestampRaw);
    if (
      !Number.isSafeInteger(requestTs) ||
      Math.abs(nowSeconds - requestTs) > TIMESTAMP_WINDOW_SECONDS
    ) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_TIMESTAMP',
        'LMS timestamp outside allowed freshness window.',
      );
    }

    const sigMatch = SIGNATURE_RE.exec(signatureRaw);
    const sigHex = sigMatch?.[1];
    if (!sigHex) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_SIGNATURE',
        'Malformed LMS signature header.',
      );
    }

    const secret = lmsSecrets[serviceId];
    if (!secret) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_SERVICE',
        'Unknown LMS service identifier.',
      );
    }

    const rawBody = request.rawBody ?? Buffer.alloc(0);
    const expectedSig = createHmac('sha256', secret)
      .update(`${timestampRaw}.${nonce}.`, 'utf8')
      .update(rawBody)
      .digest();
    const providedSig = Buffer.from(sigHex, 'hex');

    if (expectedSig.length !== providedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
      return sendLmsError(
        reply,
        request,
        401,
        'UNAUTHORIZED_SIGNATURE',
        'Invalid LMS HMAC signature.',
      );
    }

    const nowMs = Date.now();
    const cachedService = serviceAccountCache.get(serviceId);
    let serviceAccountId: string | null =
      cachedService && cachedService.expiresAt > nowMs ? cachedService.accountId : null;

    if (!serviceAccountId) {
      try {
        serviceAccountId = await withRlsTransaction(
          pools.academicWrites,
          { role: 'auth_bootstrap' },
          async (client) => {
            const res = await client.query<{ account_id: string }>(
              `SELECT a.account_id
               FROM accounts a
               JOIN grants g ON g.account_id = a.account_id
               WHERE a.alias = $1
                 AND a.account_type = 'service'
                 AND a.status = 'active'
                 AND g.role = 'lms_service'
                 AND g.revoked_at IS NULL
                 AND g.valid_from <= NOW()
                 AND (g.valid_until IS NULL OR g.valid_until > NOW())
               LIMIT 1`,
              [serviceId],
            );
            return res.rows[0]?.account_id ?? null;
          },
        );
      } catch {
        return sendLmsError(
          reply,
          request,
          503,
          'SERVICE_UNAVAILABLE',
          'Database is temporarily unavailable.',
        );
      }
      if (serviceAccountId) {
        serviceAccountCache.set(serviceId, {
          accountId: serviceAccountId,
          expiresAt: nowMs + SERVICE_GRANT_CACHE_TTL_MS,
        });
      }
    }

    if (!serviceAccountId) {
      return sendLmsError(
        reply,
        request,
        403,
        'FORBIDDEN_SERVICE',
        'LMS service account lacks an active grant.',
      );
    }

    let nonceAccepted = false;
    try {
      nonceAccepted = await withRlsTransaction(
        pools.academicWrites,
        { role: 'lms_service', accountId: serviceAccountId, serviceId },
        async (client) => {
          const res = await client.query<{ nonce: string }>(
            `INSERT INTO lms_nonces (source_id, nonce, expires_at)
             VALUES ($1, $2, NOW() + INTERVAL '10 minutes')
             ON CONFLICT (source_id, nonce) DO NOTHING
             RETURNING nonce`,
            [serviceId, nonce],
          );
          return (res.rowCount ?? 0) > 0;
        },
      );
    } catch {
      return sendLmsError(
        reply,
        request,
        503,
        'SERVICE_UNAVAILABLE',
        'Database is temporarily unavailable.',
      );
    }

    if (!nonceAccepted) {
      return sendLmsError(
        reply,
        request,
        401,
        'REPLAYED_NONCE',
        'LMS nonce has already been used.',
      );
    }

    request.lmsAuth = {
      serviceId,
      accountId: serviceAccountId,
    };
  };
}
