"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/components/layout/AuthContext";
import type { WsConnectionStatus } from "@/types/admin";

type SetWsStatusFn = (status: WsConnectionStatus) => void;

const WsStatusSetterContext = createContext<SetWsStatusFn>(() => {});

export function useSetWsStatus(): SetWsStatusFn {
  return useContext(WsStatusSetterContext);
}

interface NavItem {
  href: string;
  label: string;
  icon: (className: string) => React.ReactNode;
}

const NAV_ITEMS: NavItem[] = [
  {
    href: "/inbox",
    label: "Inbox & Queue",
    icon: (className) => (
      <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    ),
  },
  {
    href: "/catalog",
    label: "Catalog & FAQs",
    icon: (className) => (
      <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
        <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
        <line x1="12" y1="22.08" x2="12" y2="12" />
      </svg>
    ),
  },
  {
    href: "/settings",
    label: "Bot Settings",
    icon: (className) => (
      <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <line x1="4" y1="21" x2="4" y2="14" />
        <line x1="4" y1="10" x2="4" y2="3" />
        <line x1="12" y1="21" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12" y2="3" />
        <line x1="20" y1="21" x2="20" y2="16" />
        <line x1="20" y1="12" x2="20" y2="3" />
        <line x1="1" y1="14" x2="7" y2="14" />
        <line x1="9" y1="8" x2="15" y2="8" />
        <line x1="17" y1="16" x2="23" y2="16" />
      </svg>
    ),
  },
  {
    href: "/analytics",
    label: "Audit & Analytics",
    icon: (className) => (
      <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <line x1="18" y1="20" x2="18" y2="10" />
        <line x1="12" y1="20" x2="12" y2="4" />
        <line x1="6" y1="20" x2="6" y2="14" />
      </svg>
    ),
  },
];

const WS_STATUS_META: Record<
  WsConnectionStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: "Live WS Connected",
    dotClass: "bg-emerald-500",
    badgeClass:
      "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  connecting: {
    label: "WS Connecting…",
    dotClass: "bg-amber-500 animate-pulse",
    badgeClass:
      "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  disconnected: {
    label: "WS Disconnected",
    dotClass: "bg-slate-400 dark:bg-slate-500",
    badgeClass:
      "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--muted)]",
  },
  unauthorized: {
    label: "WS Unauthorized",
    dotClass: "bg-rose-500",
    badgeClass:
      "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  },
};

export interface DashboardShellProps {
  children: React.ReactNode;
  wsStatus?: WsConnectionStatus;
}

