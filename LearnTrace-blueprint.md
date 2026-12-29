# SureLM LearnTrace V2 | Architecture and security review

**Decision requested** — Approve a local, synthetic-data prototype. Live integrations, learner data, external AI processing and production deployment each need separate readiness decisions.

**Source** — [surelm (1).pdf](<surelm (1).pdf>), Pramod S B, 19 December 2026. Reviewed the cover, contents, §§1–17, Figure 1, Appendix A cases 01–60 and Appendix B. Page references use the printed numbers after the cover. The PDF is a proposal. Its examples, capacity estimates and targets are not measured results. The two prior design reviews named in Appendix B were not supplied separately.

## Phase 1 — Requirements and architecture

### 1. What the system must decide

For roughly 100 learners in an AI course, help an instructor decide **who needs support, on which concept, based on what evidence, and what to try next**. A low score can reflect poor item wording, limited exposure, an unusually difficult topic or an individual gap. A missed deadline can reflect an approved extension. Treat those as different cases. Support multiple simultaneous enrollments from the first release.

| User or integration | Required outcome |
|---|---|
| Learner | Accurate academic records across devices and courses, accessible checkpoints and appropriate support. The existing learning management system (LMS) remains the learning surface. |
| Instructor | A ranked queue, concept heatmap, content issues, evidence timeline, uncertainty, recommended action, intervention history and follow-up. The instructor makes the decision. |
| Course owner or reviewer | Publish versioned mappings, prerequisites, assessments, policies and rubrics. Review shared item issues and disputed evidence. This is a proposed separation of duties. |
| LMS and authorized graders | Submit auditable academic facts, retry safely, correct records and reconcile receipts. |
| Operations and privacy staff | Diagnose failures, recover records and enforce access, retention and deletion without routine access to submissions. |

**Scope exclusions** (§2) include automated penalties, surveillance-based identity decisions, autonomous LLM grading, claims of causal impact and speculative distributed infrastructure. A full course authoring system and a learner code execution service are also excluded from this proposal.

### 2. Academic rules and functional requirements

**Four independent decisions** (§§4–6, pp. 5–8)

| Decision | Authority and boundary | Key invariant |
|---|---|---|
| Exposure | Verified enrollment and lesson launch | Opening two courses can produce two exposures. No credit follows from a page view. |
| Estimated active time | One server lease per learner account across tabs, devices and courses | Credited intervals never overlap. Missing activity is unknown. |
| Completion | Trusted platform award or verified checklist for the enrollment's pinned requirement version | All mandatory conditions must hold. Pending grades remain pending. Shared material transfers only through an approved equivalence. |
| Mastery | Independent, mapped, verified evidence per enrollment and concept version | Neither activity, AI output, a quiz total counted alongside items, nor identical retries can supply extra observations. |

**Activity protocol.** On a deliberate switch, lock the account row, close the prior verified interval, increment the generation and bind a new opaque lease to the authenticated session, tab instance and enrollment. A stale acquisition must fail a generation check. A duplicated tab needs its own instance and explicit takeover. Accept increasing renewal sequences only for the live owner. Jitter 30-second heartbeats for visible, meaningful participation or approved media. Use server time, a provisional 90-second idle ceiling and no retroactive credit after expiry, sleep or offline gaps. Credit only bounded, verified elapsed intervals. Merge overlaps conservatively and discard ambiguous portions. Media coverage is a union of verified position ranges, independent of elapsed time. Support reading, screen readers and offline checkpoints. A delayed, verified quiz stays in its original enrollment even after a switch.

**Academic integrity.** Pin the course, item, rubric, requirement and policy versions. Check deadlines against server authority, the course time zone and individual exceptions. Retain UTC occurrence and receipt times. Preserve previous awards on curriculum changes pending a reviewed migration. Withdrawal closes access and ownership. Re-enrollment gets a new record. Flag suspicious sessions for proportionate review or reauthentication only.

**Concept analytics** (§7, pp. 8–9)

1. Validate the directed prerequisite graph for cycles at publication. Require approved positive item-to-concept weights summing to one. Hold untagged evidence for mapping review while preserving the grade. A multi-concept failure calls for a targeted diagnostic.
2. For Bayesian Knowledge Tracing (BKT), start with the illustrative prior 0.50, guess 0.25, slip 0.10, learning transition 0.10 and daily retention 0.99. Multiply the previous estimate by 0.99 raised to elapsed days once per interval. Multiply prior odds by (1 − slip)/guess for correct responses or slip/(1 − guess) for incorrect ones. Convert odds back to probability. Apply the learning transition to the remaining unmastered probability only after qualifying feedback.
3. In the PDF's experimental variant, raise the correct likelihood ratio to the concept weight and the incorrect ratio to concept weight × difficulty weight (basic 1, intermediate 0.75, advanced 0.50). Compare with ordinary BKT in shadow evaluation. Preserve evidence selection, algorithm version and parameters for reproducibility. The worked example recalculates to **80.4%, 41.9%, 41.4% after retention, 28.5%, 14.5%**. Use full precision for decisions.
4. Show unencountered and insufficient evidence before numerical bands. With adequate evidence, use struggling below 40%, developing from 40% to below 70%, proficient from 70% to below 85%, mastered from 85%. Display assistance, distinct count, recency, missing signals and uncertainty alongside estimates. An initial prior is not a measured achievement.

