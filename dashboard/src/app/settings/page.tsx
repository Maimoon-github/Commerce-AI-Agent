import { Suspense } from "react";
import { DashboardShell } from "@/components/layout/DashboardShell";
import { BotSettingsEditor } from "@/components/settings/BotSettingsEditor";

export default function SettingsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--background)] p-6 text-sm text-[var(--muted)]">
          Loading bot settings…
        </div>
      }
    >
      <DashboardShell>
        <BotSettingsEditor />
      </DashboardShell>
    </Suspense>
  );
}
