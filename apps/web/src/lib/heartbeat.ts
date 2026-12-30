import { ApiError } from './api';

export interface LeaseState {
  readonly leaseId: string;
  readonly generation: number;
  readonly expiresAt: string;
}

export interface HeartbeatClientOptions {
  readonly csrfToken: string;
  readonly onTakeover: (message: string) => void;
  readonly onRenewed?: (creditedSeconds: number, expiresAt: string) => void;
}

/**
 * Browser Page Visibility API + staggered 30s ± 3s heartbeat controller.
 * Pauses automatically when hidden or when another tab/device takes over (409).
 */
export class ActivityHeartbeatClient {
  private readonly csrfToken: string;
  private readonly onTakeover: (message: string) => void;
  private readonly onRenewed?: (creditedSeconds: number, expiresAt: string) => void;
  private lease: LeaseState | null = null;
  private sequence = 0;
  private timerId: number | null = null;
  private visibilityListener: (() => void) | null = null;

  constructor(options: HeartbeatClientOptions) {
    this.csrfToken = options.csrfToken;
    this.onTakeover = options.onTakeover;
    this.onRenewed = options.onRenewed;
  }

  getCurrentLease(): LeaseState | null {
    return this.lease;
  }

  async acquire(enrollmentId: string, tabId: string, takeover = true): Promise<LeaseState> {
    const res = await fetch('/api/v1/activity/leases', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': this.csrfToken,
      },
      body: JSON.stringify({
        enrollment_id: enrollmentId,
        tab_id: tabId,
        takeover,
      }),
    });

    const body = (await res.json()) as {
      lease_id?: string;
      generation?: number;
      expires_at?: string;
      error?: { code?: string; message?: string };
    };
    if (!res.ok || !body.lease_id || body.generation === undefined || !body.expires_at) {
      throw new ApiError(
        res.status,
        body.error?.code ?? 'LEASE_ERROR',
        body.error?.message ?? 'Unable to acquire activity lease.',
      );
    }

    this.lease = {
      leaseId: body.lease_id,
      generation: body.generation,
      expiresAt: body.expires_at,
    };
    this.sequence = 0;
    this.startVisibilityTracking();
    this.scheduleNext();
    return this.lease;
  }

  async renewOnce(
    overrideGeneration?: number,
  ): Promise<{ creditedSeconds: number; expiresAt: string }> {
    if (!this.lease) {
      throw new Error('No active lease');
    }
    this.sequence += 1;
    const gen = overrideGeneration ?? this.lease.generation;
    const res = await fetch(
      `/api/v1/activity/leases/${encodeURIComponent(this.lease.leaseId)}/renew`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': this.csrfToken,
        },
        body: JSON.stringify({
          generation: gen,
          sequence: this.sequence,
          signal_type: 'verified_interaction',
          client_elapsed_seconds: 30,
        }),
      },
    );

    const body = (await res.json()) as {
      credited_seconds?: number;
      expires_at?: string;
      error?: { code?: string; message?: string };
    };

    if (res.status === 409) {
      this.stop();
      this.onTakeover('Active study clock moved to another tab — click here to resume here.');
      throw new ApiError(
        409,
        body.error?.code ?? 'STALE_LEASE',
        body.error?.message ?? 'Lease superseded by another tab.',
      );
    }

    if (!res.ok) {
      throw new ApiError(
        res.status,
        body.error?.code ?? 'RENEW_ERROR',
        body.error?.message ?? 'Heartbeat renewal failed.',
      );
    }

    const credited = body.credited_seconds ?? 0;
    const expiresAt = body.expires_at ?? this.lease.expiresAt;
    this.lease = { ...this.lease, expiresAt };
    this.onRenewed?.(credited, expiresAt);
    return { creditedSeconds: credited, expiresAt };
  }

  stop(): void {
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  private startVisibilityTracking(): void {
    if (this.visibilityListener) {
      return;
    }
    this.visibilityListener = () => {
      if (document.visibilityState === 'visible' && this.lease) {
        this.scheduleNext();
      } else if (this.timerId !== null) {
        window.clearTimeout(this.timerId);
        this.timerId = null;
      }
    };
    document.addEventListener('visibilitychange', this.visibilityListener);
  }

  private scheduleNext(): void {
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
    }
    if (document.visibilityState !== 'visible' || !this.lease) {
      return;
    }
    const jitterMs = (Math.random() * 6 - 3) * 1000;
    const delayMs = 30_000 + jitterMs;
    this.timerId = window.setTimeout(() => {
      void this.renewOnce()
        .then(() => {
          this.scheduleNext();
        })
        .catch(() => {
          // Stop already handled on 409; avoid unhandled rejection.
        });
    }, delayMs);
  }
}