**Detection and workflow** (§§8–10, pp. 10–11)

| Pattern | Eligibility and response |
|---|---|
| Concept gap | Encountered concept, mastery strictly below 40%, at least three distinct eligible incorrect items spanning at least two qualifying sessions or days. Require fresh negative evidence. Offer targeted revision and a diagnostic. |
| Misconception | Same supported label across independent, verified evidence. Link excerpts and recommend clarification. An AI suggestion alone stays in review. |
| Learning friction | Persistent weak performance with unusually high valid active time. Offer a worked example. Unknown activity cannot establish friction. |
| Disengagement | Missed expected milestone after schedule, holiday, extension and accommodation checks. Recommend a supportive check-in. |
| Prerequisite gap or decline | Independently weak relevant prerequisite or sustained decline from previously strong evidence. Recommend a refresher and fresh check. |
| Cohort content issue | Use first independent attempts per learner on approved equivalent versions as known at decision time. Require at least 20 learners and failure strictly above 35%, interpreted against expected difficulty. At 19 the estimate is uncertain. At 20, seven failures do not qualify and eight qualify for review. |

Recompute individual eligibility excluding suspect items. Suppress cases dependent solely on those items and preserve unrelated evidence. Reconcile earlier alerts if a shared problem appears later. Never silently change a grade. Do not diagnose from decay, inactivity, time, one session or one ambiguous response alone.

Keep one active case per enrollment, concept and type. Use a separate cohort issue for shared problems and a milestone key for non-concept cases. Rank by evidence strength and instructional impact. Support open, acknowledged, intervention assigned, snoozed, resolved and dismissed states. Log reasons, actor, action, follow-up date and usefulness. Snooze requires an expiry. Retain decisions through recomputation. Update evidence during the 72-hour notification cooldown. Recheck status, current permissions and eligibility immediately before each digest. Only a versioned escalation rule may bypass cooldown. Deliver minimal messages linking to authenticated views.

### 3. Missing decisions and proposed defaults

The following choices extend the PDF. They are reversible prototype assumptions unless marked as a live gate.

| Unresolved question | Proposed handling |
|---|---|
| Which LMS, identity provider, callback guarantees and source of final grades? | Use a local OIDC provider and simulated trusted LMS. Require stable subject mapping, source-specific authority, event revision semantics, replay capability and signed delivery agreement before integration. No browser grade overrides. |
| What counts as an independent item, session or sufficient evidence? | Use distinct approved item families, first unassisted finalized responses and three eligible observations for numerical bands. Use server-defined learning sessions, never tab IDs. One sitting across midnight should not manufacture persistence. Review retakes, hints, partial credit, feedback and time windows with instructors. |
| What is high time, repeated misconception, strong prior performance or unexpected difficulty? | Leave uncalibrated detectors in shadow mode. Require approved baselines, minimum samples, recovery and reopening rules, severity and escalation policy before sending. Do not infer missing accommodations. |
| Which correction wins, and can an award be revoked? | Require a trusted monotonic revision and explicit supersession. Quarantine competing revisions. Flag disputed awards for registrar review. Agree offline grace periods, equivalence, transfer, appeals and revocation authority before live use. |
| Is this multi-institution SaaS? | One institution initially, with institution keys throughout. Scope ownership to one canonical learner account within that institution. Resolve duplicate identities through audited review. Reassess isolation before onboarding another institution. |
| What happens when course access changes during an export or intervention? | Revalidate before processing, delivery and download. Cancel stale delegated tasks. Preserve authorized academic facts separately from delegated user access. |
| Are minors involved, where may data reside, and who may process it? | Synthetic data only until the institution confirms jurisdiction, legal basis, notices, learner rights, records holds, retention, backup expiry, vendor terms and accessibility requirements. Disable external AI and exports by default. |
| Which availability, loss tolerance and budget are acceptable? | Use the provisional targets below for testing. Confirm the disaster recovery boundary, provider budget, operating hours and escalation owners before production. |

### 4. Recommended stack and deployment

| Layer | Decision and rationale |
|---|---|
| Web | React, TypeScript, Vite, TanStack Query and locally bundled Plotly for instructor views. Provide equivalent keyboard-accessible tables, labels and non-color indicators. Target WCAG 2.2 AA. |
| API | Python, FastAPI, strict Pydantic schemas, SQLAlchemy and Alembic migrations. One modular codebase keeps academic transactions local and exposes an OpenAPI contract. |
| Storage | Managed PostgreSQL with high availability, relational constraints, JSONB for versioned payloads and a transactional job queue. Private object storage for quarantined and approved files. No additional broker initially. |
| Identity | Institutional OpenID Connect (OIDC) with MFA. A backend-for-frontend keeps tokens server-side. Use local Keycloak with synthetic accounts for the prototype. |
| Workers | Separate Python processes for ordered projections, notifications and optional AI. Use NumPy for offline evaluation where useful. Restrict each process to necessary tables and network destinations. |
| Operations | Docker Compose locally. Proposed production mapping is managed containers behind HTTPS ingress and a web application firewall, private managed PostgreSQL, private object storage, managed key and secret services, OpenTelemetry and centralized monitoring. Use infrastructure as code and separate staging and production identities. |

