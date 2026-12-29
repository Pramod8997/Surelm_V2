import type { PoolClient } from 'pg';
import { HttpStatusError } from '../../app.js';

export type SignalQuality = 'verified_interaction' | 'approved_media' | 'accessible_checkpoint';

export interface ActivityOwnerState {
  readonly has_active_lease: boolean;
  readonly enrollment_id: string | null;
  readonly generation: number;
  readonly expires_at: string | null;
  readonly switch_required: boolean;
}

export interface CreditedIntervalUpdate {
  readonly enrollmentId: string;
  readonly creditedSeconds: number;
  readonly lastActiveAt: string;
}

export interface AcquireLeaseResult {
  readonly lease_id: string;
  readonly generation: number;
  readonly expires_at: string;
  readonly engagementUpdate?: CreditedIntervalUpdate;
}

export interface RenewLeaseResult {
  readonly expires_at: string;
  readonly credited_seconds: number;
  readonly capped: boolean;
  readonly enrollmentId: string;
  readonly lastActiveAt: string;
}

interface ActivityOwnerRow {
  readonly lease_id: string;
  readonly enrollment_id: string;
  readonly session_id: string;
  readonly tab_id: string;
  readonly generation: string;
  readonly last_sequence: string;
  readonly last_renewed_at: Date;
  readonly expires_at: Date;
  readonly is_active: boolean;
  readonly server_now: Date;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function computeBoundedSeconds(startAt: Date, endAt: Date): number {
  const deltaSec = Math.max(0, Math.floor((endAt.getTime() - startAt.getTime()) / 1000));
  return Math.min(deltaSec, 90);
}

async function resolveActiveLearnerEnrollmentId(
  client: PoolClient,
  learnerAccountId: string,
  enrollmentRef: string,
): Promise<string> {
  const res = UUID_RE.test(enrollmentRef)
    ? await client.query<{ enrollment_id: string }>(
        `SELECT enrollment_id
         FROM enrollments
         WHERE learner_account_id = $1::uuid
           AND status = 'active'
           AND enrollment_id = $2::uuid
         LIMIT 1`,
        [learnerAccountId, enrollmentRef],
      )
    : await client.query<{ enrollment_id: string }>(
        `SELECT enrollment_id
         FROM enrollments
         WHERE learner_account_id = $1::uuid
           AND status = 'active'
           AND source_enrollment_id = $2
         LIMIT 1`,
        [learnerAccountId, enrollmentRef],
      );

  const enrollmentId = res.rows[0]?.enrollment_id;
  if (!enrollmentId) {
    throw new HttpStatusError(404, 'ENROLLMENT_NOT_FOUND', 'Active learner enrollment not found.');
  }
  return enrollmentId;
}

/**
 * Updates derived learner_engagement_state (must run under worker RLS role).
 */
export async function updateEngagementState(
  client: PoolClient,
  update: CreditedIntervalUpdate,
): Promise<void> {
  if (update.creditedSeconds <= 0) {
    return;
  }
  await client.query(
    `INSERT INTO learner_engagement_state (
       enrollment_id,
       total_valid_seconds,
       last_active_at,
       updated_at
     ) VALUES (
       $1::uuid,
       $2::integer,
       $3::timestamptz,
       NOW()
     )
     ON CONFLICT (enrollment_id) DO UPDATE
       SET total_valid_seconds = learner_engagement_state.total_valid_seconds + EXCLUDED.total_valid_seconds,
           last_active_at = GREATEST(
             COALESCE(learner_engagement_state.last_active_at, EXCLUDED.last_active_at),
             EXCLUDED.last_active_at
           ),
           updated_at = NOW()`,
    [update.enrollmentId, update.creditedSeconds, update.lastActiveAt],
  );
}

async function recordBoundedInterval(
  client: PoolClient,
  params: {
    readonly learnerAccountId: string;
    readonly enrollmentId: string;
    readonly sessionId: string;
    readonly generation: number;
    readonly startAt: Date;
    readonly endAt: Date;
    readonly creditedSeconds: number;
    readonly signalQuality: SignalQuality;
    readonly throwOnOverlap: boolean;
  },
): Promise<CreditedIntervalUpdate | undefined> {
  if (params.endAt.getTime() <= params.startAt.getTime()) {
    return undefined;
  }

  await client.query('SAVEPOINT sp_activity_interval');
  try {
    await client.query(
      `INSERT INTO activity_intervals (
         learner_account_id,
         enrollment_id,
         session_id,
         generation,
         active_range,
         credited_seconds,
         signal_quality,
         compacted
       ) VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::bigint,
         tstzrange($5::timestamptz, $6::timestamptz, '[)'),
         $7::integer,
         $8,
         FALSE
       )`,
      [
        params.learnerAccountId,
        params.enrollmentId,
        params.sessionId,
        String(params.generation),
        params.startAt.toISOString(),
        params.endAt.toISOString(),
        params.creditedSeconds,
        params.signalQuality,
      ],
    );
    await client.query('RELEASE SAVEPOINT sp_activity_interval');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_activity_interval');
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23P01') {
      if (params.throwOnOverlap) {
        throw new HttpStatusError(
          409,
          'INTERVAL_OVERLAP',
          'Overlapping active time interval rejected.',
        );
      }
      return undefined;
    }
    throw err;
  }

