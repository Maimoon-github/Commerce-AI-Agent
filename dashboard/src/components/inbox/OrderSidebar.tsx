"use client";

import React from "react";
import { isSafeExternalUrl } from "@/lib/api";
import type { ShopifyOrderSummary } from "@/types/admin";

export interface OrderSidebarProps {
  phone: string | null;
  orders: ShopifyOrderSummary[];
  isLoading: boolean;
}

function formatOrderDate(isoDate?: string): string {
  if (!isoDate) {
    return "—";
  }
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) {
    return isoDate;
  }
  return new Date(parsed).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatStatusPillClass(status?: string): string {
  const normalized = (status ?? "").toLowerCase();
  if (normalized === "paid" || normalized === "fulfilled") {
    return "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
  }
  if (normalized === "pending" || normalized === "partial" || normalized === "in_progress") {
    return "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300";
  }
  if (normalized === "refunded" || normalized === "voided" || normalized === "restocked") {
    return "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300";
  }
  return "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--muted)]";
}

export function OrderSidebar({ phone, orders, isLoading }: OrderSidebarProps) {
  return (
    <aside
      aria-label="Live Shopify Orders"
      className="flex h-full min-h-0 flex-col border-l border-[var(--border)] bg-[var(--surface)]"
    >
      <div className="shrink-0 border-b border-[var(--border)] px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold tracking-tight text-[var(--foreground)]">
            Live Shopify Orders
          </h2>
          <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
            get_order_assistance
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
          Caller-verified E.164 ownership • live from Shopify, never cached in Postgres.
        </p>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {!phone ? (
          <div className="flex h-full min-h-[180px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border)] p-5 text-center">
            <p className="text-xs font-medium text-[var(--foreground)]">
              No thread selected
            </p>
            <p className="mt-1 text-[11px] text-[var(--muted)]">
              Select a customer conversation to inspect live Shopify order status and tracking.
            </p>
          </div>
        ) : isLoading && orders.length === 0 ? (
          <div className="space-y-2.5" aria-label="Loading orders">
            {[0, 1].map((item) => (
              <div
                key={item}
                className="animate-pulse rounded-xl border border-[var(--border)] bg-[var(--background)] p-3.5"
              >
                <div className="flex items-center justify-between">
                  <div className="h-4 w-24 rounded bg-[var(--surface-muted)]" />
                  <div className="h-4 w-16 rounded bg-[var(--surface-muted)]" />
                </div>
                <div className="mt-3 flex gap-2">
                  <div className="h-4 w-16 rounded-full bg-[var(--surface-muted)]" />
                  <div className="h-4 w-20 rounded-full bg-[var(--surface-muted)]" />
                </div>
                <div className="mt-3 h-3 w-3/4 rounded bg-[var(--surface-muted)]" />
              </div>
            ))}
          </div>
        ) : orders.length === 0 ? (
          <div className="flex h-full min-h-[180px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border)] p-5 text-center">
            <p className="text-xs font-medium text-[var(--foreground)]">
              No matching orders
            </p>
            <p className="mt-1 text-[11px] text-[var(--muted)]">
              No Shopify orders were matched to{" "}
              <span className="font-mono text-[var(--foreground)]">{phone}</span>.
            </p>
          </div>
        ) : (
          <ul className="space-y-3">
            {orders.map((order, index) => {
              const title =
                order.order_number || order.order_id || `Order #${index + 1}`;
              const safeOrderUrl =
                order.order_status_url && isSafeExternalUrl(order.order_status_url)
                  ? order.order_status_url.trim()
                  : undefined;
              const safeTrackingUrls = (order.tracking_urls ?? [])
                .filter((url) => isSafeExternalUrl(url))
                .map((url) => url.trim());

              return (
                <li
                  key={order.order_id ?? order.order_number ?? index}
                  className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-mono text-xs font-semibold text-[var(--foreground)]">
                        {title}
                      </div>
                      {order.order_id && order.order_number && (
                        <div className="font-mono text-[10px] text-[var(--muted)]">
                          ID: {order.order_id}
                        </div>
                      )}
                    </div>

                    {order.total_price && (
                      <div className="font-mono text-xs font-semibold text-[var(--foreground)]">
                        {order.total_price} {order.currency ?? ""}
                      </div>
                    )}
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {order.financial_status && (
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold capitalize ${formatStatusPillClass(order.financial_status)}`}
                      >
                        {order.financial_status}
                      </span>
                    )}
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold capitalize ${formatStatusPillClass(order.fulfillment_status || "unfulfilled")}`}
                    >
                      {order.fulfillment_status || "unfulfilled"}
                    </span>
                  </div>

                  <dl className="mt-3 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[var(--muted)]">Placed</dt>
                      <dd className="font-medium text-[var(--foreground)]">
                        {formatOrderDate(order.created_at)}
                      </dd>
                    </div>
                    {order.customer_email && (
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[var(--muted)]">Email</dt>
                        <dd
                          className="truncate font-medium text-[var(--foreground)]"
                          title={order.customer_email}
                        >
                          {order.customer_email}
                        </dd>
                      </div>
                    )}
                  </dl>

                  {(safeOrderUrl || safeTrackingUrls.length > 0) && (
                    <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--border)] pt-2.5">
                      {safeOrderUrl && (
                        <a
                          href={safeOrderUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-muted)]"
                        >
                          <span>Order Status</span>
                          <span aria-hidden="true">↗</span>
                        </a>
                      )}
                      {safeTrackingUrls.map((trackingUrl, trackIdx) => (
                        <a
                          key={`${trackingUrl}-${trackIdx}`}
                          href={trackingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-muted)]"
                        >
                          <span>
                            Tracking{safeTrackingUrls.length > 1 ? ` #${trackIdx + 1}` : ""}
                          </span>
                          <span aria-hidden="true">↗</span>
                        </a>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
