import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  fetchCohortAlerts,
  type CohortAlertsResponse,
  type QueueCaseItem,
} from '../lib/api';

export interface QueuePageProps {
  readonly cohortId: string;
  readonly refreshToken: number;
  readonly onOpenAlert: (alertId: string) => void;
}

export function QueuePage({ cohortId, refreshToken, onOpenAlert }: QueuePageProps) {
  const [statusFilter, setStatusFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [conceptFilter, setConceptFilter] = useState('');
  const [data, setData] = useState<CohortAlertsResponse | null>(null);
  const [cases, setCases] = useState<readonly QueueCaseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorState, setErrorState] = useState<{ status: number; message: string } | null>(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setErrorState(null);
    try {
      const res = await fetchCohortAlerts(cohortId, {
        status: statusFilter || undefined,
        priority: priorityFilter || undefined,
      });
      setData(res);
      setCases(res.cases);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setErrorState({
          status: err.status,
          message: 'This record is unavailable or outside your assigned cohorts.',
        });
      } else if (err instanceof ApiError && err.status === 429) {
        setErrorState({
          status: 429,
          message: `Rate limit exceeded. Retry after ${err.retryAfter ?? 'a few'} seconds.`,
        });
      } else {
        setErrorState({
          status: 500,
          message: err instanceof Error ? err.message : 'Failed to load review queue.',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [cohortId, statusFilter, priorityFilter]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue, refreshToken]);

  const handleLoadMore = async () => {
    if (!data?.next_cursor) {
      return;
    }
    setLoadingMore(true);
    try {
      const res = await fetchCohortAlerts(cohortId, {
        status: statusFilter || undefined,
        priority: priorityFilter || undefined,
        cursor: data.next_cursor,
      });
      setData(res);
      setCases((prev) => [...prev, ...res.cases]);
    } finally {
      setLoadingMore(false);
    }
  };

  const conceptNames = [...new Set(cases.map((c) => c.concept_name))].sort();
  const visibleCases = conceptFilter
    ? cases.filter((c) => c.concept_name === conceptFilter)
    : cases;

  if (errorState) {
    return (
      <section aria-label="Review Queue Error">
        <h1>Review Queue</h1>
        <div className="banner banner-error" role="alert">
          {errorState.message}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Review Queue">
      <h1>Review Queue</h1>

      <div className="card filter-bar" role="region" aria-label="Queue filters">
        <div className="field-group">
          <label htmlFor="filter-status">Status</label>
          <select
            id="filter-status"
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="open">open</option>
            <option value="acknowledged">acknowledged</option>
            <option value="intervention_assigned">intervention_assigned</option>
            <option value="snoozed">snoozed</option>
            <option value="resolved">resolved</option>
            <option value="dismissed">dismissed</option>
            <option value="withheld_suspect_item">withheld_suspect_item</option>
          </select>
        </div>

        <div className="field-group">
          <label htmlFor="filter-concept">Concept</label>
          <select
            id="filter-concept"
            className="select"
            value={conceptFilter}
            onChange={(e) => setConceptFilter(e.target.value)}
          >
            <option value="">All concepts</option>
            {conceptNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>

        <div className="field-group">
          <label htmlFor="filter-priority">Priority</label>
          <select
            id="filter-priority"
            className="select"
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
          >
            <option value="">All priorities</option>
            <option value="high">high</option>
            <option value="medium">medium</option>
            <option value="low">low</option>
          </select>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            setStatusFilter('');
            setConceptFilter('');
            setPriorityFilter('');
          }}
        >
          Reset filters
        </button>
      </div>

      {data && data.shared_content_issues.length > 0 && (
        <div className="banner banner-warning" role="region" aria-label="Shared Content Issues">
          <h2>Shared Content Review</h2>
          {data.shared_content_issues.map((issue) => (
            <p key={issue.alert_id}>
              <strong>Item Family {issue.item_family_id}</strong> —{' '}
              {(issue.failure_rate * 100).toFixed(1)}% failure across {String(issue.sample_size)}{' '}
              learners (exceeds 35% threshold; status: {issue.status}).
            </p>
          ))}
        </div>
      )}

      {loading ? (
        <div className="card" role="status" aria-busy="true" aria-label="Loading review queue">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      ) : visibleCases.length === 0 ? (
        <div className="card" role="status">
          <p>No cases match your filters in this cohort.</p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              setStatusFilter('');
              setConceptFilter('');
              setPriorityFilter('');
            }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div>
          <ul className="case-list">
            {visibleCases.map((item) => (
              <li key={item.alert_id} className="card">
                <div className="case-row">
                  <div>
                    <strong>{item.learner_alias}</strong> — {item.concept_name}{' '}
                    <span className={`badge badge-${item.priority}`}>
                      {item.priority.toUpperCase()} PRIORITY
                    </span>{' '}
                    <span className="badge">{item.status}</span>{' '}
                    {item.pending_recompute && (
                      <span className="badge badge-medium">Pending recompute</span>
                    )}
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onOpenAlert(item.alert_id)}
                  >
                    Inspect case ({item.learner_alias})
                  </button>
                </div>

                <div className="case-meta">
                  <span>Mastery: {(item.mastery_estimate * 100).toFixed(1)}%</span>
                  <span>
                    Distinct misses: {String(item.distinct_missed)} of {String(item.distinct_total)}
                  </span>
                  <span>Cohort failure: {(item.cohort_failure_rate * 100).toFixed(0)}%</span>
                  <span>Updated: {new Date(item.updated_at).toLocaleString()}</span>
                </div>
              </li>
            ))}
          </ul>

          {data?.next_cursor && (
            <div className="button-row">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? 'Loading...' : 'Load more cases'}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
