# SureLM LearnTrace V2 — Local Setup, Demo & Verification Guide

## 1. Prerequisites

- **Node.js** `>= 24.0.0` (`npm` workspace support)
- **Docker** and **Docker Compose** (or local PostgreSQL 16+)
- **OpenSSL** (used by `scripts/gen-local-certs.mjs` for loopback HTTPS certificates)

---

## 2. Quickstart (Docker Compose + Local Loopback HTTPS)

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Generate local loopback HTTPS certificates (`certs/localhost.crt` & `certs/localhost.key`):**
   ```bash
   npm run certs:gen
   ```
3. **Create `.env` from `.env.example` and replace placeholder secrets:**
   ```bash
   cp .env.example .env
   ```
   Ensure `APP_ENV=local_demo`, `DEMO_TOTP_ENCRYPTION_KEY` is a 64-character hex string (32 bytes), and `POSTGRES_ADMIN_PASSWORD` / `POSTGRES_APP_PASSWORD` / `DATABASE_URL` / `MIGRATOR_DATABASE_URL` match.
4. **Start PostgreSQL 16 and the Fastify + React container (`127.0.0.1:8443`):**
   ```bash
   docker compose up -d --build
   ```
5. **Bootstrap roles, apply forward-only migrations, and seed the 100-learner dataset:**
   ```bash
   node scripts/bootstrap-db.mjs --verify-roles
   npm run db:migrate
   node scripts/seed-demo.mjs --print-setup
   ```
   Only `--print-setup` prints the local demo login alias, password, and `otpauth://` TOTP URI to stdout.
6. **Open the application:**
   Visit `https://127.0.0.1:8443` (or `https://localhost:8443`) and sign in as `INST01`, `INST02`, or `L027`.

---

## 3. Single-Command Dataset Reset

To cleanly reset the 100-learner synthetic dataset back to baseline (preserving `schema_migrations`):

```bash
npm run db:reset
```

---

## 4. Running the 5-Minute Prototype Demonstration

1. Sign in as `INST01` at `https://127.0.0.1:8443/login` with password + 6-digit TOTP.
2. Open **AI101-2026-F1** **Review Queue** and inspect **`L027` (`Retrieval strategies`)**:
   - Verify `14.5%` mastery (`3 of 4` missed), `Embeddings` prerequisite (`85%`), cohort failure (`8%`), Eligible (`4`) vs Excluded (`2`) evidence toggle, and the `"Increase chunk overlap"` **Synthetic** excerpt.
3. Click **Assign intervention**, schedule a 7-day follow-up, and record a follow-up outcome.
4. Open **Demo LMS Simulator** in the header:
   - Click **Trigger Q012 regrade (7/20 -> 8/20)** to see `FAM_Q012` cross `40%` (`8/20`) and withhold `L001`–`L003` alerts without altering grades.
   - Click **Replay L027 quiz event (200)** to verify idempotent `200 OK` duplicate handling.
   - Test **Acquire Tab A Clock** / **Takeover Tab B Clock** / **Test Stale Tab A Renewal (409)** for single-clock activity ownership.
5. Check **Cohort Overview** (Concept Heatmap + **Accessible Table View** toggle) and **Digest Preview**.
6. Log out, sign in as `INST02` (`ML201-2026-F1`), and verify `L027`'s alert URL returns safe `404` access denial.

---

## 5. Automated Verification & Load Testing

- **Local CI parity (static checks, unit tests, build, bundle secret scan, ephemeral PG16 migrate/seed/reset, integration & security suites as `learntrace_app`):**
  ```bash
  npm run ci
  ```
- **Full local CI + Playwright E2E & `@axe-core/playwright` WCAG 2.2 AA audit:**
  ```bash
  npm run ci -- --with-e2e
  ```
- **100-Concurrent-User k6 Load & Chaos Release Gate (`tests/load/release-gate-100u.js`):**
  ```bash
  node scripts/run-load-test.mjs
  ```

---

## 6. GitHub Actions & Branch Protection

CI workflows in `.github/workflows/` (`ci.yml`, `e2e-and-a11y.yml`, `container-and-migrations.yml`, `load-test.yml`) enforce pinned action SHAs, `actionlint`, TruffleHog secret scanning, `npm audit --audit-level=high`, Trivy container scanning, and least-privilege `learntrace_app` database tests. See [`.github/BRANCH_PROTECTION.md`](.github/BRANCH_PROTECTION.md) for required status checks before merging to `main`.
