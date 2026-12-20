import { Suspense } from "react";
import { AnalyticsDashboard } from "@/components/analytics/AnalyticsDashboard";
import { DashboardShell } from "@/components/layout/DashboardShell";

export default function AnalyticsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--background)] p-6 text-sm text-[var(--muted)]">
          Loading analytics…
        </div>
      }
    >
      <DashboardShell>
        <AnalyticsDashboard />
      </DashboardShell>
    </Suspense>
  );
}
