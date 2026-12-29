import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type * as http from 'node:http';
import type * as https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import type { AppEnv, ErrorEnvelope } from '@learntrace/shared';
import Fastify, { type FastifyInstance } from 'fastify';

const LOOPBACK_HOST_HEADER_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;

const DEFAULT_WEB_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web/dist',
);

export type AppInstance = FastifyInstance<http.Server> | FastifyInstance<https.Server>;

export interface BuildAppOptions {
  readonly logger?: boolean;
  readonly appEnv?: AppEnv;
  readonly dockerLoopbackPublish?: string;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly webDistDir?: string;
}

/**
 * Validates that an HTTP Host header names a loopback address with an optional valid port.
 */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  const match = LOOPBACK_HOST_HEADER_RE.exec(hostHeader);
  if (!match) {
    return false;
  }
  const portStr = match[1];
  if (portStr === undefined) {
    return true;
  }
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function directoryExists(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

async function configureApp<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  options: BuildAppOptions,
): Promise<FastifyInstance<TServer>> {
  if (options.appEnv === 'local_demo' && options.dockerLoopbackPublish === '127.0.0.1') {
    app.addHook('onRequest', async (request, reply) => {
      if (!isLoopbackHostHeader(request.headers.host)) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'FORBIDDEN_HOST',
            message: 'Host header is not permitted for local demo access.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(403).send(envelope);
      }
    });
  }

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.removeHeader('server');
    reply.removeHeader('x-powered-by');
    return payload;
  });

  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;
  const hasWebDist = directoryExists(webDistDir);
  const hasIndexHtml = hasWebDist && existsSync(path.join(webDistDir, 'index.html'));

  if (hasWebDist) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const urlPath = request.url.split('?')[0] ?? request.url;
    const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
    const isApiOrHealthRoute =
      urlPath === '/api' || urlPath.startsWith('/api/') || urlPath === '/healthz';

    if (hasWebDist && hasIndexHtml && isGetOrHead && !isApiOrHealthRoute) {
      return reply.sendFile('index.html');
    }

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

/**
 * Builds the Fastify HTTP/HTTPS application with security headers, optional TLS, and SPA serving.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<AppInstance> {
  const hasCertPath = options.tlsCertPath !== undefined;
  const hasKeyPath = options.tlsKeyPath !== undefined;
  if (hasCertPath !== hasKeyPath) {
    throw new Error('Both tlsCertPath and tlsKeyPath must be provided together');
  }

  const baseOptions = {
    logger: options.logger ?? false,
    ajv: {
      customOptions: {
        removeAdditional: false,
        allErrors: true,
      },
    },
  };

  if (options.tlsCertPath !== undefined && options.tlsKeyPath !== undefined) {
    const [cert, key] = await Promise.all([
      readFile(options.tlsCertPath),
      readFile(options.tlsKeyPath),
    ]);
    const httpsApp = Fastify({
      ...baseOptions,
      https: { cert, key },
    });
    return configureApp(httpsApp, options);
  }

  const httpApp = Fastify(baseOptions);
  return configureApp(httpApp, options);
}
