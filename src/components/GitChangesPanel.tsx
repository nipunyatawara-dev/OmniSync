"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { showNativeAlert, showNativeConfirm } from "@/lib/nativeDialog";

interface WorkingFileEntry {
  path: string;
  status: string;
  staged: boolean;
}

export interface GitChangesPanelProps {
  branchProtected: boolean;
  currentBranch?: string;
  refreshKey?: number;
  selectedWorkingFile?: string | null;
  selectedWorkingStaged?: boolean;
  onSelectWorkingFile?: (file: string, staged: boolean) => void;
  onCommitted?: () => void;
  onWorkingActionComplete?: () => void;
}

function getStatusMeta(status: string): { letter: string; color: string; label: string } {
  switch (status) {
    case "added":
      return { letter: "A", color: "var(--color-success-fg)", label: "Added" };
    case "untracked":
      return { letter: "?", color: "var(--color-success-fg)", label: "Untracked" };
    case "deleted":
      return { letter: "D", color: "var(--color-danger-fg)", label: "Deleted" };
    case "renamed":
      return { letter: "R", color: "var(--color-attention-fg)", label: "Renamed" };
    case "conflicted":
      return { letter: "U", color: "var(--color-danger-fg)", label: "Conflicted" };
    default:
      return { letter: "M", color: "var(--color-attention-fg)", label: "Modified" };
  }
}

