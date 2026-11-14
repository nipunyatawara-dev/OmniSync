"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { displayWorkspaceName } from "@/lib/workspacePathJoin";
import type { UserProfile } from "@/lib/profiles";
import type { SyncStatus } from "@/hooks/useGitSync";

interface HeaderSwitchersProps {
  profiles: UserProfile[];
  activeProfile: UserProfile | null;
  branches: string[];
  currentBranch: string;
  syncStatus: SyncStatus;
  isGitSyncing: "fetch" | "pull" | "push" | "pull-merge" | "pull-rebase" | null;
  branchProtected: boolean;
  onSelectProfile: (profileId: string, password?: string) => Promise<void>;
  onSwitchBranch: (branch: string) => Promise<void>;
  onCreateBranch: (name: string) => Promise<void>;
  onGitSync: (action: "fetch" | "pull" | "push") => void;
  onOpenSetup: () => void;
  onOpenCommandPalette: () => void;
}

export default function HeaderSwitchers({
  profiles,
  activeProfile,
  branches,
  currentBranch,
  syncStatus,
  isGitSyncing,
  branchProtected,
  onSelectProfile,
  onSwitchBranch,
  onCreateBranch,
  onGitSync,
  onOpenSetup,
  onOpenCommandPalette,
}: HeaderSwitchersProps) {
  const [openMenu, setOpenMenu] = useState<"repo" | "branch" | null>(null);
  const [branchFilter, setBranchFilter] = useState("");
  const [newBranchName, setNewBranchName] = useState("");
  const [isCreatingBranch, setIsCreatingBranch] = useState(false);
  const [passwordTargetId, setPasswordTargetId] = useState<string | null>(null);
  const [passwordInput, setPasswordInput] = useState("");
  const [switchError, setSwitchError] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
        setPasswordTargetId(null);
        setPasswordInput("");
        setSwitchError("");
      }
    };
    const onOpenRepo = () => setOpenMenu((prev) => (prev === "repo" ? null : "repo"));
    const onOpenBranch = () => setOpenMenu((prev) => (prev === "branch" ? null : "branch"));

    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("omnisync:open-repo-switcher", onOpenRepo);
    window.addEventListener("omnisync:open-branch-switcher", onOpenBranch);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("omnisync:open-repo-switcher", onOpenRepo);
      window.removeEventListener("omnisync:open-branch-switcher", onOpenBranch);
    };
  }, []);

  const filteredBranches = useMemo(() => {
    const q = branchFilter.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.toLowerCase().includes(q));
  }, [branches, branchFilter]);

  const handleProfileClick = async (profile: UserProfile) => {
    if (profile.id === activeProfile?.id) {
      setOpenMenu(null);
      return;
    }
    setSwitchError("");
    if (profile.hasPassword) {
      setPasswordTargetId(profile.id);
      setPasswordInput("");
      return;
    }
    try {
      await onSelectProfile(profile.id);
      setOpenMenu(null);
    } catch (e: unknown) {
      setSwitchError(e instanceof Error ? e.message : "Failed to switch workspace");
    }
  };

  const submitPasswordSwitch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordTargetId) return;
    setSwitchError("");
    try {
      await onSelectProfile(passwordTargetId, passwordInput);
      setPasswordTargetId(null);
      setPasswordInput("");
      setOpenMenu(null);
    } catch (err: unknown) {
      setSwitchError(err instanceof Error ? err.message : "Incorrect password");
    }
  };

  const handleBranchPick = async (branch: string) => {
    setSwitchError("");
    if (branch === currentBranch) {
      setOpenMenu(null);
      return;
    }
    try {
      await onSwitchBranch(branch);
      setOpenMenu(null);
      setBranchFilter("");
    } catch (err: unknown) {
      setSwitchError(err instanceof Error ? err.message : "Branch switch failed");
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newBranchName.trim();
    if (!trimmed) return;
    setIsCreatingBranch(true);
    setSwitchError("");
    try {
      await onCreateBranch(trimmed);
      setNewBranchName("");
      setOpenMenu(null);
    } catch (err: unknown) {
      setSwitchError(err instanceof Error ? err.message : "Branch creation failed");
    } finally {
      setIsCreatingBranch(false);
    }
  };

  // Context-aware GitHub Desktop primary sync action
  const syncAction: "fetch" | "pull" | "push" =
    syncStatus.behind > 0 ? "pull" : syncStatus.ahead > 0 ? "push" : "fetch";

  const syncLabel =
    isGitSyncing === "fetch"
      ? "Fetching..."
      : isGitSyncing === "pull" || isGitSyncing === "pull-merge" || isGitSyncing === "pull-rebase"
        ? "Pulling..."
        : isGitSyncing === "push"
          ? "Pushing..."
          : syncAction === "pull"
            ? `Pull origin (${syncStatus.behind})`
            : syncAction === "push"
              ? `Push origin (${syncStatus.ahead})`
              : "Fetch origin";

  const repoDisplayName = displayWorkspaceName(activeProfile?.name, activeProfile?.workspacePath);

  return (
    <div ref={containerRef} className="header-switcher-group">
      {/* Current Repository Switcher */}
      <div style={{ position: "relative" }}>
        <button
          type="button"
          className="header-switcher-btn"
          onClick={() => {
            setSwitchError("");
            setOpenMenu((prev) => (prev === "repo" ? null : "repo"));
          }}
          aria-expanded={openMenu === "repo"}
          aria-label="Switch repository"
          title={`Current repository: ${repoDisplayName} (Cmd/Ctrl+O)`}
        >
          <Icon name="folder_open" size={14} className="text-[var(--color-accent-fg)]" />
          <div className="header-switcher-meta">
            <span className="header-switcher-label">Repository</span>
            <span className="header-switcher-value">{repoDisplayName}</span>
          </div>
          <Icon name="expand_more" size={13} className="text-[var(--color-fg-muted)]" />
        </button>

        {openMenu === "repo" && (
          <div className="header-popover" role="dialog" aria-label="Repositories">
            <div
              style={{
                padding: "10px 12px",
                borderBottom: "1px solid var(--color-border-default)",
                fontSize: "11px",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.4px",
                color: "var(--color-fg-muted)",
              }}
            >
              Switch Repository
            </div>

            <div style={{ overflowY: "auto", maxHeight: "220px", padding: "6px" }}>
              {profiles.length === 0 ? (
                <div style={{ padding: "12px", fontSize: "12px", color: "var(--color-fg-muted)" }}>
                  No saved workspaces.
                </div>
              ) : (
                profiles.map((p) => {
                  const active = p.id === activeProfile?.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => void handleProfileClick(p)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: active ? "var(--color-accent-bg)" : "transparent",
                        color: "var(--color-fg-default)",
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: "12px", fontWeight: 600, display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>{displayWorkspaceName(p.name, p.workspacePath)}</span>
                          {p.hasPassword && <Icon name="lock" size={11} className="text-[var(--color-fg-muted)]" />}
                        </div>
                        <div
                          style={{
                            fontSize: "10px",
                            color: "var(--color-fg-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {p.workspacePath || "No folder"}
                        </div>
                      </div>
                      {active && <Icon name="check" size={14} className="text-[var(--color-accent-fg)]" />}
                    </button>
                  );
                })
              )}
            </div>

            {passwordTargetId && (
              <form
                onSubmit={submitPasswordSwitch}
                style={{
                  padding: "10px 12px",
                  borderTop: "1px solid var(--color-border-default)",
                  display: "flex",
                  gap: "6px",
                }}
              >
                <input
                  type="password"
                  className="form-control"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="Profile password"
                  style={{ fontSize: "12px", flex: 1, height: "28px" }}
                />
                <button type="submit" className="btn btn-primary btn-sm">
                  Unlock
                </button>
              </form>
            )}

            {switchError && openMenu === "repo" && (
              <div style={{ padding: "6px 12px", fontSize: "11px", color: "var(--color-danger-fg)" }}>
                {switchError}
              </div>
            )}

            <div style={{ padding: "8px", borderTop: "1px solid var(--color-border-default)" }}>
              <button
                type="button"
                className="btn btn-sm"
                style={{ width: "100%", justifyContent: "center", fontSize: "12px" }}
                onClick={() => {
                  setOpenMenu(null);
                  onOpenSetup();
                }}
              >
                + Add or Clone Repository...
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Current Branch Switcher */}
      <div style={{ position: "relative" }}>
        <button
          type="button"
          className="header-switcher-btn"
          onClick={() => {
            setSwitchError("");
            setOpenMenu((prev) => (prev === "branch" ? null : "branch"));
          }}
          aria-expanded={openMenu === "branch"}
          aria-label="Switch branch"
          title={`Current branch: ${currentBranch} (Cmd/Ctrl+B)`}
        >
          <Icon name="merge" size={14} className="text-[var(--color-fg-muted)]" />
          <div className="header-switcher-meta">
            <span className="header-switcher-label">Branch</span>
            <span className="header-switcher-value" style={{ fontFamily: "var(--font-mono)" }}>
              {currentBranch || "main"}
            </span>
          </div>
          <Icon name="expand_more" size={13} className="text-[var(--color-fg-muted)]" />
        </button>

        {openMenu === "branch" && (
          <div className="header-popover" role="dialog" aria-label="Branches">
            <div style={{ padding: "8px", borderBottom: "1px solid var(--color-border-default)" }}>
              <input
                type="text"
                className="form-control"
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
                placeholder="Filter branches..."
                style={{ width: "100%", fontSize: "12px", height: "28px" }}
              />
            </div>

            <div style={{ overflowY: "auto", maxHeight: "190px", padding: "6px" }}>
              {filteredBranches.length === 0 ? (
                <div style={{ padding: "10px", fontSize: "12px", color: "var(--color-fg-muted)" }}>
                  No matching branches
                </div>
              ) : (
                filteredBranches.map((b) => {
                  const isCurrent = b === currentBranch;
                  return (
                    <button
                      key={b}
                      type="button"
                      onClick={() => void handleBranchPick(b)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: isCurrent ? "var(--color-accent-bg)" : "transparent",
                        color: "var(--color-fg-default)",
                        cursor: "pointer",
                        fontFamily: "var(--font-mono)",
                        fontSize: "12px",
                        textAlign: "left",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {b}
                      </span>
                      {isCurrent && <Icon name="check" size={13} className="text-[var(--color-accent-fg)]" />}
                    </button>
                  );
                })
              )}
            </div>

            {switchError && openMenu === "branch" && (
              <div style={{ padding: "6px 12px", fontSize: "11px", color: "var(--color-danger-fg)" }}>
                {switchError}
              </div>
            )}

            <form
              onSubmit={handleCreateBranch}
              style={{
                padding: "8px",
                borderTop: "1px solid var(--color-border-default)",
                display: "flex",
                gap: "6px",
              }}
            >
              <input
                type="text"
                className="form-control"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="New branch name..."
                style={{ flex: 1, fontSize: "12px", height: "28px", fontFamily: "var(--font-mono)" }}
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={isCreatingBranch || !newBranchName.trim()}
              >
                {isCreatingBranch ? "..." : "New"}
              </button>
            </form>
          </div>
        )}
      </div>

      {/* Context-Aware Sync Button */}
      <button
        type="button"
        className={`btn btn-sm ${syncAction !== "fetch" ? "btn-primary" : ""}`}
        onClick={() => onGitSync(syncAction)}
        disabled={isGitSyncing !== null || (syncAction === "push" && branchProtected)}
        title={
          syncAction === "push" && branchProtected
            ? "Push disabled on protected branch"
            : `${syncLabel} (${syncStatus.upstream || "origin"})`
        }
        style={{
          height: "32px",
          padding: "0 12px",
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px",
          fontWeight: 600,
        }}
      >
        <Icon
          name={syncAction === "pull" ? "arrow_downward" : syncAction === "push" ? "arrow_upward" : "sync"}
          size={14}
          className={isGitSyncing ? "animate-spin" : ""}
        />
        <span>{syncLabel}</span>
      </button>

      {/* Command Palette Trigger */}
      <button
        type="button"
        className="btn btn-sm"
        onClick={onOpenCommandPalette}
        title="Command Palette (Cmd/Ctrl+K)"
        aria-label="Open Command Palette"
        style={{
          height: "32px",
          padding: "0 9px",
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "11px",
          color: "var(--color-fg-muted)",
        }}
      >
        <Icon name="search" size={13} />
        <kbd style={{ fontFamily: "var(--font-mono)", fontSize: "10px", opacity: 0.85 }}>⌘K</kbd>
      </button>
    </div>
  );
}
