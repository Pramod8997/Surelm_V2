# 06 — Learning Analytics & Academic Business Rules

**Domain:** Deterministic Academic Policy, Activity Ownership, Bayesian Knowledge Tracing (BKT), Cohort Normalization & Alert Engine  
**Core Invariant:** Every number shown to an instructor must be deterministically reproducible from versioned `learning_events` ordered by `(occurred_at, received_at, event_pk)`.

---

## 1. Four Distinct Academic Decisions

| Academic Record | Authoritative Source & Qualifying Rule | What the System Explicitly Prevents |
| :--- | :--- | :--- |
| **1. Exposure** | Verified enrollment launches a specific lesson version. | A page view never awards marks, active time, completion, or mastery. |
| **2. Active Time** | Single expiring server-authoritative `activity_owner` lease per learner account. | Multiple tabs/devices cannot multiply credit; sleep/offline gaps earn zero time; missing signals mean *uncertain*, not inactive. |
| **3. Completion** | Trusted LMS award event OR all pinned versioned checklist conditions satisfied. | Pending grades, background video, last-frame seeks, or tab reloads cannot complete a course. |
| **4. Mastery** | First finalized, unassisted, concept-mapped item response per `item_family_id`. | Repeated identical items, hints/revealed answers, quiz totals, and unverified AI labels cannot add independent evidence. |

---

## 2. Activity Ownership Protocol ("One Clock Across Tabs & Devices")

### 2.1 Lifecycle State Machine
1. **Acquire (`POST /api/v1/activity/leases`):**
   - Browser reads current `generation` via `GET /api/v1/activity/owner`.
   - On deliberate course/tab/device takeover, server acquires a row lock (`SELECT ... FOR UPDATE`) on `activity_owner(learner_account_id)`, closes the prior credited interval at server UTC time, atomically increments `generation = generation + 1`, resets `last_sequence = 0`, and binds the lease to `(session_id, enrollment_id, tab_id)`.
2. **Renew (`POST /api/v1/activity/leases/{id}/renew`):**
   - Client sends staggered compact heartbeats every ~30 seconds **only** while the tab satisfies Page Visibility API + meaningful interaction or policy-approved media activity. Non-owning tabs stop heartbeating.
   - Server enforces: matching `session_id`, `tab_id`, current `generation`, and strictly increasing `sequence > last_sequence`. Stale generation/sequence returns `409 Conflict`.
   - **Bounding & Idle Cap:** Interval credit is bounded by server wall-clock elapsed time and a **90-second idle ceiling** (`credited_seconds = min(server_delta, 90)`). PostgreSQL `EXCLUDE USING gist` rejects overlapping intervals; uncertain overlaps stay unattributed so account-level credit never exceeds elapsed valid wall time.
3. **Stop / Expire (`DELETE /api/v1/activity/leases/{id}` or timeout):**
   - On browser sleep, crash, or missed renewals past `expires_at`, the lease expires automatically.
   - Never backfill offline or disconnected gaps upon reconnect.
   - **Decoupled Grading:** A verified quiz submission always credits its original authenticated enrollment even if activity ownership switched to another course before submission (Acceptance Test 10).

### 2.2 Accessibility, Media & Account Sharing Rules
- **Accessible & Offline Participation:** Absence of mouse/keyboard input is never treated as proof of inactivity. Support equivalent reading, screen-reader, and offline checkpoints.
- **Media Coverage:** Deduplicate verified playback ranges (`[start_sec, end_sec]`), separate elapsed wall time from media position, and count unique verified coverage fairly at faster playback speeds (Tests 06–08).
- **Suspicious Concurrency:** Concurrent devices or IP switches (shared Wi-Fi, VPNs, assistive tools) are not proof of cheating. Enforce bounded single-clock ownership, session revocation, and rate limits; flag anomalies for human review rather than imposing automated academic penalties.

---

## 3. Versioned Completion & Enrollment Lifecycle Rules

