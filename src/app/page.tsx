"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter as useAppRouter } from "next/navigation";
import Loader from "@/components/Loader";
import GitSyncView from "@/components/views/GitSyncView";
import SettingsPageView from "@/components/SettingsPageView";
import ProductTour from "@/components/ProductTour";
import DashboardShell from "@/components/views/DashboardShell";
import WorkspaceView from "@/components/views/WorkspaceView";
import DiagnosticsView from "@/components/views/DiagnosticsView";
import TimelineView from "@/components/views/TimelineView";
import { UserProfile } from "@/lib/profiles";
import { useGitSync } from "@/hooks/useGitSync";
import { useNotifications } from "@/hooks/useNotifications";
import { useWorkspaceFiles } from "@/hooks/useWorkspaceFiles";
import { useRunner } from "@/hooks/useRunner";
import { useDiagnostics } from "@/hooks/useDiagnostics";
import { useTimeline } from "@/hooks/useTimeline";
import { useDashboardTerminal } from "@/hooks/useDashboardTerminal";
import { useMenuActions } from "@/hooks/useMenuActions";
import { useFolderDrop } from "@/hooks/useFolderDrop";
import { showNativeAlert, showNativeConfirm } from "@/lib/nativeDialog";
import { displayWorkspaceName } from "@/lib/workspacePathJoin";
import type { DashboardTab, DiagnosticDetails } from "@/types/dashboard";
import { clearWorkspaceReady, isWorkspaceReady } from "@/lib/launchSession";