**Trust boundaries and flow**

> Learner browser and instructor dashboard → same-origin HTTPS ingress → session and authorization layer → learning, case and reporting modules  
> Trusted LMS or grader → dedicated authenticated ingestion route → validation and deduplication → PostgreSQL evidence and job transaction  
> Committed jobs → ordered analytics → cohort checks → case reconciliation → authorized dashboard and digest outbox  
> Private quarantine → isolated scanner → approved submission revision → optional restricted AI worker → validated suggestion → human review  
> Instructor action → authorized feedback event → intervention history and outcome evaluation

**Reliability contract** (§§3, 12–14)

1. Validate source, scope, schema, versions, eligibility and freshness. Insert the receipt, authoritative fact and durable work in one database transaction. Acknowledge only after commit. A timed-out caller can retry with the same key. Compare canonical payload digests for conflicts.
2. Lease ready jobs in bounded batches. Serialize academic updates by enrollment and protect cohort updates separately. A job lease alone does not guarantee order. Assign an enrollment sequence and process contiguous work under a lock. Commit derived state, processed marker and follow-on outbox records atomically. Retries are expected. Unique keys prevent duplicate effects.
3. Order historical evidence by trusted effective time, source sequence and stable tie-breaker. Late events and compensating corrections invalidate affected checkpoints. Rebuild the affected learner and cohort states, reconcile cases and retain the original decision-time snapshot. Keep event time separate from when information became available. Suppress historical sends during replay.
4. Use bounded retries with jitter, expiring leases, an isolated failed-job queue and alerts on stalled streams. Keep unrelated enrollments moving. Never skip a failed prerequisite silently. Use provider idempotency keys where available and reconcile ambiguous delivery outcomes before resending.
5. Isolate optional AI, exports and telemetry from assessment connections, queues and resource budgets. If storage cannot commit, return a retryable failure. Never claim that an uncommitted submission was received.

### 5. Logical PostgreSQL schema

Use opaque UUIDs internally and map external identifiers per source. Every scoped table carries an institution key. Composite foreign keys include that key and enforce consistent course, enrollment and version relationships. Use timezone-aware timestamps, immutable published versions, explicit status constraints, numeric probability bounds and server-generated row versions. Restrict deletion of academic references to the authorized retention process.

| Domain and relations | Keys, relationships and enforcement |
|---|---|
| institutions, accounts, identity_links, sessions, role_grants, instructor_assignments | Unique identity provider issuer and subject per institution. Separate restricted identity mapping from pseudonymous analytics. Sessions reference accounts and revocation state. Time-bounded grants link instructors to cohorts and actions. |
| courses, course_versions, cohorts, enrollments, requirement_versions, requirements, schedule_exceptions | Course → versions → cohorts → enrollments. Each enrollment references one learner, cohort and compatible requirement version. Unique source enrollment ID. Store effective deadlines separately from sensitive accommodation reasons. |
| lesson_versions, concept_versions, lesson_concepts, concept_prerequisites, item_versions, item_concepts, item_families | Many-to-many versioned mappings. Unique directed prerequisite pair, no self-edge. Serialize graph publication and validate acyclicity and weight sums in one transaction. Item families encode approved equivalence. |
| learning_events, event_receipts, corrections | Unique source and event ID within institution. Record enrollment, sequence, schema, provenance, occurrence, receipt, digest and validated payload. Unique enrollment sequence. Receipts can refer to an existing canonical fact. Corrections reference superseded facts. |
| assessment_attempts, response_revisions, finalizations | Unique enrollment, assessment version and external attempt. Unique attempt, item version and response revision. One initial finalization per attempt under row lock. Corrections append revisions. Preserve hints, feedback, trusted score and independence decision. |
| submissions, submission_revisions, file_objects, assignment_evaluations, reviews | Unique submission and revision. Immutable object version, digest and quarantine status. Evaluations bind to revision, rubric, prompt and model versions. Human verification records reviewer and cited evidence. Late results cannot replace the current revision. |
| activity_owner, activity_intervals, media_coverage | Account primary key on owner. Store session, enrollment, tab binding, generation, sequence, last renewal and expiry. Enforce non-overlapping credited account time ranges with a GiST exclusion constraint. Deduplicate coverage per enrollment and lesson version. |
| lesson_progress, requirement_evidence, course_completion | Unique enrollment and lesson version, evidence per requirement and fact, and one award per enrollment and requirement version. Lock checklist evaluation and award together. |
| learner_concept_state, learner_engagement_state, evidence_links, projection_checkpoints | Unique current state per enrollment and concept version, engagement per enrollment. Preserve independent counts, last evidence, confidence indicators, algorithm version, watermark and rebuild checkpoints. |
| cohort_first_attempts, cohort_item_statistics, content_issues | Unique cohort, equivalence group and learner for first attempts. Keep item-version breakdown, denominator, expected difficulty, decision cutoff and issue history. Never count one learner twice on re-enrollment. |
| alerts, alert_evidence, case_history, interventions, alert_feedback, follow_ups | One active case via partial unique index on enrollment, non-null subject kind, subject ID and detection type. Many evidence references per case, many actions and outcomes. Preserve reviewer rationale and separate missing outcomes. |
| processing_jobs, processed_events, notification_outbox, deliveries, audit_records, deletion_ledger | Unique job key, consumer and event per projection generation, and recipient, case and notification episode per delivery. Store lease, retry count, next run and safe error code. Restrict audit append and deletion-ledger access independently. |

