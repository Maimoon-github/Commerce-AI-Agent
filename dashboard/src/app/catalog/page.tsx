import { Suspense } from "react";
import { CatalogWorkspace } from "@/components/catalog/CatalogWorkspace";
import { DashboardShell } from "@/components/layout/DashboardShell";

export default function CatalogPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--background)] p-6 text-sm text-[var(--muted)]">
          Loading catalog &amp; FAQs…
        </div>
      }
    >
      <DashboardShell>
        <CatalogWorkspace />
      </DashboardShell>
    </Suspense>
  );
}
