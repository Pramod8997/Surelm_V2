import helmet from '@fastify/helmet';
import type { ErrorEnvelope } from '@learntrace/shared';
import Fastify, { type FastifyInstance } from 'fastify';

export interface BuildAppOptions {
  readonly logger?: boolean;
}

/**
 * Builds the Fastify HTTP application with baseline security headers and health endpoint.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    ajv: {
      customOptions: {
        removeAdditional: false,
        allErrors: true,
      },
    },
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.removeHeader('server');
    reply.removeHeader('x-powered-by');
    return payload;
  });

  app.setNotFoundHandler((request, reply) => {
    const envelope: ErrorEnvelope = {
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        request_id: request.id,
        invalid_fields: [],
      },
    };
    return reply.status(404).send(envelope);
  });

  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 600
        ? error.statusCode
        : 500;

    const envelope: ErrorEnvelope = {
      error: {
        code: statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
        message: statusCode >= 500 ? 'An unexpected error occurred.' : 'Request rejected.',
        request_id: request.id,
        invalid_fields: [],
      },
    };

    return reply.status(statusCode).send(envelope);
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  return app;
}
