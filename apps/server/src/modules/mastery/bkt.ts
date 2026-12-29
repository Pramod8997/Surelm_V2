import { BKT_PARAMS } from '@learntrace/shared';

export type ItemDifficulty = 'basic' | 'intermediate' | 'advanced';

export type ConceptStateLabel =
  | 'unencountered'
  | 'insufficient_evidence'
  | 'struggling'
  | 'developing'
  | 'proficient'
  | 'mastered';

export interface BktObservationInput {
  readonly isCorrect: boolean;
  readonly conceptWeight: number;
  readonly difficulty: ItemDifficulty;
  readonly feedbackGiven: boolean;
  readonly elapsedDays: number;
}

export interface BktStepResult {
  readonly priorAfterDecay: number;
  readonly posteriorObs: number;
  readonly nextMastery: number;
}

const MS_PER_DAY = 86_400_000;
const PROB_EPSILON = 1e-12;

function clampProbability(p: number): number {
  if (!Number.isFinite(p)) {
    return BKT_PARAMS.p0;
  }
  return Math.min(1 - PROB_EPSILON, Math.max(PROB_EPSILON, p));
}

/**
 * Computes non-negative fractional UTC days elapsed between two observation timestamps.
 */
export function computeElapsedDays(prevObservedAt: Date | null, currentObservedAt: Date): number {
  if (prevObservedAt === null) {
    return 0;
  }
  return Math.max(0, (currentObservedAt.getTime() - prevObservedAt.getTime()) / MS_PER_DAY);
}

/**
 * Applies daily exponential retention decay R^d to a mastery probability.
 */
export function applyRetentionDecay(masteryP: number, elapsedDays: number): number {
  if (elapsedDays <= 0) {
    return masteryP;
  }
  return masteryP * Math.pow(BKT_PARAMS.R, elapsedDays);
}

/**
 * Executes one weighted-likelihood BKT update step in IEEE-754 double precision.
 */
export function stepBkt(masteryP: number, obs: BktObservationInput): BktStepResult {
  const priorAfterDecay = applyRetentionDecay(masteryP, obs.elapsedDays);
  const safePrior = clampProbability(priorAfterDecay);
  const priorOdds = safePrior / (1 - safePrior);

  const newOdds = obs.isCorrect
    ? priorOdds * Math.pow((1 - BKT_PARAMS.S) / BKT_PARAMS.G, obs.conceptWeight)
    : priorOdds *
      Math.pow(
        BKT_PARAMS.S / (1 - BKT_PARAMS.G),
        obs.conceptWeight * BKT_PARAMS.difficultyWeights[obs.difficulty],
      );

  const posteriorObs = newOdds / (1 + newOdds);
  const nextMastery = obs.feedbackGiven
    ? posteriorObs + (1 - posteriorObs) * BKT_PARAMS.T
    : posteriorObs;

  return {
    priorAfterDecay,
    posteriorObs,
    nextMastery,
  };
}

/**
 * Classifies learner-concept state using unrounded IEEE-754 thresholds.
 */
export function classifyConceptState(
  masteryP: number,
  exposureCount: number,
  independentCount: number,
): ConceptStateLabel {
  if (exposureCount === 0 && independentCount === 0) {
    return 'unencountered';
  }
  if (independentCount < 3) {
    return 'insufficient_evidence';
  }
  if (masteryP < 0.4) {
    return 'struggling';
  }
  if (masteryP < 0.7) {
    return 'developing';
  }
  if (masteryP < 0.85) {
    return 'proficient';
  }
  return 'mastered';
}
