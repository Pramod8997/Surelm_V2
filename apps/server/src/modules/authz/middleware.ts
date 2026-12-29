import type * as http from 'node:http';
import type * as https from 'node:https';
import type { ActorRole, CohortSummary, ErrorEnvelope } from '@learntrace/shared';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import { hashCsrfToken, timingSafeEqualBytes } from './crypto.js';
import { SESSION_COOKIE_NAME, validateAndTouchSession } from './session.js';

export interface AuthContext {
  readonly accountId: string;
  readonly alias: string;
  readonly sessionId: string;
  readonly csrfToken: string;
  readonly csrfTokenHash: Buffer;
  readonly roles: readonly ActorRole[];
  readonly cohorts: readonly CohortSummary[];
  readonly scopes: readonly string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

function sendError(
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

export interface AuthMiddleware<TServer extends http.Server | https.Server> {
  readonly requireBrowserSession: preHandlerHookHandler<TServer>;
  readonly requireCsrfAndOrigin: preHandlerHookHandler<TServer>;
  readonly requireRole: (allowedRoles: readonly ActorRole[]) => preHandlerHookHandler<TServer>;
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Builds Fastify preHandler hooks for browser session auth, CSRF/Origin checks, and RBAC.
 */
export function createAuthMiddleware<TServer extends http.Server | https.Server>(
  pools: DbPools,
  pepper: string,
  tlsEnabled: boolean,
): AuthMiddleware<TServer> {
  const requireBrowserSession: preHandlerHookHandler<TServer> = async (request, reply) => {
    const rawSid = request.cookies[SESSION_COOKIE_NAME];
    if (!rawSid) {
      return sendError(reply, request, 401, 'UNAUTHORIZED', 'Authentication is required.');
    }

    const urlPath = request.url.split('?')[0] ?? request.url;
    // Activity heartbeats MUST NOT extend authentication idle timeout (Test 62).
    const extendIdle = !urlPath.startsWith('/api/v1/activity/');

    const session = await withRlsTransaction(
      pools.interactiveReads,
      { role: 'auth_bootstrap' },
      (client) => validateAndTouchSession(client, rawSid, pepper, extendIdle),
    );

    if (!session) {
      return sendError(reply, request, 401, 'UNAUTHORIZED', 'Session is invalid or expired.');
    }

    request.auth = {
      accountId: session.accountId,
      alias: session.alias,
      sessionId: session.sessionId,
      csrfToken: session.csrfToken,
      csrfTokenHash: session.csrfTokenHash,
      roles: session.roles,
      cohorts: session.cohorts,
      scopes: session.scopes,
    };
  };

  const requireCsrfAndOrigin: preHandlerHookHandler<TServer> = async (request, reply) => {
    if (!STATE_CHANGING_METHODS.has(request.method)) {
      return;
    }

    const originHeader = request.headers.origin;
    const hostHeader = request.headers.host;
    if (!originHeader || !hostHeader) {
      return sendError(reply, request, 403, 'FORBIDDEN_ORIGIN', 'Missing Origin or Host header.');
    }

    const expectedOrigins = new Set<string>([`https://${hostHeader}`]);
    if (!tlsEnabled) {
      expectedOrigins.add(`http://${hostHeader}`);
    }

    if (!expectedOrigins.has(originHeader)) {
      return sendError(reply, request, 403, 'FORBIDDEN_ORIGIN', 'Cross-origin mutation rejected.');
    }

    const csrfHeader = request.headers['x-csrf-token'];
    const rawCsrf = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
    if (!rawCsrf || !request.auth) {
      return sendError(reply, request, 403, 'FORBIDDEN_CSRF', 'Missing or invalid CSRF token.');
    }

    const providedHash = hashCsrfToken(rawCsrf);
    if (!timingSafeEqualBytes(providedHash, request.auth.csrfTokenHash)) {
      return sendError(reply, request, 403, 'FORBIDDEN_CSRF', 'Missing or invalid CSRF token.');
    }
  };

  const requireRole = (allowedRoles: readonly ActorRole[]): preHandlerHookHandler<TServer> => {
    return async (request, reply) => {
      const roles = request.auth?.roles ?? [];
      const permitted = roles.some((role) => allowedRoles.includes(role));
      if (!permitted) {
        return sendError(reply, request, 403, 'FORBIDDEN', 'Insufficient permissions.');
      }
    };
  };

  return {
    requireBrowserSession,
    requireCsrfAndOrigin,
    requireRole,
  };
}
