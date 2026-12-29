import type * as http from 'node:http';
import type * as https from 'node:https';
import { API_LIMITS, type ErrorEnvelope } from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import type { AuthMiddleware } from '../authz/middleware.js';
import {
  acquireOrTakeoverLease,
  closeLease,
  getActivityOwner,
  renewLease,
  updateEngagementState,
  type SignalQuality,
} from './service.js';

interface AcquireLeaseBody {
  readonly enrollment_id: string;
  readonly tab_id: string;
  readonly expected_generation?: number;
  readonly takeover?: boolean;
}

interface RenewLeaseBody {
  readonly generation: number;
  readonly sequence: number;
  readonly signal_type: SignalQuality;
  readonly client_elapsed_seconds: number;
}

interface LeaseParams {
  readonly id: string;
}

interface CloseLeaseBody {
  readonly generation?: number;
}

interface CloseLeaseQuery {
  readonly generation?: number;
}

const ACQUIRE_LEASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['enrollment_id', 'tab_id'],
  properties: {
    enrollment_id: { type: 'string', minLength: 1, maxLength: 128 },
    tab_id: { type: 'string', minLength: 1, maxLength: 128 },
    expected_generation: { type: 'integer', minimum: 0 },
    takeover: { type: 'boolean' },
  },
} as const;

const RENEW_LEASE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['generation', 'sequence', 'signal_type', 'client_elapsed_seconds'],
  properties: {
    generation: { type: 'integer', minimum: 1 },
    sequence: { type: 'integer', minimum: 1 },
    signal_type: {
      type: 'string',
      enum: ['verified_interaction', 'approved_media', 'accessible_checkpoint'],
    },
    client_elapsed_seconds: { type: 'integer', minimum: 0 },
  },
} as const;

const LEASE_PARAMS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'string', format: 'uuid' },
  },
} as const;

function createRenewalRateLimiter() {
  const buckets = new Map<string, number[]>();
  const windowMs = 60_000;

  return {
    consume(accountId: string, now: number): number | null {
      const timestamps = buckets.get(accountId) ?? [];
      const recent = timestamps.filter((ts) => now - ts < windowMs);
      if (recent.length >= API_LIMITS.activityRenewalsPerMinute) {
        buckets.set(accountId, recent);
        const oldest = recent[0] ?? now;
        return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      }
      recent.push(now);
      buckets.set(accountId, recent);
      return null;
    },
  };
}

/**
 * Registers server-authoritative activity ownership and heartbeat renewal routes.
 */
export async function registerActivityRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  deps: {
    readonly pools: DbPools;
    readonly auth: AuthMiddleware<TServer>;
  },
): Promise<void> {
  const { pools, auth } = deps;
  const renewalLimiter = createRenewalRateLimiter();

  app.get(
    '/api/v1/activity/owner',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['learner'])],
    },
    async (request) => {
      const ctx = request.auth!;
      return withRlsTransaction(
        pools.interactiveReads,
        { role: 'learner', accountId: ctx.accountId },
        (client) => getActivityOwner(client, ctx.accountId),
      );
    },
  );

  app.post<{ Body: AcquireLeaseBody }>(
    '/api/v1/activity/leases',
    {
      schema: { body: ACQUIRE_LEASE_SCHEMA },
      preHandler: [
        auth.requireBrowserSession,
        auth.requireCsrfAndOrigin,
        auth.requireRole(['learner']),
      ],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'learner', accountId: ctx.accountId },
        (client) =>
          acquireOrTakeoverLease(client, {
            learnerAccountId: ctx.accountId,
            sessionId: ctx.sessionId,
            enrollmentRef: request.body.enrollment_id,
            tabId: request.body.tab_id,
            expectedGeneration: request.body.expected_generation,
            takeover: request.body.takeover ?? false,
          }),
      );
      if (result.engagementUpdate) {
        const update = result.engagementUpdate;
        await withRlsTransaction(pools.worker, { role: 'worker' }, (client) =>
          updateEngagementState(client, update),
        );
      }
      return reply.status(201).send({
        lease_id: result.lease_id,
        generation: result.generation,
        expires_at: result.expires_at,
      });
    },
  );

  app.post<{ Params: LeaseParams; Body: RenewLeaseBody }>(
    '/api/v1/activity/leases/:id/renew',
    {
      schema: {
        params: LEASE_PARAMS_SCHEMA,
        body: RENEW_LEASE_SCHEMA,
      },
      preHandler: [
        auth.requireBrowserSession,
        auth.requireCsrfAndOrigin,
        auth.requireRole(['learner']),
      ],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const retryAfter = renewalLimiter.consume(ctx.accountId, Date.now());
      if (retryAfter !== null) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'RATE_LIMITED',
            message: 'Activity renewal rate limit exceeded.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.header('Retry-After', String(retryAfter)).status(429).send(envelope);
      }

      const result = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'learner', accountId: ctx.accountId },
        (client) =>
          renewLease(client, {
            learnerAccountId: ctx.accountId,
            sessionId: ctx.sessionId,
            leaseId: request.params.id,
            generation: request.body.generation,
            sequence: request.body.sequence,
            signalType: request.body.signal_type,
            clientElapsedSeconds: request.body.client_elapsed_seconds,
          }),
      );
      if (result.credited_seconds > 0) {
        await withRlsTransaction(pools.worker, { role: 'worker' }, (client) =>
          updateEngagementState(client, {
            enrollmentId: result.enrollmentId,
            creditedSeconds: result.credited_seconds,
            lastActiveAt: result.lastActiveAt,
          }),
        );
      }
      return {
        expires_at: result.expires_at,
        credited_seconds: result.credited_seconds,
        capped: result.capped,
      };
    },
  );

  app.delete<{
    Params: LeaseParams;
    Body: CloseLeaseBody | undefined;
    Querystring: CloseLeaseQuery;
  }>(
    '/api/v1/activity/leases/:id',
    {
      schema: {
        params: LEASE_PARAMS_SCHEMA,
      },
      preHandler: [
        auth.requireBrowserSession,
        auth.requireCsrfAndOrigin,
        auth.requireRole(['learner']),
      ],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const expectedGeneration = request.body?.generation ?? request.query?.generation;

      const engagementUpdate = await withRlsTransaction(
        pools.interactiveReads,
        { role: 'learner', accountId: ctx.accountId },
        (client) =>
          closeLease(client, {
            learnerAccountId: ctx.accountId,
            leaseId: request.params.id,
            expectedGeneration,
          }),
      );
      if (engagementUpdate) {
        await withRlsTransaction(pools.worker, { role: 'worker' }, (client) =>
          updateEngagementState(client, engagementUpdate),
        );
      }
      return reply.status(204).send();
    },
  );
}
