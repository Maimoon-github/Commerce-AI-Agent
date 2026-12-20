"use client";

import React, { useEffect, useMemo, useState } from "react";
import type { HandoffTicket, TicketStatus } from "@/types/admin";

export type TicketStatusFilter = TicketStatus | "all";

export interface TicketQueueProps {
  tickets: HandoffTicket[];
  selectedPhone: string | null;
  currentUserId?: number | null;
  statusFilter: TicketStatusFilter;
  assignedToMe: boolean;
  unreadPhones: ReadonlySet<string>;
  isLoading: boolean;
  error?: string | null;
  onStatusFilterChange: (status: TicketStatusFilter) => void;
  onAssignedToMeChange: (assigned: boolean) => void;
  onSelectPhone: (phone: string) => void;
  onRefresh?: () => void;
}

const STATUS_FILTER_OPTIONS: Array<{ value: TicketStatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "in_progress", label: "In Progress" },
  { value: "resolved", label: "Resolved" },
];

const STATUS_BADGE_STYLES: Record<TicketStatus, { label: string; className: string }> = {
  open: {
    label: "Open",
    className:
      "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
  },
  in_progress: {
    label: "In Progress",
    className:
      "border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
  },
  resolved: {
    label: "Resolved",
    className:
      "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  },
};

function formatWaitDuration(createdAt: string, nowMs: number): string {
  const createdMs = Date.parse(createdAt);
  if (Number.isNaN(createdMs)) {
    return "—";
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - createdMs) / 1000));
  if (diffSeconds < 60) {
    return "<1m";
  }
  const totalMinutes = Math.floor(diffSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remainingMinutes > 0 ? `${totalHours}h ${remainingMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remainingHours = totalHours % 24;
  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
}

function formatAssignee(
  assignedTo: number | null | undefined,
  currentUserId: number | null | undefined,
): string {
  if (assignedTo === null || assignedTo === undefined) {
    return "Unassigned";
  }
  if (currentUserId !== null && currentUserId !== undefined && assignedTo === currentUserId) {
    return "You";
  }
  return `Agent #${assignedTo}`;
}

