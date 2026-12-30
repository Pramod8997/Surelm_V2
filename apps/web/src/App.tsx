import { useCallback, useEffect, useState } from 'react';
import { DemoSimulatorDrawer } from './components/DemoSimulatorDrawer';
import { Layout, type ActiveTab } from './components/Layout';
import { fetchMe, logout, type MePayload } from './lib/api';
import { CaseDetailPage } from './pages/CaseDetailPage';
import { CohortOverviewPage } from './pages/CohortOverviewPage';
import { DigestPreviewPage } from './pages/DigestPreviewPage';
import { LoginPage } from './pages/LoginPage';
import { QueuePage } from './pages/QueuePage';

type ParsedRoute =
  | { readonly kind: 'login' }
  | { readonly kind: 'queue'; readonly cohortId: string }
  | { readonly kind: 'overview'; readonly cohortId: string }
  | { readonly kind: 'digest'; readonly cohortId: string }
  | { readonly kind: 'alert'; readonly alertId: string };

function parseLocation(pathname: string, defaultCohortCode: string): ParsedRoute {
  if (pathname === '/login') {
    return { kind: 'login' };
  }
  const queueMatch = /^\/cohorts\/([^/]+)\/queue\/?$/.exec(pathname);
  if (queueMatch?.[1]) {
    return { kind: 'queue', cohortId: decodeURIComponent(queueMatch[1]) };
  }
  const overviewMatch = /^\/cohorts\/([^/]+)\/overview\/?$/.exec(pathname);
  if (overviewMatch?.[1]) {
    return { kind: 'overview', cohortId: decodeURIComponent(overviewMatch[1]) };
  }
  const digestMatch = /^\/cohorts\/([^/]+)\/digest-preview\/?$/.exec(pathname);
  if (digestMatch?.[1]) {
    return { kind: 'digest', cohortId: decodeURIComponent(digestMatch[1]) };
  }
  const alertMatch = /^\/alerts\/([^/]+)\/?$/.exec(pathname);
  if (alertMatch?.[1]) {
    return { kind: 'alert', alertId: decodeURIComponent(alertMatch[1]) };
  }
  return { kind: 'queue', cohortId: defaultCohortCode };
}

export function App() {
  const [me, setMe] = useState<MePayload | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [selectedCohortId, setSelectedCohortId] = useState('');
  const [simulatorOpen, setSimulatorOpen] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const navigate = useCallback((nextPath: string) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setPathname(nextPath);
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const profile = await fetchMe();
      setMe(profile);
      const defaultCohort = profile.cohorts[0]?.cohort_code ?? 'AI101-2026-F1';
      setSelectedCohortId((prev) => prev || profile.cohorts[0]?.cohort_id || defaultCohort);
      if (window.location.pathname === '/' || window.location.pathname === '/login') {
        navigate(`/cohorts/${encodeURIComponent(defaultCohort)}/queue`);
      }
    } catch {
      setMe(null);
    } finally {
      setAuthChecked(true);
    }
  }, [navigate]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    const onPopState = () => {
      setPathname(window.location.pathname);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  const handleLogout = async () => {
    if (me) {
      await logout(me.csrf_token).catch(() => undefined);
    }
    setMe(null);
    setSimulatorOpen(false);
    navigate('/login');
  };

  if (!authChecked) {
    return (
      <main className="main-container" aria-busy="true" aria-label="Loading application">
        <div className="card">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      </main>
    );
  }

  if (!me) {
    return <LoginPage onLoginSuccess={loadSession} />;
  }

  const defaultCohortCode = me.cohorts[0]?.cohort_code ?? 'AI101-2026-F1';
  const route = parseLocation(pathname, defaultCohortCode);
  const activeTab: ActiveTab =
    route.kind === 'overview' ? 'overview' : route.kind === 'digest' ? 'digest' : 'queue';

  const activeCohortRef =
    route.kind === 'queue' || route.kind === 'overview' || route.kind === 'digest'
      ? route.cohortId
      : selectedCohortId || defaultCohortCode;

  const handleSelectCohort = (cohortId: string) => {
    setSelectedCohortId(cohortId);
    const found = me.cohorts.find((c) => c.cohort_id === cohortId);
    const code = found?.cohort_code ?? cohortId;
    if (activeTab === 'overview') {
      navigate(`/cohorts/${encodeURIComponent(code)}/overview`);
    } else if (activeTab === 'digest') {
      navigate(`/cohorts/${encodeURIComponent(code)}/digest-preview`);
    } else {
      navigate(`/cohorts/${encodeURIComponent(code)}/queue`);
    }
  };

  const triggerRefresh = () => setRefreshToken((n) => n + 1);

  return (
    <Layout
      me={me}
      selectedCohortId={activeCohortRef}
      activeTab={activeTab}
      simulatorOpen={simulatorOpen}
      onSelectCohort={handleSelectCohort}
      onNavigate={navigate}
      onToggleSimulator={() => setSimulatorOpen((o) => !o)}
      onLogout={() => void handleLogout()}
    >
      {simulatorOpen && me.app_env !== 'pilot' && (
        <DemoSimulatorDrawer me={me} onDataChanged={triggerRefresh} />
      )}

      {route.kind === 'queue' && (
        <QueuePage
          cohortId={route.cohortId}
          refreshToken={refreshToken}
          onOpenAlert={(id) => navigate(`/alerts/${encodeURIComponent(id)}`)}
        />
      )}

      {route.kind === 'overview' && (
        <CohortOverviewPage
          cohortId={route.cohortId}
          refreshToken={refreshToken}
          onOpenAlert={(id) => navigate(`/alerts/${encodeURIComponent(id)}`)}
        />
      )}

      {route.kind === 'digest' && (
        <DigestPreviewPage
          cohortId={route.cohortId}
          refreshToken={refreshToken}
          onOpenAlert={(id) => navigate(`/alerts/${encodeURIComponent(id)}`)}
        />
      )}

      {route.kind === 'alert' && (
        <CaseDetailPage
          alertId={route.alertId}
          csrfToken={me.csrf_token}
          refreshToken={refreshToken}
          onBackToQueue={() => navigate(`/cohorts/${encodeURIComponent(defaultCohortCode)}/queue`)}
        />
      )}
    </Layout>
  );
}