- **Pinned Requirement Checklist:** At enrollment, `enrollments.requirement_version` pins the required checklist. Example rule:
  $$\text{Complete}(e, v) = L_{e,v} \land Q_{e,v} \land A_{e,v}$$
  where $L_{e,v}$ = verified lesson checkpoint, $Q_{e,v}$ = passed quiz, and $A_{e,v}$ = accepted assignment.
- **Combinatorial Isolation Illustration:** Across two independent courses with 3 binary requirements each ($2^6 = 64$ states): 49 outcomes complete neither, 7 complete only Course A, 7 complete only Course B, and 1 completes both. Open tab count has zero effect.
- **Mid-Term Curriculum Changes:** Earned awards are never silently revoked; migrations require explicit review (Test 14).
- **Pending Grades:** Keep completion status in `pending_grade`; never trigger a `struggling` label due to an ungraded item (Test 12).
- **Shared Lessons, Withdrawal & Re-Enrollment:**
  - Shared lessons across two courses keep separate progress unless `lessons.equivalence_group` carries an approved policy (Test 11).
  - Withdrawal revokes active access and closes the activity lease; re-enrollment creates a brand-new `enrollment_id` with zero inherited grades or alerts (Test 15).
  - Cohort transfer preserves original history and uses a reviewed mapping for recognized credit.
- **Deadlines & Exceptions:** Store all timestamps in UTC (`TIMESTAMPTZ`). Evaluate deadlines in `courses.timezone` after applying approved holidays and `enrollments.accommodations_json` extensions. Hold disputed offline timestamps for review.

---

## 4. Concept Prerequisite DAG & Multi-Concept Items

- **Directed Acyclic Graph (DAG):** Example AI101 structure:
  `Embeddings -> Vector DB -> Retrieval -> RAG -> Advanced RAG` (with `Similarity -> Retrieval`).
