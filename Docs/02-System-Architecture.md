# 02 — System Architecture

**Architecture Style:** Three-Tier Modular Monolith (Prototype & 100-Learner Pilot)  
**Primary Prototype Stack:** React 19 + TypeScript (Vite) | Node.js LTS + Fastify + TypeScript (`pg`) | PostgreSQL 16+  
**Note on V2 Baseline Adaptation:** The original V2 architecture baseline proposed Python/FastAPI/SQLAlchemy with separate API and worker processes. The consolidated Prototype Specification adapts the backend to **Node.js LTS + Fastify + TypeScript** so presentation, API validation schemas, and analytics rules share one typed codebase while keeping all academic rules, database invariants, and security controls identical.

---

## 1. Why a Modular Monolith?

At 100 learners (~3.33 heartbeat req/s steady state, ~720k heartbeats/month), distributed microservices and external message brokers add operational failure modes without solving an actual bottleneck.

- **Single Deployable Application Tier:** Fastify serves the compiled React SPA and `/api/v1` endpoints from the same origin, eliminating CORS exposure while maintaining strict internal module boundaries.
- **PostgreSQL as Store + Transactional Queue:** A relational `processing_jobs` table inside PostgreSQL guarantees that persisting an event (`learning_events`) and scheduling its analytics work (`processing_jobs`) occur in one ACID transaction—eliminating dual-write inconsistencies.
- **Bounded In-Process Job Loop (Demo) -> Separate Worker Process (Pilot):** Locally, a bounded job loop runs inside the Node.js application with reserved DB pool isolation. Once measured contention appears, the exact same worker module runs in a separate Node.js container against PostgreSQL without code rewrites.

---

## 2. Three-Tier Component Diagram

```mermaid
flowchart TB
    subgraph ClientTier ["Tier 1: Presentation (Browser / Same-Origin HTTPS)"]
        UI["React + TypeScript SPA (Vite)<br/>Review Queue | Case Detail | Cohort Heatmap | Demo Simulator"]
        HB["Browser Heartbeat Controller<br/>Page Visibility API | Staggered 30s Timer | Tab Ownership"]
    end

    subgraph ExternalBoundary ["External Boundaries (Simulated in Prototype)"]
        LMS["LMS / Authorized Grader<br/>Signed HMAC Webhooks (Events & Corrections)"]
        IDP["Identity Provider (OIDC + MFA in Pilot)<br/>Loopback Password + TOTP in Demo"]
        LLM["Hosted LLM API (Disabled in Demo)<br/>Advisory Rubric Extraction & Briefs"]
        OBJ["Private Object Storage (Pilot)<br/>Quarantined Assignment Uploads"]
    end

    subgraph AppTier ["Tier 2: Application (Node.js LTS + Fastify + TypeScript)"]
        GW["HTTP Ingress & Security Middleware<br/>TLS 1.3 | Session Cookie | CSRF & Origin | Rate Limiter | JSON Schema"]
        
        subgraph Modules ["Modular Monolith Domains"]
            M_AUTH["authz<br/>RBAC/ABAC & Session Store"]
            M_ING["ingestion<br/>Verify, Canonical Hash, Deduplicate, Outbox Commit"]
            M_ACT["activity<br/>Server-Authoritative Lease & Generation Lock"]
            M_COMP["completion<br/>Pinned Checklists & Award Protection"]
            M_MAST["mastery<br/>Concept DAG Validator & Weighted BKT Engine"]
            M_COH["cohort<br/>First-Attempt Normalization & Item Stats"]
            M_DET["detection<br/>Alert Rules, Cooldowns, Digest Recheck"]
            M_INT["interventions<br/>Decisions, Follow-ups & Feedback Events"]
            M_AI["ai_advisory (Pilot)<br/>PII Redactor, Schema Guard, Fallback"]
        end

        LOOP["Bounded Transactional Job Loop<br/>FOR UPDATE SKIP LOCKED | Enrollment Serialization"]
    end

    subgraph DataTier ["Tier 3: Data (PostgreSQL 16+)"]
        DB_CORE[("Authoritative Academic Tables<br/>enrollments, learning_events, attempts, responses, awards")]
        DB_STATE[("Derived Analytics & Alert State<br/>concept_state, cohort_stats, alerts, interventions")]
        DB_OPS[("Queue, Lease & Security Tables<br/>processing_jobs, activity_owner, sessions, audit_logs, tombstones")]
    end

    UI <-->|"Same-Origin JSON + HttpOnly Cookie + CSRF"| GW
    HB -->|"Staggered 30s Renewals"| GW
    LMS -->|"Signed HTTPS POST /integrations/events"| GW
    IDP -.->|"Auth Code + PKCE (Pilot)"| M_AUTH
    GW --> M_AUTH
    GW --> M_ING
    GW --> M_ACT
    GW --> M_INT
    GW --> M_DET

    M_ING -->|"1 ACID Tx: Event + Fact + Job"| DB_CORE
    M_ING -->|"Outbox Job"| DB_OPS
    M_ACT -->|"Row Lock on learner_id"| DB_OPS
    
    DB_OPS -->|"Claim Ready Jobs"| LOOP
    LOOP --> M_COMP
    LOOP --> M_MAST
    LOOP --> M_COH
    LOOP --> M_DET
    LOOP -.->|"Async Only (Pilot)"| M_AI
    M_AI -.->|"Redacted Prompt"| LLM
    M_ING -.->|"Presigned Private Write (Pilot)"| OBJ

    M_MAST --> DB_STATE
    M_COH --> DB_STATE
    M_DET --> DB_STATE
    M_INT -->|"Feedback Event"| M_ING
```

