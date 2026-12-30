import { check, sleep } from 'k6';
import crypto from 'k6/crypto';
import http from 'k6/http';

const MODE = __ENV.K6_MODE === 'full' ? 'full' : 'gate';
const IS_FULL = MODE === 'full';
const BASE_URL = __ENV.BASE_URL || 'https://127.0.0.1:8443';
const LMS_SECRET = __ENV.LMS_SECRET || '';
const SESSIONS_PATH = __ENV.K6_SESSIONS_FILE || 'test-results/k6-sessions.json';

const sessionsData = JSON.parse(open(SESSIONS_PATH));
const hostHeader = BASE_URL.replace(/^https?:\/\//, '');

export const options = {
  insecureSkipTLSVerify: true,
  scenarios: {
    learners_5_tabs: {
      executor: 'constant-vus',
      vus: 100,
      duration: MODE === 'full' ? '10m' : '40s',
      exec: 'simulateFiveTabLearner',
    },
    deadline_stampede: {
      executor: 'per-vu-iterations',
      vus: 100,
      iterations: 5,
      startTime: MODE === 'full' ? '2m' : '5s',
      maxDuration: MODE === 'full' ? '3m' : '70s',
      exec: 'simulateQuizDeadline',
    },
    instructors_dashboard: {
      executor: 'constant-vus',
      vus: 2,
      duration: MODE === 'full' ? '10m' : '40s',
      exec: 'simulateInstructorReads',
    },
    regrade_torture: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      startTime: MODE === 'full' ? '4m' : '15s',
      maxDuration: '30s',
      exec: 'simulateRegradeAndHealth',
    },
  },
  thresholds: {
    'http_req_duration{endpoint:ingest}': ['p(95)<500'],
    'http_req_duration{endpoint:dashboard}': ['p(95)<400'],
    'http_req_failed{endpoint:ingest}': ['rate==0'],
    'http_req_failed{endpoint:dashboard}': ['rate==0'],
    'checks{endpoint:activity}': ['rate>0.99'],
  },
};

function buildBrowserHeaders(session) {
  return {
    'Content-Type': 'application/json',
    Host: hostHeader,
    Origin: BASE_URL,
    Cookie: `lt_sid=${session.sid}`,
    'X-CSRF-Token': session.csrf,
  };
}

export function simulateFiveTabLearner() {
  if (__ITER === 0) {
    sleep(Math.random() * (IS_FULL ? 20 : 12));
  }
  const learnerIndex = ((__VU - 1) % 100) + 1;
  const alias = `L${String(learnerIndex).padStart(3, '0')}`;
  const session = sessionsData.learners[alias];
  if (!session) {
    return;
  }

  const enrollmentCode = `ENR${String(learnerIndex).padStart(3, '0')}`;
  const tabIndex = __ITER % 5;
  const headers = buildBrowserHeaders(session);

  const acqPayload = JSON.stringify({
    enrollment_id: enrollmentCode,
    tab_id: `k6_${alias}_tab_${tabIndex}`,
    takeover: true,
  });
  const acqRes = http.post(`${BASE_URL}/api/v1/activity/leases`, acqPayload, {
    headers,
    tags: { endpoint: 'activity' },
  });

  check(
    acqRes,
    {
      'activity acquire status < 500': (r) => r.status >= 200 && r.status < 500,
    },
    { endpoint: 'activity' },
  );

  if (acqRes.status === 201) {
    const lease = acqRes.json();
    const renewPayload = JSON.stringify({
      generation: lease.generation,
      sequence: 1,
      signal_type: 'verified_interaction',
      client_elapsed_seconds: 1,
    });
    const renewRes = http.post(
      `${BASE_URL}/api/v1/activity/leases/${lease.lease_id}/renew`,
      renewPayload,
      {
        headers,
        tags: { endpoint: 'activity' },
      },
    );
    check(
      renewRes,
      {
        'activity renew status < 500': (r) => r.status >= 200 && r.status < 500,
      },
      { endpoint: 'activity' },
    );
  }

  sleep(IS_FULL ? 27 + Math.random() * 6 : 20 + Math.random() * 10);
}

