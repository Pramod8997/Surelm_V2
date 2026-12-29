# 01 — Product Requirements & Scope

**Project:** SureLM LearnTrace V2 — Intelligent Learner Analytics and Early Intervention System  
**Document Version:** 2.0 (Consolidated V2 Baseline + Prototype Specification)  
**Target Pilot Scope:** 100 learners in `AI101` (expandable to multiple courses; second course included to verify enrollment isolation)  
**Status:** Design Baseline & Prototype Specification (Proposed, Ready for Implementation)

---

## 1. Executive Summary & Core Principle

Learners progress at different rates even when exposed to identical course material. A low quiz score may indicate a genuine conceptual gap, but it can also arise from ambiguous questions, insufficient exposure, cohort-wide instructional difficulty, technical disruptions, or temporary disengagement.

**Core Principle:**  
> Detect genuine learning difficulties using independently verified academic evidence; treat activity telemetry strictly as context; and keep instructors solely responsible for intervention decisions.

LearnTrace V2 synthesizes concept-level assessment history, prerequisite relationships, bounded engagement estimates, reviewed assignment evidence, and cohort item statistics into explainable, prioritized, and actionable instructor alerts.

---

## 2. Business Objectives

1. **Early, Accurate Detection:** Identify concept-specific knowledge gaps early and distinguish them from inactivity, missing telemetry, single-session slips, and cohort-wide content issues.
2. **Transparent Learner Profiles:** Expose evidence counts, mastery estimates, concept exposure, recency, assistance history, and confidence/uncertainty side-by-side.
3. **High-Signal Instructor Workflow:** Prioritize useful interventions, attach verifiable evidence to every alert, and suppress duplicates and alert fatigue.
4. **Multi-Course & Multi-Device Integrity:** Support concurrent enrollments, browser tabs, and devices without inflating active time, duplicating progress, or corrupting grades.
5. **Authoritative Record Preservation:** Guarantee zero lost acknowledged submissions and zero duplicate scores under retries, delayed events, concurrent finalizations, outages, and regrades.
6. **Measurable Impact:** Quantify alert quality (precision, estimated recall, actionability), instructor workload, and seven-day educational recovery.

---

## 3. Target Users & Actor Scope

| Actor | Role in LearnTrace | Primary Goals | Explicit Boundaries |
| :--- | :--- | :--- | :--- |
| **Learner** | Enrolled student (~100 in initial `AI101` cohort) | Study across courses/devices; view own progress in LMS/simulator | Cannot self-report grades, view peers, or access instructor endpoints. |
| **Instructor** | Course teacher assigned to specific cohort(s) | Triage alerts, inspect evidence, assign interventions, log follow-ups & alert usefulness | Cannot alter official LMS grades, grant access, or read unassigned cohorts. |
| **Course Owner** | Curriculum designer (seeded in demo) | Publish versioned lessons, concepts, prerequisite DAGs, and item mappings | No default access to learner responses or marks. |
| **Academic Reviewer** | Designated adjudicator for grade/evidence disputes | Review disputed results and coordinate corrections via authorized grader | Cannot directly mutate grades without authorized LMS/grader correction event. |
| **LMS / Grader Service** | Trusted upstream assessment platform (simulated in demo) | Deliver signed authoritative events, scores, and regrade corrections | No browser session, no instructor UI access, restricted to allowed event types and courses. |
| **System Operator** | Infrastructure/operations maintainer | Monitor health, queue lag, dead-letter jobs, backups, and recovery drills | No routine access to learner answers or personal identifiers. |

---

## 4. Functional Requirements

### 4.1 Four Distinct Academic Decisions
LearnTrace enforces strict separation among four academic constructs:
1. **Exposure:** Recorded when a verified enrollment launches a lesson version. Grants zero automatic time, completion, or mastery credit.
2. **Active Time:** Governed by a single expiring, server-authoritative `activity_owner` lease per learner account across all tabs and devices (30-second heartbeats, 90-second idle cap, atomic generation counter).
3. **Completion:** Awarded only via a trusted LMS completion event or server-validated completion of a version-pinned requirement checklist (e.g., $\text{Complete}(e,v) = L_{e,v} \land Q_{e,v} \land A_{e,v}$).
4. **Mastery:** Updated strictly from independently verified, concept-mapped, finalized assessment evidence.