**Indexes.** Prefix scoped indexes with institution. Index referencing foreign keys and active grants by account and cohort. Use enrollment plus effective time and event ID for replay, cohort plus status and learner for rosters, cohort plus item family and time for statistics, cohort plus status, descending severity and update time for the queue, and case plus timestamp for timelines. Index ready jobs by priority and next run, leased jobs by expiry, pending notifications by due time and raw telemetry by expiry. Use cursor pagination with a unique tie-breaker. Inspect real query plans before adding JSONB indexes or partitions.

### 6. API contract proposal

All application paths below use **/api/v1**. Fields in parentheses describe request and response bodies or query parameters. IDs are opaque strings, timestamps are UTC RFC 3339, revisions are positive integers and counts are nonnegative. Responses include a request ID header. Lists return items and a nullable next cursor, default 25 and maximum 100. Use an idempotency key on retriable mutations, bound to principal, scope, route and request digest. Use If-Match on human edits. Reject unknown writable fields. Keep machine and browser credentials on separate routes.

| Method and path | Principal and input | Success |
|---|---|---|
| GET /auth/login, GET /auth/callback | Browser OIDC state, authorization code and validated return path | 302 to provider or local application with rotated session |
| GET /me, POST /auth/logout | Session, CSRF proof on logout | 200 (account_alias, roles, permitted_scopes, csrf_token) or 204 revoked |
| POST /integrations/events | Trusted LMS or grader, event envelope below | 202 (receipt_id, event_id, status, received_at) committed, 200 for an identical retry |
| GET /integrations/receipts/{id} | Original service with matching source scope | 200 (status, accepted_revision, processed_at, safe_error_code) |
| POST /integrations/corrections | Authorized correction source (original_fact_id, revision, reason_code, replacement, event_id) | 202 (receipt_id, supersedes, rebuild_status) |
| POST /enrollments/{id}/exposures | Owner (lesson_version, launch_id) | 201 (exposure_id, recorded_at) |
| POST /activity/leases | Owner (enrollment_id, tab_instance, expected_generation, takeover) | 201 (lease_id, generation, expires_at, heartbeat_seconds) |
| POST /activity/leases/{id}/renew, DELETE /activity/leases/{id} | Bound session and tab, generation, increasing sequence and permitted visibility or media signal on renewal | 200 (expires_at, accepted_seconds) or 204 closed |
| GET /enrollments/{id}/progress | Owner or assigned instructor | 200 (requirements_version, checkpoints, pending, completion, as_of) |
| POST /enrollments/{id}/submissions | Owner, bounded multipart (assignment_version, revision, file) | 202 (submission_id, revision, scan_status) after durable storage and committed receipt. Quarantine is distinct from academic acceptance. |
| GET /files/{id} | Authorized owner or reviewer, clean object only | 200 streamed attachment after authorization |
| GET /cohorts/{id}/alerts | Assigned instructor (status, type, cursor, limit) | 200 (items containing case_id, alias, subject, severity, status, updated_at, next_cursor at list level) |
| GET /cohorts/{id}/heatmap, GET /cohorts/{id}/content-issues | Assigned instructor (concept_version, as_of) | 200 (cells or issues, sample_sizes, suppressed, as_of) |
| GET /enrollments/{id}/timeline, GET /alerts/{id} | Assigned instructor, bounded date range or case ID | 200 (evidence_refs, counts, mastery, uncertainty, policy_version, suggested_action, history) and ETag |
| POST /alerts/{id}/decisions | Assigned instructor (acknowledge, dismiss, snooze or resolve, reason_code, optional until) | 200 (state, version, updated_at) |
| POST /alerts/{id}/interventions | Assigned instructor (activity_ref, rationale, due_at, follow_up_at) | 201 (intervention_id, case_state, version) |
| POST /interventions/{id}/follow-ups | Assigned instructor (outcome, evidence_refs, usefulness, reason_code) | 201 (follow_up_id, review_status) |
| POST /evaluations/{id}/reviews | Authorized reviewer (revision, decision, supported_labels, evidence_refs) | 201 (review_id, verified_fact_status) |
| POST /course-versions/{id}/publish | Scoped course owner (draft_version, policy_version, mapping_revision) | 200 (published_version, effective_at) after validation |

**Trusted event envelope** (§4.1). Require event_id, event_type, enrollment_id, course_id, session_id where applicable, occurred_at, schema_version and typed payload. For question_answered, require question_id, question_version, attempt_id, response_revision, is_correct, response_time_seconds and hints_used. Resolve the learner from the authenticated source mapping and verify course, attempt and item membership. Record server receipt, source and provenance independently. Support versioned enrollment, quiz finalization, verified checkpoint, award and graded assignment events. Accept score fields only from specifically authorized sources.

