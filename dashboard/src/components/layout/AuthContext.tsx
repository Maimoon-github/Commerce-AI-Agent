"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import {
  getMe,
  login as apiLogin,
  logout as apiLogout,
  setUnauthorizedHandler,
} from "@/lib/api";
import type { AdminUser } from "@/types/admin";

export interface AuthContextValue {
  user: AdminUser | null;
  isReady: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<AdminUser>;
  logout: () => Promise<void>;
  clearSession: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function sanitizeAdminUser(raw: unknown): AdminUser | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== "number" ||
    !Number.isFinite(record.id) ||
    typeof record.email !== "string" ||
    !record.email.trim() ||
    (record.role !== "admin" && record.role !== "operator")
  ) {
    return null;
  }

  return {
    id: record.id,
    email: record.email.trim(),
    role: record.role,
    created_at:
      typeof record.created_at === "string" || record.created_at === null
        ? record.created_at
        : null,
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<AdminUser | null>(null);
  const [isReady, setIsReady] = useState(false);

  const clearSession = useCallback(() => {
    setUser(null);
  }, []);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const profile = await getMe({ suppressUnauthorizedRedirect: true });
        const sanitized = sanitizeAdminUser(profile);
        if (!cancelled) {
          setUser(sanitized);
        }
      } catch {
        if (!cancelled) {
          setUser(null);
        }
      } finally {
        if (!cancelled) {
          setIsReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      router.replace("/login");
    });

    return () => {
      setUnauthorizedHandler(null);
    };
  }, [router]);

  const login = useCallback(async (email: string, password: string): Promise<AdminUser> => {
    const response = await apiLogin({ email, password });
    let sanitized = sanitizeAdminUser(response?.user);
    if (!sanitized) {
      const profile = await getMe({ suppressUnauthorizedRedirect: true });
      sanitized = sanitizeAdminUser(profile);
    }
    if (!sanitized) {
      throw new Error(
        "Sign-in succeeded, but the server did not return a valid operator profile.",
      );
    }
    setUser(sanitized);
    setIsReady(true);
    return sanitized;
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiLogout();
    } catch {
      // Best-effort server logout; always clear client session and redirect.
    } finally {
      setUser(null);
      router.replace("/login");
    }
  }, [router]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user: isReady ? user : null,
      isReady,
      isAuthenticated: isReady && user !== null,
      login,
      logout,
      clearSession,
    }),
    [clearSession, isReady, login, logout, user],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
