import type * as http from 'node:http';
import type * as https from 'node:https';
import type { ErrorEnvelope } from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import { HttpStatusError } from '../../app.js';
import type { DbPools } from '../../db/pools.js';
import { createLmsHmacMiddleware } from './hmac.js';
import {
  SUPPORTED_EVENT_TYPES,
  getIngestionReceipt,
  ingestLmsEvent,
  ingestRegradeCorrection,
  type CorrectionInput,
  type IngestionEventInput,
} from './service.js';

export interface RegisterIngestionRoutesDeps {
  readonly pools: DbPools;
  readonly lmsSecrets: Readonly<Record<string, string>>;
}

const EVENT_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'event_id',
    'event_type',
    'enrollment_id',
    'course_id',
    'session_id',
    'occurred_at',
    'schema_version',
    'payload',
  ],
  properties: {
    event_id: { type: 'string', minLength: 1, maxLength: 128 },
    event_type: { type: 'string', enum: [...SUPPORTED_EVENT_TYPES] },
    enrollment_id: { type: 'string', minLength: 1, maxLength: 128 },
    course_id: { type: 'string', minLength: 1, maxLength: 128 },
    session_id: { type: 'string', minLength: 1, maxLength: 128 },
    occurred_at: { type: 'string', format: 'date-time' },
    schema_version: { type: 'integer' },
    payload: { type: 'object' },
  },
} as const;

const CORRECTION_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['correction_event_id', 'original_fact_id', 'revision', 'reason', 'replacement'],
  properties: {
    correction_event_id: { type: 'string', minLength: 1, maxLength: 128 },
    original_fact_id: { type: 'string', minLength: 1, maxLength: 128 },
    revision: { type: 'integer', minimum: 2 },
    reason: { type: 'string', minLength: 1, maxLength: 512 },
    replacement: {
      type: 'object',
      additionalProperties: false,
      required: ['is_correct'],
      properties: {
        is_correct: { type: 'boolean' },
      },
    },
  },
} as const;

function mapUnexpectedDbError(err: unknown): never {
  if (err instanceof HttpStatusError) {
    throw err;
  }
  throw new HttpStatusError(503, 'SERVICE_UNAVAILABLE', 'Database is unavailable; safe to retry.');
}

/**
 * Registers signed LMS ingestion, receipt lookup, and regrade correction routes.
 */
export async function registerIngestionRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  deps: RegisterIngestionRoutesDeps,
): Promise<void> {
  const verifyLms = createLmsHmacMiddleware(deps.pools, deps.lmsSecrets);

  await app.register(async (scoped) => {
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      req.rawBody = rawBuffer;
      try {
        const parsed: unknown = JSON.parse(rawBuffer.toString('utf8'));
        done(null, parsed);
      } catch (err) {
        const parseErr = err instanceof Error ? err : new Error('Invalid JSON');
        (parseErr as Error & { statusCode?: number }).statusCode = 400;
        done(parseErr, undefined);
      }
    });

    scoped.post<{ Body: IngestionEventInput }>(
      '/api/v1/integrations/events',
      {
        preHandler: [verifyLms],
        schema: {
          body: EVENT_BODY_SCHEMA,
        },
      },
      async (request, reply) => {
        const lms = request.lmsAuth!;
        let result;
        try {
          result = await ingestLmsEvent(
            deps.pools,
            lms.serviceId,
            lms.accountId,
            request.id,
            request.body,
          );
        } catch (err) {
          mapUnexpectedDbError(err);
        }

        if (result.body.receipt_id === '__CONFLICT__') {
          const envelope: ErrorEnvelope = {
            error: {
              code: 'CONFLICT_PAYLOAD_MISMATCH',
              message: 'Event ID already committed with a different payload.',
              request_id: request.id,
              invalid_fields: [],
            },
          };
          return reply.status(409).send(envelope);
        }

        return reply.status(result.statusCode).send(result.body);
      },
    );

    scoped.get<{ Params: { id: string } }>(
      '/api/v1/integrations/receipts/:id',
      {
        preHandler: [verifyLms],
      },
      async (request, reply) => {
        const lms = request.lmsAuth!;
        let receipt;
        try {
          receipt = await getIngestionReceipt(
            deps.pools,
            lms.serviceId,
            lms.accountId,
            request.params.id,
          );
        } catch (err) {
          mapUnexpectedDbError(err);
        }

        if (!receipt) {
          const envelope: ErrorEnvelope = {
            error: {
              code: 'NOT_FOUND',
              message: 'Receipt not found.',
              request_id: request.id,
              invalid_fields: [],
            },
          };
          return reply.status(404).send(envelope);
        }

        return reply.status(200).send(receipt);
      },
    );

    scoped.post<{ Body: CorrectionInput }>(
      '/api/v1/integrations/corrections',
      {
        preHandler: [verifyLms],
        schema: {
          body: CORRECTION_BODY_SCHEMA,
        },
      },
      async (request, reply) => {
        const lms = request.lmsAuth!;
        let result;
        try {
          result = await ingestRegradeCorrection(
            deps.pools,
            lms.serviceId,
            lms.accountId,
            request.body,
          );
        } catch (err) {
          mapUnexpectedDbError(err);
        }

        return reply.status(result.statusCode).send(result.body);
      },
    );
  });
}