export function TicketQueue({
  tickets,
  selectedPhone,
  currentUserId,
  statusFilter,
  assignedToMe,
  unreadPhones,
  isLoading,
  error,
  onStatusFilterChange,
  onAssignedToMeChange,
  onSelectPhone,
  onRefresh,
}: TicketQueueProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [phoneInput, setPhoneInput] = useState("");
  const [lookupError, setLookupError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  const sortedTickets = useMemo(() => {
    return [...tickets].sort((a, b) => {
      const aTime = Date.parse(a.created_at);
      const bTime = Date.parse(b.created_at);
      if (Number.isNaN(aTime) && Number.isNaN(bTime)) {
        return a.id - b.id;
      }
      if (Number.isNaN(aTime)) {
        return 1;
      }
      if (Number.isNaN(bTime)) {
        return -1;
      }
      return aTime - bTime || a.id - b.id;
    });
  }, [tickets]);

  const handlePhoneLookup = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const compact = phoneInput.replace(/[\s()-]/g, "").trim();
    if (!compact) {
      setLookupError("Enter a customer phone number.");
      return;
    }
    const normalized = compact.startsWith("+") ? compact : `+${compact}`;
    if (!/^\+[1-9]\d{6,14}$/.test(normalized)) {
      setLookupError("Use E.164 format (e.g. +15551234567).");
      return;
    }
    setLookupError(null);
    onSelectPhone(normalized);
  };

  return (
    <section
      aria-label="Handoff ticket queue"
      className="flex h-full min-h-0 flex-col border-r border-[var(--border)] bg-[var(--surface)]"
    >
      {/* Header */}
      <div className="shrink-0 border-b border-[var(--border)] px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-[var(--foreground)]">
              Handoff Queue
            </h2>
            <p className="text-[11px] text-[var(--muted)]">
              Oldest wait first • {sortedTickets.length}{" "}
              {sortedTickets.length === 1 ? "ticket" : "tickets"}
            </p>
          </div>

          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-1 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              Refresh
            </button>
          )}
        </div>

        {/* Status filters */}
        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Ticket status filter">
          {STATUS_FILTER_OPTIONS.map((option) => {
            const active = statusFilter === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => onStatusFilterChange(option.value)}
                aria-pressed={active}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
                    : "bg-[var(--surface-muted)] text-[var(--muted)] hover:text-[var(--foreground)]"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {/* Assigned to me toggle */}
        <div className="mt-2.5 flex items-center justify-between">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--foreground)]">
            <input
              type="checkbox"
              checked={assignedToMe}
              onChange={(event) => onAssignedToMeChange(event.target.checked)}
              className="h-3.5 w-3.5 rounded border-[var(--border)] accent-[var(--accent)]"
            />
            <span>Assigned to me</span>
          </label>
        </div>

        {/* Manual phone lookup */}
        <form onSubmit={handlePhoneLookup} className="mt-3">
          <label htmlFor="manual-phone-lookup" className="sr-only">
            Open thread by E.164 phone number
          </label>
          <div className="flex gap-1.5">
            <input
              id="manual-phone-lookup"
              type="tel"
              value={phoneInput}
              onChange={(event) => {
                setPhoneInput(event.target.value);
                if (lookupError) {
                  setLookupError(null);
                }
              }}
              placeholder="+15551234567"
              className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 font-mono text-xs text-[var(--foreground)] placeholder:text-[var(--muted)]"
            />
            <button
              type="submit"
              className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--border)]/60"
            >
              Open
            </button>
          </div>
          {lookupError && (
            <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
              {lookupError}
            </p>
          )}
        </form>
      </div>

      {/* Queue list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
        {error && (
          <div
            role="alert"
            className="mb-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            {error}
          </div>
        )}

        {isLoading && sortedTickets.length === 0 ? (
          <div className="space-y-2.5" aria-label="Loading tickets">
            {[0, 1, 2, 3].map((item) => (
              <div
                key={item}
                className="animate-pulse rounded-xl border border-[var(--border)] bg-[var(--background)] p-3"
              >
                <div className="flex items-center justify-between">
                  <div className="h-3.5 w-28 rounded bg-[var(--surface-muted)]" />
                  <div className="h-4 w-14 rounded-full bg-[var(--surface-muted)]" />
                </div>
                <div className="mt-2.5 h-3 w-4/5 rounded bg-[var(--surface-muted)]" />
                <div className="mt-2 flex items-center justify-between">
                  <div className="h-3 w-16 rounded bg-[var(--surface-muted)]" />
                  <div className="h-3 w-10 rounded bg-[var(--surface-muted)]" />
                </div>
              </div>
            ))}
          </div>
        ) : sortedTickets.length === 0 ? (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
            <p className="text-xs font-semibold text-[var(--foreground)]">
              No tickets in this view
            </p>
            <p className="mt-1 text-[11px] text-[var(--muted)]">
              Adjust the status filter or open any customer thread by phone above.
            </p>
          </div>
        ) : (
          <ul className="space-y-2">
            {sortedTickets.map((ticket) => {
              const isSelected = selectedPhone === ticket.phone;
              const isUnread = unreadPhones.has(ticket.phone);
              const badge = STATUS_BADGE_STYLES[ticket.status] ?? {
                label: ticket.status,
                className:
                  "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--muted)]",
              };
              const waitLabel = formatWaitDuration(ticket.created_at, nowMs);
              const assigneeLabel = formatAssignee(ticket.assigned_to, currentUserId);

              return (
                <li key={ticket.id}>
                  <button
                    type="button"
                    onClick={() => onSelectPhone(ticket.phone)}
                    aria-current={isSelected ? "true" : undefined}
                    className={`w-full rounded-xl border p-3 text-left transition-all ${
                      isSelected
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] shadow-sm"
                        : "border-[var(--border)] bg-[var(--background)] hover:border-[var(--muted)]/50 hover:bg-[var(--surface-muted)]/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {isUnread && (
                          <span
                            className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent)]"
                            aria-label="Unread message"
                            title="New activity"
                          />
                        )}
                        <span className="truncate font-mono text-xs font-semibold text-[var(--foreground)]">
                          {ticket.phone}
                        </span>
                      </div>

                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    <p className="mt-1.5 line-clamp-2 text-xs text-[var(--muted)]">
                      {ticket.reason || "Customer requested human assistance."}
                    </p>

                    <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-[var(--muted)]">
                      <span className="truncate font-medium">{assigneeLabel}</span>
                      <span
                        className="shrink-0 font-mono text-[11px] font-medium text-[var(--foreground)]"
                        title={ticket.created_at}
                      >
                        Wait {waitLabel}
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
