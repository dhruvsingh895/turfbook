import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, ApiError } from './lib/api';
import type { MeDto, OwnerApplicationDto, UserDto } from './types';

interface AuthContextValue {
  user: UserDto | null;
  ownerApplication: OwnerApplicationDto | null;
  initializing: boolean;
  refresh: () => Promise<UserDto | null>;
  login: (email: string, password: string) => Promise<UserDto>;
  register: (fullName: string, email: string, password: string) => Promise<UserDto>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [ownerApplication, setOwnerApplication] = useState<OwnerApplicationDto | null>(null);
  const [initializing, setInitializing] = useState(true);

  const refresh = useCallback(async (): Promise<UserDto | null> => {
    try {
      const result = await api<MeDto>('/auth/me');
      setUser(result.data.user);
      setOwnerApplication(result.data.ownerApplication);
      return result.data.user;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setUser(null);
        setOwnerApplication(null);
        return null;
      }
      // Network/server hiccup: keep whatever session view we already have.
      throw error;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await api<MeDto>('/auth/me');
        if (cancelled) return;
        setUser(result.data.user);
        setOwnerApplication(result.data.ownerApplication);
      } catch {
        if (cancelled) return;
        setUser(null);
        setOwnerApplication(null);
      } finally {
        if (!cancelled) setInitializing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<UserDto> => {
    const result = await api<{ user: UserDto }>('/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    setUser(result.data.user);
    try {
      const me = await api<MeDto>('/auth/me');
      setUser(me.data.user);
      setOwnerApplication(me.data.ownerApplication);
      return me.data.user;
    } catch {
      setOwnerApplication(null);
      return result.data.user;
    }
  }, []);

  const register = useCallback(
    async (fullName: string, email: string, password: string): Promise<UserDto> => {
      const result = await api<{ user: UserDto }>('/auth/register', {
        method: 'POST',
        body: { fullName, email, password },
      });
      setUser(result.data.user);
      setOwnerApplication(null);
      return result.data.user;
    },
    [],
  );

  const logout = useCallback(async (): Promise<void> => {
    try {
      await api<void>('/auth/logout', { method: 'POST' });
    } finally {
      setUser(null);
      setOwnerApplication(null);
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ user, ownerApplication, initializing, refresh, login, register, logout }),
    [user, ownerApplication, initializing, refresh, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}
