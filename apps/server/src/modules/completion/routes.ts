import type * as http from 'node:http';
import type * as https from 'node:https';
import type { ErrorEnvelope } from '@learntrace/shared';
import type { FastifyInstance } from 'fastify';
import type { DbPools } from '../../db/pools.js';
import { withRlsTransaction } from '../../db/rls.js';
import type { AuthMiddleware } from '../authz/middleware.js';
import type { ChecklistSnapshot, CompletionStatus } from './service.js';

interface ProgressParams {
  readonly id: string;
}

/**
 * Registers versioned enrollment progress and completion checklist endpoints.
 */
export async function registerCompletionRoutes<TServer extends http.Server | https.Server>(
  app: FastifyInstance<TServer>,
  deps: {
    readonly pools: DbPools;
    readonly auth: AuthMiddleware<TServer>;
  },
): Promise<void> {
  const { pools, auth } = deps;

  app.get<{ Params: ProgressParams }>(
    '/api/v1/enrollments/:id/progress',
    {
      preHandler: [auth.requireBrowserSession, auth.requireRole(['learner', 'instructor'])],
    },
    async (request, reply) => {
      const ctx = request.auth!;
      const rlsRole = ctx.roles.includes('instructor') ? 'instructor' : 'learner';

      const progress = await withRlsTransaction(
        pools.interactiveReads,
        { role: rlsRole, accountId: ctx.accountId },
        async (client) => {
          const res = await client.query<{
            enrollment_id: string;
            requirement_version: number;
            status: CompletionStatus | null;
            checklist_snapshot: Partial<ChecklistSnapshot> | null;
          }>(
            `SELECT e.enrollment_id,
                    e.requirement_version,
                    cc.status,
                    cc.checklist_snapshot
             FROM enrollments e
             LEFT JOIN course_completion cc
               ON cc.enrollment_id = e.enrollment_id
              AND cc.requirement_version = e.requirement_version
             WHERE e.enrollment_id::text = $1 OR e.source_enrollment_id = $1
             LIMIT 1`,
            [request.params.id],
          );
          const row = res.rows[0];
          if (!row) {
            return null;
          }

          return {
            enrollment_id: row.enrollment_id,
            requirement_version: row.requirement_version,
            completion_status: row.status ?? ('in_progress' as const),
            checklist: {
              lessons_verified: row.checklist_snapshot?.lessons_verified ?? false,
              quiz_passed: row.checklist_snapshot?.quiz_passed ?? false,
              assignment_accepted: row.checklist_snapshot?.assignment_accepted ?? false,
            },
            as_of: new Date().toISOString(),
          };
        },
      );

      if (!progress) {
        const envelope: ErrorEnvelope = {
          error: {
            code: 'NOT_FOUND',
            message: 'Enrollment not found.',
            request_id: request.id,
            invalid_fields: [],
          },
        };
        return reply.status(404).send(envelope);
      }

      return reply.status(200).send(progress);
    },
  );
}
