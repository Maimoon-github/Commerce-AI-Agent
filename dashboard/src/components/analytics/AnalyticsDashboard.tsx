"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, getAnalyticsSummary } from "@/lib/api";
import type { AnalyticsSummaryResponse } from "@/types/admin";

const WORKER_TOOLS = new Set([
  "recommend_products",
  "get_price_and_stock",
  "get_order_assistance",
  "trigger_human_handoff",
]);

const TOOL_BADGE_STYLES: Record<string, string> = {
  recommend_products:
    "border-violet-500/30 bg-violet-500/12 text-violet-700 dark:text-violet-300",
  get_price_and_stock:
    "border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
  get_order_assistance:
    "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
  trigger_human_handoff:
    "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300",
};

const SENDER_META: Record<
  string,
  { label: string; barClass: string; badgeClass: string }
> = {
  customer: {
    label: "Customer",
    barClass: "bg-sky-500",
    badgeClass: "text-sky-700 dark:text-sky-300",
  },
  bot: {
    label: "AI Bot",
    barClass: "bg-indigo-500",
    badgeClass: "text-indigo-700 dark:text-indigo-300",
  },
  human: {
    label: "Human Operator",
    barClass: "bg-emerald-500",
    badgeClass: "text-emerald-700 dark:text-emerald-300",
  },
};

