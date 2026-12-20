"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useRouter } from "next/navigation";
import {
  login as apiLogin,
  logout as apiLogout,
  setUnauthorizedHandler,
} from "@/lib/api";
import type { AdminUser } from "@/types/admin";

const SESSION_STORAGE_KEY = "commerce_admin_user";

export interface AuthContextValue {
  user: AdminUser | null;
  isReady: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<AdminUser>;
  logout: () => Promise<void>;
  clearSession: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const storeListeners = new Set<() => void>();

function notifyAuthStore(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function subscribeAuthStore(listener: () => void): () => void {
  storeListeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      storeListeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === window.sessionStorage && event.key === SESSION_STORAGE_KEY) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    storeListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function getRawSessionUserSnapshot(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.sessionStorage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function getServerRawSnapshot(): string | null {
  return null;
}

function emptySubscribe(): () => void {
  return () => {};
}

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

function parseStoredUser(rawJson: string | null): AdminUser | null {
  if (!rawJson) {
    return null;
  }
  try {
    return sanitizeAdminUser(JSON.parse(rawJson) as unknown);
  } catch {
    return null;
  }
}

function writeSessionUser(user: AdminUser | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (user) {
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(user));
    } else {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or restricted-mode failures; in-memory/cookie flow still proceeds.
  }
  notifyAuthStore();
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const isReady = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const rawStoredUser = useSyncExternalStore(
    subscribeAuthStore,
    getRawSessionUserSnapshot,
    getServerRawSnapshot,
  );

  const user = useMemo(() => parseStoredUser(rawStoredUser), [rawStoredUser]);

  const clearSession = useCallback(() => {
    writeSessionUser(null);
  }, []);

  useEffect(() => {
    if (isReady && rawStoredUser !== null && user === null) {
      writeSessionUser(null);
    }
  }, [isReady, rawStoredUser, user]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      writeSessionUser(null);
      router.replace("/login");
    });

    return () => {
      setUnauthorizedHandler(null);
    };
  }, [router]);

  const login = useCallback(async (email: string, password: string): Promise<AdminUser> => {
    const response = await apiLogin({ email, password });
    const sanitized = sanitizeAdminUser(response?.user);
    if (!sanitized) {
      throw new Error(
        "Sign-in succeeded, but the server did not return a valid operator profile.",
      );
    }
    writeSessionUser(sanitized);
    return sanitized;
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiLogout();
    } catch {
      // Best-effort server logout; always clear client session and redirect.
    } finally {
      writeSessionUser(null);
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
