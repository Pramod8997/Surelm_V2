import type { ActorRole, CohortSummary } from '@learntrace/shared';
import type { PoolClient } from 'pg';
import { deriveCsrfToken, generateOpaqueToken, hashCsrfToken, hashSessionToken } from './crypto.js';

export const SESSION_COOKIE_NAME = 'lt_sid';
export const SESSION_IDLE_MINUTES = 30;
export const SESSION_ABSOLUTE_HOURS = 8;

export interface CreatedSession {
  readonly sessionId: string;
  readonly rawSid: string;
  readonly csrfToken: string;
}

export interface ValidatedSession {
  readonly sessionId: string;
  readonly accountId: string;
  readonly alias: string;
  readonly csrfToken: string;
  readonly csrfTokenHash: Buffer;
  readonly roles: readonly ActorRole[];
  readonly cohorts: readonly CohortSummary[];
  readonly scopes: readonly string[];
}

interface SessionLookupRow {
  readonly session_id: string;
  readonly account_id: string;
  readonly alias: string;
  readonly csrf_token_hash: Buffer;
}

interface GrantLookupRow {
  readonly role: ActorRole;
  readonly cohort_id: string | null;
  readonly cohort_code: string | null;
  readonly permitted_actions: string[];
}

/**
 * Creates a new server-side session with 30-minute idle and 8-hour absolute expiry.
 */
export async function createSession(
  client: PoolClient,
  accountId: string,
  pepper: string,
): Promise<CreatedSession> {
  const rawSid = generateOpaqueToken(32);
  const csrfToken = deriveCsrfToken(rawSid, pepper);
  const tokenHash = hashSessionToken(rawSid, pepper);
  const csrfTokenHash = hashCsrfToken(csrfToken);

  const res = await client.query<{ session_id: string }>(
    `INSERT INTO sessions (
       account_id,
       token_hash,
       csrf_token_hash,
       idle_expires_at,
       absolute_expires_at
     ) VALUES (
       $1::uuid,
       $2,
       $3,
       NOW() + ($4::text || ' minutes')::interval,
       NOW() + ($5::text || ' hours')::interval
     )
     RETURNING session_id`,
    [
      accountId,
      tokenHash,
      csrfTokenHash,
      String(SESSION_IDLE_MINUTES),
      String(SESSION_ABSOLUTE_HOURS),
    ],
  );

  const sessionId = res.rows[0]?.session_id;
  if (!sessionId) {
    throw new Error('Failed to create session record');
  }

  return { sessionId, rawSid, csrfToken };
}

/**
 * Validates an opaque session token, optionally extending idle expiry (never on heartbeats),
 * and loads active roles, cohorts, and permitted scopes.
 */
export async function validateAndTouchSession(
  client: PoolClient,
  rawSid: string,
  pepper: string,
  extendIdle: boolean,
): Promise<ValidatedSession | null> {
  const tokenHash = hashSessionToken(rawSid, pepper);

  const sessionRes = await client.query<SessionLookupRow>(
    `SELECT
       s.session_id,
       s.account_id,
       a.alias,
       s.csrf_token_hash
     FROM sessions s
     JOIN accounts a ON a.account_id = s.account_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > NOW()
       AND s.absolute_expires_at > NOW()
       AND a.status = 'active'
       AND a.account_type = 'human'`,
    [tokenHash],
  );

  const row = sessionRes.rows[0];
  if (!row) {
    return null;
  }

  if (extendIdle) {
    await client.query(
      `UPDATE sessions
       SET last_auth_activity = NOW(),
           idle_expires_at = LEAST(
             absolute_expires_at,
             NOW() + ($2::text || ' minutes')::interval
           )
       WHERE session_id = $1::uuid
         AND last_auth_activity < NOW() - INTERVAL '30 seconds'`,
      [row.session_id, String(SESSION_IDLE_MINUTES)],
    );
  }

  const grantsRes = await client.query<GrantLookupRow>(
    `SELECT
       g.role,
       g.cohort_id,
       c.cohort_code,
       g.permitted_actions
     FROM grants g
     LEFT JOIN cohorts c ON c.cohort_id = g.cohort_id
     WHERE g.account_id = $1::uuid
       AND g.revoked_at IS NULL
       AND g.valid_from <= NOW()
       AND (g.valid_until IS NULL OR g.valid_until > NOW())`,
    [row.account_id],
  );

  const roleSet = new Set<ActorRole>();
  const cohortMap = new Map<string, CohortSummary>();
  const scopeSet = new Set<string>();

  for (const grant of grantsRes.rows) {
    roleSet.add(grant.role);
    if (grant.cohort_id && grant.cohort_code && !cohortMap.has(grant.cohort_id)) {
      cohortMap.set(grant.cohort_id, {
        cohort_id: grant.cohort_id,
        cohort_code: grant.cohort_code,
      });
    }
    for (const action of grant.permitted_actions) {
      scopeSet.add(action);
    }
  }

  return {
    sessionId: row.session_id,
    accountId: row.account_id,
    alias: row.alias,
    csrfToken: deriveCsrfToken(rawSid, pepper),
    csrfTokenHash: row.csrf_token_hash,
    roles: [...roleSet],
    cohorts: [...cohortMap.values()],
    scopes: [...scopeSet],
  };
}

/**
 * Revokes an active session by session_id.
 */
export async function revokeSession(client: PoolClient, sessionId: string): Promise<void> {
  await client.query(
    `UPDATE sessions
     SET revoked_at = NOW()
     WHERE session_id = $1::uuid
       AND revoked_at IS NULL`,
    [sessionId],
  );
}

/**
 * Revokes an active session by raw session token (e.g., on login rotation).
 */
export async function revokeSessionByToken(
  client: PoolClient,
  rawSid: string,
  pepper: string,
): Promise<void> {
  const tokenHash = hashSessionToken(rawSid, pepper);
  await client.query(
    `UPDATE sessions
     SET revoked_at = NOW()
     WHERE token_hash = $1
       AND revoked_at IS NULL`,
    [tokenHash],
  );
}
