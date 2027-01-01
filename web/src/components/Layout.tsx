import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth';
import { titleCase } from '../lib/format';

function navClass({ isActive }: { isActive: boolean }): string {
  return isActive ? 'nav-link active' : 'nav-link';
}

export function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [loggingOut, setLoggingOut] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const lastPathRef = useRef<string | null>(null);

  // Scroll to the top on route changes and move focus to the main landmark so
  // keyboard/screen-reader users start at the new page content. The very first
  // render is skipped so initial focus stays in the document flow.
  useEffect(() => {
    window.scrollTo({ top: 0 });
    if (lastPathRef.current !== null && lastPathRef.current !== location.pathname) {
      mainRef.current?.focus({ preventScroll: true });
    }
    lastPathRef.current = location.pathname;
  }, [location.pathname]);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logout();
      navigate('/');
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="site-header">
        <div className="container header-inner">
          <Link to="/" className="brand" aria-label="TurfBook home">
            <span className="brand-mark" aria-hidden="true">
              <span />
            </span>
            <span className="brand-text">
              Turf<span>Book</span>
            </span>
          </Link>

          <nav className="main-nav" aria-label="Main navigation">
            <NavLink to="/" end className={navClass}>
              Find turfs
            </NavLink>
            {user && (
              <NavLink to="/bookings" className={navClass}>
                My bookings
              </NavLink>
            )}
            {user && (
              <NavLink to="/waitlist" className={navClass}>
                Waitlist
              </NavLink>
            )}
            {user && (
              <NavLink to="/owner" className={navClass}>
                {user.role === 'OWNER' ? 'Owner studio' : 'Become an owner'}
              </NavLink>
            )}
            {user?.role === 'ADMIN' && (
              <NavLink to="/admin" className={navClass}>
                Admin
              </NavLink>
            )}
          </nav>

          <div className="header-account">
            {user ? (
              <>
                <span className="account-chip" title={user.email}>
                  <span className="account-avatar" aria-hidden="true">
                    {user.fullName.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="account-meta">
                    <strong>{user.fullName}</strong>
                    <small>{titleCase(user.role)}</small>
                  </span>
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={handleLogout}
                  disabled={loggingOut}
                >
                  {loggingOut ? 'Signing out…' : 'Sign out'}
                </button>
              </>
            ) : (
              <>
                <Link to="/login" className="btn btn-ghost btn-small">
                  Log in
                </Link>
                <Link to="/register" className="btn btn-primary btn-small">
                  Sign up
                </Link>
              </>
            )}
          </div>
        </div>
      </header>

      <main id="main-content" ref={mainRef} className="site-main" tabIndex={-1}>
        <Outlet />
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <div>
            <span className="brand-text footer-brand">
              Turf<span>Book</span>
            </span>
            <p className="muted small">
              Local sports turf booking — portfolio project. Payments are simulated in demo mode or run
              in Razorpay test mode only; no real money moves.
            </p>
          </div>
          <p className="muted small footer-meta">Times shown in each turf&apos;s local timezone.</p>
        </div>
      </footer>
    </div>
  );
}