export default function DashboardPage() {
  const router = useAppRouter();
  const [activeTab, setActiveTab] = useState<DashboardTab>("workspace");
  const [activeProfile, setActiveProfile] = useState<UserProfile | null>(null);
  const [isLoadingProfile, setIsLoadingProfile] = useState(true);
  const [tourOpen, setTourOpen] = useState(false);
  const [showGuideTourButton, setShowGuideTourButton] = useState(true);

  const { toast, dismissToast, showNotification } = useNotifications();

  const git = useGitSync(showNotification);
  const {
    syncStatus,
    branchProtected,
    autoFetchIntervalMinutes,
    isGitSyncing,
    gitSyncError,
    pullDiverged,
    conflictFiles,
    selectedConflictFile,
    setSelectedConflictFile,
    branches,
    currentBranch,
    setCurrentBranch,
    loadGitSyncStatus,
    loadGitBranches,
    loadConflictFiles,
    handleGitSync,
    handlePullStrategy,
  } = git;

  const workspace = useWorkspaceFiles(
    showNotification,
    setCurrentBranch,
    loadGitSyncStatus,
    setSelectedConflictFile
  );

  const diagnostics = useDiagnostics(showNotification, workspace.setGitChangesRefreshKey);

  const runner = useRunner(showNotification, activeProfile);

  const timeline = useTimeline();

  const dashboardTerminal = useDashboardTerminal();

  useMenuActions({
    setActiveTab,
    onSwitchWorkspace: () => {
      clearWorkspaceReady();
      router.push("/setup");
    },
    onNewWorkspace: () => {
      clearWorkspaceReady();
      router.push("/setup");
    },
    activeFile: workspace.activeFile,
    onCloseFile: (file) => {
      workspace.handleCloseFile(file, { stopPropagation: () => {} } as React.MouseEvent);
    },
    activeProfile,
    onToggleRunner: runner.handleToggleRunner,
    onGitSync: (action) => handleGitSync(action, () => refreshAfterGitSync(action)),
    onRefreshFiles: () => {
      workspace.loadWorkspaceFiles();
      loadGitSyncStatus();
    },
    toggleTerminal: dashboardTerminal.toggleCollapsed,
    onOpenTour: () => setTourOpen(true),
    onLaunchTarget: runner.handleLaunchTarget,
  });

  useEffect(() => {
    if (!activeProfile) return;
    const wsName = displayWorkspaceName(activeProfile.name, activeProfile.workspacePath);
    const title = currentBranch ? `OmniSync — ${wsName} (${currentBranch})` : `OmniSync — ${wsName}`;
    document.title = title;
    if (typeof window !== "undefined" && window.electron?.setWindowTitle) {
      window.electron.setWindowTitle(title);
    }
  }, [activeProfile, currentBranch]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      if (localStorage.getItem("omnisync_hide_tour_button") === "true") {
        setShowGuideTourButton(false);
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "default") {
        Notification.requestPermission();
      }
    }
  }, []);

  const handleFolderDrop = useCallback(async (droppedPath: string) => {
    const confirmSwitch = await showNativeConfirm(
      "Open Dropped Folder as Workspace?",
      `Do you want to switch your active workspace to:\n${droppedPath}?`,
      "Switch Workspace"
    );
    if (!confirmSwitch) return;

    try {
      const res = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          name: droppedPath.split(/[/\\]/).filter(Boolean).pop() || "Workspace",
          workspacePath: droppedPath,
        }),
      });
      const data = await res.json();
      if (data.success) {
        window.location.reload();
      } else {
        void showNativeAlert("Error Switching Workspace", data.error || "Failed to switch to folder.", "error");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      void showNativeAlert("Error Switching Workspace", msg, "error");
    }
  }, []);

  const { isDragging, dragHandlers } = useFolderDrop({
    onDropFolder: handleFolderDrop,
  });

  useEffect(() => {
    async function loadProfile() {
      // Every app open should pick a workspace first (session flag is set after selection).
      if (!isWorkspaceReady()) {
        setIsLoadingProfile(false);
        router.replace("/setup");
        return;
      }

      try {
        const res = await fetch("/api/profiles");
        const data = await res.json();
        if (!data.activeProfileId || data.profiles.length === 0) {
          clearWorkspaceReady();
          router.replace("/setup");
          return;
        }

        if (window.electron?.updateDockMenu && Array.isArray(data.profiles)) {
          void window.electron.updateDockMenu(
            data.profiles.map((p: UserProfile) => ({ id: p.id, name: p.name, workspacePath: p.workspacePath }))
          );
        }

        const active = (data.profiles as UserProfile[]).find((p) => p.id === data.activeProfileId);
        if (!active || !active.workspacePath) {
          clearWorkspaceReady();
          router.replace("/setup");
          return;
        }
        setActiveProfile(active);
      } catch {
        clearWorkspaceReady();
        router.replace("/setup");
      } finally {
        setIsLoadingProfile(false);
      }
    }
    loadProfile();
  }, [router]);

  useEffect(() => {
    if (!activeProfile) return;

    Promise.resolve().then(async () => {
      workspace.loadWorkspaceFiles();
      loadGitBranches();
      loadGitSyncStatus();
      loadConflictFiles();
      timeline.loadAllCommits();
      runner.loadLaunchOptions();

      try {
        const res = await fetch("/api/workspace/diagnostics");
        const data = await res.json();
        diagnostics.setDiagData(data as DiagnosticDetails);
        diagnostics.checkAndInstallDependencies(
          data as DiagnosticDetails,
          activeProfile.workspacePath || activeProfile.id
        );
      } catch {}
    });
  }, [activeProfile]);

  useEffect(() => {
    if (!activeProfile || activeProfile.autoFetch === false) return;
    if (!autoFetchIntervalMinutes || autoFetchIntervalMinutes <= 0) return;

    const intervalMs = autoFetchIntervalMinutes * 60 * 1000;
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/api/workspace/git", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "fetch" }),
        });
        if (res.ok) {
          await loadGitSyncStatus();
        }
      } catch {}
    }, intervalMs);

    return () => clearInterval(timer);
  }, [activeProfile, activeProfile?.autoFetch, autoFetchIntervalMinutes]);

  useEffect(() => {
    if (activeTab === "diagnostics") {
      Promise.resolve().then(() => {
        diagnostics.loadDiagnostics();
      });
    }
    if (activeTab === "git") {
      workspace.setGitChangesRefreshKey((key) => key + 1);
    }
    if (activeTab === "workspace") {
      workspace.loadWorkspaceFiles();
    }
  }, [activeTab]);

  const refreshAfterGitSync = (action: "fetch" | "pull" | "push") => {
    timeline.loadAllCommits();
    loadGitBranches();
    if (action === "pull") {
      workspace.loadWorkspaceFiles();
      workspace.setGitChangesRefreshKey((key) => key + 1);
    }
  };

  const refreshAfterPullStrategy = () => {
    timeline.loadAllCommits();
    workspace.loadWorkspaceFiles();
    workspace.setGitChangesRefreshKey((key) => key + 1);
  };

  const handleDismissTourButton = () => {
    setShowGuideTourButton(false);
    if (typeof window !== "undefined") {
      localStorage.setItem("omnisync_hide_tour_button", "true");
    }
  };

  if (isLoadingProfile) {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", backgroundColor: "var(--color-bg-default)", gap: "16px" }}>
        <Loader size="lg" label="Synchronizing workspace" />
        <div className="animate-pulse" style={{ color: "var(--color-fg-muted)", fontSize: "14px", fontWeight: "500", letterSpacing: "-0.2px" }}>
          Synchronizing Workspace...
        </div>
      </div>
    );
  }

  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }} {...dragHandlers}>
      {isDragging && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(9, 105, 218, 0.2)",
            border: "3px dashed var(--color-accent-fg)",
            borderRadius: "8px",
            zIndex: 99999,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
            backdropFilter: "blur(8px)",
            gap: "12px",
          }}
        >
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--color-accent-fg)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--color-accent-fg)" }}>
            Drop folder to switch workspace
          </div>
        </div>
      )}
      <DashboardShell
        activeProfile={activeProfile}
        branchProtected={branchProtected}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        toast={toast}
        dismissToast={dismissToast}
        depInstallModal={diagnostics.depInstallModal}
        onDismissDepInstall={() => diagnostics.setDepInstallModal(null)}
        onRetryDepInstall={diagnostics.runDependencyInstall}
        showGuideTourButton={showGuideTourButton}
        onOpenTour={() => setTourOpen(true)}
        onDismissTourButton={handleDismissTourButton}
        onSwitchWorkspace={() => {
          clearWorkspaceReady();
          router.push("/setup");
        }}
        terminal={dashboardTerminal}
        footer={
          <ProductTour
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            isOpenExternally={tourOpen}
            onCloseExternally={() => setTourOpen(false)}
          />
        }
      >
        {activeTab === "workspace" && (
          <WorkspaceView
            activeProfile={activeProfile}
            runnerStatus={runner.runnerStatus}
            isRunnerLoading={runner.isRunnerLoading}
            launchOptions={runner.launchOptions}
            branches={branches}
            currentBranch={currentBranch}
            isChangingBranch={workspace.isChangingBranch}
            isIdeDropdownOpen={runner.isIdeDropdownOpen}
            setIsIdeDropdownOpen={runner.setIsIdeDropdownOpen}
            fileTree={workspace.fileTree}
            activeFile={workspace.activeFile}
            openFiles={workspace.openFiles}
            fileContent={workspace.fileContent}
            isFileLoading={workspace.isFileLoading}
            leftWidth={workspace.leftWidth}
            rightWidth={workspace.rightWidth}
            isResizingLeft={workspace.isResizingLeft}
            isResizingRight={workspace.isResizingRight}
            onToggleRunner={runner.handleToggleRunner}
            onLaunchTarget={runner.handleLaunchTarget}
            onLaunchIde={runner.handleLaunchIde}
            onBranchChange={workspace.handleBranchChange}
            onSelectFile={workspace.handleSelectFile}
            onCloseFile={workspace.handleCloseFile}
            onExpandDirectory={workspace.loadDirectoryChildren}
            onRefreshFiles={() => {
              workspace.loadWorkspaceFiles();
              loadGitSyncStatus();
            }}
            onClearConflictSelection={() => setSelectedConflictFile(null)}
            startResizeLeft={workspace.startResizeLeft}
            startResizeRight={workspace.startResizeRight}
          />
        )}

        {activeTab === "git" && (
          <GitSyncView
            activeProfile={activeProfile}
            syncStatus={syncStatus}
            branchProtected={branchProtected}
            changesRefreshKey={workspace.gitChangesRefreshKey}
            isGitSyncing={isGitSyncing}
            gitSyncError={gitSyncError}
            pullDiverged={pullDiverged}
            branches={branches}
            currentBranch={currentBranch}
            conflictFiles={conflictFiles}
            selectedConflictFile={selectedConflictFile}
            onSelectConflictFile={setSelectedConflictFile}
            onGitSync={(action) => handleGitSync(action, () => refreshAfterGitSync(action))}
            onPullStrategy={(strategy) => handlePullStrategy(strategy, refreshAfterPullStrategy)}
            showNotification={showNotification}
            onRefresh={() => {
              loadGitSyncStatus();
              loadGitBranches();
              timeline.loadAllCommits();
              loadConflictFiles();
              workspace.loadWorkspaceFiles();
              workspace.setGitChangesRefreshKey((key) => key + 1);
            }}
            onConflictResolved={() => {
              setSelectedConflictFile(null);
              loadConflictFiles();
              workspace.loadWorkspaceFiles();
              loadGitSyncStatus();
            }}
          />
        )}

        {activeTab === "diagnostics" && (
          <DiagnosticsView
            diagData={diagnostics.diagData}
            isDiagLoading={diagnostics.isDiagLoading}
            isActionLoading={diagnostics.isActionLoading}
            lastCommandExit={diagnostics.lastCommandExit}
            diagnosticLogs={diagnostics.diagnosticLogs}
            runnerStatus={runner.runnerStatus}
            runnerLogs={runner.runnerLogs}
            terminalScrollRef={diagnostics.terminalScrollRef}
            onMaintenanceAction={diagnostics.handleMaintenanceAction}
            onTerminalScroll={diagnostics.handleTerminalScroll}
          />
        )}

        {activeTab === "timeline" && (
          <TimelineView
            allCommits={timeline.allCommits}
            isTimelineLoading={timeline.isTimelineLoading}
            selectedCalendarDate={timeline.selectedCalendarDate}
            setSelectedCalendarDate={timeline.setSelectedCalendarDate}
            calendarYear={timeline.calendarYear}
            setCalendarYear={timeline.setCalendarYear}
            calendarMonth={timeline.calendarMonth}
            setCalendarMonth={timeline.setCalendarMonth}
            isYearlyCalendarExpanded={timeline.isYearlyCalendarExpanded}
            setIsYearlyCalendarExpanded={timeline.setIsYearlyCalendarExpanded}
            contributionDays={timeline.contributionDays}
            commitCountsByDate={timeline.commitCountsByDate}
            totalCommitsLastYear={timeline.totalCommitsLastYear}
            monthLabels={timeline.monthLabels}
            repoStartYear={timeline.repoStartYear}
            currentYear={timeline.currentYear}
            formatLocalDate={timeline.formatLocalDate}
            handleSquareClick={timeline.handleSquareClick}
            getContributionColor={timeline.getContributionColor}
          />
        )}

        {activeTab === "settings" && (
          <div
            id="tour-settings-panel"
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <SettingsPageView
              mode="embedded"
              onActiveProfileUpdated={(updatedProfile) => {
                const commandChanged =
                  updatedProfile.runCommand !== activeProfile?.runCommand ||
                  updatedProfile.port !== activeProfile?.port;
                setActiveProfile(updatedProfile);
                workspace.loadWorkspaceFiles();
                loadGitBranches();
                loadGitSyncStatus();
                if (
                  commandChanged &&
                  (runner.runnerStatus?.status === "running" || runner.runnerStatus?.status === "starting")
                ) {
                  showNotification(
                    "Run command or port changed - stop and restart the dev server to apply.",
                    "info",
                    6000
                  );
                }
              }}
              onActiveProfileDeleted={() => {
                clearWorkspaceReady();
                router.push("/setup");
              }}
            />
          </div>
        )}
      </DashboardShell>
    </div>
  );
}
