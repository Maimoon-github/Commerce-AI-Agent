"use client";

import React from "react";
import { CatalogSyncPanel } from "@/components/catalog/CatalogSyncPanel";
import { FaqManager } from "@/components/catalog/FaqManager";

export function CatalogWorkspace() {
  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      <header className="border-b border-[var(--border)] pb-4">
        <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)]">
          Catalog &amp; FAQs
        </h1>
        <p className="mt-1 text-sm text-[var(--muted)]">
          Keep Shopify product metadata synced in PostgreSQL and curate FAQ
          answers used by the WhatsApp shopping assistant.
        </p>
      </header>

      <CatalogSyncPanel />
      <FaqManager />
    </div>
  );
}
