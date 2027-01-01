import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth';
import { Alert, Loading } from '../components/ui';
import { errorMessage } from '../lib/api';
import { safeNext } from '../lib/navigation';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export function LoginPage() {
  useDocumentTitle('Log in');
  const [searchParams] = useSearchParams();
  const next = safeNext(searchParams.get('next'));
  const { user, initializing, login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!initializing && user) {
      navigate(next, { replace: true });
    }
  }, [initializing, user, navigate, next]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email, password);
      navigate(next, { replace: true });
    } catch (err) {
      setError(errorMessage(err, 'Could not sign in.'));
    } finally {
      setSubmitting(false);
    }
  }

  if (initializing || user) {
    return (
      <div className="container page narrow">
        <Loading label={user ? 'Opening TurfBook…' : 'Checking your session…'} />
      </div>
    );
  }

  const registerHref = next === '/' ? '/register' : `/register?next=${encodeURIComponent(next)}`;

  return (
    <div className="container page auth-page">
      <div className="auth-card panel">
        <p className="eyebrow">Welcome back</p>
        <h1>Log in to TurfBook</h1>
        <p className="muted">
          Book slots, manage holds and track your bookings. Venue owners can manage turfs from
          the same account.
        </p>

        {error && <Alert variant="error">{error}</Alert>}

        <form className="form-stack" onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              maxLength={254}
              placeholder="you@example.com"
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              maxLength={256}
            />
          </div>
          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Signing in…' : 'Log in'}
          </button>
        </form>

        <p className="auth-switch muted">
          New to TurfBook? <Link to={registerHref}>Create an account</Link>
        </p>
      </div>
      <aside className="auth-aside">
        <div className="auth-aside-card">
          <h2>Play more. Plan less.</h2>
          <ul>
            <li>Live slot availability from every turf&apos;s own schedule</li>
            <li>10-minute holds while you pay in Razorpay test mode or simulated demo mode</li>
            <li>Clear cancellation cutoffs and refunds tracked on every booking</li>
          </ul>
        </div>
      </aside>
    </div>
  );
}
