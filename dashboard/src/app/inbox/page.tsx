import { Suspense } from "react";
import { InboxWorkspace } from "@/components/inbox/InboxWorkspace";
import { DashboardShell } from "@/components/layout/DashboardShell";

export default function InboxPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--background)] p-6 text-sm text-[var(--muted)]">
          Loading operator inbox…
        </div>
      }
    >
      <DashboardShell>
        <InboxWorkspace />
      </DashboardShell>
    </Suspense>
  );
}