---

## 3. Internal Module Boundaries & Interfaces

Every internal module communicates through explicit TypeScript interfaces and never bypasses another module's invariants:

| Module | Owned Tables | Responsibility | Strict Invariant |
| :--- | :--- | :--- | :--- |
| `authz` | `accounts`, `grants`, `sessions`, `audit_logs` | Authenticate callers, verify active teaching/enrollment grants, manage CSRF & session expiry | Deny by default; recheck grants on queued actions. |
| `ingestion` | `learning_events`, `assessment_attempts`, `item_responses`, `processing_jobs` | Validate source signature & schema, compute canonical payload hash, deduplicate, commit outbox | Never return `202` before durable DB commit. |
| `activity` | `activity_owner`, `activity_intervals` | Enforce single account-level lease, atomic generation increment, 90s idle cap, 5-min compaction | Account-level active credit never exceeds elapsed valid wall time. |
| `completion` | `course_requirements`, `lesson_progress`, `course_completion` | Track verified checkpoints and evaluate version-pinned checklists | Never revoke earned awards on mid-term curriculum updates. |
| `mastery` | `concepts`, `concept_prerequisites`, `items`, `item_concepts`, `learner_concept_state` | Validate acyclic DAGs, execute deterministic weighted BKT, compute learner state labels | Only finalized, unassisted, first independent item-family attempts update mastery. |
| `cohort` | `cohort_item_statistics` | Aggregate first independent attempts per cohort & item family; detect $>35\%$ failure clusters at $N \ge 20$ | Never modify learner grades when flagging suspect content. |
| `detection` | `alerts`, `alert_evidence` | Evaluate alert eligibility, suppress suspect-item-only alerts, enforce 72h cooldown & send-time rechecks | Exactly one active alert per `(enrollment, subject, type)`. |
| `interventions` | `interventions`, `alert_feedback` | Manage instructor state transitions (`Acknowledge`, `Assign`, `Snooze`, `Dismiss`), 7-day follow-ups | Instructor decisions emit authenticated feedback events back into ingestion. |
| `ai_advisory` | `assignment_evaluations` (pilot) | PII redaction, versioned rubric prompt assembly, JSON/excerpt verification, deterministic fallback | Zero DB-write or grading tools; strictly advisory. |

