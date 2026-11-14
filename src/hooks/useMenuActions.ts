"use client";

import { useEffect } from "react";
import type { DashboardTab } from "@/types/dashboard";
import type { UserProfile } from "@/lib/profiles";

interface MenuActionHandlers {
  setActiveTab: (tab: DashboardTab) => void;
  onSwitchWorkspace: () => void;
  onNewWorkspace?: () => void;
  activeFile?: string | null;
  onCloseFile?: (file: string) => void;
  activeProfile?: UserProfile | null;
  onToggleRunner?: () => void;
  onGitSync?: (action: "fetch" | "pull" | "push") => void;
  onRefreshFiles?: () => void;
  toggleTerminal?: () => void;
  onOpenTour?: () => void;
  onLaunchTarget?: (target: string) => void;
  onOpenIde?: () => void;
}

export function useMenuActions({
  setActiveTab,
  onSwitchWorkspace,
  onNewWorkspace,
  activeFile,
  onCloseFile,
  activeProfile,
  onToggleRunner,
  onGitSync,
  onRefreshFiles,
  toggleTerminal,
  onOpenTour,
  onLaunchTarget,
  onOpenIde,
}: MenuActionHandlers) {
  useEffect(() => {
    // 1. Electron IPC Menu Action Listener
    if (typeof window !== "undefined" && window.electron?.onMenuAction) {
      const unsubscribe = window.electron.onMenuAction((action: string, payload?: unknown) => {
        switch (action) {
          case "select-workspace":
            if (payload && typeof payload === "string") {
              fetch("/api/profiles", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "select", id: payload }),
              }).then((res) => {
                if (res.ok) window.location.reload();
              });
            }
            break;
          case "open-settings":
          case "navigate-settings":
          case "tab-settings":
          case "nav:settings":
            setActiveTab("settings");
            break;
          case "command-palette":
            window.dispatchEvent(new CustomEvent("omnisync:open-command-palette"));
            break;
          case "git:branch":
            window.dispatchEvent(new CustomEvent("omnisync:open-branch-switcher"));
            break;
          case "new-workspace":
            if (onNewWorkspace) onNewWorkspace();
            else onSwitchWorkspace();
            break;
          case "switch-workspace":
            onSwitchWorkspace();
            break;
          case "close-active-tab":
            if (activeFile && onCloseFile) {
              onCloseFile(activeFile);
            }
            break;
          case "reveal-workspace-finder":
            if (activeProfile?.workspacePath && window.electron?.revealInFinder) {
              window.electron.revealInFinder(activeProfile.workspacePath);
            }
            break;
          case "tab-workspace":
          case "nav:dashboard":
          case "nav:files":
            setActiveTab("workspace");
            break;
          case "tab-git":
            setActiveTab("git");
            break;
          case "tab-diagnostics":
          case "nav:diagnostics":
            setActiveTab("diagnostics");
            break;
          case "tab-timeline":
          case "nav:history":
            setActiveTab("timeline");
            break;
          case "toggle-runner":
            onToggleRunner?.();
            break;
          case "launch-browser":
            onLaunchTarget?.("browser");
            break;
          case "open-ide":
            if (onOpenIde) onOpenIde();
            else onLaunchTarget?.("ide");
            break;
          case "git-sync":
          case "git-fetch":
          case "git:fetch":
            onGitSync?.("fetch");
            break;
          case "git-pull":
          case "git:pull":
            onGitSync?.("pull");
            break;
          case "git-push":
          case "git:push":
            onGitSync?.("push");
            break;
          case "toggle-terminal":
            toggleTerminal?.();
            break;
          case "refresh-files":
            onRefreshFiles?.();
            break;
          case "open-guide-tour":
            onOpenTour?.();
            break;
          default:
            break;
        }
      });
      return () => {
        unsubscribe?.();
      };
    }
  }, [
    setActiveTab,
    onSwitchWorkspace,
    onNewWorkspace,
    activeFile,
    onCloseFile,
    activeProfile,
    onToggleRunner,
    onGitSync,
    onRefreshFiles,
    toggleTerminal,
    onOpenTour,
    onLaunchTarget,
    onOpenIde,
  ]);

  // 2. Global Keyboard Shortcuts Fallback for In-Browser or Direct Keydown
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isCmdOrCtrl = event.metaKey || event.ctrlKey;

      // Cmd/Ctrl+K -> Command Palette
      if (isCmdOrCtrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("omnisync:open-command-palette"));
        return;
      }

      // Cmd/Ctrl+O -> Switch Repository popover
      if (isCmdOrCtrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("omnisync:open-repo-switcher"));
        return;
      }

      // Cmd/Ctrl+B -> Switch Branch popover
      if (isCmdOrCtrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("omnisync:open-branch-switcher"));
        return;
      }

      // Cmd+, -> Settings
      if (isCmdOrCtrl && event.key === ",") {
        event.preventDefault();
        setActiveTab("settings");
        return;
      }

      // Cmd+1..5 -> Switch tabs
      if (isCmdOrCtrl && !event.shiftKey && !event.altKey) {
        if (event.key === "1") {
          event.preventDefault();
          setActiveTab("workspace");
          return;
        }
        if (event.key === "2") {
          event.preventDefault();
          setActiveTab("git");
          return;
        }
        if (event.key === "3") {
          event.preventDefault();
          setActiveTab("diagnostics");
          return;
        }
        if (event.key === "4") {
          event.preventDefault();
          setActiveTab("timeline");
          return;
        }
        if (event.key === "5") {
          event.preventDefault();
          setActiveTab("settings");
          return;
        }
      }

      // Cmd+W -> Close active tab in editor (instead of closing window)
      if (isCmdOrCtrl && event.key.toLowerCase() === "w" && activeFile && onCloseFile) {
        event.preventDefault();
        onCloseFile(activeFile);
        return;
      }

      // Ctrl+` -> Toggle terminal
      if (event.ctrlKey && event.key === "`") {
        event.preventDefault();
        toggleTerminal?.();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [setActiveTab, activeFile, onCloseFile, toggleTerminal]);
}
