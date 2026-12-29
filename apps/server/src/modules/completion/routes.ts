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
          const enrRes = await client.query<{
            enrollment_id: string;
            requirement_version: number;
            course_version_id: string;
          }>(
            `SELECT enrollment_id, requirement_version, course_version_id
             FROM enrollments
             WHERE enrollment_id::text = $1 OR source_enrollment_id = $1
             LIMIT 1`,
            [request.params.id],
          );
          const enr = enrRes.rows[0];
          if (!enr) {
            return null;
          }

          const compRes = await client.query<{
            status: CompletionStatus;
            checklist_snapshot: Partial<ChecklistSnapshot>;
          }>(
            `SELECT status, checklist_snapshot
             FROM course_completion
             WHERE enrollment_id = $1::uuid
               AND requirement_version = $2
             LIMIT 1`,
            [enr.enrollment_id, enr.requirement_version],
          );
          const comp = compRes.rows[0];

          return {
            enrollment_id: enr.enrollment_id,
            requirement_version: enr.requirement_version,
            completion_status: comp?.status ?? ('in_progress' as const),
            checklist: {
              lessons_verified: comp?.checklist_snapshot.lessons_verified ?? false,
              quiz_passed: comp?.checklist_snapshot.quiz_passed ?? false,
              assignment_accepted: comp?.checklist_snapshot.assignment_accepted ?? false,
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
