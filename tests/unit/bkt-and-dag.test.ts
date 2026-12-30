import { BKT_PARAMS } from '@learntrace/shared';
import { describe, expect, it } from 'vitest';
import {
  applyRetentionDecay,
  classifyConceptState,
  computeElapsedDays,
  stepBkt,
} from '../../apps/server/src/modules/mastery/bkt.js';
import {
  validateConceptDag,
  validateItemConceptWeights,
} from '../../apps/server/src/modules/mastery/dag.js';

describe('Milestone 3 Feature 1: Weighted BKT & Concept DAG validation (Tests 46-51, 55, 57, 70)', () => {
  it('reproduces exact L027 Retrieval strategies trajectory (50.0% -> 80.4% -> 41.9% -> 41.4% -> 28.5% -> 14.5%)', () => {
    const t1 = new Date('2026-12-17T10:00:00.000Z');
    const t2 = new Date('2026-12-18T10:00:00.000Z');

    expect(computeElapsedDays(null, t1)).toBe(0);
    expect(computeElapsedDays(t1, t2)).toBe(1);

    const q1 = stepBkt(BKT_PARAMS.p0, {
      isCorrect: true,
      conceptWeight: 1.0,
      difficulty: 'basic',
      feedbackGiven: true,
      elapsedDays: 0,
    });
    expect(q1.priorAfterDecay).toBeCloseTo(0.5, 6);
    expect(q1.posteriorObs).toBeCloseTo(0.782608695652174, 9);
    expect(q1.nextMastery).toBeCloseTo(0.8043478260869565, 9);

    const q2 = stepBkt(q1.nextMastery, {
      isCorrect: false,
      conceptWeight: 1.0,
      difficulty: 'basic',
      feedbackGiven: true,
      elapsedDays: 0,
    });
    expect(q2.posteriorObs).toBeCloseTo(0.35406698564593303, 9);
    expect(q2.nextMastery).toBeCloseTo(0.41866028708133973, 9);

    const q3 = stepBkt(q2.nextMastery, {
      isCorrect: false,
      conceptWeight: 1.0,
      difficulty: 'advanced',
      feedbackGiven: true,
      elapsedDays: computeElapsedDays(t1, t2),
    });
    expect(q3.priorAfterDecay).toBeCloseTo(0.4144736842105263, 9);
    expect(q3.posteriorObs).toBeCloseTo(0.20538798668177044, 9);
    expect(q3.nextMastery).toBeCloseTo(0.2848488065432672, 6);

    const q4 = stepBkt(q3.nextMastery, {
      isCorrect: false,
      conceptWeight: 1.0,
      difficulty: 'basic',
      feedbackGiven: true,
      elapsedDays: 0,
    });
    expect(q4.posteriorObs).toBeCloseTo(0.050429349842557626, 9);
    expect(q4.nextMastery).toBeCloseTo(0.14538641485830187, 9);
    expect((q4.nextMastery * 100).toFixed(1)).toBe('14.5');
    expect(classifyConceptState(q4.nextMastery, 1, 4)).toBe('struggling');
  });

  it('Tests 46, 51 & 70: classifies n=0/1/2 and unrounded 0.39995 vs 0.40000 thresholds accurately', () => {
    expect(classifyConceptState(0.5, 0, 0)).toBe('unencountered');
    expect(classifyConceptState(0.5, 1, 0)).toBe('insufficient_evidence');
    expect(classifyConceptState(0.8, 1, 1)).toBe('insufficient_evidence');
    expect(classifyConceptState(0.2, 1, 2)).toBe('insufficient_evidence');

    expect(classifyConceptState(0.39995, 1, 3)).toBe('struggling');
    expect(classifyConceptState(0.3999999, 1, 3)).toBe('struggling');
    expect(classifyConceptState(0.4, 1, 3)).toBe('developing');
    expect(classifyConceptState(0.69999, 1, 3)).toBe('developing');
    expect(classifyConceptState(0.7, 1, 3)).toBe('proficient');
    expect(classifyConceptState(0.84999, 1, 3)).toBe('proficient');
    expect(classifyConceptState(0.85, 1, 3)).toBe('mastered');
  });

  it('Tests 49, 50 & 57: applies multi-concept weights, feedback=false, and 60-day retention decay', () => {
    // Test 50: multi-concept advanced error (0.20, 0.30, 0.50) updates proportionally
    const cLow = stepBkt(0.5, {
      isCorrect: false,
      conceptWeight: 0.2,
      difficulty: 'advanced',
      feedbackGiven: false,
      elapsedDays: 0,
    });
    const cMid = stepBkt(0.5, {
      isCorrect: false,
      conceptWeight: 0.3,
      difficulty: 'advanced',
      feedbackGiven: false,
      elapsedDays: 0,
    });
    const cHigh = stepBkt(0.5, {
      isCorrect: false,
      conceptWeight: 0.5,
      difficulty: 'advanced',
      feedbackGiven: false,
      elapsedDays: 0,
    });
    expect(cLow.nextMastery).toBeGreaterThan(cMid.nextMastery);
    expect(cMid.nextMastery).toBeGreaterThan(cHigh.nextMastery);
    expect(cLow.nextMastery).toBe(cLow.posteriorObs);

    // Test 57: 60-day retention decay (R = 0.99)
    expect(applyRetentionDecay(0.8, 60)).toBeCloseTo(0.8 * Math.pow(0.99, 60), 12);
    expect(applyRetentionDecay(0.5, 60)).toBeCloseTo(0.5 * Math.pow(0.99, 60), 12);
    expect(applyRetentionDecay(0.8, 0)).toBe(0.8);
  });

  it('Test 55: validates acyclic AI101 DAG, rejects A -> B -> A cycles, and validates item weights', () => {
    const ai101 = validateConceptDag(
      [
        'embeddings',
        'vector_db',
        'similarity_metrics',
        'retrieval_strategies',
        'rag_fundamentals',
        'advanced_rag',
      ],
      [
        { conceptId: 'vector_db', prerequisiteId: 'embeddings' },
        { conceptId: 'retrieval_strategies', prerequisiteId: 'vector_db' },
        { conceptId: 'retrieval_strategies', prerequisiteId: 'similarity_metrics' },
        { conceptId: 'rag_fundamentals', prerequisiteId: 'retrieval_strategies' },
        { conceptId: 'advanced_rag', prerequisiteId: 'rag_fundamentals' },
      ],
    );
    expect(ai101.valid).toBe(true);
    if (ai101.valid) {
      expect(ai101.order.indexOf('embeddings')).toBeLessThan(ai101.order.indexOf('vector_db'));
      expect(ai101.order.indexOf('vector_db')).toBeLessThan(
        ai101.order.indexOf('retrieval_strategies'),
      );
      expect(ai101.order.indexOf('similarity_metrics')).toBeLessThan(
        ai101.order.indexOf('retrieval_strategies'),
      );
      expect(ai101.order.indexOf('rag_fundamentals')).toBeLessThan(
        ai101.order.indexOf('advanced_rag'),
      );
    }

    const cyclic = validateConceptDag(
      ['A', 'B', 'C'],
      [
        { conceptId: 'B', prerequisiteId: 'A' },
        { conceptId: 'A', prerequisiteId: 'B' },
      ],
    );
    expect(cyclic.valid).toBe(false);
    if (!cyclic.valid) {
      expect(cyclic.cycle.length).toBeGreaterThanOrEqual(2);
    }

    expect(
      validateItemConceptWeights([
        { conceptId: 'embeddings', weight: 0.2 },
        { conceptId: 'vector_db', weight: 0.3 },
        { conceptId: 'retrieval_strategies', weight: 0.5 },
      ]).valid,
    ).toBe(true);

    expect(
      validateItemConceptWeights([
        { conceptId: 'embeddings', weight: 0.4 },
        { conceptId: 'vector_db', weight: 0.5 },
      ]).valid,
    ).toBe(false);

    expect(validateItemConceptWeights([]).valid).toBe(false);
    expect(validateItemConceptWeights([{ conceptId: 'embeddings', weight: 0 }]).valid).toBe(false);
  });
});
