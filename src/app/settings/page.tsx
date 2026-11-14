"use client";

import { useRouter, useSearchParams } from "@/lib/navigation";
import { Suspense } from "react";
import SettingsPageView, { type SettingsTab } from "@/components/SettingsPageView";
import { clearWorkspaceReady } from "@/lib/launchSession";

const VALID_TABS = new Set<SettingsTab>(["general", "git", "workspace"]);

function SettingsPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = searchParams.get("return") || undefined;
  const tabParam = searchParams.get("tab") as SettingsTab | null;
  const defaultTab = tabParam && VALID_TABS.has(tabParam) ? tabParam : "general";

  return (
    <SettingsPageView
      mode="page"
      defaultTab={defaultTab}
      returnTo={returnTo}
      onActiveProfileDeleted={() => {
        clearWorkspaceReady();
        router.replace("/setup");
      }}
    />
  );
}

export default function SettingsPage() {
  return (
    <Suspense>
      <SettingsPageContent />
    </Suspense>
  );
}
