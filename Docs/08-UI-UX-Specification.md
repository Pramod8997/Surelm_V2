# 08 — UI/UX Specification

**Frontend Stack:** React 19 + TypeScript + Vite (served same-origin by Fastify)  
**Accessibility Target:** **WCAG 2.2 AA** (full keyboard navigation, visible focus rings, ARIA landmarks/live regions, non-color status cues, and accessible table alternatives for all charts/heatmaps)  
**Core UX Principle:** Show *why* a case appeared, *what might contradict it* (uncertainty, sample size, excluded attempts), and keep the instructor firmly in control of the next step.

---

## 1. Information Architecture & Global Navigation

```text
+-----------------------------------------------------------------------------------+
| [LearnTrace Logo]   Cohort: [AI101-2026-F1 v]   [Review Queue] [Cohort Overview]  |
|                     [Digest Preview]  [Demo LMS Simulator*]      [INST01 | Logout]|
+-----------------------------------------------------------------------------------+
| Context Banner: "AI101 / Instructor view / Synthetic data"  |  Sync Status        |
+-----------------------------------------------------------------------------------+
```
*\*Note:* The **Demo LMS Simulator & Dataset Reset** drawer is strictly rendered only when `APP_ENV=local_demo` so reviewers can run the 5-minute demonstration and trigger edge cases (regrades, duplicate retries, tab switches) interactively.

---

## 2. Screen Specifications

### 2.1 View 1 — Review Queue (`/cohorts/:id/queue`)
Primary landing screen for instructors triaging learners needing support.

- **Top Filter Bar:** Filter by `Course`, `Concept`, `Status` (`open`, `acknowledged`, `intervention_assigned`, `snoozed`, `resolved`, `dismissed`, `withheld_suspect_item`), and `Priority` (`high`, `medium`, `low`).
- **Separated Shared Content Issues Banner (Top Region):**
  - Displays active `cohort_content_issue` alerts distinctly from individual learner cases (e.g., *"Shared Content Review: Item Family Q012 — 8 of 20 learners missed (40.0%, exceeds 35% threshold). 3 dependent individual alerts currently withheld."*).
  - Prevents instructors from blaming individual students for a defective question.
- **Prioritized Learner Case List (Cursor-Paginated, 25/page):**
  - Columns/Card metadata: Learner Alias (`L027`), Concept (`Retrieval strategies`), Priority Badge (text + icon + color), Unrounded-checked Mastery (`14.5%`), Distinct Misses (`3 of 4`), Evidence Span (`2 days`), Cohort Failure Rate (`8%`), Status Pill, Last Updated timestamp, and a `"Pending recompute"` badge whenever a background replay job is in flight.

### 2.2 View 2 — Case Detail (`/alerts/:id`)
Modeled directly on the `L027 — Retrieval strategies` prototype specification:

```text
+-----------------------------------------------------------------------------------+
| LEARNER L027 · CONCEPT REVIEW                                     [HIGH PRIORITY] |
| Retrieval strategies                                                              |
+-----------------------------------------------------------------------------------+
|   14.5%              3 of 4                  2 days                 8%            |
|   Estimated mastery  Distinct items missed   Evidence spans         Cohort failure|
+-----------------------------------------------------------------------------------+
| EVIDENCE         | OBSERVATION                      | INTERPRETATION              |
|------------------|----------------------------------|-----------------------------|
| Quiz history     | Q1 correct, Q2-Q4 incorrect      | Persistent across two days  |
| Prerequisite     | Embeddings at 85%                | Check retrieval first       |
| Reviewed answer  | "Increase chunk overlap"         | Check confusion with top-k  |
+-----------------------------------------------------------------------------------+
| ℹ Confidence is limited by four observations. A fresh question can distinguish    |
|   the two concepts.                                                               |
+-----------------------------------------------------------------------------------+
| [Mastery Timeline Chart: Prior 50% -> Q1 80.4% -> Q2 41.9% -> Day 2 41.4%         |
|  -> Q3 28.5% -> Q4 14.5% with dashed 40% review threshold line]                   |
| Toggle: [Show Eligible Evidence (4)] [Show Excluded/Assisted/Retakes (2)]         |
+-----------------------------------------------------------------------------------+
| SUGGESTED INTERVENTION (Deterministic Rule-Based Brief)                           |
| Compare changing the number of retrieved chunks with changing their overlap.      |
| Then answer a new retrieval question without hints.                               |
|                                                                                   |
| [Assign intervention]   [Acknowledge]   [Snooze]   [Dismiss]                      |
+-----------------------------------------------------------------------------------+
| DECISION & INTERVENTION HISTORY (Audit Trail + 7-Day Follow-Up Panel)             |
+-----------------------------------------------------------------------------------+
```