**Failure semantics.** Return application/problem+json with type, title, status, stable error code, request ID and optional invalid field names. Never echo sensitive values. Use 400 for malformed input, 401 for invalid authentication, 403 for a disallowed action, 404 for absent or out-of-scope objects, 409 for conflicting event reuse, stale owner or illegal state, 412 for stale If-Match, 413 for size, 415 for media type, 422 for schema or semantic rejection, 428 for missing edit precondition, 429 with Retry-After for throttling and 503 for unavailable durable writes. Unexpected failures return generic 500. A 202 receipt guarantees persistence, not successful projection or a passing grade.

## Phase 2 — Defense in depth

### 7. Five priority threats

Ranked initially by potential academic and privacy harm. Reassess likelihood against the actual LMS, providers and deployment. Each row has an observable pass condition.

| Rank and attack | Controls at the point of risk | Required proof |
|---|---|---|
| 1. A learner or former instructor reads another cohort's timeline, file or cached export | Recheck live membership and action at API, database, job execution and download. Bind caches to subject, scope, permission version and revision. Stream private downloads through an authorization gate. | Cross-scope IDs reveal no data. Revocation before delivery cancels the job. Cases 16–19, 28. |
| 2. A forged or replayed LMS callback or racing finalization changes an award | Source-bound service identity, signed request and freshness check, server-side scoring authority, distinct event and logical keys, unique finalization and locked award transaction. | A retry yields one fact. Altered reuse conflicts. Concurrent finalizations cannot double-count. Cases 20–22, 31–37, 40. |
| 3. A malicious submission attacks a parser, executes code or injects script into the dashboard | Private quarantine, size and type validation, isolated scanning, no execution, safe attachment delivery, text rendering and restrictive CSP. | Unscanned content stays inaccessible. Submitted code never runs. Unsafe markup remains inert. Cases 23–25. |
| 4. An assignment manipulates AI feedback, leaks personal information or attaches stale evidence | Redaction, single-revision context, no tools, schema and excerpt verification, scoped caches, human review, deterministic fallback and immutable revision binding. | Unsupported claims cannot affect a grade, mastery or notification. Old results stay on the old revision. Cases 26–28, 41–42. |
| 5. Concurrent tabs, bogus renewals or expensive jobs inflate engagement or starve deadline traffic | Atomic account lease and generation, bounded server intervals, separate quotas, reserved academic capacity and early shedding of optional work. | No overlapping credit. Deadline submissions survive the tested burst and AI outage. Cases 01–10, 29, 44. |

### 8. Identity and authorization