- **Publication Validation:** Run cycle detection (Kahn's topological sort / DFS) before publishing any course version. Reject any graph with a cycle (`422`, Test 55).
- **Multi-Concept Weights:** Every approved item's `item_concepts` weights must be strictly positive and sum to `1.0` ($\pm 10^{-6}$). Unmapped or `pending` items are quarantined from BKT updates until approved.
- **Attribution Guardrail:** An incorrect multi-concept response (e.g., Embeddings `0.20`, Vector DB `0.30`, Retrieval `0.50`) updates each concept proportionally via $w_c$ but **cannot** uniquely blame a single concept without targeted follow-up evidence (Test 50).

---

## 5. Bayesian Knowledge Tracing (BKT) & Weighted Likelihood Extension

### 5.1 Pilot Model Parameters
| Parameter | Value | Definition |
| :--- | :---: | :--- |
| $p_0$ | `0.50` | Initial prior mastery probability before independent observations |
| $G$ | `0.25` | Guessing probability $P(\text{correct} \mid \neg L)$ |
| $S$ | `0.10` | Slip probability $P(\text{incorrect} \mid L)$ |
| $T$ | `0.10` | Learning transition probability applied **only** after qualifying feedback |
| $R$ | `0.99` | Daily retention decay multiplier |
| $w_d$ | `1.00 / 0.75 / 0.50` | Experimental difficulty weights for `basic`, `intermediate`, `advanced` |

### 5.2 Exact Mathematical Formulation
Let $p_{\text{prev}}$ be the prior mastery probability and $d \ge 0$ be the elapsed days since `last_observed_at` (standardized as exact fractional UTC days `elapsed_seconds / 86400.0` or whole course days—pinned consistently across live execution and replay; in the worked example, Day 2 uses $d = 1$).

1. **Retention Decay:**
   $$p_{\text{prior}} = p_{\text{prev}} \cdot R^d$$
2. **Prior Odds:**
   $$O = \frac{p_{\text{prior}}}{1 - p_{\text{prior}}}$$
3. **Weighted Likelihood Update (V2 Extension):**
   For a concept with weight $w_c \in (0, 1]$ and item difficulty weight $w_d \in \{1.00, 0.75, 0.50\}$:
   $$O_{\text{new}} = \begin{cases} O \left(\dfrac{1 - S}{G}\right)^{w_c} = O \left(\dfrac{0.90}{0.25}\right)^{w_c}, & \text{if correct} \\[10pt] O \left(\dfrac{S}{1 - G}\right)^{w_c \cdot w_d} = O \left(\dfrac{0.10}{0.75}\right)^{w_c \cdot w_d}, & \text{if incorrect} \end{cases}$$
   *(Note: When $w_c = 1$ and $w_d = 1$, this reduces algebraically to standard BKT Bayes posterior equations.)*
4. **Observation Posterior:**
   $$p_{\text{obs}} = \frac{O_{\text{new}}}{1 + O_{\text{new}}}$$
5. **Conditional Learning Transition:**
   - If `feedback_given == true`:
     $$p_{\text{next}} = p_{\text{obs}} + (1 - p_{\text{obs}}) \cdot T$$
   - Otherwise (`feedback_given == false`):
     $$p_{\text{next}} = p_{\text{obs}}$$

*Calibration Note:* The weighted likelihood extension is an experimental heuristic designed so missing an advanced item (`w_d = 0.50`) penalizes mastery less harshly than missing a basic item (`w_d = 1.00`). Evaluate against unweighted BKT (`w_d = 1.00`) during shadow pilot using held-out Brier score and reliability plots.

### 5.3 Verified Worked Example: `L027` — `AI101` — `Retrieval strategies`
Assumptions: Distinct eligible items, `w_c = 1.0`, qualifying feedback after each item.

| Step | Event / Observation | $p_{\text{prior}}$ | $p_{\text{obs}}$ (Exact) | After Feedback $p_{\text{next}}$ (Exact) | Displayed |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Start** | Initial prior | `0.500000` | — | `0.500000` | **50.0%** |
| **Q1** | Basic, Correct ($w_d=1.0$) | `0.500000` | `0.782609` | `0.804348` | **80.4%** |
| **Q2** | Basic, Incorrect ($w_d=1.0$) | `0.804348` | `0.354067` | `0.418660` | **41.9%** |
| **Day 2** | 1-day retention ($R=0.99$) | `0.414474` | — | `0.414474` | **41.4%** |
| **Q3** | Advanced, Incorrect ($w_d=0.50$) | `0.414474` | `0.205388` | `0.284849` | **28.5%** |
| **Q4** | Basic, Incorrect ($w_d=1.0$) | `0.284849` | `0.050429` | `0.145386` | **14.5%** |

*Note on precision & rounding:* Full double-precision IEEE-754 floats are stored and propagated internally (`0.418660 -> 0.414474 -> 0.284849 -> 0.145386`); rounding to one decimal place occurs exclusively at presentation time (the V2 spec prints `41.4%` for Day 2). Threshold comparisons (e.g., `< 0.40`) **always** use unrounded floats (Acceptance Test 51).

### 5.4 Independence & Evidence Filtering Rules
- **Eligible for BKT:** First finalized, unassisted (`hints_used == 0`, `answer_revealed == false`) response per `item_family_id` for the enrollment.
- **Excluded from BKT (still visible on timeline):** Retakes of the same `item_family_id`, assisted responses, responses after answer disclosure, quiz aggregate totals (reporting only), partial/negative/group marks (until formal institutional rules are defined), and quarantined unmapped items.

### 5.5 Learner Concept State Classification
| State Label | Unrounded Rule | Display Requirement |
| :--- | :--- | :--- |
| `unencountered` | `exposure_count == 0` and `independent_count == 0` | Never display prior `50%` as achievement. |
| `insufficient_evidence` | `independent_count < 3` | Explicitly display observation count & uncertainty. |
| `struggling` | `independent_count >= 3` and `mastery_p < 0.40` | Strictly `< 0.40` before rounding (`0.4000` is `developing`). |
| `developing` | `independent_count >= 3` and `0.40 <= mastery_p < 0.70` | Show recency, evidence count, and assistance history. |
| `proficient` | `independent_count >= 3` and `0.70 <= mastery_p < 0.85` | Show recency and evidence count. |
| `mastered` | `independent_count >= 3` and `mastery_p >= 0.85` | Note stale recency if decayed without recent check. |

---

## 6. Difficulty Detection, Cohort Normalization & Alert Policy

### 6.1 Prototype Full Rules (2 Active Alert Triggers)
1. **Individual Concept Gap (`conceptual_gap`):**
   - Concept has verified exposure (`exposure_count >= 1`).
   - Current unrounded mastery is strictly `< 0.40`.
   - At least `3` distinct eligible incorrect items (distinct `item_family_id`) spanning at least `2` distinct learning sessions or course-timezone days.
   - **Midnight-Crossing Guardrail:** A single continuous sitting crossing `00:00`, an idle pause within one session, or a tab switch does **not** qualify as two sessions/days. Require either distinct authenticated session IDs separated by a configurable session break (e.g., $\ge 4$ hours) or activity on two distinct calendar days separated by a lease expiry/break.
   - Triggered only on a **new qualifying error** (retention decay during absence alone recommends reassessment, never opens a gap alert—Test 57).
2. **Shared Content Concern (`cohort_content_issue`):**
   - Computed from the first independent attempt per unique learner on equivalent item versions (`item_family_id`) available at decision time.
   - `independent_learners < 20`: Status is `uncertain`; do **not** auto-suppress learner alerts (Test 52).
   - `independent_learners >= 20`: Strict threshold `failure_rate > 0.35` (`failure_count / independent_learners > 0.35`), evaluated against `items.expected_fail_rate`.
     - `7 / 20 = 0.3500` $\rightarrow$ **Does NOT trigger** (strictly greater than 35%).
     - `8 / 20 = 0.4000` $\rightarrow$ **Qualifies for content review** (Test 53).
   - **Alert Reconciliation:** When an item family becomes `suspect_content`, recompute affected alerts excluding suspect items. Any learner alert whose qualifying evidence depended solely on suspect items transitions to `withheld_suspect_item`. Unrelated independent evidence and prior instructor decisions are preserved. Content flags **never** edit learner grades. If a reviewer clears the item later, recompute once and recheck eligibility (Test 54).

### 6.2 Visible Review Patterns (Pilot Calibration)
Displayed in the UI as review context without firing uncalibrated automated notifications until instructors validate thresholds:
- **Misconception:** Same verified misconception repeated across independent evidence $\rightarrow$ Clarification & focused practice.
- **Learning Friction:** High verified active time paired with persistent low performance $\rightarrow$ Guided worked example.
- **Disengagement / Missed Milestone:** Missed expected milestone *after* checking cohort schedule, holidays, extensions, and accommodations $\rightarrow$ Supportive check-in (Test 56).
- **Prerequisite Gap / Decline:** Weak relevant prerequisite in DAG or sustained errors following prior strong mastery $\rightarrow$ Prerequisite review / refresher.

### 6.3 Alert Lifecycle, Cooldown & Seven-Day Recovery
- **States:** `open` $\leftrightarrow$ `acknowledged` $\rightarrow$ `intervention_assigned` $\rightarrow$ `resolved`; lateral states `snoozed` (restores `prior_active_status` on expiry if still eligible), `dismissed` (requires mandatory reason; requires explicit instructor review to reopen), and `withheld_suspect_item`.
- **Single Active Case Invariant:** Partial unique index enforces at most one active alert per `(enrollment_id, concept_id, detection_type)`.
- **72-Hour Cooldown & Send-Time Recheck:** New evidence updates the existing open case continuously while suppressing duplicate notifications for 72 hours (Test 58). Immediately before generating a digest or sending a notification, recheck both instructor cohort authorization and learner alert eligibility; if the learner recovered beforehand, omit from digest while preserving case history (Test 59).
- **Seven-Day Educational Recovery Metric:**
  $$\text{Recovery Rate} = \frac{\text{Intervened learners meeting recovery criteria}}{\text{Intervened learners with eligible follow-up evidence}}$$
  Proposed recovery criteria: fresh comparable unassisted assessment success, reduced repeated misconception, and $\ge 15$ percentage-point mastery gain. Missing 7-day follow-ups are recorded separately (`missing_follow_up`)—never counted as recovered or failed—and reported alongside selection bias caveats (Test 60).
