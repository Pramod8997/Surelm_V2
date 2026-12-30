import { useState, type FormEvent } from 'react';
import { ApiError, login } from '../lib/api';

export interface LoginPageProps {
  readonly onLoginSuccess: () => Promise<void>;
}

export function LoginPage({ onLoginSuccess }: LoginPageProps) {
  const [alias, setAlias] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await login(alias.trim(), password, totpCode.trim());
      await onLoginSuccess();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const waitText = err.retryAfter ? ` Retry after ${err.retryAfter} seconds.` : '';
        setErrorMessage(`Too many failed attempts.${waitText}`);
      } else if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Sign-in failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="main-container login-shell">
      <div className="card">
        <h1>SureLM LearnTrace V2</h1>
        <p className="muted">Local Prototype Sign-In (Loopback Password + TOTP)</p>

        {errorMessage && (
          <div className="banner banner-error" role="alert">
            {errorMessage}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="field-group">
            <label htmlFor="login-alias">Account Alias</label>
            <input
              id="login-alias"
              name="alias"
              type="text"
              className="input"
              autoComplete="username"
              required
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              name="password"
              type="password"
              className="input"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label htmlFor="login-totp">Authenticator Code (6-digit TOTP)</label>
            <input
              id="login-totp"
              name="totp_code"
              type="text"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              className="input"
              autoComplete="one-time-code"
              required
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </div>
    </main>
  );
}
