const LEASE_BREAK_MS = 90_000;
const MS_PER_HOUR = 3_600_000;

export interface QualifyingResponseTiming {
  readonly occurredAt: Date;
  readonly sessionId: string;
}

export interface ActivityIntervalWindow {
  readonly startAt: Date;
  readonly endAt: Date;
}

function toLocalDateKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function hasVerifiedLeaseBreak(
  prevAt: Date,
  currAt: Date,
  sortedIntervals: ReadonlyArray<ActivityIntervalWindow>,
  sessionBreakMs: number,
): boolean {
  const startMs = prevAt.getTime();
  const endMs = currAt.getTime();

  if (sortedIntervals.length === 0) {
    return endMs - startMs >= sessionBreakMs;
  }

  const overlapping = sortedIntervals.filter(
    (iv) => iv.endAt.getTime() >= startMs && iv.startAt.getTime() <= endMs,
  );

  if (overlapping.length === 0) {
    return endMs - startMs >= LEASE_BREAK_MS;
  }

  const first = overlapping[0]!;
  if (first.startAt.getTime() - startMs >= LEASE_BREAK_MS) {
    return true;
  }

  let maxCoveredEnd = first.endAt.getTime();
  for (let i = 1; i < overlapping.length; i += 1) {
    const iv = overlapping[i]!;
    if (iv.startAt.getTime() - maxCoveredEnd >= LEASE_BREAK_MS) {
      return true;
    }
    if (iv.endAt.getTime() > maxCoveredEnd) {
      maxCoveredEnd = iv.endAt.getTime();
    }
  }

  return endMs - maxCoveredEnd >= LEASE_BREAK_MS;
}

/**
 * Counts distinct qualifying learning sessions/days across ordered item responses.
 * Splits a sitting only when consecutive responses have either:
 * 1) distinct `sessionId`s separated by `>= sessionBreakHours`, OR
 * 2) distinct `timeZone` calendar dates separated by a verified lease break (`>= 90s`
 *    gap in `activity_intervals`, or `>= sessionBreakHours` when no intervals exist).
 */
export function countDistinctQualifyingSessions(
  responses: ReadonlyArray<QualifyingResponseTiming>,
  intervals: ReadonlyArray<ActivityIntervalWindow>,
  timeZone: string,
  sessionBreakHours = 4,
): number {
  if (responses.length === 0) {
    return 0;
  }

  const sortedResponses = [...responses].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  const sortedIntervals = [...intervals].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const sessionBreakMs = sessionBreakHours * MS_PER_HOUR;

  let sessions = 1;
  for (let i = 1; i < sortedResponses.length; i += 1) {
    const prev = sortedResponses[i - 1]!;
    const curr = sortedResponses[i]!;
    const deltaMs = curr.occurredAt.getTime() - prev.occurredAt.getTime();

    const distinctSessionWithBreak = prev.sessionId !== curr.sessionId && deltaMs >= sessionBreakMs;
    const distinctLocalDate =
      toLocalDateKey(prev.occurredAt, timeZone) !== toLocalDateKey(curr.occurredAt, timeZone);
    const distinctDateWithLeaseBreak =
      distinctLocalDate &&
      hasVerifiedLeaseBreak(prev.occurredAt, curr.occurredAt, sortedIntervals, sessionBreakMs);

    if (distinctSessionWithBreak || distinctDateWithLeaseBreak) {
      sessions += 1;
    }
  }

  return sessions;
}
