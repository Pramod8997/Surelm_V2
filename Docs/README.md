# SureLM LearnTrace V2 — Complete Engineering Documentation Package

This documentation package consolidates the **SureLM LearnTrace V2 System Design Baseline** and the **Three-Tier Prototype Proposal** (React + TypeScript, Node.js LTS + Fastify, PostgreSQL 16+) into a build-ready engineering blueprint.

## Package Contents

| Document | Purpose |
| :--- | :--- |
| `01-Product-Requirements.md` | Business objectives, actors, functional/non-functional requirements, 5-minute demo script, scope boundaries, and pilot release gate. |
| `02-System-Architecture.md` | Three-tier modular monolith architecture, module boundaries, sequence/component diagrams, DB connection pool partitioning, capacity planning, and scalability roadmap. |
| `03-Database-Design.md` | Complete PostgreSQL 16+ DDL (all tables, constraints, `EXCLUDE USING gist` overlap prevention, partial unique alert indexes), ERD, indexing strategy, RLS (`SET LOCAL`), and retention/tombstone policy. |
| `04-API-Specification.md` | Full `/api/v1` endpoint contracts, HMAC LMS signing protocol, error envelope, HTTP status codes, pagination, `ETag`/`If-Match` concurrency, and rate limits. |
| `05-Security-Architecture.md` | RBAC/ABAC actor matrix, local demo vs. OIDC+MFA pilot auth, session/CSRF/CSP browser hardening, Top-5 threat model, PII minimization, tamper-resistant audit logging, and backup/restore protocol. |
| `06-Learning-Analytics.md` | Four academic decisions, activity ownership protocol, versioned completion, concept DAG rules, exact weighted BKT equations, L027 worked example (`14.5%`), cohort normalization (`7/20` vs `8/20`), and alert lifecycle. |
| `07-AI-Governance.md` | Deterministic vs. advisory LLM boundary, local demo vs. pilot posture, strict JSON/excerpt validation, prompt injection defense, PII redaction, token budget & caching model, and shadow-pilot evaluation metrics. |
| `08-UI-UX-Specification.md` | WCAG 2.2 AA design system, Review Queue, Case Detail (`L027` wireframe), Cohort Overview heatmap + table alternative, intervention/follow-up modals, error states, and browser heartbeat UX. |
| `09-Testing-Strategy.md` | Automated testing pyramid, all **60 V2 acceptance scenarios** mapped to verification methods, **15 additional hardening tests (61–75)**, and the **100-concurrent-user k6 load, 5-tab sprawl & deadline burst test plan**. |
