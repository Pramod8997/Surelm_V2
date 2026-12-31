# SureLM LearnTrace V2

**An explainable, security-first Learner Analytics and Early Intervention System** — built with **Node.js 24 + Fastify + TypeScript + PostgreSQL 16 + React 19**.

> **Core Principle:** Detect genuine learning difficulties using independently verified academic evidence; treat activity telemetry strictly as context; and keep instructors solely responsible for intervention decisions.

---

## Why LearnTrace Exists (In 30 Seconds)

In most learning platforms, a low quiz score triggers a generic warning—even when the real cause is a **badly worded question**, **only 1–2 attempts**, **using hints**, or **a single tired sitting**.

LearnTrace V2 solves this by strictly separating **four independent academic decisions**:

| Decision           | What Counts                                                                                             | What Is Prevented                                                                                      |
| :----------------- | :------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------- |
| **1. Exposure**    | Verified lesson launch (`lesson_launched`)                                                              | Page views never award time, completion, or mastery credit.                                            |
| **2. Active Time** | Single server-authoritative `activity_owner` lease per account                                          | Opening 5 tabs never multiplies active time; `90s` idle ceiling; `EXCLUDE USING gist` blocks overlaps. |
| **3. Completion**  | Trusted LMS award or version-pinned checklist (`Lessons ∧ Quiz ∧ Assignment`)                           | Pending grades stay `pending_grade`; mid-term curriculum edits never revoke earned awards.             |
| **4. Mastery**     | First finalized, unassisted (`hints_used = 0`, `answer_revealed = false`) response per `item_family_id` | Retakes, assisted answers, quiz totals, and unmapped items cannot inflate mastery.                     |

---

## Visual Tour (Live Prototype Screenshots)

### 1. Loopback-Only MFA Sign-In (`/login`)

Argon2id password verification + RFC 6238 6-digit TOTP (secrets encrypted at rest with AES-256-GCM) with brute-force lockout (`429 Too Many Requests` + `Retry-After`).

![Login Screen](assets/screenshots/01-login.png)

### 2. Instructor Review Queue (`/cohorts/:id/queue`)

Prioritized, cursor-paginated learner cases scoped strictly to the instructor's assigned cohort (`INST01` → `AI101-2026-F1`).

![Review Queue](assets/screenshots/02-review-queue.png)

### 3. Explainable Case Detail — `L027` (`Retrieval strategies`)

Shows _why_ `L027` was flagged (`14.5%` mastery across `3 of 4` distinct items over `2` days), the full BKT trajectory (`50.0% → 80.4% → 41.9% → 41.4% → 28.5% → 14.5%`), prerequisite mastery (`Embeddings`), an **Eligible (4) vs. Excluded (2)** evidence toggle, a **Synthetic** reviewed assignment excerpt (`"Increase chunk overlap"`), a deterministic rule-based brief, and **ETag / `If-Match`**-protected decision controls.

![L027 Case Detail](assets/screenshots/03-case-detail-l027.png)

### 4. Shared Content Review & Automatic Alert Withholding (`Q012`: `7/20 → 8/20`)

When a signed LMS regrade pushes shared item `FAM_Q012` from `7/20` (`35.0%`) to `8/20` (`40.0%`, strictly `> 35%` at `N ≥ 20`), LearnTrace flags **Shared Content Review** at the top and automatically transitions `L001`–`L003`'s dependent alerts to `withheld_suspect_item`—without ever altering student grades.

![Shared Content Review](assets/screenshots/04-shared-content-q012.png)

### 5. Cohort Overview, Concept Heatmap & Accessible Table View

Topologically ordered concept matrix encoding mastery with **color + text label + sample count (`n=`)**, alongside a keyboard-accessible **Table View** toggle and **7-Day Follow-Up** tracker (WCAG 2.2 AA).

![Cohort Overview Heatmap](assets/screenshots/05-cohort-overview.png)

---

## How It Works

```mermaid
flowchart LR
    LMS["Simulated LMS / Grader<br/>(HMAC-SHA256 + Nonce)"] -->|"POST /api/v1/integrations/events"| API["Fastify Modular Monolith<br/>(Single-Origin HTTPS)"]
    UI["React 19 Instructor SPA<br/>+ 30s Heartbeat Client"] <-->|"HttpOnly Cookie + CSRF + ETag"| API
    API -->|"1 ACID Tx: Event + Fact + Job"| PG[("PostgreSQL 16<br/>FORCE RLS + GIST")]
    PG -->|"FOR UPDATE SKIP LOCKED"| WRK["Bounded Worker Loop<br/>(BKT + Cohort Stats + Alerts)"]
    WRK --> PG
```

### Weighted BKT Math (Reproducing `L027` → `14.5%`)

Parameters: `p0 = 0.50`, `G = 0.25`, `S = 0.10`, `T = 0.10` (applied only when `feedback_given = true`), daily retention `R = 0.99`, difficulty weights `w_d ∈ {basic: 1.00, intermediate: 0.75, advanced: 0.50}`.

