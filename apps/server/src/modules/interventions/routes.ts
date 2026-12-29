import type * as http from 'node:http';
import type * as https from 'node:https';
import type { AppEnv, ErrorEnvelope } from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import type { AuthMiddleware } from '../authz/middleware.js';
import {
  assignIntervention,
  decideAlert,
  getAlertDetail,
  getCohortAlerts,
  getCohortHeatmap,
  getDigestPreview,
  recordFollowUp,
  type AlertDecision,
  type FollowUpOutcome,
} from './service.js';

export interface RegisterInterventionRoutesDeps<TServer extends http.Server | https.Server> {
  readonly pools: DbPools;
  readonly auth: AuthMiddleware<TServer>;
  readonly appEnv: AppEnv;
}

interface CohortAlertsQuery {
  readonly status?: string;
  readonly type?: string;
  readonly concept_id?: string;
  readonly priority?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

interface CohortHeatmapQuery {
  readonly concept_version?: number;
}

interface DecisionBody {
  readonly decision: AlertDecision;
  readonly reason: string;
  readonly snooze_until?: string;
}

interface InterventionBody {
  readonly prescribed_activity: string;
  readonly rationale: string;
  readonly follow_up_due_at?: string;
}

interface FollowUpBody {
  readonly outcome_status: FollowUpOutcome;
  readonly evidence_ids: readonly string[];
  readonly alert_useful: boolean;
  readonly notes?: string;
  readonly mastery_delta_pp?: number;
}

const DECISION_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'reason'],
  properties: {
    decision: { type: 'string', enum: ['acknowledge', 'snooze', 'dismiss', 'reopen'] },
    reason: { type: 'string', minLength: 1, maxLength: 1000 },
    snooze_until: { type: 'string', format: 'date-time' },
  },
} as const;

const INTERVENTION_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['prescribed_activity', 'rationale'],
  properties: {
    prescribed_activity: { type: 'string', minLength: 1, maxLength: 2000 },
    rationale: { type: 'string', minLength: 1, maxLength: 2000 },
    follow_up_due_at: { type: 'string', format: 'date-time' },
  },
} as const;

const FOLLOW_UP_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome_status', 'evidence_ids', 'alert_useful'],
  properties: {
    outcome_status: {
      type: 'string',
      enum: ['recovered', 'persisting', 'missing_follow_up', 'reassigned'],
    },
    evidence_ids: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 128 },
      maxItems: 50,
    },
    alert_useful: { type: 'boolean' },
    notes: { type: 'string', maxLength: 2000 },
    mastery_delta_pp: { type: 'number', minimum: -100, maximum: 100 },
  },
} as const;

function notFoundEnvelope(requestId: string, message: string): ErrorEnvelope {
  return {
    error: {
      code: 'NOT_FOUND',
      message,
      request_id: requestId,
      invalid_fields: [],
    },
  };
}

/**
 * Registers instructor queue, heatmap, case detail, decision, intervention,
 * follow-up, and demo digest-preview routes.
 */
export async function registerInterventionRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  deps: RegisterInterventionRoutesDeps<TServer>,
): Promise<void> {
  const { pools, auth, appEnv } = deps;

  app.get<{ Params: { id: string }; Querystring: CohortAlertsQuery }>(
    '/api/v1/cohorts/:id/alerts',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['instructor'])],
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', maxLength: 64 },
            type: { type: 'string', maxLength: 64 },
            concept_id: { type: 'string', maxLength: 64 },
            priority: { type: 'string', enum: ['low', 'medium', 'high'] },
            cursor: { type: 'string', maxLength: 512 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await getCohortAlerts(pools, ctx.accountId, request.params.id, {
        status: request.query.status,
        type: request.query.type,
        conceptId: request.query.concept_id,
        priority: request.query.priority,
        cursor: request.query.cursor,
        limit: request.query.limit,
      });

      if (!result) {
        return reply.status(404).send(notFoundEnvelope(request.id, 'Cohort not found.'));
      }
      return reply.status(200).send(result);
    },
  );

  app.get<{ Params: { id: string }; Querystring: CohortHeatmapQuery }>(
    '/api/v1/cohorts/:id/heatmap',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['instructor'])],
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            concept_version: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await getCohortHeatmap(
        pools,
        ctx.accountId,
        request.params.id,
        request.query.concept_version,
      );
      if (!result) {
        return reply.status(404).send(notFoundEnvelope(request.id, 'Cohort not found.'));
      }
      return reply.status(200).send(result);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/alerts/:id',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['instructor'])],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const detail = await getAlertDetail(pools, ctx.accountId, request.params.id);
      if (!detail) {
        return reply.status(404).send(notFoundEnvelope(request.id, 'Alert not found.'));
      }
      return reply
        .header('ETag', `W/"v${String(detail.version)}"`)
        .status(200)
        .send(detail);
    },
  );

  app.post<{ Params: { id: string }; Body: DecisionBody }>(
    '/api/v1/alerts/:id/decisions',
    {
      preHandler: [
        auth.requireBrowserSession,
        auth.requireRole(['instructor']),
        auth.requireCsrfAndOrigin,
      ],
      schema: {
        body: DECISION_BODY_SCHEMA,
      },
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await decideAlert(
        pools,
        ctx.accountId,
        ctx.alias,
        request.id,
        request.params.id,
        request.headers['if-match'],
        request.body,
      );
      return reply
        .header('ETag', `W/"v${String(result.version)}"`)
        .status(200)
        .send(result);
    },
  );

  app.post<{ Params: { id: string }; Body: InterventionBody }>(
    '/api/v1/alerts/:id/interventions',
    {
      preHandler: [
        auth.requireBrowserSession,
        auth.requireRole(['instructor']),
        auth.requireCsrfAndOrigin,
      ],
      schema: {
        body: INTERVENTION_BODY_SCHEMA,
      },
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await assignIntervention(
        pools,
        ctx.accountId,
        ctx.alias,
        request.id,
        request.params.id,
        request.headers['if-match'],
        request.body,
      );
      return reply
        .header('ETag', `W/"v${String(result.version)}"`)
        .status(201)
        .send(result);
    },
  );

  app.post<{ Params: { id: string }; Body: FollowUpBody }>(
    '/api/v1/interventions/:id/follow-ups',
    {
      preHandler: [
        auth.requireBrowserSession,
        auth.requireRole(['instructor']),
        auth.requireCsrfAndOrigin,
      ],
      schema: {
        body: FOLLOW_UP_BODY_SCHEMA,
      },
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const result = await recordFollowUp(
        pools,
        ctx.accountId,
        ctx.alias,
        request.id,
        request.params.id,
        request.body,
      );
      return reply.status(201).send(result);
    },
  );

  if (appEnv === 'local_demo' || appEnv === 'test') {
    app.get<{ Params: { id: string } }>(
      '/api/v1/cohorts/:id/digest-preview',
      {
        preHandler: [auth.requireBrowserSession, auth.requireRole(['instructor'])],
      },
      async (request, reply) => {
        const ctx = request.auth!;
        const preview = await getDigestPreview(pools, ctx.accountId, request.params.id);
        if (!preview) {
          return reply.status(404).send(notFoundEnvelope(request.id, 'Cohort not found.'));
        }
        return reply.status(200).send(preview);
      },
    );
  }
}