  if (params.creditedSeconds <= 0) {
    return undefined;
  }

  return {
    enrollmentId: params.enrollmentId,
    creditedSeconds: params.creditedSeconds,
    lastActiveAt: params.endAt.toISOString(),
  };
}

/**
 * Returns the learner's current server-authoritative activity lease status.
 */
export async function getActivityOwner(
  client: PoolClient,
  learnerAccountId: string,
): Promise<ActivityOwnerState> {
  const res = await client.query<{
    enrollment_id: string;
    generation: string;
    expires_at: Date;
    is_active: boolean;
  }>(
    `SELECT
       enrollment_id,
       generation::text AS generation,
       expires_at,
       (expires_at > NOW()) AS is_active
     FROM activity_owner
     WHERE learner_account_id = $1::uuid`,
    [learnerAccountId],
  );

  const row = res.rows[0];
  if (!row || !row.is_active) {
    return {
      has_active_lease: false,
      enrollment_id: null,
      generation: row ? Number(row.generation) : 0,
      expires_at: null,
      switch_required: false,
    };
  }

  return {
    has_active_lease: true,
    enrollment_id: row.enrollment_id,
    generation: Number(row.generation),
    expires_at: row.expires_at.toISOString(),
    switch_required: true,
  };
}

/**
 * Acquires or takes over the learner's single account-level activity lease under row lock.
 */
export async function acquireOrTakeoverLease(
  client: PoolClient,
  params: {
    readonly learnerAccountId: string;
    readonly sessionId: string;
    readonly enrollmentRef: string;
    readonly tabId: string;
    readonly expectedGeneration?: number;
    readonly takeover: boolean;
  },
): Promise<AcquireLeaseResult> {
  const enrollmentId = await resolveActiveLearnerEnrollmentId(
    client,
    params.learnerAccountId,
    params.enrollmentRef,
  );

  const currentRes = await client.query<ActivityOwnerRow>(
    `SELECT
       lease_id,
       enrollment_id,
       session_id,
       tab_id,
       generation::text AS generation,
       last_sequence::text AS last_sequence,
       last_renewed_at,
       expires_at,
       (expires_at > NOW()) AS is_active,
       NOW() AS server_now
     FROM activity_owner
     WHERE learner_account_id = $1::uuid
     FOR UPDATE`,
    [params.learnerAccountId],
  );

  const current = currentRes.rows[0];
  let engagementUpdate: CreditedIntervalUpdate | undefined;
  if (current && current.is_active) {
    const currentGen = Number(current.generation);
    if (!params.takeover && params.expectedGeneration !== currentGen) {
      throw new HttpStatusError(
        409,
        'LEASE_CONFLICT',
        'An active study lease already exists; explicit takeover is required.',
      );
    }

    const closingEnd =
      current.server_now.getTime() > current.expires_at.getTime()
        ? current.expires_at
        : current.server_now;
    const creditedSeconds = computeBoundedSeconds(current.last_renewed_at, closingEnd);

    engagementUpdate = await recordBoundedInterval(client, {
      learnerAccountId: params.learnerAccountId,
      enrollmentId: current.enrollment_id,
      sessionId: current.session_id,
      generation: currentGen,
      startAt: current.last_renewed_at,
      endAt: closingEnd,
      creditedSeconds,
      signalQuality: 'verified_interaction',
      throwOnOverlap: false,
    });
  }

  const nextGeneration = current ? Number(current.generation) + 1 : 1;

  const upsertRes = await client.query<{ lease_id: string; expires_at: Date }>(
    `INSERT INTO activity_owner (
       learner_account_id,
       lease_id,
       enrollment_id,
       session_id,
       tab_id,
       generation,
       last_sequence,
       acquired_at,
       last_renewed_at,
       expires_at
     ) VALUES (
       $1::uuid,
       gen_random_uuid(),
       $2::uuid,
       $3::uuid,
       $4,
       $5::bigint,
       0,
       NOW(),
       NOW(),
       NOW() + INTERVAL '90 seconds'
     )
     ON CONFLICT (learner_account_id) DO UPDATE
       SET lease_id = gen_random_uuid(),
           enrollment_id = EXCLUDED.enrollment_id,
           session_id = EXCLUDED.session_id,
           tab_id = EXCLUDED.tab_id,
           generation = EXCLUDED.generation,
           last_sequence = 0,
           acquired_at = NOW(),
           last_renewed_at = NOW(),
           expires_at = NOW() + INTERVAL '90 seconds'
     RETURNING lease_id, expires_at`,
    [params.learnerAccountId, enrollmentId, params.sessionId, params.tabId, String(nextGeneration)],
  );

  const created = upsertRes.rows[0];
  if (!created) {
    throw new Error('Failed to upsert activity_owner lease');
  }

  return {
    lease_id: created.lease_id,
    generation: nextGeneration,
    expires_at: created.expires_at.toISOString(),
    engagementUpdate,
  };
}

