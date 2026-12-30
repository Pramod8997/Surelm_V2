import type { ReactNode } from 'react';
import type { MePayload } from '../lib/api';

export type ActiveTab = 'queue' | 'overview' | 'digest';

export interface LayoutProps {
  readonly me: MePayload;
  readonly selectedCohortId: string;
  readonly activeTab: ActiveTab;
  readonly simulatorOpen: boolean;
  readonly onSelectCohort: (cohortId: string) => void;
  readonly onNavigate: (path: string) => void;
  readonly onToggleSimulator: () => void;
  readonly onLogout: () => void;
  readonly children: ReactNode;
}

export function Layout({
  me,
  selectedCohortId,
  activeTab,
  simulatorOpen,
  onSelectCohort,
  onNavigate,
  onToggleSimulator,
  onLogout,
  children,
}: LayoutProps) {
  const currentCohort =
    me.cohorts.find(
      (c) => c.cohort_id === selectedCohortId || c.cohort_code === selectedCohortId,
    ) ?? me.cohorts[0];
  const cohortCode = currentCohort?.cohort_code ?? 'AI101-2026-F1';
  const courseCode = cohortCode.split('-')[0] ?? 'AI101';
  const isDemoEnv = me.app_env !== 'pilot';

  return (
    <div>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="site-header">
        <div className="brand-title">SureLM LearnTrace V2</div>

        <div className="header-controls">
          {me.cohorts.length > 0 && (
            <div>
              <label htmlFor="cohort-selector" className="sr-only">
                Cohort
              </label>
              <select
                id="cohort-selector"
                className="header-select"
                aria-label="Cohort"
                value={currentCohort?.cohort_id ?? ''}
                onChange={(e) => onSelectCohort(e.target.value)}
              >
                {me.cohorts.map((c) => (
                  <option key={c.cohort_id} value={c.cohort_id}>
                    {c.cohort_code}
                  </option>
                ))}
              </select>
            </div>
          )}

          <nav className="header-nav" aria-label="Primary navigation">
            <button
              type="button"
              className={`nav-btn ${activeTab === 'queue' ? 'active' : ''}`}
              aria-current={activeTab === 'queue' ? 'page' : undefined}
              onClick={() => onNavigate(`/cohorts/${encodeURIComponent(cohortCode)}/queue`)}
            >
              Review Queue
            </button>
            <button
              type="button"
              className={`nav-btn ${activeTab === 'overview' ? 'active' : ''}`}
              aria-current={activeTab === 'overview' ? 'page' : undefined}
              onClick={() => onNavigate(`/cohorts/${encodeURIComponent(cohortCode)}/overview`)}
            >
              Cohort Overview
            </button>
            {isDemoEnv && (
              <button
                type="button"
                className={`nav-btn ${activeTab === 'digest' ? 'active' : ''}`}
                aria-current={activeTab === 'digest' ? 'page' : undefined}
                onClick={() =>
                  onNavigate(`/cohorts/${encodeURIComponent(cohortCode)}/digest-preview`)
                }
              >
                Digest Preview
              </button>
            )}
            {isDemoEnv && (
              <button
                type="button"
                className={`nav-btn ${simulatorOpen ? 'active' : ''}`}
                aria-expanded={simulatorOpen}
                onClick={onToggleSimulator}
              >
                Demo LMS Simulator
              </button>
            )}
          </nav>

          <button type="button" className="nav-btn" onClick={onLogout}>
            {me.alias} | Logout
          </button>
        </div>
      </header>

      <div className="context-banner" role="region" aria-label="Workspace context">
        <span>
          {courseCode} / Instructor view /{' '}
          {me.app_env === 'pilot' ? 'Pilot data' : 'Synthetic data'}
        </span>
        <span className="muted">Sync Status: Connected</span>
      </div>

      <main id="main-content" className="main-container" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
