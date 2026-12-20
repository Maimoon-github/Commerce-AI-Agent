"use client";

import React, { useState } from "react";
import { ApiError, syncCatalog } from "@/lib/api";
import type { CatalogSyncResponse } from "@/types/admin";

function formatSyncTimestamp(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) {
    return isoDate;
  }
  return new Date(parsed).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  });
}

function getErrorMessage(err: unknown): string {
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
  return "Failed to synchronize catalog from Shopify.";
}

export function CatalogSyncPanel() {
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<CatalogSyncResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSync = async () => {
    if (isSyncing) {
      return;
    }
    setIsSyncing(true);
    setErrorMessage(null);
    try {
      const result = await syncCatalog();
      setLastSync(result);
    } catch (err) {
      setErrorMessage(getErrorMessage(err));
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <section
      aria-labelledby="catalog-sync-heading"
      className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="catalog-sync-heading"
              className="text-base font-semibold tracking-tight text-[var(--foreground)]"
            >
              Shopify Catalog Sync
            </h2>
            <span className="rounded-full border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[var(--muted)]">
              catalog_products
            </span>
          </div>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Synchronize product titles, handles, descriptions, and active status
            from Shopify into PostgreSQL for fast recommendations.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleSync()}
          disabled={isSyncing}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-foreground)] shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSyncing ? (
            <svg
              className="h-4 w-4 animate-spin"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
              />
            </svg>
          ) : (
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
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          )}
          <span>{isSyncing ? "Syncing Shopify…" : "Sync Catalog Now"}</span>
        </button>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      )}

      {lastSync ? (
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-3.5">
            <div className="text-xs font-medium text-[var(--muted)]">
              Synced Products
            </div>
            <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {lastSync.synced_count.toLocaleString()}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-3.5">
            <div className="text-xs font-medium text-[var(--muted)]">
              Deactivated
            </div>
            <div className="mt-1 text-2xl font-semibold tabular-nums text-[var(--foreground)]">
              {lastSync.deactivated_count.toLocaleString()}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-3.5">
            <div className="text-xs font-medium text-[var(--muted)]">
              Last Synced At
            </div>
            <div className="mt-1.5 text-sm font-medium text-[var(--foreground)]">
              {formatSyncTimestamp(lastSync.synced_at)}
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-dashed border-[var(--border)] bg-[var(--background)]/60 px-4 py-3 text-xs text-[var(--muted)]">
          No manual sync triggered in this session yet. Click{" "}
          <span className="font-medium text-[var(--foreground)]">
            Sync Catalog Now
          </span>{" "}
          to pull the latest active product metadata from Shopify into{" "}
          <code className="font-mono">catalog_products</code>.
        </div>
      )}

      <div className="mt-4 grid gap-3 border-t border-[var(--border)] pt-4 md:grid-cols-2">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/50 p-3.5">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center rounded-md border border-violet-500/30 bg-violet-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-violet-700 dark:text-violet-300">
              recommend_products
            </span>
            <span className="text-[11px] font-medium text-[var(--muted)]">
              PostgreSQL Metadata
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--muted)]">
            Queries active synced <code className="font-mono">catalog_products</code>{" "}
            metadata together with <code className="font-mono">faqs</code> from
            PostgreSQL to answer discovery and product fit questions.
          </p>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/50 p-3.5">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center rounded-md border border-sky-500/30 bg-sky-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-sky-700 dark:text-sky-300">
              get_price_and_stock
            </span>
            <span className="text-[11px] font-medium text-[var(--muted)]">
              Live Shopify API
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--muted)]">
            Always fetches live prices, discounts, and inventory directly from
            Shopify at runtime—pricing and stock are never stored or quoted from
            PostgreSQL.
          </p>
        </div>
      </div>
    </section>
  );
}
