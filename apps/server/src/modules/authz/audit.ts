import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

export type AuditDecision = 'allow' | 'deny' | 'conflict' | 'error';

export interface AuditLogEntry {
  readonly requestId: string;
  readonly actorAlias: string;
  readonly action: string;
  readonly resourceRef: string;
  readonly decision: AuditDecision;
  readonly reasonCode: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Appends a tamper-resistant pseudonymous audit record to `audit_logs`.
 * Never log passwords, TOTP secrets, session tokens, cookies, answers, or emails.
 */
export async function recordAuditLog(client: PoolClient, entry: AuditLogEntry): Promise<void> {
  const safeRequestId = UUID_RE.test(entry.requestId) ? entry.requestId : randomUUID();
  await client.query(
    `INSERT INTO audit_logs (
       request_id,
       actor_alias,
       action,
       resource_ref,
       decision,
       reason_code
     ) VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
    [
      safeRequestId,
      entry.actorAlias,
      entry.action,
      entry.resourceRef,
      entry.decision,
      entry.reasonCode,
    ],
  );
}
