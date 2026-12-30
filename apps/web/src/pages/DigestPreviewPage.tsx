import { useCallback, useEffect, useState } from 'react';
import { ApiError, fetchDigestPreview, type DigestPreviewResponse } from '../lib/api';

export interface DigestPreviewPageProps {
  readonly cohortId: string;
  readonly refreshToken: number;
  readonly onOpenAlert: (alertId: string) => void;
}

export function DigestPreviewPage({ cohortId, refreshToken, onOpenAlert }: DigestPreviewPageProps) {
  const [data, setData] = useState<DigestPreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetchDigestPreview(cohortId);
      setData(res);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setErrorMessage('This record is unavailable or outside your assigned cohorts.');
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to load digest preview.');
      }
    } finally {
      setLoading(false);
    }
  }, [cohortId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  return (
    <section aria-label="In-App Digest Preview">
      <h1>In-App Digest Preview</h1>
      <p className="muted">
        Send-time eligibility recheck: learners who recovered prior to digest generation are
        automatically omitted while preserving case history.
      </p>

      {errorMessage ? (
        <div className="banner banner-error" role="alert">
          {errorMessage}
        </div>
      ) : loading ? (
        <div className="card" role="status" aria-busy="true" aria-label="Loading digest preview">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      ) : !data || data.cases.length === 0 ? (
        <div className="card" role="status">
          <p>No eligible open cases require digest notification at this time.</p>
        </div>
      ) : (
        <div className="card">
          <p>
            <strong>Cohort:</strong> {data.cohort_code} — <strong>Generated:</strong>{' '}
            {new Date(data.generated_at).toLocaleString()}
          </p>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Learner</th>
                  <th scope="col">Concept</th>
                  <th scope="col">Mastery</th>
                  <th scope="col">Status</th>
                  <th scope="col">Priority</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.cases.map((c) => (
                  <tr key={c.alert_id}>
                    <td>{c.learner_alias}</td>
                    <td>{c.concept_name}</td>
                    <td>{(c.mastery_p * 100).toFixed(1)}%</td>
                    <td>{c.status}</td>
                    <td>{c.priority}</td>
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
          </div>
        </div>
      )}
    </section>
  );
}