function formatResolutionSla(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  const rounded = Math.max(0, Math.round(seconds));
  if (rounded < 60) {
    return `${rounded}s`;
  }
  if (rounded < 3600) {
    const mins = Math.floor(rounded / 60);
    const secs = rounded % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatError(err: unknown): string {
  if (err instanceof ApiError) {
    const retryHint =
      err.retryAfterSeconds !== undefined
        ? ` (retry in ${err.retryAfterSeconds}s)`
        : "";
    return `${err.detail}${retryHint}`;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "Unable to load analytics summary.";
}

export function AnalyticsDashboard() {
  const [summary, setSummary] = useState<AnalyticsSummaryResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fetchSummary = useCallback(async (manual = false) => {
    if (manual) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    setErrorMessage(null);

    try {
      const data = await getAnalyticsSummary();
      setSummary(data);
    } catch (err) {
      setErrorMessage(formatError(err));
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await getAnalyticsSummary();
        if (!cancelled) {
          setSummary(data);
          setErrorMessage(null);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(formatError(err));
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const senderRows = useMemo(() => {
    const counts = summary?.message_volume_by_sender ?? {};
    const orderedKeys = ["customer", "bot", "human"];
    for (const key of Object.keys(counts)) {
      if (!orderedKeys.includes(key)) {
        orderedKeys.push(key);
      }
    }
    const maxCount = Math.max(
      1,
      ...orderedKeys.map((key) => Number(counts[key] ?? 0)),
    );
    const total = Math.max(
      1,
      orderedKeys.reduce((acc, key) => acc + Number(counts[key] ?? 0), 0),
    );
    return orderedKeys.map((key) => {
      const count = Number(counts[key] ?? 0);
      return {
        key,
        count,
        barPct: Math.round((count / maxCount) * 100),
        sharePct: ((count / total) * 100).toFixed(1),
        meta: SENDER_META[key] ?? {
          label: key,
          barClass: "bg-slate-500",
          badgeClass: "text-[var(--foreground)]",
        },
      };
    });
  }, [summary]);

  const handoffReasonRows = useMemo(() => {
    const entries = Object.entries(summary?.handoffs_by_reason ?? {}).sort(
      ([, a], [, b]) => b - a,
    );
    const maxCount = Math.max(1, ...entries.map(([, count]) => count));
    return entries.map(([reason, count]) => ({
      reason,
      count,
      barPct: Math.round((count / maxCount) * 100),
    }));
  }, [summary]);

  const rankedToolCalls = useMemo(() => {
    const items = summary?.top_tool_calls ?? [];
    return [...items]
      .map((item) => ({
        name: String(item.tool ?? item.name ?? "unknown"),
        count: Number(item.count ?? 0),
      }))
      .sort((a, b) => b.count - a.count);
  }, [summary]);

  const totalToolExecutions = useMemo(
    () => rankedToolCalls.reduce((acc, item) => acc + item.count, 0),
    [rankedToolCalls],
  );

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      <header className="flex flex-col gap-3 border-b border-[var(--border)] pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)]">
            Audit &amp; Analytics
          </h1>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Operational visibility across WhatsApp volume,{" "}
            <code className="font-mono text-xs">trigger_human_handoff</code>{" "}
            SLAs, ARQ worker queues, and tool execution telemetry.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchSummary(true)}
          disabled={isLoading || isRefreshing}
          className="inline-flex items-center gap-2 self-start rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs font-semibold text-[var(--foreground)] shadow-sm transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-60 sm:self-auto"
        >
          <svg
            className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="23 4 23 10 17 10" />
            <polyline points="1 20 1 14 7 14" />
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
          </svg>
          <span>{isRefreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      </header>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      )}

      {isLoading ? (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <div className="h-28 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
            <div className="h-28 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
            <div className="h-28 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
            <div className="h-28 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
          </div>
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="h-56 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
            <div className="h-56 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
          </div>
          <div className="h-64 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
        </div>
      ) : summary ? (
        <>
          {/* 4 KPI Cards */}
          <section
            aria-label="Key performance indicators"
            className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"
          >
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
              <div className="text-xs font-medium text-[var(--muted)]">
                Total Messages
              </div>
              <div className="mt-2 text-3xl font-semibold tabular-nums text-[var(--foreground)]">
                {summary.total_messages.toLocaleString()}
              </div>
              <div className="mt-1 text-xs text-[var(--muted)]">
                Across customer, AI bot, and human replies
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
              <div className="text-xs font-medium text-[var(--muted)]">
                Handoff Total &amp; Rate
              </div>
              <div className="mt-2 flex items-baseline gap-2.5">
                <span className="text-3xl font-semibold tabular-nums text-[var(--foreground)]">
                  {summary.handoff_total.toLocaleString()}
                </span>
                <span className="rounded-full border border-rose-500/30 bg-rose-500/12 px-2 py-0.5 font-mono text-xs font-semibold text-rose-700 dark:text-rose-300">
                  {(summary.handoff_rate * 100).toFixed(1)}%
                </span>
              </div>
              <div className="mt-1 text-xs text-[var(--muted)]">
                Conversations escalated to human queue
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
              <div className="text-xs font-medium text-[var(--muted)]">
                Avg Resolution SLA
              </div>
              <div className="mt-2 text-3xl font-semibold tabular-nums text-[var(--foreground)]">
                {formatResolutionSla(summary.avg_resolution_seconds)}
              </div>
              <div className="mt-1 text-xs text-[var(--muted)]">
                Mean time from handoff open to resolved
              </div>
            </div>

            <div
              className={`rounded-2xl border p-5 shadow-sm ${
                summary.failed_jobs > 0
                  ? "border-rose-500/40 bg-rose-500/5"
                  : summary.arq_queue_depth > 0
                    ? "border-amber-500/40 bg-amber-500/5"
                    : "border-[var(--border)] bg-[var(--surface)]"
              }`}
            >
              <div className="text-xs font-medium text-[var(--muted)]">
                ARQ Queue Depth &amp; Failed Jobs
              </div>
              <div className="mt-2 flex items-baseline gap-3">
                <span
                  className={`text-3xl font-semibold tabular-nums ${
                    summary.arq_queue_depth > 0
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-[var(--foreground)]"
                  }`}
                >
                  {summary.arq_queue_depth.toLocaleString()}
                </span>
                <span className="text-xs text-[var(--muted)]">queued</span>
                <span
                  className={`ml-auto rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold ${
                    summary.failed_jobs > 0
                      ? "border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300"
                      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  }`}
                >
                  {summary.failed_jobs.toLocaleString()} failed
                </span>
              </div>
              <div className="mt-1 text-xs text-[var(--muted)]">
                Redis ARQ background worker health
              </div>
            </div>
          </section>

          {/* Breakdown bars */}
          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
              <h2 className="text-base font-semibold tracking-tight text-[var(--foreground)]">
                Message Volume by Sender
              </h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Distribution across <code className="font-mono">customer</code>,{" "}
                <code className="font-mono">bot</code>, and{" "}
                <code className="font-mono">human</code> messages.
              </p>

              <div className="mt-4 space-y-4">
                {senderRows.map((row) => (
                  <div key={row.key}>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <span className={`font-semibold ${row.meta.badgeClass}`}>
                        {row.meta.label}{" "}
                        <span className="font-mono text-[11px] font-normal text-[var(--muted)]">
                          ({row.key})
                        </span>
                      </span>
                      <span className="font-mono tabular-nums text-[var(--foreground)]">
                        {row.count.toLocaleString()}{" "}
                        <span className="text-[var(--muted)]">
                          ({row.sharePct}%)
                        </span>
                      </span>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                      <div
                        className={`h-full rounded-full transition-all ${row.meta.barClass}`}
                        style={{ width: `${row.barPct}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold tracking-tight text-[var(--foreground)]">
                  Handoffs by Reason
                </h2>
                <span className="inline-flex items-center rounded-md border border-rose-500/30 bg-rose-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-rose-700 dark:text-rose-300">
                  trigger_human_handoff
                </span>
              </div>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Escalation reasons logged when{" "}
                <code className="font-mono">trigger_human_handoff</code> fires.
              </p>

              {handoffReasonRows.length === 0 ? (
                <div className="mt-6 rounded-xl border border-dashed border-[var(--border)] bg-[var(--background)]/60 px-4 py-8 text-center text-xs text-[var(--muted)]">
                  No handoff tickets recorded yet.
                </div>
              ) : (
                <div className="mt-4 space-y-3.5">
                  {handoffReasonRows.map((row) => (
                    <div key={row.reason}>
                      <div className="mb-1.5 flex items-center justify-between gap-3 text-xs">
                        <span className="truncate font-medium text-[var(--foreground)]">
                          {row.reason}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-[var(--muted)]">
                          {row.count.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                        <div
                          className="h-full rounded-full bg-rose-500 transition-all"
                          style={{ width: `${row.barPct}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Ranked top_tool_calls table */}
          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
            <div className="flex flex-col gap-2 border-b border-[var(--border)] pb-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-[var(--foreground)]">
                  Top Worker Tool Calls
                </h2>
                <p className="mt-0.5 text-xs text-[var(--muted)]">
                  Ranked execution counts highlighting the 4 mandatory
                  worker-executed tools.
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {Array.from(WORKER_TOOLS).map((toolName) => (
                  <span
                    key={toolName}
                    className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium ${TOOL_BADGE_STYLES[toolName]}`}
                  >
                    {toolName}
                  </span>
                ))}
              </div>
            </div>

            {rankedToolCalls.length === 0 ? (
              <div className="mt-4 rounded-xl border border-dashed border-[var(--border)] bg-[var(--background)]/60 px-4 py-8 text-center text-xs text-[var(--muted)]">
                No tool calls recorded in telemetry yet.
              </div>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[480px] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--border)] text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
                      <th className="py-2.5 pr-4">Rank</th>
                      <th className="py-2.5 pr-4">Tool Name</th>
                      <th className="py-2.5 pr-4">Classification</th>
                      <th className="py-2.5 pr-4 text-right">Calls</th>
                      <th className="py-2.5 text-right">Share</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {rankedToolCalls.map((item, idx) => {
                      const isWorkerTool = WORKER_TOOLS.has(item.name);
                      const badgeClass =
                        TOOL_BADGE_STYLES[item.name] ??
                        "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--foreground)]";
                      const share =
                        totalToolExecutions > 0
                          ? ((item.count / totalToolExecutions) * 100).toFixed(
                              1,
                            )
                          : "0.0";

                      return (
                        <tr key={`${item.name}-${idx}`}>
                          <td className="py-3 pr-4 font-mono text-xs text-[var(--muted)]">
                            #{idx + 1}
                          </td>
                          <td className="py-3 pr-4">
                            <span
                              className={`inline-flex items-center rounded-md border px-2.5 py-0.5 font-mono text-xs font-medium ${badgeClass}`}
                            >
                              {item.name}
                            </span>
                          </td>
                          <td className="py-3 pr-4 text-xs text-[var(--muted)]">
                            {isWorkerTool
                              ? "Mandatory Worker Tool"
                              : "Auxiliary / Other"}
                          </td>
                          <td className="py-3 pr-4 text-right font-mono text-sm font-semibold tabular-nums text-[var(--foreground)]">
                            {item.count.toLocaleString()}
                          </td>
                          <td className="py-3 text-right font-mono text-xs tabular-nums text-[var(--muted)]">
                            {share}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