export default function GitChangesPanel({
  branchProtected,
  currentBranch,
  refreshKey = 0,
  selectedWorkingFile = null,
  selectedWorkingStaged,
  onSelectWorkingFile,
  onCommitted,
  onWorkingActionComplete,
}: GitChangesPanelProps) {
  const [files, setFiles] = useState<WorkingFileEntry[]>([]);
  const [mergeState, setMergeState] = useState<"merge" | "rebase" | "none">("none");
  const [isLoading, setIsLoading] = useState(true);
  const [isWorkingBusy, setIsWorkingBusy] = useState(false);
  const [commitSummary, setCommitSummary] = useState("");
  const [commitDescription, setCommitDescription] = useState("");
  const [amend, setAmend] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [isContinuingMerge, setIsContinuingMerge] = useState(false);

  const loadChanges = useCallback(async () => {
    try {
      const res = await fetch("/api/workspace/git?action=working-status");
      const data = await res.json();
      if (res.ok && Array.isArray(data.files)) {
        setFiles(data.files);
        setMergeState(
          data.mergeState === "merge" || data.mergeState === "rebase" ? data.mergeState : "none"
        );
      }
    } catch {
      // Ignore transient status fetch failure during background refresh
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges, refreshKey]);

  const stagedCount = useMemo(() => files.filter((f) => f.staged).length, [files]);
  const unstagedCount = useMemo(
    () => files.filter((f) => !f.staged && f.status !== "conflicted").length,
    [files]
  );
  const hasConflicts = useMemo(() => files.some((f) => f.status === "conflicted"), [files]);
  const allStaged = files.length > 0 && unstagedCount === 0 && !hasConflicts;

  const toggleStage = async (file: WorkingFileEntry) => {
    if (file.status === "conflicted" || isWorkingBusy) return;
    setIsWorkingBusy(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: file.staged ? "unstage" : "stage",
          files: [file.path],
        }),
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.files)) {
        setFiles(data.files);
        onWorkingActionComplete?.();
      } else {
        void showNativeAlert("Git Error", data.error || "Failed to update staged state.", "error");
      }
    } catch (e: unknown) {
      void showNativeAlert("Git Error", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsWorkingBusy(false);
    }
  };

  const handleToggleStageAll = async () => {
    if (files.length === 0 || hasConflicts || isWorkingBusy) return;
    setIsWorkingBusy(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: allStaged ? "unstage" : "stage" }),
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.files)) {
        setFiles(data.files);
        onWorkingActionComplete?.();
      } else {
        void showNativeAlert("Git Error", data.error || "Failed to update staging area.", "error");
      }
    } catch (e: unknown) {
      void showNativeAlert("Git Error", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsWorkingBusy(false);
    }
  };

  const handleDiscardFile = async (file: WorkingFileEntry) => {
    if (file.staged || file.status === "conflicted" || isWorkingBusy) return;
    const isUntracked = file.status === "untracked";
    const confirmed = await showNativeConfirm(
      isUntracked ? "Delete Untracked File?" : "Discard Working Changes?",
      isUntracked
        ? `Permanently delete untracked file "${file.path}"? This cannot be undone.`
        : `Revert all unstaged changes to "${file.path}"? This cannot be undone.`,
      isUntracked ? "Delete File" : "Discard Changes"
    );
    if (!confirmed) return;

    setIsWorkingBusy(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "discard-file",
          file: file.path,
          untracked: isUntracked,
        }),
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.files)) {
        setFiles(data.files);
        onWorkingActionComplete?.();
      } else {
        void showNativeAlert("Discard Error", data.error || "Failed to discard file changes.", "error");
      }
    } catch (e: unknown) {
      void showNativeAlert("Discard Error", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsWorkingBusy(false);
    }
  };

  const handleMergeContinue = async () => {
    if (hasConflicts || isContinuingMerge) return;
    setIsContinuingMerge(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "merge-continue" }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        await loadChanges();
        onCommitted?.();
      } else {
        void showNativeAlert(
          "Continue Failed",
          data.error || "Could not continue merge or rebase.",
          "error"
        );
      }
    } catch (e: unknown) {
      void showNativeAlert("Continue Failed", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsContinuingMerge(false);
    }
  };

  const handleCommit = async () => {
    const summaryTrimmed = commitSummary.trim();
    if (!summaryTrimmed || branchProtected || hasConflicts) return;
    if (stagedCount === 0 && !amend) return;

    const fullMessage = commitDescription.trim()
      ? `${summaryTrimmed}\n\n${commitDescription.trim()}`
      : summaryTrimmed;

    setIsCommitting(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "commit",
          message: fullMessage,
          amend,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setCommitSummary("");
        setCommitDescription("");
        setAmend(false);
        await loadChanges();
        onCommitted?.();
      } else {
        void showNativeAlert("Commit Error", data.error || "Failed to create commit.", "error");
      }
    } catch (e: unknown) {
      void showNativeAlert("Commit Error", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsCommitting(false);
    }
  };

  const summaryLength = commitSummary.length;
  const summaryCounterColor =
    summaryLength > 72
      ? "var(--color-danger-fg)"
      : summaryLength > 50
        ? "var(--color-attention-fg)"
        : "var(--color-fg-muted)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <div style={{ fontSize: "12px", fontWeight: 600, color: "var(--color-fg-muted)", letterSpacing: "0.02em" }}>
            CHANGES ({files.length})
          </div>
          {stagedCount > 0 && (
            <span
              style={{
                fontSize: "10px",
                fontWeight: 600,
                padding: "1px 6px",
                borderRadius: "999px",
                backgroundColor: "var(--color-success-subtle)",
                color: "var(--color-success-fg)",
              }}
            >
              {stagedCount} staged
            </span>
          )}
        </div>
        {files.length > 0 && !hasConflicts && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={isWorkingBusy}
            onClick={handleToggleStageAll}
            style={{ fontSize: "11px", padding: "2px 8px" }}
          >
            {allStaged ? "Unstage All" : "Stage All"}
          </button>
        )}
      </div>

      {mergeState !== "none" && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: "6px",
            border: "1px solid var(--color-attention-muted)",
            backgroundColor: "var(--color-attention-subtle)",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-attention-fg)" }}>
            {mergeState === "rebase" ? "Rebase in progress" : "Merge in progress"}
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={hasConflicts || isContinuingMerge}
            onClick={handleMergeContinue}
            style={{ fontSize: "11px" }}
          >
            {isContinuingMerge
              ? "Continuing..."
              : hasConflicts
                ? "Resolve conflicts to continue"
                : mergeState === "rebase"
                  ? "Continue Rebase"
                  : "Continue Merge"}
          </button>
        </div>
      )}

      {isLoading ? (
        <div
          style={{
            padding: "12px",
            borderRadius: "6px",
            fontSize: "11px",
            color: "var(--color-fg-muted)",
            border: "1px solid var(--color-border-default)",
            backgroundColor: "var(--surface-panel)",
          }}
        >
          Checking working tree...
        </div>
      ) : files.length === 0 ? (
        <div
          style={{
            padding: "12px",
            borderRadius: "6px",
            fontSize: "11px",
            color: "var(--color-fg-muted)",
            border: "1px solid var(--color-border-default)",
            backgroundColor: "var(--surface-panel)",
          }}
        >
          Working tree clean. No uncommitted changes.
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "3px",
            maxHeight: "200px",
            overflowY: "auto",
            paddingRight: "2px",
          }}
        >
          {files.map((file) => {
            const meta = getStatusMeta(file.status);
            const isSelected =
              selectedWorkingFile === file.path &&
              (selectedWorkingStaged === undefined || selectedWorkingStaged === file.staged);

            return (
              <div
                key={`${file.staged ? "staged" : "wt"}-${file.path}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "4px 6px",
                  borderRadius: "6px",
                  border: `1px solid ${isSelected ? "var(--color-accent-emphasis)" : "var(--color-border-muted)"}`,
                  backgroundColor: isSelected ? "var(--color-accent-subtle)" : "var(--surface-panel)",
                }}
              >
                <input
                  type="checkbox"
                  checked={file.staged}
                  disabled={file.status === "conflicted" || isWorkingBusy}
                  onChange={() => void toggleStage(file)}
                  aria-label={`${file.staged ? "Unstage" : "Stage"} ${file.path}`}
                  style={{ cursor: file.status === "conflicted" ? "not-allowed" : "pointer", margin: 0, flexShrink: 0 }}
                />

                <button
                  type="button"
                  onClick={() => onSelectWorkingFile?.(file.path, file.staged)}
                  title={`${file.path} (${meta.label}${file.staged ? ", Staged" : ""})`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "6px",
                    background: "none",
                    border: "none",
                    padding: 0,
                    textAlign: "left",
                    cursor: "pointer",
                    color: isSelected ? "var(--color-accent-fg)" : "var(--color-fg-default)",
                  }}
                >
                  <span
                    style={{
                      fontSize: "11px",
                      fontFamily: "var(--font-mono)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {file.path}
                  </span>
                  <span
                    title={meta.label}
                    style={{
                      fontSize: "10px",
                      fontWeight: 700,
                      fontFamily: "var(--font-mono)",
                      color: meta.color,
                      flexShrink: 0,
                      width: "14px",
                      textAlign: "center",
                    }}
                  >
                    {meta.letter}
                  </span>
                </button>

                {!file.staged && file.status !== "conflicted" && (
                  <button
                    type="button"
                    disabled={isWorkingBusy}
                    onClick={() => void handleDiscardFile(file)}
                    title={file.status === "untracked" ? "Delete untracked file" : "Discard changes"}
                    aria-label={`Discard ${file.path}`}
                    style={{
                      background: "none",
                      border: "none",
                      color: "var(--color-fg-muted)",
                      padding: "2px",
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      borderRadius: "4px",
                      flexShrink: 0,
                    }}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "2px" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
            <label
              htmlFor="omnisync-commit-summary"
              style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-fg-muted)" }}
            >
              Commit Summary
            </label>
            <span
              style={{
                fontSize: "10px",
                fontWeight: 600,
                fontFamily: "var(--font-mono)",
                color: summaryCounterColor,
              }}
              title="Recommended summary length is <= 50 chars (hard limit 72)"
            >
              {summaryLength}/72
            </span>
          </div>
          <input
            id="omnisync-commit-summary"
            type="text"
            className="form-control"
            placeholder={`Summary (required) on ${currentBranch || "branch"}`}
            value={commitSummary}
            onChange={(e) => setCommitSummary(e.target.value)}
            disabled={branchProtected || isCommitting}
            style={{ fontSize: "12px", padding: "6px 8px" }}
          />
        </div>

        <textarea
          className="form-control"
          placeholder="Description (optional)"
          value={commitDescription}
          onChange={(e) => setCommitDescription(e.target.value)}
          rows={3}
          disabled={branchProtected || isCommitting}
          style={{ fontSize: "12px", resize: "vertical", minHeight: "54px" }}
        />

        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "11px",
            color: branchProtected ? "var(--color-fg-muted)" : "var(--color-fg-default)",
            cursor: branchProtected ? "not-allowed" : "pointer",
            userSelect: "none",
          }}
        >
          <input
            type="checkbox"
            checked={amend}
            onChange={(e) => setAmend(e.target.checked)}
            disabled={branchProtected || isCommitting}
            style={{ margin: 0 }}
          />
          <span>Amend last commit</span>
        </label>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={
            branchProtected ||
            isCommitting ||
            hasConflicts ||
            commitSummary.trim().length === 0 ||
            (stagedCount === 0 && !amend)
          }
          onClick={handleCommit}
          style={{ fontSize: "11px", opacity: branchProtected ? 0.5 : 1 }}
          title={
            branchProtected
              ? "Commits to protected branches are disabled"
              : stagedCount === 0 && !amend
                ? "Stage at least one file or check Amend last commit"
                : undefined
          }
        >
          {isCommitting
            ? "Committing..."
            : amend
              ? `Amend commit${stagedCount > 0 ? ` (+${stagedCount})` : ""}`
              : `Commit (${stagedCount}) to ${currentBranch || "branch"}`}
        </button>
      </div>
    </div>
  );
}