### 4.2 Concept-Level Intelligence
- Maintain versioned Directed Acyclic Graphs (DAGs) for concept prerequisites; reject cyclic graphs prior to publication.
- Support multi-concept assessment items with positive concept weights summing to `1.0`. Quarantine unmapped items from mastery calculations.
- Compute mastery probabilities via Bayesian Knowledge Tracing (BKT) with daily retention decay ($R = 0.99$) and an experimental difficulty/concept weighted-likelihood extension.
- Classify learner-concept states into `Unencountered`, `Insufficient evidence` (< 3 independent observations), `Struggling` (< 40% unrounded), `Developing` (40% to < 70%), `Proficient` (70% to < 85%), and `Mastered` ($\ge$ 85%).

### 4.3 Detection, Cohort Normalization & Alert Lifecycle
- **Prototype Full Implementation (2 Core Rules):**
  1. *Individual Concept Gap:* Exposure + mastery strictly $< 40\%$ (unrounded) + $\ge 3$ distinct eligible incorrect items across $\ge 2$ distinct learning sessions or days + new qualifying error.
  2. *Shared Content Concern:* First independent attempt per learner on equivalent item versions; uncertain below 20 learners; triggers review at $\ge 20$ learners with strictly $> 35\%$ failure rate (e.g., $7/20 = 35\%$ does not trigger; $8/20 = 40\%$ qualifies subject to expected difficulty).
- **Visible Review Patterns (Pilot Calibration):** Misconception, Learning Friction, Missed Milestone (Disengagement), Prerequisite Gap / Decline.
- **No Single-Signal Conclusion:** Inactivity, a single wrong answer, time spent, an unverified AI label, retention decay alone, or a single multi-concept error cannot trigger a conceptual-gap alert.
- **Lifecycle & Anti-Fatigue:** One active alert per `(enrollment, concept/subject, type)` across states (`open`, `acknowledged`, `intervention_assigned`, `snoozed`, `resolved`, `dismissed`). Enforce a 72-hour notification cooldown, send-time eligibility rechecks, and in-app digest previews.

### 4.4 Instructor Dashboard & Intervention Workflow
- Three primary views: **Review Queue**, **Case Detail**, and **Cohort Overview** (concept heatmap + accessible table alternative).
- Action controls on every alert: **Assign Intervention**, **Acknowledge**, **Snooze** (with expiry), and **Dismiss** (with required reason).
- Record intervention activity, rationale, scheduled 7-day follow-up date, follow-up outcome, and alert usefulness feedback as authenticated feedback events.

### 4.5 Hybrid AI Assistance (Pilot / Future Phase)
- Separate deterministic analytics from advisory LLM rubric extraction and summary drafting.
- Keep external LLM calls disabled in the local prototype; use synthetic reviewed excerpts and deterministic rule-based briefs.

---

## 5. Non-Functional Requirements

| Category | Requirement / Target |
| :--- | :--- |
| **Scale (Pilot Baseline)** | 100 concurrent active learners; ~3.33 req/s steady heartbeat rate, up to 16.67 req/s unchecked 5-tab burst, plus simultaneous 100-learner quiz deadline bursts. |
| **Latency & Freshness** | Provisional `p95` ingestion receipt latency $\le 500\text{ ms}$; `99%` of derived learner/cohort profile updates completed within `2 minutes`. |
| **Durability & Consistency** | Zero lost acknowledged submissions; zero duplicate scores; atomic event + job commit; enrollment-ordered serialized processing. |
| **Availability & Overload** | Shed optional telemetry (heartbeats, AI briefs) before degrading authoritative assessment ingestion. |
| **Security & Privacy** | Deny-by-default RBAC/ABAC + PostgreSQL RLS; same-origin TLS 1.3; strict CSP/CSRF; pseudonymous analytics IDs separated from learner names; deletion tombstones surviving backup restore. |
| **Accessibility** | Target **WCAG 2.2 AA**: keyboard navigation, visible focus states, ARIA/screen-reader labels, text indicators alongside colors, and table alternatives for heatmaps. |
| **Recovery Objectives (Pilot)** | Encrypted backups + PITR; proposed RPO of 5 minutes (explicitly approved boundary) and RTO goal of 2 hours verified via quarterly restore drills. |

---

## 6. Five-Minute Prototype Demonstration Script

The local prototype must execute a complete, repeatable 5-minute demonstration using 100 synthetic learners, two instructors with isolated cohorts, two courses (`AI101` + secondary course), and a simulated LMS:

