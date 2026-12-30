import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type * as http from 'node:http';
import type * as https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyCookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { API_LIMITS, type AppEnv, type ErrorEnvelope } from '@learntrace/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerConfig } from './config/env.js';
import type { DbPools } from './db/pools.js';
import { registerActivityRoutes } from './modules/activity/routes.js';
import { registerAuthRoutes } from './modules/authz/routes.js';
import { registerCompletionRoutes } from './modules/completion/routes.js';
import { registerDemoRoutes } from './modules/demo/routes.js';
import { registerIngestionRoutes } from './modules/ingestion/routes.js';
import { registerInterventionRoutes } from './modules/interventions/routes.js';

const LOOPBACK_HOST_HEADER_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;

const DEFAULT_WEB_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web/dist',
);

export type AppInstance = FastifyInstance<http.Server> | FastifyInstance<https.Server>;

export interface BuildAppOptions {
  readonly logger?: boolean;
  readonly config?: ServerConfig;
  readonly appEnv?: AppEnv;
  readonly dockerLoopbackPublish?: string;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly webDistDir?: string;
  readonly pools?: DbPools;
  readonly demoTotpEncryptionKey?: string;
  readonly demoSeedDatabaseUrl?: string;
  readonly sessionHashPepper?: string;
  readonly lmsSecrets?: Readonly<Record<string, string>>;
}

export class HttpStatusError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Validates a sort query parameter against a static allowlist to prevent SQL injection.
 */
export function parseSortParam<T extends string>(
  rawSort: string | undefined,
  allowedKeys: readonly T[],
  defaultKey: T,
): T {
  if (rawSort === undefined || rawSort === '') {
    return defaultKey;
  }
  if ((allowedKeys as readonly string[]).includes(rawSort)) {
    return rawSort as T;
  }
  throw new HttpStatusError(400, 'INVALID_SORT_PARAM', 'Invalid sort parameter.');
}

/**
 * Computes the nesting depth of a parsed JSON value, short-circuiting past maxDepth.
 */
export function exceedsJsonDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    if (current.depth > maxDepth) {
      return true;
    }
    if (typeof current.node === 'object' && current.node !== null) {
      if (Array.isArray(current.node)) {
        for (const item of current.node) {
          stack.push({ node: item, depth: current.depth + 1 });
        }
      } else {
        for (const val of Object.values(current.node)) {
          stack.push({ node: val, depth: current.depth + 1 });
        }
      }
    }
  }
  return false;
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
  tlsEnabled: boolean,
): Promise<FastifyInstance<TServer>> {
  const appEnv = options.appEnv ?? options.config?.appEnv ?? 'test';
  const dockerLoopbackPublish =
    options.dockerLoopbackPublish ?? options.config?.dockerLoopbackPublish;
  const demoTotpEncryptionKey =
    options.demoTotpEncryptionKey ?? options.config?.demoTotpEncryptionKey;
  const sessionHashPepper =
    options.sessionHashPepper ??
    options.config?.sessionHashPepper ??
    randomBytes(32).toString('hex');

  if (appEnv === 'local_demo' && dockerLoopbackPublish === '127.0.0.1') {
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

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    global: false,
  });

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

  app.addHook('preValidation', async (request, reply) => {
    if (
      request.body !== undefined &&
      exceedsJsonDepth(request.body, API_LIMITS.maxJsonNestingDepth)
    ) {
      const envelope: ErrorEnvelope = {
        error: {
          code: 'INVALID_JSON_DEPTH',
          message: 'JSON payload exceeds maximum nesting depth.',
          request_id: request.id,
          invalid_fields: [],
        },
      };
      return reply.status(400).send(envelope);
    }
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
      urlPath === '/api' ||
      urlPath.startsWith('/api/') ||
      urlPath === '/healthz' ||
      urlPath === '/readyz';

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
    if (error instanceof HttpStatusError) {
      const envelope: ErrorEnvelope = {
        error: {
          code: error.code,
          message: error.message,
          request_id: request.id,
          invalid_fields: [],
        },
      };
      return reply.status(error.statusCode).send(envelope);
    }

    const statusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 600
        ? error.statusCode
        : 500;

    let code = statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
    let message = statusCode >= 500 ? 'An unexpected error occurred.' : 'Request rejected.';

    if (statusCode === 413) {
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request payload exceeds maximum allowed size.';
    } else if (
      typeof error === 'object' &&
      error !== null &&
      'validation' in error &&
      Array.isArray(error.validation)
    ) {
      code = 'VALIDATION_ERROR';
      message = 'Request validation failed.';
    }

    const envelope: ErrorEnvelope = {
      error: {
        code,
        message,
        request_id: request.id,
        invalid_fields: [],
      },
    };

    return reply.status(statusCode).send(envelope);
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (request, reply) => {
    if (!options.pools) {
      const envelope: ErrorEnvelope = {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Database pools are not configured.',
          request_id: request.id,
          invalid_fields: [],
        },
      };
      return reply.status(503).send(envelope);
    }

    try {
      await options.pools.interactiveReads.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      const envelope: ErrorEnvelope = {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Database is unavailable.',
          request_id: request.id,
          invalid_fields: [],
        },
      };
      return reply.status(503).send(envelope);
    }
  });

  if (options.pools) {
    const auth = registerAuthRoutes(app, {
      appEnv,
      pools: options.pools,
      demoTotpEncryptionKey,
      sessionHashPepper,
      tlsEnabled,
    });
    await registerActivityRoutes(app, {
      pools: options.pools,
      auth,
    });
    await registerCompletionRoutes(app, {
      pools: options.pools,
      auth,
    });
    await registerInterventionRoutes(app, {
      pools: options.pools,
      auth,
      appEnv,
    });
    const lmsSecrets: Record<string, string> = {
      ...(options.config?.lmsSecrets ?? {}),
      ...(options.lmsSecrets ?? {}),
    };
    await registerIngestionRoutes(app, {
      pools: options.pools,
      lmsSecrets,
    });
    if (appEnv === 'local_demo' || appEnv === 'test') {
      await registerDemoRoutes(app, {
        pools: options.pools,
        auth,
        demoSeedDatabaseUrl: options.demoSeedDatabaseUrl ?? options.config?.demoSeedDatabaseUrl,
        demoTotpEncryptionKey,
      });
    }
  }

  return app;
}

/**
 * Builds the Fastify HTTP/HTTPS application with security headers, optional TLS,
 * partitioned DB pools, authz routes, and SPA serving.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<AppInstance> {
  const tlsCertPath = options.tlsCertPath ?? options.config?.tlsCertPath;
  const tlsKeyPath = options.tlsKeyPath ?? options.config?.tlsKeyPath;
  const hasCertPath = tlsCertPath !== undefined;
  const hasKeyPath = tlsKeyPath !== undefined;
  if (hasCertPath !== hasKeyPath) {
    throw new Error('Both tlsCertPath and tlsKeyPath must be provided together');
  }

  const baseOptions = {
    logger: options.logger ?? false,
    bodyLimit: API_LIMITS.maxEventBodyBytes,
    genReqId: () => randomUUID(),
    ajv: {
      customOptions: {
        removeAdditional: false,
        allErrors: true,
      },
    },
  };

  if (tlsCertPath !== undefined && tlsKeyPath !== undefined) {
    const [cert, key] = await Promise.all([readFile(tlsCertPath), readFile(tlsKeyPath)]);
    const httpsApp = Fastify({
      ...baseOptions,
      https: { cert, key },
    });
    return configureApp(httpsApp, options, true);
  }

  const httpApp = Fastify(baseOptions);
  return configureApp(httpApp, options, false);
}