/**
 * Renews an active lease, bounding credited time by server UTC elapsed time and a 90s idle ceiling.
 */
export async function renewLease(
  client: PoolClient,
  params: {
    readonly learnerAccountId: string;
    readonly sessionId: string;
    readonly leaseId: string;
    readonly generation: number;
    readonly sequence: number;
    readonly signalType: SignalQuality;
    readonly clientElapsedSeconds: number;
  },
): Promise<RenewLeaseResult> {
  const currentRes = await client.query<ActivityOwnerRow>(
    `SELECT
       lease_id,
       enrollment_id,
       session_id,
       tab_id,
       generation::text AS generation,
       last_sequence::text AS last_sequence,
       last_renewed_at,
       expires_at,
       (expires_at > NOW()) AS is_active,
       NOW() AS server_now
     FROM activity_owner
     WHERE learner_account_id = $1::uuid
     FOR UPDATE`,
    [params.learnerAccountId],
  );

  const current = currentRes.rows[0];
  if (
    !current ||
    current.lease_id !== params.leaseId ||
    current.session_id !== params.sessionId ||
    !current.is_active ||
    Number(current.generation) !== params.generation ||
    params.sequence <= Number(current.last_sequence)
  ) {
    throw new HttpStatusError(
      409,
      'LEASE_CONFLICT',
      'Activity lease is expired, superseded, or sequence is stale.',
    );
  }

  const serverDelta = Math.max(
    0,
    Math.floor((current.server_now.getTime() - current.last_renewed_at.getTime()) / 1000),
  );
  const creditedSeconds = Math.min(serverDelta, 90);
  const capped = serverDelta > 90 || params.clientElapsedSeconds > creditedSeconds;

  await recordBoundedInterval(client, {
    learnerAccountId: params.learnerAccountId,
    enrollmentId: current.enrollment_id,
    sessionId: current.session_id,
    generation: params.generation,
    startAt: current.last_renewed_at,
    endAt: current.server_now,
    creditedSeconds,
    signalQuality: params.signalType,
    throwOnOverlap: true,
  });

  const updRes = await client.query<{ expires_at: Date }>(
    `UPDATE activity_owner
     SET last_sequence = $2::bigint,
         last_renewed_at = $3::timestamptz,
         expires_at = $3::timestamptz + INTERVAL '90 seconds'
     WHERE learner_account_id = $1::uuid
     RETURNING expires_at`,
    [params.learnerAccountId, String(params.sequence), current.server_now.toISOString()],
  );

  const updated = updRes.rows[0];
  if (!updated) {
    throw new Error('Failed to update activity_owner lease');
  }

  return {
    expires_at: updated.expires_at.toISOString(),
    credited_seconds: creditedSeconds,
    capped,
    enrollmentId: current.enrollment_id,
    lastActiveAt: current.server_now.toISOString(),
  };
}

/**
 * Closes and deletes the learner's active lease after crediting any final bounded interval.
 */
export async function closeLease(
  client: PoolClient,
  params: {
    readonly learnerAccountId: string;
    readonly leaseId: string;
    readonly expectedGeneration?: number;
  },
): Promise<CreditedIntervalUpdate | undefined> {
  const currentRes = await client.query<ActivityOwnerRow>(
    `SELECT
       lease_id,
       enrollment_id,
       session_id,
       tab_id,
       generation::text AS generation,
       last_sequence::text AS last_sequence,
       last_renewed_at,
       expires_at,
       (expires_at > NOW()) AS is_active,
       NOW() AS server_now
     FROM activity_owner
     WHERE learner_account_id = $1::uuid
     FOR UPDATE`,
    [params.learnerAccountId],
  );

  const current = currentRes.rows[0];
  if (!current || current.lease_id !== params.leaseId) {
    throw new HttpStatusError(404, 'LEASE_NOT_FOUND', 'Activity lease not found.');
  }

  if (
    params.expectedGeneration !== undefined &&
    Number(current.generation) !== params.expectedGeneration
  ) {
    throw new HttpStatusError(409, 'LEASE_CONFLICT', 'Activity lease generation mismatch.');
  }

  let engagementUpdate: CreditedIntervalUpdate | undefined;
  if (current.is_active && current.server_now.getTime() > current.last_renewed_at.getTime()) {
    const creditedSeconds = computeBoundedSeconds(current.last_renewed_at, current.server_now);
    engagementUpdate = await recordBoundedInterval(client, {
      learnerAccountId: params.learnerAccountId,
      enrollmentId: current.enrollment_id,
      sessionId: current.session_id,
      generation: Number(current.generation),
      startAt: current.last_renewed_at,
      endAt: current.server_now,
      creditedSeconds,
      signalQuality: 'verified_interaction',
      throwOnOverlap: false,
    });
  }

  await client.query(`DELETE FROM activity_owner WHERE learner_account_id = $1::uuid`, [
    params.learnerAccountId,
  ]);
  return engagementUpdate;
}