---

## 4. End-to-End Event Processing Sequence

```mermaid
sequenceDiagram
    autonumber
    participant LMS as LMS / Grader Service
    participant API as Fastify Ingestion API
    participant PG as PostgreSQL (Primary + Queue)
    participant WRK as Bounded Job Worker
    participant UI as React Instructor Dashboard

    LMS->>API: POST /api/v1/integrations/events (HMAC Signed, Nonce, Timestamp)
    API->>API: Verify Signature, Freshness, Principal Scope, Strict JSON Schema
    API->>PG: BEGIN TRANSACTION
    API->>PG: Check (source_id, event_id) & Canonical SHA-256 Digest
    alt Identical Retry
        PG-->>API: Existing Receipt Found
        API->>PG: ROLLBACK (No-op)
        API-->>LMS: 200 OK (Original Receipt)
    else Conflicting Payload for Same event_id
        PG-->>API: Digest Mismatch
        API->>PG: Log Conflict Audit Record & ROLLBACK
        API-->>LMS: 409 Conflict
    else New Valid Event
        API->>PG: Deduplicate Logical Attempt/Revision
        API->>PG: INSERT learning_events + academic fact + processing_jobs
        API->>PG: COMMIT
        API-->>LMS: 202 Accepted (receipt_id, received_at, status="queued")
    end

    loop Bounded Worker Poll (Connection Pool Partitioned)
        WRK->>PG: BEGIN; SELECT job FOR UPDATE SKIP LOCKED (Ordered per Enrollment)
        WRK->>PG: Lock enrollment state row (Serialize concurrent workers)
        WRK->>WRK: Run Deterministic BKT / Completion / Cohort Stats / Alert Policy
        WRK->>PG: UPDATE derived state + mark event processed_at + mark job completed
        WRK->>PG: COMMIT
    end

    UI->>API: GET /api/v1/cohorts/{id}/alerts (Session Cookie)
    API->>PG: BEGIN; SET LOCAL app.account_id=...; Query Scoped Alerts (RLS)
    PG-->>API: Authorized Cases + Uncertainty + ETag
    API-->>UI: 200 OK
```

---

## 5. External System Boundaries

- **LMS Owns Official Grades & Enrollment Truth:** LearnTrace never overrides LMS grades or enrollment status. Regrades and disputes arrive exclusively as signed correction events (`POST /api/v1/integrations/corrections`).
- **Identity Provider Owns Real Sign-In (Pilot):** In production/pilot, institutional OIDC (Authorization Code + PKCE) handles credentials, MFA, and account recovery. The demo loopback password+TOTP adapter is strictly isolated behind a compile/config flag and removed prior to pilot.
- **Database Isolation:** The browser never holds database credentials. The runtime application connects to PostgreSQL using a **non-owner, least-privilege role** subject to Row-Level Security (RLS), completely separate from the schema migration role.
- **AI & File Storage Isolation (Pilot):** External LLM calls and file antivirus scanning run asynchronously outside the critical academic-write transaction path. An AI provider outage never delays quiz ingestion or deterministic alert updates.

---

## 6. Concurrency, Resource Budgets & Backpressure Protection

### 6.1 Connection Pool Partitioning (Critical for 100-User Burst Safety)
Because the prototype runs HTTP handlers and the job loop inside one Node.js application, PostgreSQL pool connections (`max = 20` on 2 vCPU / 4 GiB baseline) must be logically partitioned:
- **Authoritative Academic Writes Pool (`8` connections):** Dedicated to `/integrations/events`, `/integrations/corrections`, and `/alerts/*/decisions`.
- **Interactive Read & Activity Pool (`8` connections):** Serves instructor dashboard reads and `/activity/leases/*/renew`.
- **Background Worker Pool (`4` connections, concurrency cap `2`):** Claims and processes `processing_jobs` so a bulk regrade replay can never starve incoming quiz submissions.

