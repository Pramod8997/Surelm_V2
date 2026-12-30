import { useRef, useState } from 'react';
import {
  ApiError,
  demoRegradeQ012,
  demoReplayEvent,
  demoResetDataset,
  type MePayload,
} from '../lib/api';
import { ActivityHeartbeatClient } from '../lib/heartbeat';

export interface DemoSimulatorDrawerProps {
  readonly me: MePayload;
  readonly onDataChanged: () => void;
}

export function DemoSimulatorDrawer({ me, onDataChanged }: DemoSimulatorDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [leaseBanner, setLeaseBanner] = useState<string | null>(null);
  const [tabAGeneration, setTabAGeneration] = useState<number | null>(null);
  const [tabBGeneration, setTabBGeneration] = useState<number | null>(null);
  const tabAClientRef = useRef<ActivityHeartbeatClient | null>(null);
  const tabBClientRef = useRef<ActivityHeartbeatClient | null>(null);

  const handleReplay = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await demoReplayEvent(me.csrf_token);
      setStatusMessage(`${res.message} (receipt: ${res.receipt_id})`);
      onDataChanged();
    } catch (err) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Replay failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegradeQ012 = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await demoRegradeQ012(me.csrf_token);
      const pct = (res.failure_rate * 100).toFixed(1);
      setStatusMessage(
        `Q012 (${res.item_family_id}) regraded: ${pct}% failure across ${String(res.sample_size)} learners; ${String(res.withheld_alerts)} dependent alerts withheld.`,
      );
      onDataChanged();
    } catch (err) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Regrade failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      await demoResetDataset(me.csrf_token);
      setStatusMessage('Synthetic 100-learner dataset reset to baseline.');
      onDataChanged();
    } catch (err) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Reset failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAcquireTab = async (tab: 'A' | 'B') => {
    const firstEnrollment = me.enrollments[0];
    if (!firstEnrollment) {
      setLeaseBanner(
        'Activity lease simulation requires a learner enrollment (sign in as L027 to test live heartbeats).',
      );
      return;
    }
    setErrorMessage(null);
    try {
      const client = new ActivityHeartbeatClient({
        csrfToken: me.csrf_token,
        onTakeover: (msg) => setLeaseBanner(msg),
      });
      const lease = await client.acquire(firstEnrollment.enrollment_id, `sim_tab_${tab}`, true);
      if (tab === 'A') {
        tabAClientRef.current?.stop();
        tabAClientRef.current = client;
        setTabAGeneration(lease.generation);
      } else {
        tabBClientRef.current?.stop();
        tabBClientRef.current = client;
        setTabBGeneration(lease.generation);
      }
      setLeaseBanner(
        `Tab ${tab} holds active clock (generation ${String(lease.generation)} on ${firstEnrollment.course_code}).`,
      );
    } catch (err) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Lease acquisition failed.');
    }
  };

  const handleStaleTabARenewal = async () => {
    const tabAClient = tabAClientRef.current;
    if (!tabAClient || tabAGeneration === null) {
      setLeaseBanner(
        'Acquire Tab A first, then take over with Tab B before sending a stale renewal.',
      );
      return;
    }
    try {
      await tabAClient.renewOnce(tabAGeneration);
      setLeaseBanner('Tab A renewal succeeded (no takeover has occurred yet).');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setLeaseBanner('409 Conflict: Active study clock moved to Tab B — Tab A paused.');
      } else {
        setErrorMessage(err instanceof ApiError ? err.message : 'Renewal failed.');
      }
    }
  };

  return (
    <section className="drawer-panel" aria-label="Demo LMS Simulator">
      <h2>Demo LMS &amp; Edge-Case Simulator</h2>
      <p className="muted">
        Synthetic demonstration controls (visible only when APP_ENV is local_demo or test).
      </p>

      <div className="button-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void handleReplay()}
        >
          Replay L027 quiz event (200)
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void handleRegradeQ012()}
        >
          Trigger Q012 regrade (7/20 -&gt; 8/20)
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => void handleAcquireTab('A')}
        >
          Acquire Tab A Clock
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => void handleAcquireTab('B')}
        >
          Takeover Tab B Clock
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => void handleStaleTabARenewal()}
        >
          Test Stale Tab A Renewal (409)
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => void handleReset()}
        >
          Reset synthetic dataset
        </button>
      </div>

      {statusMessage && (
        <div className="banner" role="status" aria-live="polite">
          {statusMessage}
        </div>
      )}
      {leaseBanner && (
        <div className="banner banner-warning" role="status" aria-live="polite">
          {leaseBanner}
          {tabBGeneration !== null ? ` (Tab B gen: ${String(tabBGeneration)})` : ''}
        </div>
      )}
      {errorMessage && (
        <div className="banner banner-error" role="alert">
          {errorMessage}
        </div>
      )}
    </section>
  );
}
