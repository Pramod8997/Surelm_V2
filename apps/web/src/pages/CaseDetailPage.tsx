import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Modal } from '../components/Modal';
import {
  ApiError,
  fetchAlertDetail,
  submitAlertDecision,
  submitFollowUp,
  submitIntervention,
  type AlertDetailResponse,
} from '../lib/api';

export interface CaseDetailPageProps {
  readonly alertId: string;
  readonly csrfToken: string;
  readonly refreshToken: number;
  readonly onBackToQueue: () => void;
}

function computeTimelinePoints(
  eligible: AlertDetailResponse['eligible_evidence'],
): ReadonlyArray<{ readonly label: string; readonly p: number }> {
  const points: Array<{ label: string; p: number }> = [{ label: 'Prior', p: 0.5 }];
  let p = 0.5;
  let prevMs: number | null = null;
  const weights: Record<string, number> = { basic: 1.0, intermediate: 0.75, advanced: 0.5 };

  for (const item of eligible) {
    const curMs = new Date(item.occurred_at).getTime();
    const days = prevMs === null ? 0 : Math.max(0, (curMs - prevMs) / 86_400_000);
    prevMs = curMs;
    const prior = p * Math.pow(0.99, days);
    const odds = prior / (1 - prior);
    const wd = weights[item.difficulty] ?? 1.0;
    const newOdds = item.is_correct ? odds * (0.9 / 0.25) : odds * Math.pow(0.1 / 0.75, wd);
    const obs = newOdds / (1 + newOdds);
    p = obs + (1 - obs) * 0.1;
    points.push({ label: item.item_code, p });
  }
  return points;
}