| Minute | Step | Verifiable Outcome |
| :--- | :--- | :--- |
| **0–1 min** | **Find a learner who may need help** | Open `AI101` review queue; select `L027` (3 distinct misses across 2 days). Inspect eligible vs. excluded evidence, assistance flags, and last update timestamp. |
| **1–2 min** | **Check the explanation** | Inspect the 4-item Retrieval Strategies timeline (`50.0% -> 80.4% -> 41.9% -> 41.4% -> 28.5% -> 14.5%`). Verify prerequisite `Embeddings` is strong (`85%`), cohort failure is `8%`, and inspect reviewed assignment excerpt (`"Increase chunk overlap"`). |
| **2–3 min** | **Change the evidence (Regrade)** | Switch to cohort test case; submit a signed correction moving a shared item from `7/20` (35%) to `8/20` (40%). Confirm shared content issue triggers and cases solely dependent on that item are withheld without altering grades. |
| **3–4 min** | **Choose support & measure recovery** | Assign a chunk-overlap vs. top-k exercise, schedule a fresh unassisted 7-day check, record alert usefulness, and view follow-up / missing-outcome tracking. |
| **4–5 min** | **Prove record integrity & isolation** | Resend a committed quiz event (verify single score, `200` idempotent receipt); switch tabs across courses (verify single bounded active clock); sign in as Instructor 2 from another cohort (verify `403/404` access denial on `L027`). |

---

## 7. Scope Boundary: Local Prototype vs. Controlled Pilot vs. Out of Scope

| Capability | Local Prototype (Milestones 1–4) | Controlled Pilot (Milestone 5) | Explicitly Out of Scope (V2) |
| :--- | :--- | :--- | :--- |
| **Data & Users** | 100 synthetic learners, 2 instructors, 2 courses, resettable seed | Real `AI101` cohort after silent shadow pilot | Automated academic penalties |
| **LMS Integration** | Built-in signed LMS event simulator | Production LMS contract + signed webhooks | Surveillance / proctoring identity checks |
| **Authentication** | Loopback-only password + TOTP demo sign-in | Institutional OIDC (Auth Code + PKCE) + MFA | Autonomous LLM grading |
| **AI Assistance** | Disabled; synthetic excerpts + deterministic briefs | Async hosted LLM with PII redaction, caps & review | Direct LLM DB writes or tool execution |
| **File Uploads** | Simulated rejected/pending states only | Private object storage (PDF/text $\le$ 10 MiB) + AV scan | Executing learner code inside app/workers |
| **Notifications** | In-app digest preview | Live digest delivery (after instructor sign-off) | Distributed microservices / Kafka without bottleneck |
| **Course Authoring** | Seeded curriculum & DAGs in migrations/seeds | Versioned publication pipeline | Full GUI course builder & admin suite |

---

## 8. Pilot Success Metrics & Release Gate

### Proposed Operational Targets (V2 §15.2)
- **Actionability:** $\ge 70\%$ of alerts lead to appropriate instructor action.
- **Dismissal Rate:** $\le 20\%$ (with dismissal reasons logged separately).
- **Alert Fatigue:** $\le 10$ notifications per instructor per week.
- **Duplicate Notifications:** $< 5\%$ repeated alerts without materially new evidence.
- **Median Detection Delay:** $< 24\text{ hours}$ from qualifying evidence to alert availability.
- **Educational Recovery (7-day follow-up):** Track fresh unassisted success, reduced repeated misconception, and $\ge 15$ percentage-point mastery gain; report missing follow-ups separately and flag selection bias (observational gain is not causal proof).

### Pre-Pilot Release Gate & Decision Owners
Before transitioning from prototype to live pilot:
1. **Product Lead:** Confirm LMS contract, IdP launch flow, grade authority, and historical replay integration.
2. **Academic Lead:** Approve item independence rules, feedback transitions, BKT thresholds, exception policies, recovery criteria, and instructor workload caps.
3. **Security & Privacy Leads:** Approve data protection notices, jurisdiction compliance, retention/deletion rules, accessibility checks, hosting, and incident response.
4. **Operations Lead:** Approve capacity budget, RPO/RTO targets, rollback procedures, and measured load/restore drill results.
5. **Engineering Gate:** Prove zero lost acknowledged submissions, zero duplicate scores under retry/concurrency races, enrollment isolation, successful backup restore + replay, and bounded resource consumption under 100-user $\times$ 5-tab synchronized burst load with AI outage.
