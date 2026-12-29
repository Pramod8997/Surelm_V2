import type { PoolClient } from 'pg';

interface UncompactedIntervalRow {
  readonly interval_id: string;
  readonly learner_account_id: string;
  readonly enrollment_id: string;
  readonly session_id: string;
  readonly generation: string;
  readonly range_start: Date;
  readonly range_end: Date;
  readonly credited_seconds: number;
  readonly signal_quality: string;
}

export interface CompactionSummary {
  readonly compactedGroups: number;
  readonly compactedRowsDeleted: number;
  readonly compactedRowsInserted: number;
}

const FIVE_MINUTES_MS = 300_000;

/**
 * Merges sequential uncompacted activity intervals into <= 5-minute summary windows
 * while conserving exact credited_seconds.
 */
export async function compactActivityIntervals(
  client: PoolClient,
  learnerAccountId?: string,
): Promise<CompactionSummary> {
  const res = await client.query<UncompactedIntervalRow>(
    `SELECT
       interval_id,
       learner_account_id,
       enrollment_id,
       session_id,
       generation::text AS generation,
       lower(active_range) AS range_start,
       upper(active_range) AS range_end,
       credited_seconds,
       signal_quality
     FROM activity_intervals
     WHERE compacted = FALSE
       AND ($1::uuid IS NULL OR learner_account_id = $1::uuid)
     ORDER BY
       learner_account_id ASC,
       enrollment_id ASC,
       session_id ASC,
       generation ASC,
       lower(active_range) ASC`,
    [learnerAccountId ?? null],
  );

  const rows = res.rows;
  if (rows.length === 0) {
    return { compactedGroups: 0, compactedRowsDeleted: 0, compactedRowsInserted: 0 };
  }

  const groups: UncompactedIntervalRow[][] = [];
  let currentGroup: UncompactedIntervalRow[] = [];
  let currentCreditedSum = 0;

  for (const row of rows) {
    const first = currentGroup[0];
    const last = currentGroup[currentGroup.length - 1];

    const sameBucket =
      first !== undefined &&
      last !== undefined &&
      first.learner_account_id === row.learner_account_id &&
      first.enrollment_id === row.enrollment_id &&
      first.session_id === row.session_id &&
      first.generation === row.generation &&
      first.signal_quality === row.signal_quality &&
      last.range_end.getTime() === row.range_start.getTime() &&
      row.range_end.getTime() - first.range_start.getTime() <= FIVE_MINUTES_MS &&
      currentCreditedSum + row.credited_seconds <= 300;

    if (sameBucket) {
      currentGroup.push(row);
      currentCreditedSum += row.credited_seconds;
    } else {
      if (currentGroup.length > 0) {
        groups.push(currentGroup);
      }
      currentGroup = [row];
      currentCreditedSum = row.credited_seconds;
    }
  }

  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  let compactedGroups = 0;
  let compactedRowsDeleted = 0;
  let compactedRowsInserted = 0;

  for (const group of groups) {
    if (group.length < 2) {
      continue;
    }

    const first = group[0]!;
    const last = group[group.length - 1]!;
    const ids = group.map((g) => g.interval_id);
    const totalCredited = group.reduce((acc, g) => acc + g.credited_seconds, 0);

    await client.query(`DELETE FROM activity_intervals WHERE interval_id = ANY($1::uuid[])`, [ids]);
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
         TRUE
       )`,
      [
        first.learner_account_id,
        first.enrollment_id,
        first.session_id,
        first.generation,
        first.range_start.toISOString(),
        last.range_end.toISOString(),
        totalCredited,
        first.signal_quality,
      ],
    );

    compactedGroups += 1;
    compactedRowsDeleted += ids.length;
    compactedRowsInserted += 1;
  }

  return { compactedGroups, compactedRowsDeleted, compactedRowsInserted };
}