- Full IEEE-754 doubles are propagated internally (`d = elapsed_seconds / 86400.0`) and compared `< 0.40` **before** rounding (`0.39995` = `struggling`; `0.40000` = `developing`).
- **Two Active Prototype Alert Rules:**
  1. `conceptual_gap`: lesson exposure + unrounded `< 0.40` + `≥ 3` distinct missed `item_family_id`s across `≥ 2` distinct qualifying sittings/days (midnight-crossing single sittings stay `1` sitting).
  2. `cohort_content_issue`: first independent attempt per learner; `uncertain` below `20`; triggers review at `N ≥ 20` with strictly `failure_rate > 35%` (`7/20` normal; `8/20` suspect).

### Partitioned Connection Pools (`max = 20`)

- **Academic Writes (`8`):** LMS ingestion, regrade corrections, instructor decisions.
- **Interactive Reads & Activity (`8`):** Dashboard queries and 30s activity lease renewals.
- **Background Worker (`4`, concurrency `2`):** `processing_jobs` replay and analytics updates—ensuring bulk regrades never starve incoming quiz submissions.

---

## Security & Data Integrity Highlights

| Control                          | Implementation                                                                                                                                                                                                                                     |
| :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Database Isolation**           | Separate `learntrace_migrator` (DDL) and `learntrace_app` (`NOBYPASSRLS`, DML) roles; `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 35 tables using transaction-scoped `SET LOCAL`.                                                                 |
| **Same-Origin Browser Security** | Single-origin HTTPS, CORS disabled, host-only `HttpOnly; Secure; SameSite=Lax` cookie (`lt_sid`, 256-bit SHA-256 hashed), `Origin` + `X-CSRF-Token` validation, strict CSP (`script-src 'self'`), zero `dangerouslySetInnerHTML` or inline styles. |
| **Auth & Session Hygiene**       | Argon2id + AES-256-GCM encrypted TOTP (`local_demo` loopback-only); 30-min idle timeout (**activity heartbeats never extend login**); 8-hr hard cap; 5-failure lockout (`429 + Retry-After`).                                                      |
| **Service Webhook Security**     | `HMAC-SHA256` + `timingSafeEqual`, `±300s` timestamp freshness, PostgreSQL `lms_nonces` replay table, canonical SHA-256 duplicate (`200`) vs. payload conflict (`409`), `64 KiB` limit (`413`).                                                    |
| **Prototype AI Boundary**        | External LLM calls disabled in `local_demo`; deterministic rule-based briefs + `Synthetic` reviewed excerpts + SSRF outbound IP/redirect guard (`assertSafeOutboundUrl`).                                                                          |

---

## Quick Start (Local Demo)

### Prerequisites

- **Node.js** `>= 24.0.0`
- **Docker** (native on Linux/macOS, or inside WSL2 Ubuntu on Windows)
- **OpenSSL** (for local loopback HTTPS certificates)

### 1. Install, Build & Generate Local HTTPS Certs

```bash
npm install
npm run build
npm run certs:gen
```

### 2. Start PostgreSQL 16

On **Linux/macOS**:

```bash
docker run -d --name learntrace-pg -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=localadminpw -e POSTGRES_DB=learntrace \
  postgres:16-alpine
```

On **Windows PowerShell** (using WSL2 Ubuntu Docker, keeping WSL2 awake while running):

```powershell
$wslKeepalive = Start-Process wsl -ArgumentList '-d', 'Ubuntu', '-u', 'root', 'sleep', 'infinity' -WindowStyle Hidden -PassThru
wsl -d Ubuntu -u root docker run -d --name learntrace-pg -p 127.0.0.1:5432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=localadminpw -e POSTGRES_DB=learntrace postgres:16-alpine
```

### 3. Configure `.env`

Copy `.env.example` to `.env` and fill in local random values (`APP_ENV=local_demo`, `HOST=127.0.0.1`, `PORT=8443`, 64-hex `DEMO_TOTP_ENCRYPTION_KEY`, `TLS_CERT_PATH=certs/localhost.crt`, `TLS_KEY_PATH=certs/localhost.key`, matching Postgres passwords).

### 4. Bootstrap Roles, Migrate & Seed 100 Learners

```bash
node --env-file=.env scripts/bootstrap-db.mjs --verify-roles
node --env-file=.env scripts/migrate.mjs --verify-roles
node --env-file=.env scripts/seed-demo.mjs --print-setup
```

### 5. Start the Server & Sign In

```bash
node --env-file=.env apps/server/dist/server.js
```

Open **`https://127.0.0.1:8443`** (accept the self-signed local cert) and print live 6-digit TOTP codes anytime with:

```bash
node --env-file=.env scripts/demo-totp.mjs
```

| Alias    | Role / Cohort                                 | Password               |
| :------- | :-------------------------------------------- | :--------------------- |
| `INST01` | Instructor (`AI101-2026-F1` — primary demo)   | `Demo!Inst01#2026`     |
| `INST02` | Instructor (`ML201-2026-F1` — isolation test) | `Demo!Inst02#2026`     |
| `L027`   | Learner (`AI101` + `ML201`)                   | `Demo!Learner027#2026` |
| `OPS01`  | Operator (`/api/v1/ops/status`)               | `Demo!Ops01#2026`      |