export function CaseDetailPage({
  alertId,
  csrfToken,
  refreshToken,
  onBackToQueue,
}: CaseDetailPageProps) {
  const [detail, setDetail] = useState<AlertDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [evidenceTab, setEvidenceTab] = useState<'eligible' | 'excluded'>('eligible');

  const [assignModalOpen, setAssignModalOpen] = useState(false);
  const [prescribedActivity, setPrescribedActivity] = useState('');
  const [rationale, setRationale] = useState('');
  const [followUpDue, setFollowUpDue] = useState('');

  const [decisionModal, setDecisionModal] = useState<'snooze' | 'dismiss' | 'reopen' | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [snoozeUntil, setSnoozeUntil] = useState('');

  const [followUpInterventionId, setFollowUpInterventionId] = useState<string | null>(null);
  const [followUpOutcome, setFollowUpOutcome] = useState<
    'recovered' | 'persisting' | 'missing_follow_up' | 'reassigned'
  >('recovered');
  const [alertUseful, setAlertUseful] = useState(true);
  const [followUpNotes, setFollowUpNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    setConflictMessage(null);
    try {
      const res = await fetchAlertDetail(alertId);
      setDetail(res);
      setPrescribedActivity(res.suggested_intervention.recommended_action);
      setRationale(res.suggested_intervention.rationale);
      const defaultDue = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 16);
      setFollowUpDue(defaultDue);
      const defaultSnooze = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16);
      setSnoozeUntil(defaultSnooze);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setErrorMessage('This record is unavailable or outside your assigned cohorts.');
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to load case detail.');
      }
    } finally {
      setLoading(false);
    }
  }, [alertId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, refreshToken]);

  const handleQuickDecision = async (decision: 'acknowledge') => {
    if (!detail) return;
    setSubmitting(true);
    setConflictMessage(null);
    setActionSuccess(null);
    try {
      await submitAlertDecision(detail.alert_id, csrfToken, detail.etag, {
        decision,
        reason: 'Acknowledged in Case Detail',
      });
      setActionSuccess('Alert acknowledged.');
      await loadDetail();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setConflictMessage(
          'This alert was modified concurrently. Reload latest state before retrying.',
        );
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Action failed.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecisionSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail || !decisionModal) return;
    setSubmitting(true);
    setConflictMessage(null);
    try {
      await submitAlertDecision(detail.alert_id, csrfToken, detail.etag, {
        decision: decisionModal,
        reason: decisionReason.trim(),
        snooze_until: decisionModal === 'snooze' ? new Date(snoozeUntil).toISOString() : undefined,
      });
      setDecisionModal(null);
      setDecisionReason('');
      setActionSuccess(`Decision "${decisionModal}" recorded.`);
      await loadDetail();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setDecisionModal(null);
        setConflictMessage(
          'This alert was modified concurrently. Reload latest state before retrying.',
        );
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to submit decision.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleAssignSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setSubmitting(true);
    setConflictMessage(null);
    try {
      await submitIntervention(detail.alert_id, csrfToken, detail.etag, {
        prescribed_activity: prescribedActivity.trim(),
        rationale: rationale.trim(),
        follow_up_due_at: followUpDue ? new Date(followUpDue).toISOString() : undefined,
      });
      setAssignModalOpen(false);
      setActionSuccess('Intervention assigned and 7-day follow-up scheduled.');
      await loadDetail();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setAssignModalOpen(false);
        setConflictMessage(
          'This alert was modified concurrently. Reload latest state before retrying.',
        );
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to assign intervention.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleFollowUpSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!followUpInterventionId) return;
    setSubmitting(true);
    try {
      await submitFollowUp(followUpInterventionId, csrfToken, {
        outcome_status: followUpOutcome,
        evidence_ids: detail?.eligible_evidence.map((ev) => ev.response_pk) ?? [],
        alert_useful: alertUseful,
        notes: followUpNotes.trim() || undefined,
      });
      setFollowUpInterventionId(null);
      setFollowUpNotes('');
      setActionSuccess(`7-day follow-up recorded (${followUpOutcome}).`);
      await loadDetail();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to record follow-up.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <section aria-busy="true" aria-label="Loading case detail">
        <h1>Case Detail</h1>
        <div className="card">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      </section>
    );
  }

  if (errorMessage || !detail) {
    return (
      <section aria-label="Case Detail Error">
        <h1>Case Detail</h1>
        <div className="banner banner-error" role="alert">
          {errorMessage ?? 'This record is unavailable or outside your assigned cohorts.'}
        </div>
        <button type="button" className="btn btn-secondary" onClick={onBackToQueue}>
          Back to Review Queue
        </button>
      </section>
    );
  }

  const timelinePoints = computeTimelinePoints(detail.eligible_evidence);
  const svgWidth = 640;
  const svgHeight = 200;
  const padX = 48;
  const padY = 20;
  const plotW = svgWidth - padX * 2;
  const plotH = svgHeight - padY * 2;
  const thresholdY = padY + (1 - 0.4) * plotH;
  const coords = timelinePoints.map((pt, idx) => {
    const x =
      timelinePoints.length <= 1 ? padX : padX + (idx / (timelinePoints.length - 1)) * plotW;
    const y = padY + (1 - pt.p) * plotH;
    return { ...pt, x, y };
  });
  const polylinePoints = coords.map((c) => `${String(c.x)},${String(c.y)}`).join(' ');

  return (
    <section aria-label="Case Detail">
      <div className="button-row">
        <button type="button" className="btn btn-secondary" onClick={onBackToQueue}>
          Back to Review Queue
        </button>
        <span className={`badge badge-${detail.priority}`}>
          {detail.priority.toUpperCase()} PRIORITY
        </span>
        <span className="badge">{detail.status}</span>
      </div>

      <h1>
        LEARNER {detail.learner_alias ?? 'Unknown'} — {detail.concept_name ?? 'Concept Review'}
      </h1>

      {conflictMessage && (
        <div className="banner banner-warning" role="alert">
          <p>{conflictMessage}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void loadDetail()}>
            Reload latest state
          </button>
        </div>
      )}

      {actionSuccess && (
        <div className="banner" role="status" aria-live="polite">
          {actionSuccess}
        </div>
      )}

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-value">{(detail.mastery_estimate * 100).toFixed(1)}%</div>
          <div className="kpi-label">Estimated mastery</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-value">
            {String(detail.distinct_missed)} of {String(detail.distinct_total)}
          </div>
          <div className="kpi-label">Distinct items missed</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-value">{String(detail.eligible_evidence.length)}</div>
          <div className="kpi-label">Eligible observations</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-value">{(detail.cohort_failure_rate * 100).toFixed(0)}%</div>
          <div className="kpi-label">Cohort failure</div>
        </div>
      </div>

      <div className="card">
        <h2>Evidence Summary</h2>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Evidence</th>
                <th scope="col">Observation</th>
                <th scope="col">Interpretation</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Quiz history</td>
                <td>
                  {String(detail.distinct_missed)} missed across {String(detail.distinct_total)}{' '}
                  independent observations
                </td>
                <td>Persistent difficulty across sessions</td>
              </tr>
              <tr>
                <td>Prerequisite</td>
                <td>
                  {detail.prerequisites.length > 0
                    ? detail.prerequisites
                        .map((p) => `${p.concept_name}: ${(p.mastery_p * 100).toFixed(0)}%`)
                        .join(', ')
                    : 'No prerequisite data'}
                </td>
                <td>Check localized concept first</td>
              </tr>
              <tr>
                <td>Reviewed answer</td>
                <td>
                  {detail.reviewed_excerpt
                    ? `"${detail.reviewed_excerpt.text}"`
                    : 'No reviewed excerpt'}
                </td>
                <td>Check conceptual distinction</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="banner" role="note">
        <strong>Uncertainty &amp; Sample Note:</strong> {detail.uncertainty_note}
      </div>

      <div className="card">
        <h2>Mastery Timeline</h2>
        <svg
          className="timeline-svg"
          viewBox={`0 0 ${String(svgWidth)} ${String(svgHeight)}`}
          role="img"
          aria-label="Mastery timeline chart with 40 percent review threshold"
        >
          <line
            x1={padX}
            y1={thresholdY}
            x2={svgWidth - padX}
            y2={thresholdY}
            stroke="#b42318"
            strokeWidth="2"
            strokeDasharray="6 4"
          />
          <text x={padX} y={thresholdY - 6} fill="#8a1c14" fontSize="11">
            40% review threshold
          </text>
          {coords.length > 1 && (
            <polyline fill="none" stroke="#005a57" strokeWidth="3" points={polylinePoints} />
          )}
          {coords.map((pt) => (
            <g key={pt.label}>
              <circle cx={pt.x} cy={pt.y} r="5" fill="#0b2739" />
              <text x={pt.x} y={svgHeight - 6} textAnchor="middle" fill="#102c3c" fontSize="11">
                {pt.label}
              </text>
              <text x={pt.x} y={pt.y - 10} textAnchor="middle" fill="#0b2739" fontSize="11">
                {(pt.p * 100).toFixed(1)}%
              </text>
            </g>
          ))}
        </svg>

        <div className="button-row">
          <button
            type="button"
            className={`btn ${evidenceTab === 'eligible' ? 'btn-primary' : 'btn-secondary'}`}
            aria-pressed={evidenceTab === 'eligible'}
            onClick={() => setEvidenceTab('eligible')}
          >
            Show Eligible Evidence ({String(detail.eligible_evidence.length)})
          </button>
          <button
            type="button"
            className={`btn ${evidenceTab === 'excluded' ? 'btn-primary' : 'btn-secondary'}`}
            aria-pressed={evidenceTab === 'excluded'}
            onClick={() => setEvidenceTab('excluded')}
          >
            Show Excluded/Assisted/Retakes ({String(detail.excluded_evidence.length)})
          </button>
        </div>

        {evidenceTab === 'eligible' ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col">Family</th>
                  <th scope="col">Difficulty</th>
                  <th scope="col">Result</th>
                  <th scope="col">Occurred</th>
                </tr>
              </thead>
              <tbody>
                {detail.eligible_evidence.map((ev) => (
                  <tr key={ev.response_pk}>
                    <td>{ev.item_code}</td>
                    <td>{ev.item_family_id}</td>
                    <td>{ev.difficulty}</td>
                    <td>{ev.is_correct ? 'Correct' : 'Incorrect'}</td>
                    <td>{new Date(ev.occurred_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col">Family</th>
                  <th scope="col">Exclusion Reason</th>
                  <th scope="col">Occurred</th>
                </tr>
              </thead>
              <tbody>
                {detail.excluded_evidence.length === 0 ? (
                  <tr>
                    <td colSpan={4}>No excluded or assisted attempts recorded.</td>
                  </tr>
                ) : (
                  detail.excluded_evidence.map((ev) => (
                    <tr key={ev.response_pk}>
                      <td>{ev.item_code}</td>
                      <td>{ev.item_family_id}</td>
                      <td>{ev.reason}</td>
                      <td>{new Date(ev.occurred_at).toLocaleString()}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h2>Prerequisites &amp; Reviewed Excerpt</h2>
        <h3>Prerequisites</h3>
        {detail.prerequisites.length === 0 ? (
          <p className="muted">No prerequisite concepts configured.</p>
        ) : (
          <ul>
            {detail.prerequisites.map((p) => (
              <li key={p.concept_id}>
                <strong>{p.concept_name}:</strong> {(p.mastery_p * 100).toFixed(0)}% (
                {p.state_label})
              </li>
            ))}
          </ul>
        )}

        <h3>Reviewed Assignment Excerpt</h3>
        {detail.reviewed_excerpt ? (
          <div>
            <p>
              <span className="badge">Synthetic</span> Submission{' '}
              {detail.reviewed_excerpt.submission_id} (rev{' '}
              {String(detail.reviewed_excerpt.submission_revision)},{' '}
              {detail.reviewed_excerpt.review_status})
            </p>
            <div className="excerpt-box">{detail.reviewed_excerpt.text}</div>
          </div>
        ) : (
          <p className="muted">No reviewed assignment excerpt available.</p>
        )}
      </div>

      <div className="card">
        <h2>Suggested Intervention (Deterministic Rule-Based Brief)</h2>
        {detail.suggested_intervention.pending_ai_interpretation && (
          <p className="badge badge-medium">Pending AI interpretation</p>
        )}
        <p>{detail.suggested_intervention.recommended_action}</p>
        <p className="muted">{detail.suggested_intervention.summary}</p>

        <div className="button-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting}
            onClick={() => setAssignModalOpen(true)}
          >
            Assign intervention
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={() => void handleQuickDecision('acknowledge')}
          >
            Acknowledge
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={() => setDecisionModal('snooze')}
          >
            Snooze
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={() => setDecisionModal('dismiss')}
          >
            Dismiss
          </button>
          {detail.status === 'dismissed' && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={submitting}
              onClick={() => setDecisionModal('reopen')}
            >
              Reopen
            </button>
          )}
        </div>
      </div>

      <div className="card">
        <h2>Decision &amp; Intervention History</h2>
        {detail.decisions_history.length === 0 ? (
          <p className="muted">No instructor decisions recorded yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Action</th>
                  <th scope="col">Details / Rationale</th>
                  <th scope="col">Follow-Up Due</th>
                  <th scope="col">Recorded</th>
                  <th scope="col">7-Day Follow-Up</th>
                </tr>
              </thead>
              <tbody>
                {detail.decisions_history.map((d) => (
                  <tr key={d.intervention_id}>
                    <td>{d.action_type}</td>
                    <td>
                      {d.prescribed_activity ? `${d.prescribed_activity} — ` : ''}
                      {d.rationale}
                    </td>
                    <td>
                      {d.follow_up_due_at ? new Date(d.follow_up_due_at).toLocaleDateString() : '—'}
                    </td>
                    <td>{new Date(d.created_at).toLocaleString()}</td>
                    <td>
                      {d.action_type === 'assign_intervention' ? (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setFollowUpInterventionId(d.intervention_id)}
                        >
                          Record 7-Day Follow-Up
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal
        title="Assign Intervention"
        isOpen={assignModalOpen}
        onClose={() => setAssignModalOpen(false)}
      >
        <form onSubmit={(e) => void handleAssignSubmit(e)}>
          <div className="field-group">
            <label htmlFor="assign-activity">Prescribed Activity</label>
            <textarea
              id="assign-activity"
              className="textarea"
              rows={3}
              required
              value={prescribedActivity}
              onChange={(e) => setPrescribedActivity(e.target.value)}
            />
          </div>
          <div className="field-group">
            <label htmlFor="assign-rationale">Rationale</label>
            <textarea
              id="assign-rationale"
              className="textarea"
              rows={2}
              required
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
            />
          </div>
          <div className="field-group">
            <label htmlFor="assign-due">Follow-Up Due Date</label>
            <input
              id="assign-due"
              type="datetime-local"
              className="input"
              value={followUpDue}
              onChange={(e) => setFollowUpDue(e.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            Confirm Intervention
          </button>
        </form>
      </Modal>

      <Modal
        title={
          decisionModal === 'snooze'
            ? 'Snooze Alert'
            : decisionModal === 'dismiss'
              ? 'Dismiss Alert'
              : 'Reopen Alert'
        }
        isOpen={decisionModal !== null}
        onClose={() => setDecisionModal(null)}
      >
        <form onSubmit={(e) => void handleDecisionSubmit(e)}>
          <div className="field-group">
            <label htmlFor="decision-reason">Reason</label>
            <textarea
              id="decision-reason"
              className="textarea"
              rows={2}
              required
              value={decisionReason}
              onChange={(e) => setDecisionReason(e.target.value)}
            />
          </div>
          {decisionModal === 'snooze' && (
            <div className="field-group">
              <label htmlFor="snooze-until">Snooze Until</label>
              <input
                id="snooze-until"
                type="datetime-local"
                className="input"
                required
                value={snoozeUntil}
                onChange={(e) => setSnoozeUntil(e.target.value)}
              />
            </div>
          )}
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            Submit Decision
          </button>
        </form>
      </Modal>

      <Modal
        title="Record 7-Day Follow-Up"
        isOpen={followUpInterventionId !== null}
        onClose={() => setFollowUpInterventionId(null)}
      >
        <form onSubmit={(e) => void handleFollowUpSubmit(e)}>
          <div className="field-group">
            <label htmlFor="followup-outcome">Outcome Status</label>
            <select
              id="followup-outcome"
              className="select"
              value={followUpOutcome}
              onChange={(e) =>
                setFollowUpOutcome(
                  e.target.value as 'recovered' | 'persisting' | 'missing_follow_up' | 'reassigned',
                )
              }
            >
              <option value="recovered">recovered</option>
              <option value="persisting">persisting</option>
              <option value="missing_follow_up">missing_follow_up</option>
              <option value="reassigned">reassigned</option>
            </select>
          </div>
          <div className="field-group">
            <label htmlFor="followup-useful">
              <input
                id="followup-useful"
                type="checkbox"
                checked={alertUseful}
                onChange={(e) => setAlertUseful(e.target.checked)}
              />{' '}
              Alert was useful
            </label>
          </div>
          <div className="field-group">
            <label htmlFor="followup-notes">Notes</label>
            <textarea
              id="followup-notes"
              className="textarea"
              rows={2}
              value={followUpNotes}
              onChange={(e) => setFollowUpNotes(e.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            Save Follow-Up
          </button>
        </form>
      </Modal>
    </section>
  );
}
