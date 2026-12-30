import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  fetchCohortAlerts,
  fetchCohortHeatmap,
  type CohortHeatmapResponse,
  type QueueCaseItem,
} from '../lib/api';

export interface CohortOverviewPageProps {
  readonly cohortId: string;
  readonly refreshToken: number;
  readonly onOpenAlert: (alertId: string) => void;
}

export function CohortOverviewPage({
  cohortId,
  refreshToken,
  onOpenAlert,
}: CohortOverviewPageProps) {
  const [activeSubTab, setActiveSubTab] = useState<'heatmap' | 'interventions'>('heatmap');
  const [tableView, setTableView] = useState(false);
  const [heatmap, setHeatmap] = useState<CohortHeatmapResponse | null>(null);
  const [cases, setCases] = useState<readonly QueueCaseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const [hm, alerts] = await Promise.all([
        fetchCohortHeatmap(cohortId),
        fetchCohortAlerts(cohortId),
      ]);
      setHeatmap(hm);
      setCases(alerts.cases);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setErrorMessage('This record is unavailable or outside your assigned cohorts.');
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to load cohort overview.');
      }
    } finally {
      setLoading(false);
    }
  }, [cohortId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  if (errorMessage) {
    return (
      <section aria-label="Cohort Overview Error">
        <h1>Cohort Overview</h1>
        <div className="banner banner-error" role="alert">
          {errorMessage}
        </div>
      </section>
    );
  }

  if (loading || !heatmap) {
    return (
      <section aria-busy="true" aria-label="Loading cohort overview">
        <h1>Cohort Overview</h1>
        <div className="card">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      </section>
    );
  }

  const previewLearners = heatmap.learners.slice(0, 25);

  return (
    <section aria-label="Cohort Overview">
      <h1>Cohort Overview &amp; Concept Heatmap</h1>

      <div className="button-row">
        <button
          type="button"
          className={`btn ${activeSubTab === 'heatmap' ? 'btn-primary' : 'btn-secondary'}`}
          aria-pressed={activeSubTab === 'heatmap'}
          onClick={() => setActiveSubTab('heatmap')}
        >
          Concept Heatmap
        </button>
        <button
          type="button"
          className={`btn ${activeSubTab === 'interventions' ? 'btn-primary' : 'btn-secondary'}`}
          aria-pressed={activeSubTab === 'interventions'}
          onClick={() => setActiveSubTab('interventions')}
        >
          Interventions &amp; 7-Day Follow-Ups
        </button>

        {activeSubTab === 'heatmap' && (
          <button
            type="button"
            className="btn btn-secondary"
            aria-pressed={tableView}
            onClick={() => setTableView((v) => !v)}
          >
            Accessible Table View
          </button>
        )}
      </div>

      {heatmap.shared_content_issues.length > 0 && (
        <div className="banner banner-warning" role="region" aria-label="Suspect content items">
          <h2>Suspect Content Items</h2>
          {heatmap.shared_content_issues.map((item) => (
            <p key={item.item_family_id}>
              <strong>{item.item_family_id}</strong>: {(item.failure_rate * 100).toFixed(1)}%
              failure (n={String(item.independent_learners)}, status: {item.baseline_status})
            </p>
          ))}
        </div>
      )}

      {activeSubTab === 'heatmap' ? (
        tableView ? (
          <div className="card table-wrap">
            <table className="data-table" aria-label="Cohort concept mastery table">
              <thead>
                <tr>
                  <th scope="col">Learner</th>
                  {heatmap.concepts.map((c) => (
                    <th key={c.concept_id} scope="col">
                      {c.display_name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {previewLearners.map((learner) => (
                  <tr key={learner.enrollment_id}>
                    <td>{learner.learner_alias}</td>
                    {learner.cells.map((cell) => (
                      <td key={cell.concept_id} className={`state-${cell.state_label}`}>
                        {cell.state_label === 'unencountered'
                          ? '— Unencountered (n=0)'
                          : `${(cell.mastery_p * 100).toFixed(1)}% (n=${String(cell.independent_count)}) ${cell.state_label}`}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="card heatmap-grid" role="region" aria-label="Concept heatmap grid">
            <div className="heatmap-row">
              <strong>Learner</strong>
              {heatmap.concepts.map((c) => (
                <strong key={c.concept_id}>{c.display_name}</strong>
              ))}
            </div>
            {previewLearners.map((learner) => (
              <div key={learner.enrollment_id} className="heatmap-row">
                <div>
                  <strong>{learner.learner_alias}</strong>
                </div>
                {learner.cells.map((cell) => (
                  <div key={cell.concept_id} className={`heatmap-cell state-${cell.state_label}`}>
                    {cell.state_label === 'unencountered' ? (
                      <span>— Unencountered (n=0)</span>
                    ) : (
                      <span>
                        {(cell.mastery_p * 100).toFixed(1)}% (n={String(cell.independent_count)}){' '}
                        {cell.state_label}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="card table-wrap">
          <h2>Active &amp; Resolved Intervention Cases</h2>
          {cases.length === 0 ? (
            <p className="muted">No intervention cases in this cohort.</p>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Learner</th>
                  <th scope="col">Concept</th>
                  <th scope="col">Status</th>
                  <th scope="col">Mastery</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c) => (
                  <tr key={c.alert_id}>
                    <td>{c.learner_alias}</td>
                    <td>{c.concept_name}</td>
                    <td>{c.status}</td>
                    <td>{(c.mastery_estimate * 100).toFixed(1)}%</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => onOpenAlert(c.alert_id)}
                      >
                        Open Case
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