### 6.2 Capacity & Storage Estimates (100 Learners)
Assuming 100 synchronized learners active 2 hours/day over 30 days with 30-second heartbeats (`1,000` bytes raw JSON):

| Sending Pattern | Mean Req/s (Active Window) | Events / Day | Events / Month | Raw Storage / Month |
| :--- | :--- | :--- | :--- | :--- |
| **1 Active Owner (Normal)** | `3.33 req/s` | `24,000` | `720,000` | `720 MB` |
| **2 Unchecked Tabs** | `6.67 req/s` | `48,000` | `1,440,000` | `1.44 GB` |
| **5 Unchecked Tabs (Burst)** | `16.67 req/s` (throttled at 6/min/user) | `120,000` | `3,600,000` | `3.60 GB` |
| **5-Min Compacted Summaries** | — | `2,400 rows/day` | `72,000 rows/mo` | **~90% row reduction** |

*Note:* Future assignment uploads (400 files/month averaging 5 MB) add ~2 GB/month in private object storage before versions and backups.

### 6.3 Overload Shedding Hierarchy
When DB latency, queue age, or request rates exceed configured thresholds, the system degrades strictly in reverse priority order:
1. **Shed First:** Optional LLM brief generation and non-essential dashboard export requests (`429`/`503` + `Retry-After`).
2. **Shed Second:** Activity heartbeat renewals (throttle noisy multi-tab clients at 6/min; degrade gracefully to "uncertain activity").
3. **Preserve Always:** Authoritative LMS assessment events, regrade corrections, and instructor intervention recordings.

---

## 7. Scalability Roadmap

Scale strictly on measured latency (`p95 > 500 ms`), queue age (`> 2 min`), DB connection saturation, storage growth, and cost—not nominal learner count alone.

| Dimension | 100 Learners (Prototype / Pilot) | 10,000 Learners | 100,000+ Learners |
| :--- | :--- | :--- | :--- |
| **Application Tier** | 1 Node.js Fastify container (app + bounded loop) | Multiple stateless API replicas + separate worker containers | Independently scaled ingestion, analytics, and dashboard services |
| **Database** | Single indexed PostgreSQL instance | Monthly/cohort partitioning on `learning_events` & `activity_intervals` | Read replicas for dashboard heatmaps + large table partitions |
| **Job Processing** | PostgreSQL `processing_jobs` (`SKIP LOCKED`) | Parallel partitioned workers or dedicated queue (e.g., BullMQ/SQS) | Distributed partitioned stream processing if measured lag requires |
| **AI Advisory** | Disabled (demo) / Async on-demand (pilot) | Prompt batching, strict revision caching, provider routing | Multi-provider rate-limited pipelines + asynchronous batch APIs |
| **Dashboard Reads** | Indexed derived tables | Materialized / cached cohort aggregates (permission-scoped) | Dedicated analytical read models |
| **Deployment** | Local Docker Compose (2 containers) | Managed containers (ECS/Cloud Run) + managed RDS/Cloud SQL | Autoscaling container cluster with multi-AZ HA |

---

## 8. Local Deployment & Operational Resilience

- **Local Prototype Topology:** Two Docker containers (`app` running Node.js LTS + Fastify serving built Vite assets, and `postgres` running PostgreSQL 16) over a private Docker network, behind local loopback HTTPS (mkcert/self-signed TLS for `Secure` cookie testing).
- **Backup & Point-in-Time Recovery (Pilot):** Independent encrypted snapshots + WAL archiving (proposed 5-minute RPO, 2-hour RTO). Restore drills run in an isolated environment with outbound notifications suppressed, deletion tombstones re-applied, active grants re-verified, and rebuilt state reconciled against receipts and awards before traffic is re-enabled.
