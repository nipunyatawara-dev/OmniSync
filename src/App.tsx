import { useEffect } from "react";
import { usePathname } from "@/lib/navigation";
import ElectronDragHelper from "@/components/ElectronDragHelper";
import GlobalSettingsBootstrap from "@/components/GlobalSettingsBootstrap";
import DashboardPage from "@/app/page";
import SetupPage from "@/app/setup/page";
import SettingsPage from "@/app/settings/page";
import { isTauriRuntime } from "@/lib/bridge";

export default function App() {
  const pathname = usePathname();

  useEffect(() => {
    if (!isTauriRuntime()) return;
    // Notify the Tauri shell when initial React mount completes.
    document.documentElement.dataset.omnisyncReady = "true";
  }, []);

  return (
    <>
      <GlobalSettingsBootstrap />
      <ElectronDragHelper />
      {pathname.startsWith("/setup") ? (
        <SetupPage />
      ) : pathname.startsWith("/settings") ? (
        <SettingsPage />
      ) : (
        <DashboardPage />
      )}
    </>
  );
}
