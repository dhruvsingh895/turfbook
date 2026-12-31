import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../lib/useDocumentTitle';

export function NotFoundPage() {
  useDocumentTitle('Page not found');
  return (
    <div className="container page narrow">
      <div className="panel center-panel not-found">
        <p className="eyebrow">404</p>
        <h1>That page isn&apos;t on the pitch</h1>
        <p className="muted">
          The link may be old or mistyped. Head back to the turf list to find a slot.
        </p>
        <div className="button-row center">
          <Link to="/" className="btn btn-primary">
            Browse turfs
          </Link>
          <Link to="/bookings" className="btn btn-secondary">
            My bookings
          </Link>
        </div>
      </div>
    </div>
  );
}