function sendSignedEvent(eventId, eventType, enrollmentCode, payloadObj, occurredAt) {
  const body = JSON.stringify({
    event_id: eventId,
    event_type: eventType,
    enrollment_id: enrollmentCode,
    course_id: 'AI101',
    session_id: `S_LOAD_${__VU}`,
    occurred_at: occurredAt,
    schema_version: 1,
    payload: payloadObj,
  });
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = `${__VU}-${__ITER}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const sig = crypto.hmac('sha256', LMS_SECRET, `${ts}.${nonce}.${body}`, 'hex');

  return http.post(`${BASE_URL}/api/v1/integrations/events`, body, {
    headers: {
      'Content-Type': 'application/json',
      Host: hostHeader,
      'X-LMS-Service-Id': 'LMS-01',
      'X-LMS-Timestamp': ts,
      'X-LMS-Nonce': nonce,
      'X-LMS-Signature': `v1=${sig}`,
    },
    tags: { endpoint: 'ingest' },
  });
}

export function simulateQuizDeadline() {
  if (__ITER === 0) {
    sleep(Math.random() * (IS_FULL ? 30 : 30));
  }
  const learnerIndex = ((__VU - 1) % 100) + 1;
  const enrollmentCode = `ENR${String(learnerIndex).padStart(3, '0')}`;
  const attemptId = `A_LOAD_${__VU}`;
  const eventId = `evt_load_${__VU}_${__ITER}`;
  const occurredAt = new Date().toISOString();

  const qRes = sendSignedEvent(
    eventId,
    'question_answered',
    enrollmentCode,
    {
      question_id: 'Q045',
      question_version: 1,
      attempt_id: attemptId,
      response_revision: 1,
      is_correct: __ITER % 2 === 0,
      response_time_seconds: 25,
      hints_used: 0,
      answer_revealed: false,
      feedback_given: true,
    },
    occurredAt,
  );

  check(
    qRes,
    {
      'ingest accepted (202/200)': (r) => r.status === 202 || r.status === 200,
    },
    { endpoint: 'ingest' },
  );

  // 20% duplicate event_id retry check (exact same payload & occurred_at)
  if ((__VU + __ITER) % 5 === 0) {
    const dupRes = sendSignedEvent(
      eventId,
      'question_answered',
      enrollmentCode,
      {
        question_id: 'Q045',
        question_version: 1,
        attempt_id: attemptId,
        response_revision: 1,
        is_correct: __ITER % 2 === 0,
        response_time_seconds: 25,
        hints_used: 0,
        answer_revealed: false,
        feedback_given: true,
      },
      occurredAt,
    );
    check(
      dupRes,
      {
        'duplicate retry 200/202': (r) => r.status === 200 || r.status === 202,
      },
      { endpoint: 'ingest' },
    );
  }

  // Finalize attempt on final iteration
  if (__ITER === 4) {
    const finRes = sendSignedEvent(
      `evt_load_fin_${__VU}`,
      'assessment_finalized',
      enrollmentCode,
      {
        attempt_id: attemptId,
        assessment_version: 'v1',
        reported_total: 80,
      },
      new Date().toISOString(),
    );
    check(
      finRes,
      {
        'finalization accepted (202/200)': (r) => r.status === 202 || r.status === 200,
      },
      { endpoint: 'ingest' },
    );
  } else {
    sleep(IS_FULL ? 5 + Math.random() * 5 : 4 + Math.random() * 3);
  }
}

export function simulateInstructorReads() {
  const inst = sessionsData.instructor;
  if (!inst) {
    return;
  }

  const headers = {
    Host: hostHeader,
    Cookie: `lt_sid=${inst.sid}`,
  };

  const alertsRes = http.get(`${BASE_URL}/api/v1/cohorts/AI101-2026-F1/alerts`, {
    headers,
    tags: { endpoint: 'dashboard' },
  });
  check(
    alertsRes,
    {
      'dashboard alerts 200': (r) => r.status === 200,
    },
    { endpoint: 'dashboard' },
  );

  const heatmapRes = http.get(`${BASE_URL}/api/v1/cohorts/AI101-2026-F1/heatmap`, {
    headers,
    tags: { endpoint: 'dashboard' },
  });
  check(
    heatmapRes,
    {
      'dashboard heatmap 200': (r) => r.status === 200,
    },
    { endpoint: 'dashboard' },
  );

  sleep(1);
}

export function simulateRegradeAndHealth() {
  const inst = sessionsData.instructor;
  if (!inst) {
    return;
  }

  const regradeRes = http.post(`${BASE_URL}/api/v1/demo/regrade-q012`, '{}', {
    headers: buildBrowserHeaders(inst),
    tags: { endpoint: 'regrade' },
  });
  check(
    regradeRes,
    {
      'regrade 200': (r) => r.status === 200,
    },
    { endpoint: 'regrade' },
  );

  const readyRes = http.get(`${BASE_URL}/readyz`, {
    headers: { Host: hostHeader },
    tags: { endpoint: 'health' },
  });
  check(
    readyRes,
    {
      'readyz 200': (r) => r.status === 200,
    },
    { endpoint: 'health' },
  );
}
