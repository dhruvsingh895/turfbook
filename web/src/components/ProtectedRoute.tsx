import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth';
import type { UserRole } from '../types';
import type { ReactNode } from 'react';
import { Loading } from './ui';

export function ProtectedRoute({
  children,
  roles,
}: {
  children: ReactNode;
  roles?: UserRole[];
}) {
  const { user, initializing } = useAuth();
  const location = useLocation();

  if (initializing) {
    return (
      <div className="container page">
        <Loading label="Checking your session…" />
      </div>
    );
  }

  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }

  if (roles && !roles.includes(user.role)) {
    return (
      <div className="container page narrow">
        <div className="panel center-panel">
          <p className="eyebrow">Not available</p>
          <h1>This area needs a different account role</h1>
          <p className="muted">
            You are signed in as {user.fullName} ({user.role}). Sign in with the right account to
            continue.
          </p>
          <Link to="/" className="btn btn-primary">
            Back to turfs
          </Link>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
