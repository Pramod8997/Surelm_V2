export interface DeterministicBriefInput {
  readonly conceptName: string;
  readonly masteryP: number;
  readonly distinctMissed: number;
  readonly prerequisiteSummary: string;
  readonly cohortFailRate: number;
  readonly syntheticExcerpt: string | null;
  readonly aiProviderFailed?: boolean;
}

export interface DeterministicBriefResult {
  readonly summary: string;
  readonly recommended_action: string;
  readonly rationale: string;
  readonly synthetic: true;
  readonly pending_ai_interpretation: boolean;
}

/**
 * Strips ASCII control characters and normalizes whitespace for safe plain-text rendering.
 */
export function toSafePlainText(input: string): string {
  let cleaned = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      continue;
    }
    cleaned += input[i];
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Generates a deterministic, rule-based instructor brief with zero external LLM calls.
 * Also serves as the automatic fallback when an external AI provider is unavailable (Test 41).
 */
export function buildDeterministicBrief(input: DeterministicBriefInput): DeterministicBriefResult {
  const safeConcept = toSafePlainText(input.conceptName);
  const safePrereq = toSafePlainText(input.prerequisiteSummary);
  const masteryPct = (input.masteryP * 100).toFixed(1);
  const cohortPct = (input.cohortFailRate * 100).toFixed(0);
  const safeExcerpt = input.syntheticExcerpt ? toSafePlainText(input.syntheticExcerpt) : null;

  const isRetrievalConcept = safeConcept.toLowerCase().includes('retrieval');
  const recommendedAction = isRetrievalConcept
    ? 'Compare changing the number of retrieved chunks (top-k) with changing their chunk overlap, then complete a fresh unassisted retrieval diagnostic.'
    : `Review core worked examples for ${safeConcept} and complete a fresh unassisted check without hints.`;

  const excerptPart = safeExcerpt ? ` Reviewed excerpt: "${safeExcerpt}".` : '';
  const summary =
    `Estimated mastery for ${safeConcept} is ${masteryPct}% across ${String(input.distinctMissed)} distinct missed items ` +
    `(cohort failure rate ${cohortPct}%).${excerptPart}`;

  const rationale = safePrereq
    ? `Prerequisites (${safePrereq}) indicate localized difficulty in ${safeConcept}.`
    : `Localized pattern in ${safeConcept} warrants targeted unassisted follow-up.`;

  return {
    summary,
    recommended_action: recommendedAction,
    rationale,
    synthetic: true,
    pending_ai_interpretation: Boolean(input.aiProviderFailed),
  };
}
