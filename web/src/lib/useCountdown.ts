import { useEffect, useState } from 'react';
import { serverNow } from './api';

/** Milliseconds left until `expiresAt`, measured against the API server's clock. */
export function useCountdown(expiresAt: string | null): {
  msRemaining: number;
  expired: boolean;
} {
  const compute = () => {
    if (!expiresAt) return 0;
    const target = Date.parse(expiresAt);
    if (Number.isNaN(target)) return 0;
    return Math.max(0, target - serverNow());
  };
  const [msRemaining, setMsRemaining] = useState(compute);

  useEffect(() => {
    if (!expiresAt) {
      setMsRemaining(0);
      return;
    }
    const tick = () => {
      const target = Date.parse(expiresAt);
      setMsRemaining(Number.isNaN(target) ? 0 : Math.max(0, target - serverNow()));
    };
    tick();
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [expiresAt]);

  return { msRemaining, expired: Boolean(expiresAt) && msRemaining <= 0 };
}