- Use OIDC authorization code flow with PKCE S256, state, nonce, exact registered redirects and trusted issuer metadata. Validate signatures with pinned allowed algorithms, issuer, audience, expiry, token type and authorized client. Require MFA through the identity provider. Prefer passkeys with user verification and require phishing-resistant MFA for privileged access. Verify assurance claims, provide accessible recovery and require fresh authentication for exports, grant changes and exceptional access. [NIST authentication guidance](https://pages.nist.gov/800-63-4/sp800-63b.html) and [OAuth security practice](https://www.rfc-editor.org/rfc/rfc9700.html).
- Proposed defaults are five-minute access tokens, rotated server-side refresh tokens with reuse detection, a 30-minute idle timeout and eight-hour maximum session. Background pings cannot extend login. Store an opaque random session handle in a **__Host-surelm** cookie with Secure, HttpOnly, SameSite=Lax, Path=/ and no Domain. Store a digest of the handle server-side. Rotate on login and privilege change. Revoke on logout, withdrawal where applicable, recovery or compromise. Never put tokens in URLs, browser storage or logs. [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
- Every route declares a policy. Only explicitly enumerated login/bootstrap routes and minimal liveness checks permit unauthenticated access. Deny by default. Evaluate role, institution, live enrollment or teaching assignment, resource relationship, action, field sensitivity, record state and authentication strength. Limit the learner to own permitted progress and submissions. An instructor cannot publish content or grant roles by default. Course owners cannot read learner files by default. Operators see service health. Time-limit and audit emergency access. Apply equivalent policy to exports, aggregates, caches, AI jobs, digests and background tasks. [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html).
- Enforce PostgreSQL row-level security with read and write checks on scoped relations. Force row security where applicable. Use non-owner runtime roles without superuser or BYPASSRLS privileges, separate migration credentials and transaction-local identity context derived from the verified session. Fail closed on missing context and test connection reuse. Restrict sensitive columns through projections and privileges. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).
- Machine endpoints reject browser cookies. Use narrowly scoped workload credentials and mTLS or verified signed delivery per LMS capability. For signed callbacks bind method, destination, body digest, key ID, timestamp and nonce. Check the delivery timestamp within a proposed five minutes and reject replayed nonces. An authorized retry signs a fresh envelope over the same event ID. Old academic occurrence times follow deadline policy independently. Rotate trusted source keys with a bounded overlap. [HTTP message signatures](https://www.rfc-editor.org/rfc/rfc9421.html).

### 9. Data protection and privacy

- Require TLS 1.3 for browser, service, database, storage and provider connections. Verify hostnames and certificates, disable early data for mutations, automate renewal and enforce HSTS after domain readiness checks. Confirm provider compatibility before selection. Keep databases and workers off the public internet. [OWASP transport controls](https://cheatsheetseries.owasp.org/cheatsheets/Transport_Layer_Security_Cheat_Sheet.html).
- Use managed AES-256 encryption for disks, objects, logs and backups. Envelope-encrypt sensitive identity mappings, refresh credentials and highly sensitive free text using managed keys and authenticated encryption. Separate environments, key administrators and data readers. Prefer workload identity and short-lived database credentials. Keep remaining secrets in a managed vault, outside repositories, images and frontend bundles. [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
- Inventory key owners, versions and dependents. Proposed maximums are 90 days for unavoidable static service secrets and annual wrapping-key rotation, with immediate response to compromise. Activate new versions, migrate writers, rewrap existing data keys, verify reads and restore tests, then retire old access when backup dependencies permit. Revoke compromised credentials and invalidate affected sessions. Audit all key use and failures.
- Store names and contact details apart from pseudonymous analytics. Collect the minimum schedule exception, never a diagnosis. Avoid device fingerprints, raw keystrokes and continuous tracking. Suppress small aggregate cells and prevent differencing through narrow filters. Use a provisional minimum of five learners for general aggregate views, distinct from the 20-learner item rule.
- Define retention by data class. Proposed pilot limits are seven days for raw activity, 30 days for optional AI artifacts and 35 days for rolling backups, subject to approval. Compact activity to five-minute summaries before expiry. Academic evidence retention must cover approved appeal and replay windows. Document which computations remain reproducible after expiry. Apply holds and authorized deletion across objects, derivatives, caches, queues and providers. Reapply a separately protected deletion ledger before reopening any restore.

### 10. Application hardening

Use the [OWASP Top 10](https://owasp.org/Top10/2025/) as a risk checklist and [ASVS](https://owasp.org/www-project-application-security-verification-standard/) Level 2 as a proposed test baseline. Track exceptions, owners and expiry dates. No certification is implied.

| Surface | Required controls |
|---|---|
| Inputs and database | Strict versioned allowlists, bounded lengths, arrays, nesting, timestamps, enums, numeric domains and cross-field checks. Separate input and output schemas. Parameterize all SQL, including reports. Map selectable sort keys to fixed columns. Disable dynamic evaluation and unsafe deserialization. Neutralize spreadsheet formulas on export. [SQL injection prevention](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html). |
| Browser and CSRF | Same-origin deployment with cross-origin API access disabled. If an integration requires CORS, allow exact approved origins, methods and headers only. Never combine credentials with wildcard origins. Require session-bound CSRF tokens and exact Origin validation for cookie-authenticated mutations including uploads and logout. Reject cross-site mutations using Fetch Metadata where available. Keep GET read-only except the protected login protocol. [CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html). |
| XSS and framing | Render untrusted strings as text. Disallow raw HTML and unapproved link schemes. CSP defaults to none, scripts limited to approved nonces or hashes, styles self or nonce, connections and fonts self, images self, objects, base and frame ancestors none, forms self. No unsafe-eval. Test chart compatibility and use the table fallback if necessary. Require nosniff, no-referrer, restricted Permissions-Policy and private no-store responses. Assume top-level LMS launch. Embedded launch needs a separate review. [CSP guidance](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html). |
| SSRF | No fetching learner-provided links. Configure connector destinations administratively. Use default-deny egress with an approved proxy, verified HTTPS, strict host and port lists, no redirects, DNS and connection-time IP checks blocking local, private, link-local, reserved and metadata destinations for public connectors, plus time and byte limits. [SSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html). |
| Files | Initially accept plain text and approved PDF submissions only. Verify actual format, extension, MIME and size. Reject archives and active documents by default. Quarantine with random object names and no public ACLs. Scan and parse in a resource-limited isolated process without outbound access. Fail closed on scanner outage. Bound expanded content and page counts. Never execute learner code. Reconcile orphan uploads. [File upload guidance](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html). |
| AI | Off by default. Send only approved, minimized excerpts and versioned rubric context to an approved provider. Use no privileged tools, shared memory or arbitrary retrieval. Restrict labels, response size and JSON schema. Verify cited spans against the exact source revision. Route ambiguity to an instructor. Store provenance and cache by institution, authorized scope, revision, rubric, model and prompt. A reviewer must create a separate verified fact under policy. [Prompt injection guidance](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html). |
| Resource abuse | Starting limits per account are six renewals/minute, 60 interactive reads/minute, ten uploads/hour and 10 MiB/file. Cap ordinary event bodies at 64 KiB. Apply bursts, IP, source, account and cohort budgets separately. Avoid locking out a campus sharing one IP. Reserve a measured service quota for academic writes. Bound offline buffers, query cost, worker concurrency, job age and provider spend. Shed reports, AI and telemetry first. |

### 11. Resilience, operations and recovery

**Observability.** Emit structured, access-restricted audit events for sign-in, denied access, sensitive reads and exports, grant changes, awards, corrections, reviews, notifications, deletions and restores. Capture UTC time, request ID, pseudonymous actor and resource references, action, scope, decision, policy version and safe reason. Separate audit storage from application writes and protect against modification. Exclude raw answers, prompts, names, contact details, cookies, tokens, signed URLs, secrets and full request bodies. Sanitize log delimiters, redact traces and keep personal identifiers out of metric labels. Restrict internal diagnostics and disable production debug responses. [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

**Capacity and alarms.** The PDF estimates 3.33 average heartbeat requests/second during synchronized use, 720,000 ticks or 720 MB raw/month for one owner, and 3.60 GB/month for five unchecked tabs. Five-minute summaries yield around 72,000 rows/month. Files add about 2 GB/month before copies. The example AI workload is 1.4 million input and 150,000 output tokens/month before retries. Benchmark a 2-vCPU, 4-GiB API and worker configuration with PostgreSQL separate. These are planning inputs only.

Proposed pilot targets are p95 durable event receipt below 500 ms excluding file transfer, 99% of structured projections within two minutes and 99.9% monthly API availability. Track database saturation, replication lag, connection waits, oldest job age, dead letters, conflicts, missing signals, disk growth, failed scans, AI cost and backup freshness. Page on failed backups, lost replication protection, persistent academic backlog, storage exhaustion risk or sustained write failures. Give each alert an owner and runbook.

**Failure domains.** Require synchronous multi-zone commit for zero acknowledged academic loss under the tested single-zone failover model. Prevent stale-primary writes during failover. Use durable replicated file storage before acknowledging uploads. For a regional disaster, propose a recovery point within five minutes and service restoration within two hours, with encrypted independent backups, continuous log archival, object versioning and approved recovery location. A five-minute recovery point permits loss. If no loss is acceptable across regions, require synchronous remote durability or a proven independently durable upstream log for every acknowledged fact before go-live. [PostgreSQL standby design](https://www.postgresql.org/docs/current/warm-standby.html) and [point-in-time recovery](https://www.postgresql.org/docs/current/continuous-archiving.html).

**Restore drill.** Before pilot and quarterly thereafter, restore to an isolated environment, disable delivery and external processing, recover database and matching object versions, reapply deletions and current grants, reconcile source receipts, rebuild projections, compare awards, state and counts, then test access and controlled cutover. Record measured recovery point and elapsed time. Exercise key recovery, worker crashes, provider outage and incident response. Incident runbooks cover containment, credential revocation, evidence preservation, impact assessment, institutional notification decisions and post-incident review.

## Phase 3 — Execution and release plan

### 12. Milestones after approval

Each module will include documented interfaces, migrations where relevant, configuration without secrets, unit and security tests, reproducible setup, verification steps and known limitations. Use synthetic fixtures and real PostgreSQL for integrity and concurrency tests. Build the following in order.

| Milestone | Deliverable | Exit criterion |
|---|---|---|
| M1. Secure foundation | Local Compose environment, React shell, FastAPI, PostgreSQL, local OIDC and MFA, two cohorts, one dual-enrolled learner, scoped roles, audit trail, CI and setup guide | Login and logout work. A learner cannot open the instructor dashboard. Moving between cohorts or reusing a database connection cannot leak records. |
| M2. Academic records | Simulated trusted LMS, transactional ingestion and receipts, enrollment versions, lease switching, completion checklist, finalization and corrections | Demonstrate two courses, one credited interval, a delayed quiz in its original course, duplicate delivery, a pending award and exactly one valid completion. |
| M3. Analytics | Validated graph, ordinary and experimental BKT, evidence filters, cohort statistics, ordered worker, replay and deterministic case generation | Reproduce the PDF example and strict thresholds. Regrade and replay converge. Provider access remains disabled. |
| M4. Working prototype | Ranked dashboard, heatmap, evidence timeline, content review, intervention, snooze, dismissal, follow-up and preview digest with deterministic summaries | Run the demonstration below end to end in a browser. Provide local startup, reset and test instructions. No live messages or external AI calls. |
| M5. Production integrations | Validated institutional LMS and SSO adapters, private submission lifecycle, isolated scanning, optional advisory AI, human review and delivery adapter | Staging contract and revocation tests pass. Malformed, unavailable or stale AI cannot alter academic processing. Security and privacy reviews precede any real data. |
| M6. Reliability and security qualification | Infrastructure as code, hardened deployment, monitoring, incident and recovery runbooks, accessibility checks, load tests and independent application security review | All applicable Appendix A tests pass, including outage, isolation and recovery drills. Resolve release-blocking findings and document residual risk. |
| M7. Shadow pilot and controlled release | Approved historical replay or silent pilot, instructor adjudication, calibration, staged feature flags, rollback rehearsal and support handover | Review detection quality, workload and subgroup risks. Obtain institutional and instructor sign-off before enabling interventions or external delivery. |

**Prototype demonstration.** An instructor signs in and sees the synthetic AI101 case for L027. The timeline explains the 14.5% estimate from four distinct items, three incorrect across two days, with a separate low cohort failure baseline. The instructor assigns a targeted exercise and a fresh diagnostic. A new result updates the case and follow-up history. Replaying the same event leaves the score unchanged. A second instructor outside the cohort cannot retrieve the case. A separate fixture changes a shared item's failures from 7/20 to 8/20 and demonstrates content review and evidence-specific suppression. This is a proposed demo, not a test result.

### 13. Verification and delivery controls

**Continuous integration from M1.** Require reviewed changes, protected branches, locked dependencies, pinned build actions and least-privilege short-lived CI credentials. Run linting, typing, unit and property tests, PostgreSQL integration tests, API schema checks, migration tests and browser journeys. Scan secrets, static code, dependencies, containers and infrastructure on changes and on a schedule. Use automated update proposals, generate a software bill of materials and sign release artifacts. Block exposed secrets and unresolved critical or exploitable high-risk issues. Time-limit documented exceptions.

**Deployment.** Promote the same verified image through isolated environments. Run non-root containers with read-only filesystems where possible, dropped capabilities and resource limits. Use backward-compatible expand-and-contract migrations, readiness probes, staged rollout and rollback to the last compatible image. Protect production changes with review. Roll back notification and AI features independently of ingestion. Exercise restoration before irreversible schema changes.

**Planned Appendix A coverage.** Every ID below refers to the PDF's test, not a passed check. Each implementation test must identify its fixture, actor, action, expected state and prohibited side effects.

| PDF IDs | Required checks |
|---|---|
| 01–05 | Two exposures, one owner, stale generation rejection, reload idempotence and no sleep credit. |
| 06–10 | Background media, final-frame seek, repeated or fast playback, accessible or offline activity and delayed quiz after switch. |
| 11–15 | Shared lessons, pending grades, independent awards, pinned curriculum and clean re-enrollment. Exhaust the two-course checklist's 64 combinations and verify the 49/7/7/1 outcome counts. |
| 16–19 | Identity mismatch, unauthorized course, foreign cohort including files and caches, and revoked queued access. |
| 20–24 | Forged academic claims, invalid or repeated callback, changed duplicate payload, oversized upload and non-execution of submitted code. |
| 25–30 | Unsafe rendering, prompt injection, redaction, stale cache, flood handling and deletion after restore. |
| 31–35 | Duplicate event, duplicate logical response under a new ID, total versus item scores, concurrent finalization and concurrent concept workers. |
| 36–40 | Atomic event and job failure, crash after state update, late submission, incorrect clock and regrade reconciliation. |
| 41–45 | AI outage or invalid output, obsolete evaluation, unknown schema or poison job, database or disk failure, and restore without historical messages. |
| 46–50 | No or insufficient evidence, one poor session, repeated item, assisted or guessed response and ambiguous advanced multi-concept item. |
| 51–55 | Exactly 40%, 19 independent learners, 7/20 versus 8/20, late cohort discovery and invalid graph or missing mapping. |
| 56–60 | Schedule exceptions, decay alone, 72-hour cooldown, recovery before digest and absent seven-day follow-up. |

Add negative tests for every role, object, method and field, session fixation and revocation, CSRF, CORS, CSP, blocked outbound destinations, safe errors, secret rotation, upload scanner failure and audit redaction. Test pooled connections and simultaneous takeover. Exercise 100 learners × five tabs with synchronized deadline submissions, retries, worker restarts and AI unavailable. Measure tail latencies, rejected optional work, queue drain time, file consistency and receipt-to-fact reconciliation. The release gate requires **zero lost acknowledged submissions and zero duplicate scores** within the tested failure model.

### 14. Evaluation and scaling

Use only facts available at each historical decision. Blind reviewers where practical, use a common rubric, adjudicate disagreements and include a random sample of unflagged cases. Compare with simple accuracy and inactivity baselines. Report precision, sampling-adjusted recall with uncertainty, false positives, detection delay, reviewer agreement, held-out response Brier score and reliability plots. In §15's hypothetical sample, 8/10 confirmed alerts imply 80% precision. Two missed cases among 30 sampled from 90 unflagged imply an estimated six misses and about 57.1% recall. Do not report estimates as observed counts.

Interpret the proposed operational targets as at least 70% actionable, at most 20% dismissed, at most ten notifications per instructor per week, below 5% duplicates and median detection delay below 24 hours. Confirm direction, denominators and capacity with instructors. Track dismissals by reason. At seven days, evaluate fresh comparable success and fewer repeated misconceptions, with a 15-percentage-point mastery gain as supporting evidence. Report eligible recoveries over eligible interventions and count missing follow-ups separately. Examine selection bias and accessibility disparities. Observed improvement alone cannot establish causality.

At pilot scale, keep the modular application and indexed database. Around 10,000 learners, evaluate replicas, partitioning, parallel workers, cached aggregates and batching. Around 100,000 or more, consider independently scaling constrained modules, analytical read models and an external queue. Make each decision from measured traffic, contention, latency, storage, queue lag and cost. Recheck authorization and replay semantics at every split.

### 15. Approval checkpoint

Approve **M1–M4** to begin module-by-module implementation using local synthetic data. The first deliverable is the authenticated foundation with isolation tests and setup instructions. Live integrations, personal data, external processing, outgoing messages and deployment remain separate decisions. No implementation or acceptance test is claimed by this review.
