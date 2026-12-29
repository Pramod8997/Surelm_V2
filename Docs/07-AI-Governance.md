# 07 — AI Governance, Safety, Evaluation & Privacy

**Hybrid AI Principle:** Deterministic code owns all grades, mastery calculations, activity credit, completion checklists, authorization, and alert eligibility. Language models serve strictly as an **asynchronous, advisory layer** for unstructured text interpretation—never as an autonomous grader or authority.

---

## 1. Local Prototype vs. Controlled Pilot Posture

| Capability | Local Prototype (Milestones 1–4) | Controlled Pilot (Milestone 5+) |
| :--- | :--- | :--- |
| **External LLM API Calls** | **Disabled** (zero outbound LLM traffic) | Enabled asynchronously behind feature flag & spend caps |
| **Assignment Evidence Shown** | Seeded synthetic reviewed excerpts (e.g., `"Increase chunk overlap"`) | Redacted submission text evaluated against versioned rubrics |
| **Instructor Summaries** | Deterministic rule-based brief templates | Validated LLM brief with automatic deterministic fallback |
| **Failure / Safety Testing** | Simulated AI outage, invalid JSON & prompt injection test cases | Live timeout/schema circuit breakers + human review gate |

*Transparency Requirement:* Simulated AI failures and synthetic excerpts in the demo must be clearly labeled as synthetic design cases—never presented as verified production LLM benchmarks.

---

## 2. Deterministic vs. LLM-Assisted Boundary

### Strictly Deterministic Responsibilities
- Trusted LMS score ingestion, deduplication, and compensating regrade replay.
- Activity lease enforcement, 90-second idle caps, and 5-minute compaction.
- Versioned course completion checklists.
- Concept DAG validation, BKT weighted-likelihood computation, and state labels.
- Cohort normalization (`N >= 20`, `> 35%`), alert eligibility, cooldowns, and RBAC/ABAC authorization.
- Evaluation metrics (precision, estimated recall, Brier score, recovery rates).

### Strictly Advisory LLM Responsibilities (Pilot Only)
1. Extracting supported misconception labels from unstructured free-text or static code assignments using an approved, versioned rubric and label taxonomy.
2. Drafting brief, evidence-linked instructor summaries citing verified records.

---

## 3. Strict Structured Output & Validation Contract

Every pilot LLM response must conform to an exact JSON Schema and pass deterministic post-validation before entering `assignment_evaluations`:

```json
{
  "concept": "retrieval_strategies",
  "rubric_result": "partially_correct",
  "misconception": "overlap_vs_top_k",
  "evidence": "increase chunk overlap",
  "recommended_review": "Top-k",
  "requires_human_review": true
}
```

### Mandatory Post-Validation Pipeline (Treat Model Output as Untrusted)
1. **Zero Tooling Privilege:** The model is provided **no** function-calling tools, database connectors, grading endpoints, or outbound network access.
2. **Schema & Enum Check:** Validate strict JSON schema (`additionalProperties: false`); `concept`, `rubric_result`, and `misconception` must belong to the versioned approved label set for that rubric.
3. **Verbatim Excerpt Verification:** Deterministically verify that the cited `evidence` string actually appears in the exact target `submission_revision` text (case/whitespace-normalized exact substring match). Reject fabricated quotes.
4. **Revision Pinning (Test 42):** Bind results to `(enrollment_id, submission_id, submission_revision, rubric_version, model_version, prompt_version)`. If a newer submission revision arrived while the LLM job was in flight, attach the old output solely to its original revision as `superseded`—never overwrite the newer revision.
5. **Human Review Gate:** Unverified LLM labels remain `review_status = 'pending_review'` and **cannot** alter BKT mastery, grades, or trigger an alert alone.
6. **Deterministic Fallback (Test 41):** On provider timeout, HTTP 5xx, rate limit, or invalid JSON/excerpt failure, structured analytics continue uninterrupted and the dashboard renders the deterministic template summary plus a `"Pending AI interpretation"` indicator.

---

## 4. Prompt Injection & Unsafe Rendering Defenses

