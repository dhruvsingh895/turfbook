import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth';
import { Alert, Loading } from '../components/ui';
import { errorMessage } from '../lib/api';
import { safeNext } from '../lib/navigation';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export function RegisterPage() {
  useDocumentTitle('Create account');
  const [searchParams] = useSearchParams();
  const next = safeNext(searchParams.get('next'));
  const { user, initializing, register } = useAuth();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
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
    if (password.length < 12) {
      setError('Password must be at least 12 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      await register(fullName, email, password);
      navigate(next, { replace: true });
    } catch (err) {
      setError(errorMessage(err, 'Could not create your account.'));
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

  const loginHref = next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;

  return (
    <div className="container page auth-page">
      <div className="auth-card panel">
        <p className="eyebrow">Join TurfBook</p>
        <h1>Create your account</h1>
        <p className="muted">
          Sign up as a player to book slots. You can apply for an owner account from the owner
          studio after signing up.
        </p>

        {error && <Alert variant="error">{error}</Alert>}

        <form className="form-stack" onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="register-name">Full name</label>
            <input
              id="register-name"
              type="text"
              autoComplete="name"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              required
              minLength={2}
              maxLength={100}
              placeholder="Asha Rao"
            />
          </div>
          <div className="field">
            <label htmlFor="register-email">Email</label>
            <input
              id="register-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              maxLength={254}
              placeholder="you@example.com"
            />
          </div>
          <div className="form-grid-2">
            <div className="field">
              <label htmlFor="register-password">Password</label>
              <input
                id="register-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                minLength={12}
                maxLength={128}
                aria-describedby="register-password-hint"
              />
              <small id="register-password-hint" className="muted">
                At least 12 characters.
              </small>
            </div>
            <div className="field">
              <label htmlFor="register-confirm">Confirm password</label>
              <input
                id="register-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                minLength={12}
                maxLength={128}
              />
            </div>
          </div>
          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Creating account…' : 'Create account'}
          </button>
        </form>

        <p className="auth-switch muted">
          Already have an account? <Link to={loginHref}>Log in</Link>
        </p>
      </div>
      <aside className="auth-aside">
        <div className="auth-aside-card">
          <h2>Own a turf?</h2>
          <p>
            After signing up, apply from the owner studio with your business name and contact
            number. An admin reviews the application; once approved, your account is upgraded to
            an owner so you can add turfs, set opening hours and peak pricing, block dates and
            manage bookings.
          </p>
        </div>
      </aside>
    </div>
  );
}
