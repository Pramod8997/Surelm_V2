# 04 — API Specification

**Base Path:** `/api/v1`  
**Transport:** Same-Origin HTTPS (TLS 1.3; local loopback HTTPS in prototype)  
**Media Type:** `application/json; charset=utf-8`  
**Validation:** Fastify JSON Schema (`additionalProperties: false`, strict max depth/nesting, explicit output serialization stripping unauthorized fields)

---

## 1. Global Contract Conventions

- **Identifiers & Time:** Opaque UUIDs for all internal records; all timestamps strictly UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`).
- **Pagination:** Keyset cursor pagination on all list endpoints (`?cursor=<opaque>&limit=25`), default `25` rows, hard maximum `100` rows.
- **Optimistic Concurrency:** Mutable resources (such as alerts) return an `ETag` header (e.g., `W/"v3"`). State-changing requests require `If-Match`; stale versions return `412 Precondition Failed`.
- **Payload & Rate Limits (Baseline):**
  - Max event request body: `64 KiB` (`413 Payload Too Large` above limit).
  - Activity renewals: `6 requests / minute / account`.
  - Authenticated reads: `60 requests / minute / account`.
  - Trusted LMS ingestion writes: Separate measured budget so heartbeat bursts never throttle academic writes.
  - Throttled responses return `429 Too Many Requests` with an explicit `Retry-After` header (seconds).
- **CSRF & Origin Protection:** All browser state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) require matching same-origin `Origin` header and the session-bound `X-CSRF-Token` header retrieved from `GET /api/v1/me`.

---

## 2. Standard Error Envelope & HTTP Status Codes

Never expose stack traces, SQL errors, or internal file paths.

```json
{
  "error": {
    "code": "CONFLICT_PAYLOAD_MISMATCH",
    "message": "Event ID already committed with a different payload.",
    "request_id": "req_01JFK7Z3W8B9Q2M4N6P8R0T2V4",
    "invalid_fields": []
  }
}
```

| Status | Meaning | Typical Usage in LearnTrace |
| :--- | :--- | :--- |
| `200 OK` | Synchronous success / idempotent duplicate | Reads, decision updates, identical retry of an already-committed LMS event. |
| `201 Created` | New resource created | Activity lease acquisition, intervention created, follow-up recorded. |
| `202 Accepted` | Durable write committed; async processing queued | New LMS event or regrade correction durably saved with its processing job. |
| `204 No Content` | Success with empty body | Logout session revocation, activity lease closure. |
| `400 Bad Request` | Malformed JSON or syntax error | Broken JSON, missing required header (`X-LMS-Signature`), unexpected extra property. |
| `401 Unauthorized` | Missing, expired, or revoked authentication | Missing session cookie, expired 30-min idle timeout, invalid LMS HMAC signature. |
| `403 Forbidden` | Authenticated caller lacks scope/permission | Learner calling instructor endpoint, invalid CSRF token, revoked grant. |
| `404 Not Found` | Resource absent or intentionally hidden | Instructor requesting an alert/enrollment from an unassigned cohort (prevents enumeration). |
| `409 Conflict` | Domain or idempotency conflict | Same `event_id` with different payload digest; stale activity lease `generation`; racing finalization. |
| `412 Precondition Failed` | Stale concurrent edit | `If-Match` version does not match current alert `ETag`. |
| `413 Payload Too Large` | Request exceeds size ceiling | Event body > `64 KiB` (or pilot upload > `10 MiB`). |
| `422 Unprocessable Entity` | Semantically invalid domain payload | Cyclic prerequisite graph, concept weights not summing to `1.0`, snooze timestamp in past. |
| `429 Too Many Requests` | Rate limit or quota exceeded | Exceeding 6 activity renewals/min or login brute-force threshold. Includes `Retry-After`. |
| `503 Service Unavailable` | Storage/DB unavailable or backpressure shed | PostgreSQL unreachable (zero false acknowledgements; caller must retry). |

---

## 3. LMS Service Authentication & Signing Contract

Service routes (`/integrations/*`) reject browser session cookies and require dedicated service credentials:
- `X-LMS-Service-Id`: Registered service account ID (e.g., `LMS-01`).
- `X-LMS-Timestamp`: UTC Unix epoch seconds (rejected if clock skew exceeds `±300 seconds`).
- `X-LMS-Nonce`: Cryptographically random UUID (cached for freshness window to block replay).
- `X-LMS-Signature`: `v1=<hex(HMAC-SHA256(service_secret, timestamp + "." + nonce + "." + raw_body))>` validated with constant-time comparison (`crypto.timingSafeEqual`).

---

## 4. Endpoint Contracts

### 4.1 Authentication & Session

#### `POST /api/v1/session/login` *(Loopback Demo Adapter Only — Removed in Pilot)*
Authenticates seeded local instructor/learner accounts with password + TOTP code. Throttled per account and IP.
- **Request:** `{ "alias": "INST01", "password": "...", "totp_code": "123456" }`
- **Response (`200 OK`):** Sets `Set-Cookie: lt_sid=<opaque>; Path=/; HttpOnly; Secure; SameSite=Lax` (rotated on every login). Body: `{ "alias": "INST01", "role": "instructor", "csrf_token": "..." }`.

#### `GET /api/v1/me`
- **Caller:** Signed-in user.
- **Response (`200 OK`):**
```json
{
  "alias": "INST01",
  "roles": ["instructor"],
  "cohorts": [{ "cohort_id": "c-ai101-f1", "cohort_code": "AI101-2026-F1" }],
  "scopes": ["alerts:read", "alerts:decide", "interventions:write", "heatmap:read"],
  "csrf_token": "tok_..."
}
```

#### `POST /api/v1/session/logout`
- **Caller:** Authenticated browser session + `X-CSRF-Token`.
- **Response (`204 No Content`):** Revokes session row immediately in PostgreSQL and clears cookie.

---

### 4.2 Authoritative LMS Ingestion & Corrections

#### `POST /api/v1/integrations/events`
- **Caller:** Authorized LMS service (`lms_service` role).
- **Request Body (`question_answered` example):**
```json
{
  "event_id": "evt_98231",
  "event_type": "question_answered",
  "enrollment_id": "ENR027",
  "course_id": "AI101",
  "session_id": "S102",
  "occurred_at": "2026-12-19T10:30:00Z",
  "schema_version": 1,
  "payload": {
    "question_id": "Q045",
    "question_version": 2,
    "attempt_id": "A003",
    "response_revision": 1,
    "is_correct": false,
    "response_time_seconds": 85,
    "hints_used": 0,
    "answer_revealed": false,
    "feedback_given": true
  }
}
```
- **Supported Event Types:** `lesson_launched`, `lesson_checkpoint_verified`, `question_answered`, `assessment_finalized`, `course_award_issued`, `enrollment_status_changed`.
- **Responses:**
  - `202 Accepted` (new event committed atomically with job): `{ "receipt_id": "uuid", "event_id": "evt_98231", "received_at": "2026-12-19T10:30:01.120Z", "status": "queued" }`
  - `200 OK` (exact retry with identical canonical payload SHA-256): Returns original receipt with `"duplicate": true`.
  - `409 Conflict` (same `event_id`, differing payload digest).
  - `503 Service Unavailable` (DB transaction failed; nothing acknowledged).

#### `GET /api/v1/integrations/receipts/{id}`
- **Caller:** Original submitting LMS service only.
- **Response (`200 OK`):** `{ "receipt_id": "uuid", "status": "processed", "revision": 1, "processed_at": "...", "error_code": null }`

#### `POST /api/v1/integrations/corrections`
- **Caller:** Authorized Grader / LMS service.
- **Request:** `{ "correction_event_id": "corr_401", "original_fact_id": "uuid", "revision": 2, "reason": "Answer key corrected on Q012", "replacement": { "is_correct": false } }`
- **Response (`202 Accepted`):** `{ "receipt_id": "uuid", "rebuild_status": "queued", "affected_enrollments": 20 }`

---

### 4.3 Server-Authoritative Activity Ownership

#### `GET /api/v1/activity/owner`
- **Caller:** Authenticated learner (own account only).
- **Response (`200 OK`):** `{ "has_active_lease": true, "enrollment_id": "ENR027", "generation": 4, "expires_at": "2026-12-19T10:31:30Z", "switch_required": true }`

#### `POST /api/v1/activity/leases`
- **Caller:** Authenticated learner. Acquires or takes over single account clock under row lock.
- **Request:** `{ "enrollment_id": "ENR027", "tab_id": "tab_9f2a", "expected_generation": 4, "takeover": true }`
- **Response (`201 Created`):** `{ "lease_id": "uuid", "generation": 5, "expires_at": "2026-12-19T10:32:00Z" }` (returns `409` if `expected_generation` is stale and `takeover` is false).

#### `POST /api/v1/activity/leases/{id}/renew`
- **Caller:** Bound authenticated session and owning tab.
- **Request:** `{ "generation": 5, "sequence": 12, "signal_type": "verified_interaction", "client_elapsed_seconds": 30 }`
- **Response (`200 OK`):** `{ "expires_at": "2026-12-19T10:32:30Z", "credited_seconds": 30, "capped": false }`
- **Rejections:** `409 Conflict` if `generation` or `sequence` is stale/non-increasing; `429` above 6 renewals/min.

#### `DELETE /api/v1/activity/leases/{id}`
- **Caller:** Lease owner with matching `generation`.
- **Response (`204 No Content`):** Closes active interval at server time and releases lease.

---

### 4.4 Progress, Instructor Dashboard & Interventions

#### `GET /api/v1/enrollments/{id}/progress`
- **Caller:** Enrollment owner (learner) or assigned cohort instructor.
- **Response (`200 OK`):** `{ "enrollment_id": "ENR027", "requirement_version": 1, "completion_status": "pending_grade", "checklist": { "lessons_verified": true, "quiz_passed": true, "assignment_accepted": "pending" }, "as_of": "..." }`

#### `GET /api/v1/cohorts/{id}/alerts`
- **Caller:** Instructor assigned to cohort `{id}` (returns `404` for unassigned cohorts).
- **Query Params:** `?status=open&type=conceptual_gap&concept_id=...&cursor=...&limit=25`
- **Response (`200 OK`):**
```json
{
  "cohort_id": "c-ai101-f1",
  "shared_content_issues": [
    { "alert_id": "uuid", "item_family_id": "FAM_Q012", "failure_rate": 0.40, "sample_size": 20, "status": "open" }
  ],
  "cases": [
    {
      "alert_id": "uuid",
      "learner_alias": "L027",
      "concept_name": "Retrieval strategies",
      "detection_type": "conceptual_gap",
      "priority": "high",
      "status": "open",
      "mastery_estimate": 0.145,
      "distinct_missed": 3,
      "distinct_total": 4,
      "cohort_failure_rate": 0.08,
      "pending_recompute": false,
      "updated_at": "2026-12-19T10:32:00Z"
    }
  ],
  "next_cursor": null
}
```

#### `GET /api/v1/cohorts/{id}/heatmap`
- **Caller:** Assigned instructor.
- **Query Params:** `?concept_version=1`
- **Response (`200 OK`):** Concept-by-learner / aggregate matrix including exact sample sizes (`independent_count`), state labels (`unencountered`, `insufficient_evidence`, etc.), and active shared content flags.

#### `GET /api/v1/alerts/{id}`
- **Caller:** Assigned instructor. Returns `ETag: W/"v<version>"`.
- **Response (`200 OK`):** Full case detail including mastery timeline points, eligible vs. excluded evidence (retakes, hints, suspect items), prerequisite states (e.g., `Embeddings: 85%`), reviewed assignment excerpt (plain text), confidence/uncertainty statement, suggested deterministic intervention, and prior decision history.

#### `POST /api/v1/alerts/{id}/decisions`
- **Caller:** Assigned instructor + `If-Match` + `X-CSRF-Token`.
- **Request:** `{ "decision": "snooze", "reason": "Learner has approved travel extension until Dec 23", "snooze_until": "2026-12-23T09:00:00Z" }`
- **Allowed Decisions:** `acknowledge`, `snooze`, `dismiss`, `reopen` (required explicit instructor review to reopen a dismissed case).
- **Response (`200 OK`):** `{ "alert_id": "uuid", "status": "snoozed", "version": 2 }` + updated `ETag`.

#### `POST /api/v1/alerts/{id}/interventions`
- **Caller:** Assigned instructor + `If-Match` + `X-CSRF-Token`.
- **Request:** `{ "prescribed_activity": "Compare chunk overlap vs top-k retrieval, then complete fresh unassisted diagnostic", "rationale": "Embeddings strong (85%), confusion isolated to retrieval parameters", "follow_up_due_at": "2026-12-26T10:00:00Z" }`
- **Response (`201 Created`):** `{ "intervention_id": "uuid", "alert_status": "intervention_assigned", "version": 2 }`

#### `POST /api/v1/interventions/{id}/follow-ups`
- **Caller:** Assigned instructor + `X-CSRF-Token`.
- **Request:** `{ "outcome_status": "recovered", "evidence_ids": ["resp_uuid_9"], "alert_useful": true, "notes": "Passed fresh unassisted retrieval check; mastery rose +22pp." }`
- **Response (`201 Created`):** `{ "follow_up_id": "uuid", "review_status": "recorded", "alert_status": "resolved" }`