- **Data-Instruction Separation:** Learner submissions are encapsulated strictly inside explicit untrusted-data delimiters with system instructions forbidding execution of directives found inside student text (Acceptance Test 26).
- **Safe Output Rendering (Test 25):** Escape all model text and learner excerpts as plain text in React; never render raw HTML or Markdown links from model output; enforce CSP `script-src 'self'`.
- **No Code Execution (Test 24):** Learner code submissions are analyzed purely as static text; neither the Node.js application nor any analytics worker may execute learner code.

---

## 5. Privacy, PII Redaction & Caching Governance

### 5.1 Pre-LLM Redaction Pipeline (Test 27)
Before sending any submission text to a hosted LLM provider in pilot:
1. Strip learner legal names, student IDs, emails, phone numbers, and enrollment IDs (use pseudonymous opaque request correlation IDs).
2. Run secret-pattern scrubbing (API keys, JWTs, passwords, cloud credentials) so accidentally pasted secrets never leave institutional boundaries.
3. Omit raw prompts and student submission text from application and audit logs.
4. Confirm institutional Data Processing Agreements (zero-data-retention / no-training API tier) and hosting region compliance before enabling external AI.

### 5.2 Permission-Scoped Caching & Cost Controls (Test 28)
- **Cache Key:** `(authorized_cohort_scope, submission_id, submission_revision, rubric_version, model_version, prompt_version)` — prevents stale or cross-learner leakage and rechecks caller permissions on every cache hit.
- **Illustrative Monthly Workload Model (100 Learners, V2 §8.2):**
  - `400` assignment evaluations/month $\times$ (`3,000` input / `300` output tokens) = `1,200,000` input / `120,000` output tokens.
  - `200` instructor briefs/month $\times$ (`1,000` input / `150` output tokens) = `200,000` input / `30,000` output tokens.
  - **Total Monthly Volume:** $I = 1.4\text{ million input tokens}$, $O = 150,000\text{ output tokens}$.
  - **Estimated Cost Formula:** $\text{Cost} = 1.4 c_i + 0.15 c_o$ (excluding retries/taxes, where $c_i, c_o$ are vendor rates per 1M tokens).
- **Hard Guardrails:** Enforce per-day and per-month token/spend caps, bounded per-request timeouts, max 2–3 exponential retries, and automatic circuit-breaker fallback to deterministic summaries if spend caps are hit.

---

## 6. Scientific Evaluation Methodology & Fairness Guardrails

### 6.1 Offline Replay & Silent Shadow Pilot (V2 §15.1)
Before enabling live instructor notifications:
1. Replay historical events (or collect silent prospective events) using **only** data available at each historical decision timestamp (zero lookahead bias).
2. Have domain reviewers blindly assess all flagged learner-concept cases plus a random sample of unflagged cases against a shared adjudication rubric; record inter-rater agreement (e.g., Cohen's $\kappa$) and adjudicate disagreements.
3. Compare LearnTrace alerts against two simple baselines: raw accuracy thresholds and simple inactivity rules.
4. Measure probability calibration of BKT mastery estimates against held-out next-item correctness using **Brier score** and **reliability diagrams**.

### 6.2 Precision & Sampling-Adjusted Recall (Worked Example)
Suppose 100 learner-concept cases are reviewed:
- `10` flagged alerts $\rightarrow$ `8` confirmed true positives (`TP = 8`), `2` false positives (`FP = 2`).
- `90` unflagged cases $\rightarrow$ random sample of `30` reviewed reveals `2` missed difficulties.
- Estimated missed cases across all 90 unflagged: $\widehat{FN} = 90 \times \frac{2}{30} = 6$.
- **Precision:** $\frac{8}{8 + 2} = 80.0\%$.
- **Estimated Recall:** $\frac{8}{8 + 6} = 57.1\%$ (always report confidence intervals / sampling uncertainty—never treat sampled estimates as exact truth).

### 6.3 Ethical & Fairness Guardrails
- **No Automated Penalties:** Analytics and AI outputs never trigger grade deductions, academic probation, or automated misconduct flags.
- **No Surveillance:** Reject keystroke dynamics, webcam proctoring, or aggressive device fingerprinting; respect accessibility tools and shared networks.
- **Causal Humility:** Observational seven-day recovery gains are never marketed as causal proof; missing follow-ups and selection bias are explicitly surfaced in pilot reports.