Reset the synthetic dataset cleanly at any time:

```bash
node --env-file=.env scripts/seed-demo.mjs --reset --print-setup
```

For full Docker Compose details and branch protection setup, see [SETUP.md](SETUP.md).

---

## 5-Minute Interactive Demo Walkthrough

1. Sign in as **`INST01`** at `https://127.0.0.1:8443/login`.
2. Open **`L027` (`Retrieval strategies`)** from the Review Queue: inspect `14.5%` mastery (`3 of 4` misses across `2` days), `8%` cohort failure, **Eligible (4) vs. Excluded (2)** evidence, and the `"Increase chunk overlap"` **Synthetic** excerpt.
3. Click **Assign intervention**, schedule a 7-day follow-up, and record a follow-up outcome.
4. Open **Demo LMS Simulator** in the top navigation:
   - Click **Trigger Q012 regrade (7/20 -> 8/20)** → `FAM_Q012` flags **Shared Content Review** (`40.0%`) and `L001`–`L003` alerts move to `withheld_suspect_item`.
   - Click **Replay L027 quiz event (200)** → returns idempotent `200 OK` duplicate receipt without duplicating scores.
   - Click **Acquire Tab A Clock** → **Takeover Tab B Clock** → **Test Stale Tab A Renewal (409)** to see single-account lease protection.
5. Check **Cohort Overview** (Concept Heatmap + **Accessible Table View**) and **Digest Preview**.
6. Log out, sign in as **`INST02`**, and attempt to open `L027`'s alert URL → safe `404` access denial.

---

## Verification & Load-Test Benchmarks

All checks below were executed locally against real PostgreSQL 16 (`learntrace_app`, `NOBYPASSRLS`):

| Suite / Tool                      | Command                                 | Result                                                                                                                                                                                                                                                                                                                                         |
| :-------------------------------- | :-------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Full Local CI + E2E/a11y**      | `npm run ci -- --with-e2e`              | **PASS (`0`)**: `typecheck`, `lint`, `prettier --check`, `17/17` unit tests, `32/32` PG16 integration tests, `20/20` security tests (incl. RLS pool isolation `Test 61`, CSRF/Origin `Test 63`, SSRF `Test 73`), bundle secret scan (`0` leaks), Playwright 5-min demo + `@axe-core/playwright` WCAG 2.2 AA (`0` critical/serious violations). |
| **100-User k6 Load & Chaos Gate** | `node scripts/run-load-test.mjs`        | **PASS (`0`)**: `1236/1236` checks (`100%`), `0.00%` errors, `ingest p95 = 451.54 ms` (`≤ 500 ms`), `dashboard p95 = 396.97 ms` (`≤ 400 ms`), `600` load events committed, `0` lost/unprocessed, `0` duplicate `item_responses`, `0` overlapping `activity_intervals`, `0` failed jobs, `12.23 s` max lag (`≤ 120 s`).                         |
| **Workflow & Container Security** | `actionlint` + `docker build` + `trivy` | **PASS (`0`)**: `0` workflow lint errors across `.github/workflows/*.yml`; non-root `USER node` image; `0` `CRITICAL`/`HIGH` CVEs in Trivy scan.                                                                                                                                                                                               |

---

## Project Layout & Spec Index

```text
├── .github/workflows/       # ci.yml, e2e-and-a11y.yml, container-and-migrations.yml, load-test.yml
├── apps/
│   ├── server/              # Fastify API, partitioned pg pools, RLS helper, analytics modules, worker loop
│   └── web/                 # React 19 + Vite WCAG 2.2 AA SPA + Demo Simulator + heartbeat controller
├── packages/shared/         # Shared TypeScript types, BKT constants, API limits
├── db/
│   ├── migrations/          # Forward-only PG16 DDL (000_extensions, 001_schema, 002_rls_and_indexes)
│   └── seeds/               # Baseline CI seed
├── scripts/                 # bootstrap-db, migrate, seed-demo, demo-totp, gen-local-certs, ci-local, run-load-test
├── tests/                   # unit/, integration/, security/, e2e/, load/
├── assets/screenshots/      # Live UI screenshots for documentation
├── Docs/                    # Authoritative 10-file specification suite (01–09 + README)
├── docker-compose.yml       # 2-container stack (app + postgres)
├── Dockerfile               # Non-root multi-stage Alpine build
└── SETUP.md                 # Detailed setup, reset, and branch protection guide
```

Authoritative specifications live in [`Docs/`](Docs/README.md):
[01-Product-Requirements](Docs/01-Product-Requirements.md) · [02-System-Architecture](Docs/02-System-Architecture.md) · [03-Database-Design](Docs/03-Database-Design.md) · [04-API-Specification](Docs/04-API-Specification.md) · [05-Security-Architecture](Docs/05-Security-Architecture.md) · [06-Learning-Analytics](Docs/06-Learning-Analytics.md) · [07-AI-Governance](Docs/07-AI-Governance.md) · [08-UI-UX-Specification](Docs/08-UI-UX-Specification.md) · [09-Testing-Strategy](Docs/09-Testing-Strategy.md)