- **Key UX Safeguards:**
  - **Eligible vs. Excluded Evidence Inspector:** Explicitly lists excluded retakes, hinted attempts (`hints_used > 0`), revealed answers, and withheld suspect items so the instructor sees what was *not* counted in BKT.
  - **Prerequisite Panel:** Shows parent concepts from the DAG (e.g., `Embeddings: 85% — Mastered`, `Vector DB: 74% — Proficient`) to confirm whether the gap is foundational or localized.
  - **Plain-Text Excerpt Box:** Reviewed assignment text is rendered strictly as escaped plain text with source revision metadata.
  - **Optimistic Concurrency (`ETag`):** If two instructors open the same alert and one submits a decision first, the second receives a non-destructive `412` banner prompting them to reload the latest state before retrying.

### 2.3 View 3 — Cohort Overview & Concept Heatmap (`/cohorts/:id/overview`)
- **Concept Heatmap (Interactive Grid + Mandatory Accessible Table Toggle):**
  - Rows: Learners (or cohort summary buckets); Columns: Versioned Concepts ordered topologically along the prerequisite DAG.
  - Every cell encodes state via **color + text label + sample count** (e.g., `14.5% (n=4) Struggling`, `n=1 Insufficient`, `— Unencountered`). Never rely on color alone.
  - Clicking a cell opens the learner-concept drill-down; clicking an item indicator opens item-level cohort statistics (`7/20` vs `8/20`, `uncertain` badge below `20`).
- **Intervention & 7-Day Follow-Up Tracker Tab:**
  - Lists active interventions, upcoming 7-day follow-up due dates, recorded outcomes (`Recovered`, `Persisting`, `Missing follow-up`), and alert usefulness metrics.

### 2.4 Modals & Workflows
- **Assign Intervention Modal:** Pre-fills suggested activity (editable), requires instructor `rationale`, defaults `follow_up_due_at` to `+7 days`, and submits `POST /api/v1/alerts/{id}/interventions`.
- **Snooze Modal:** Requires future UTC/local expiry datetime + brief reason.
- **Dismiss Modal:** Requires structured `dismissal_reason` (e.g., *Already addressed in class*, *Known external circumstance*, *False positive — single slip*) so pilot dismissal reasons can be analyzed separately.
- **Record 7-Day Follow-Up Modal:** Captures outcome (`recovered`, `persisting`, `missing_follow_up`, `reassigned`), linked fresh unassisted evidence IDs, usefulness toggle (`Yes / No`), and notes.

### 2.5 In-App Digest Preview & Local Demo Simulator
- **In-App Digest Preview (`/cohorts/:id/digest-preview`):** Demonstrates send-time eligibility recheck (Acceptance Test 59). If a learner recovers before preview generation, the case drops cleanly from the digest while staying visible in resolved history.
- **Local Demo Sign-In (`/login`):** Password + TOTP input for seeded accounts (`INST01` Cohort A, `INST02` Cohort B, `L027` Learner).
- **Demo LMS & Edge-Case Simulator Panel:** One-click buttons to:
  1. Replay `L027`'s committed quiz event (verifying `200` duplicate receipt, single score).
  2. Trigger the `7/20 -> 8/20` regrade correction on `Q012`.
  3. Open two tabs across `AI101` and `ML201` to watch live single-owner lease handoff and stale-generation rejection (`409`).
  4. Reset the 100-learner synthetic dataset cleanly to baseline.

---

## 3. Required System & Error UI States

Every data-driven screen must explicitly distinguish and render these 6 states:
1. **Loading:** Accessible skeleton placeholders with `aria-busy="true"`.
2. **No Cases (Empty):** Clear confirmation (*"No open cases match your filters in AI101-2026-F1."*) with filter reset button.
3. **Insufficient Data:** Explicitly explains *"Fewer than 3 independent observations — prior is not a measured achievement"* or *"Cohort sample below 20 learners — comparison uncertain."*
4. **Processing / Delayed Results:** Non-blocking status chip (*"Regrade received — updating learner and cohort state..."*) polling receipt/job status without freezing the UI.
5. **Stale Edit Conflict (`412`) / Rate Limit (`429`):** Clear human-readable banner with Refresh action or countdown using `Retry-After`.
6. **Access Denied (`403` / `404`):** Safe message without confirming whether a foreign cohort/alert ID exists (*"This record is unavailable or outside your assigned cohorts."*).

---

## 4. Browser Heartbeat Client Behavior (Learner View / Simulator)

- Uses the **MDN Page Visibility API** (`document.visibilityState === 'visible'`) plus verified interaction/approved media listeners.
- Applies randomized jitter (`30s ± 3s`) to prevent 100 synchronized tabs from hitting Fastify at the exact same millisecond.
- Immediately pauses heartbeats when a tab becomes hidden or receives a `409 Conflict` indicating another tab/device took over the account's `activity_owner` generation; surfaces a gentle *"Active study clock moved to another tab — click here to resume here"* banner rather than silently spamming renewals.
