import { describe, expect, it } from 'vitest';
import { classifyCohortItemBaseline } from '../../apps/server/src/modules/cohort/service.js';
import { countDistinctQualifyingSessions } from '../../apps/server/src/modules/detection/midnight.js';

describe('Milestone 3 Feature 2 unit tests: Cohort Normalization & Midnight Guardrail', () => {
  it('Tests 52 & 53: classifies N<20 as uncertain and enforces strict > max(0.35, expected_fail_rate)', () => {
    // Test 52: 19 learners (10 failures = 52.6%) -> uncertain
    const n19 = classifyCohortItemBaseline(19, 10, 0.2);
    expect(n19.baselineStatus).toBe('uncertain');
    expect(n19.failureRate).toBeCloseTo(10 / 19, 12);

    // Test 53: 7/20 = 0.35 -> normal (strictly > 0.35 required)
    const n20Fail7 = classifyCohortItemBaseline(20, 7, 0.2);
    expect(n20Fail7.baselineStatus).toBe('normal');
    expect(n20Fail7.failureRate).toBeCloseTo(0.35, 12);

    // Test 53: 8/20 = 0.40 -> suspect_content
    const n20Fail8 = classifyCohortItemBaseline(20, 8, 0.2);
    expect(n20Fail8.baselineStatus).toBe('suspect_content');
    expect(n20Fail8.failureRate).toBeCloseTo(0.4, 12);

    // Respects higher expected_fail_rate and cleared_by_reviewer override
    expect(classifyCohortItemBaseline(20, 8, 0.45).baselineStatus).toBe('normal');
    expect(classifyCohortItemBaseline(20, 8, 0.2, true).baselineStatus).toBe('normal');
  });

  it('Test 69: treats continuous midnight-crossing sitting (23:55 -> 23:58 -> 00:03) as 1 session', () => {
    const continuousResponses = [
      { occurredAt: new Date('2026-11-10T23:55:00-05:00'), sessionId: 'S_MIDNIGHT' },
      { occurredAt: new Date('2026-11-10T23:58:00-05:00'), sessionId: 'S_MIDNIGHT' },
      { occurredAt: new Date('2026-11-11T00:03:00-05:00'), sessionId: 'S_MIDNIGHT' },
    ];
    const continuousIntervals = [
      {
        startAt: new Date('2026-11-10T23:50:00-05:00'),
        endAt: new Date('2026-11-11T00:10:00-05:00'),
      },
    ];

    expect(
      countDistinctQualifyingSessions(continuousResponses, continuousIntervals, 'America/New_York'),
    ).toBe(1);

    // Even without intervals, < 4h across midnight with same session is 1 sitting
    expect(countDistinctQualifyingSessions(continuousResponses, [], 'America/New_York')).toBe(1);

    // Distinct local dates separated by a verified >= 90s lease break -> 2 sessions
    const twoDayResponses = [
      { occurredAt: new Date('2026-11-10T23:55:00-05:00'), sessionId: 'S_DAY1' },
      { occurredAt: new Date('2026-11-11T08:05:00-05:00'), sessionId: 'S_DAY2' },
    ];
    const twoDayIntervals = [
      {
        startAt: new Date('2026-11-10T23:50:00-05:00'),
        endAt: new Date('2026-11-10T23:59:00-05:00'),
      },
      {
        startAt: new Date('2026-11-11T08:00:00-05:00'),
        endAt: new Date('2026-11-11T08:15:00-05:00'),
      },
    ];
    expect(
      countDistinctQualifyingSessions(twoDayResponses, twoDayIntervals, 'America/New_York'),
    ).toBe(2);

    // Same day with distinct sessions separated by >= 4 hours -> 2 sessions
    const sameDayTwoSessions = [
      { occurredAt: new Date('2026-11-10T09:00:00-05:00'), sessionId: 'S_MORNING' },
      { occurredAt: new Date('2026-11-10T13:30:00-05:00'), sessionId: 'S_AFTERNOON' },
    ];
    expect(countDistinctQualifyingSessions(sameDayTwoSessions, [], 'America/New_York')).toBe(2);
  });
});
