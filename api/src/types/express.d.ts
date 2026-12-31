import type { AuthUser } from '../domain/types';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: AuthUser;
      sessionId?: string;
    }
  }
}

export {};