export function DashboardShell({ children, wsStatus }: DashboardShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { user, isReady, isAuthenticated, logout } = useAuth();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [internalWsStatus, setInternalWsStatus] =
    useState<WsConnectionStatus>("disconnected");

  const effectiveWsStatus = wsStatus ?? internalWsStatus;
  const wsMeta = WS_STATUS_META[effectiveWsStatus];

  const handleSetWsStatus = useCallback((nextStatus: WsConnectionStatus) => {
    setInternalWsStatus(nextStatus);
  }, []);

  useEffect(() => {
    if (isReady && !isAuthenticated) {
      router.replace("/login");
    }
  }, [isReady, isAuthenticated, router]);

  const handleLogout = async () => {
    setIsSigningOut(true);
    try {
      await logout();
    } finally {
      setIsSigningOut(false);
    }
  };

  if (!isReady || !isAuthenticated || !user) {
    return (
      <div className="flex min-h-screen bg-[var(--background)] text-[var(--foreground)]">
        <aside className="hidden w-64 shrink-0 border-r border-[var(--border)] bg-[var(--surface)] p-4 lg:block">
          <div className="h-8 w-36 animate-pulse rounded-lg bg-[var(--surface-muted)]" />
          <div className="mt-8 space-y-2">
            <div className="h-9 animate-pulse rounded-lg bg-[var(--surface-muted)]" />
            <div className="h-9 animate-pulse rounded-lg bg-[var(--surface-muted)]" />
            <div className="h-9 animate-pulse rounded-lg bg-[var(--surface-muted)]" />
            <div className="h-9 animate-pulse rounded-lg bg-[var(--surface-muted)]" />
          </div>
        </aside>
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="flex items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-3.5 shadow-sm">
            <span className="h-2.5 w-2.5 animate-ping rounded-full bg-[var(--accent)]" />
            <span className="text-sm font-medium text-[var(--muted)]">
              Verifying operator session…
            </span>
          </div>
        </main>
      </div>
    );
  }

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col justify-between">
      <div>
        <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-4">
          <Link
            href="/inbox"
            onClick={() => setMobileMenuOpen(false)}
            className="flex items-center gap-2.5"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-foreground)] shadow-sm">
              <svg
                className="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 2L2 7l10 5 10-5-10-5z" />
                <path d="M2 17l10 5 10-5" />
                <path d="M2 12l10 5 10-5" />
              </svg>
            </span>
            <div>
              <div className="text-sm font-semibold tracking-tight text-[var(--foreground)]">
                Commerce AI
              </div>
              <div className="text-[11px] font-medium text-[var(--muted)]">
                Operator Console
              </div>
            </div>
          </Link>

          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded-lg p-1.5 text-[var(--muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)] lg:hidden"
            aria-label="Close navigation menu"
          >
            <svg
              className="h-5 w-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <nav aria-label="Primary navigation" className="space-y-1 px-3 py-4">
          {NAV_ITEMS.map((item) => {
            const isActive =
              pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                aria-current={isActive ? "page" : undefined}
                className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)]"
                }`}
              >
                {item.icon(
                  `h-4 w-4 shrink-0 ${
                    isActive ? "text-[var(--accent)]" : "text-[var(--muted)]"
                  }`,
                )}
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>

      <div className="space-y-3 border-t border-[var(--border)] p-3.5">
        <div
          className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${wsMeta.badgeClass}`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${wsMeta.dotClass}`} />
          <span className="truncate">{wsMeta.label}</span>
        </div>

        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)]/60 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span
              className="truncate text-xs font-medium text-[var(--foreground)]"
              title={user.email}
            >
              {user.email}
            </span>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                user.role === "admin"
                  ? "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300"
                  : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
              }`}
            >
              {user.role}
            </span>
          </div>

          <button
            type="button"
            onClick={() => void handleLogout()}
            disabled={isSigningOut}
            className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            <span>{isSigningOut ? "Signing out…" : "Sign Out"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <WsStatusSetterContext.Provider value={handleSetWsStatus}>
      <div className="flex min-h-screen flex-col bg-[var(--background)] text-[var(--foreground)] lg:flex-row">
        {/* Mobile header bar */}
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-4 lg:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="rounded-lg border border-[var(--border)] p-1.5 text-[var(--foreground)] hover:bg-[var(--surface-muted)]"
              aria-label="Open navigation menu"
              aria-expanded={mobileMenuOpen}
            >
              <svg
                className="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="3" y1="6" x2="21" y2="6" />
                <line x1="3" y1="12" x2="21" y2="12" />
                <line x1="3" y1="18" x2="21" y2="18" />
              </svg>
            </button>
            <span className="text-sm font-semibold tracking-tight">
              Commerce AI
            </span>
          </div>

          <div
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${wsMeta.badgeClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${wsMeta.dotClass}`} />
            <span>{wsMeta.label}</span>
          </div>
        </header>

        {/* Mobile slide-over drawer */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-40 flex lg:hidden" role="dialog" aria-modal="true">
            <div
              className="fixed inset-0 bg-slate-950/50 backdrop-blur-[1px]"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <aside className="relative z-10 w-64 max-w-[80vw] border-r border-[var(--border)] bg-[var(--surface)] shadow-xl">
              {renderSidebarContent()}
            </aside>
          </div>
        )}

        {/* Fixed desktop sidebar */}
        <aside className="hidden w-64 shrink-0 border-r border-[var(--border)] bg-[var(--surface)] lg:sticky lg:top-0 lg:block lg:h-screen">
          {renderSidebarContent()}
        </aside>

        {/* Main workspace content */}
        <main className="min-w-0 flex-1">{children}</main>
      </div>
    </WsStatusSetterContext.Provider>
  );
}
