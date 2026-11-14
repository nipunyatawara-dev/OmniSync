"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { DiffLine, GitCommit } from "@/lib/git";
import { showNativeAlert, showNativeConfirm } from "@/lib/nativeDialog";
import Tooltip from "@/components/Tooltip";
import Loader from "@/components/Loader";
import Icon from "@/components/ui/Icon";

export interface WorkingDiffTarget {
  path: string;
  staged: boolean;
}

interface DiffViewerProps {
  mode?: "history" | "working";
  selectedFile?: string | null;
  workingFile?: WorkingDiffTarget | null;
  refreshKey?: number;
  onPatchApplied?: () => void;
}

interface HunkMeta {
  patchText: string;
  canDiscardHunk: boolean;
}

type DiffRenderRow =
  | {
      kind: "hunk";
      content: string;
      patchText: string;
      canDiscardHunk: boolean;
    }
  | {
      kind: "unified-line";
      line: DiffLine;
    }
  | {
      kind: "split-line";
      left: DiffLine | null;
      right: DiffLine | null;
    };

function buildHunkPatch(filePath: string, hunkHeader: string, bodyLines: DiffLine[]): HunkMeta {
  const isNewFile = hunkHeader.startsWith("@@ -0,0 ");
  const isDeletedFile = /^@@ -\d+(?:,\d+)? \+0,0 @@/.test(hunkHeader);
  const oldHeader = isNewFile ? "--- /dev/null" : `--- a/${filePath}`;
  const newHeader = isDeletedFile ? "+++ /dev/null" : `+++ b/${filePath}`;

  const patchLines: string[] = [oldHeader, newHeader, hunkHeader];
  for (const line of bodyLines) {
    if (line.type === "added") {
      patchLines.push(`+${line.content}`);
    } else if (line.type === "removed") {
      patchLines.push(`-${line.content}`);
    } else if (line.type === "normal") {
      patchLines.push(` ${line.content}`);
    }
  }
  return {
    patchText: `${patchLines.join("\n")}\n`,
    canDiscardHunk: !isNewFile,
  };
}

function buildRenderRows(
  lines: DiffLine[],
  filePath: string,
  viewMode: "unified" | "split"
): DiffRenderRow[] {
  if (lines.length === 0) return [];

  const groups: Array<{ header: DiffLine | null; body: DiffLine[] }> = [];
  for (const line of lines) {
    if (line.type === "hunk") {
      groups.push({ header: line, body: [] });
    } else {
      if (groups.length === 0) {
        groups.push({ header: null, body: [] });
      }
      groups[groups.length - 1].body.push(line);
    }
  }

  const rows: DiffRenderRow[] = [];
  for (const group of groups) {
    if (group.header) {
      const meta = buildHunkPatch(filePath, group.header.content, group.body);
      rows.push({
        kind: "hunk",
        content: group.header.content,
        patchText: meta.patchText,
        canDiscardHunk: meta.canDiscardHunk,
      });
    }

    if (viewMode === "unified") {
      for (const line of group.body) {
        rows.push({ kind: "unified-line", line });
      }
    } else {
      let i = 0;
      while (i < group.body.length) {
        const cur = group.body[i];
        if (cur.type === "normal") {
          rows.push({ kind: "split-line", left: cur, right: cur });
          i += 1;
          continue;
        }

        const removedRun: DiffLine[] = [];
        while (i < group.body.length && group.body[i].type === "removed") {
          removedRun.push(group.body[i]);
          i += 1;
        }
        const addedRun: DiffLine[] = [];
        while (i < group.body.length && group.body[i].type === "added") {
          addedRun.push(group.body[i]);
          i += 1;
        }
        const pairCount = Math.max(removedRun.length, addedRun.length);
        for (let p = 0; p < pairCount; p += 1) {
          rows.push({
            kind: "split-line",
            left: removedRun[p] ?? null,
            right: addedRun[p] ?? null,
          });
        }
      }
    }
  }

  return rows;
}

export default function DiffViewer({
  mode = "history",
  selectedFile = null,
  workingFile = null,
  refreshKey = 0,
  onPatchApplied,
}: DiffViewerProps) {
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  const [diffLines, setDiffLines] = useState<DiffLine[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isLoadingDiff, setIsLoadingDiff] = useState(false);
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [isApplyingPatch, setIsApplyingPatch] = useState(false);

  const lastFetchedDiffRef = useRef<string | null>(null);

  // History-mode collapse & resize states
  const [isTimelineCollapsed, setIsTimelineCollapsed] = useState(false);
  const [isDiffCollapsed, setIsDiffCollapsed] = useState(false);
  const [timelineHeight, setTimelineHeight] = useState(240);
  const [isResizingTimeline, setIsResizingTimeline] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const activeFilePath =
    mode === "working" ? (workingFile?.path ?? null) : selectedFile;

  // Vertical timeline resizing in history mode
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizingTimeline || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const relativeY = e.clientY - rect.top;
      if (relativeY > 90 && relativeY < rect.height - 120) {
        setTimelineHeight(relativeY);
      }
    };

    const handleMouseUp = () => setIsResizingTimeline(false);

    if (isResizingTimeline) {
      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    }

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizingTimeline]);

  // History mode: fetch commits for selected file
  useEffect(() => {
    if (mode !== "history") return;
    if (!selectedFile) {
      setCommits([]);
      setSelectedCommit(null);
      setDiffLines([]);
      lastFetchedDiffRef.current = null;
      return;
    }

    let isMounted = true;
    const fetchHistory = async () => {
      setIsLoadingHistory(true);
      setCommits([]);
      setSelectedCommit(null);
      setDiffLines([]);
      lastFetchedDiffRef.current = null;
      try {
        const res = await fetch(
          `/api/workspace/git?action=commits&file=${encodeURIComponent(selectedFile)}`
        );
        const data = await res.json();
        if (!isMounted) return;
        const list = Array.isArray(data.commits) ? (data.commits as GitCommit[]) : [];
        setCommits(list);
        if (list.length > 0) {
          setSelectedCommit(list[0].hash);
        }
      } catch {
        // Ignore transient history errors
      } finally {
        if (isMounted) setIsLoadingHistory(false);
      }
    };

    void fetchHistory();
    return () => {
      isMounted = false;
    };
  }, [mode, selectedFile]);

  // History mode: fetch diff for selected commit + file
  useEffect(() => {
    if (mode !== "history") return;
    if (!selectedFile || !selectedCommit) {
      setDiffLines([]);
      return;
    }

    const fetchKey = `${selectedFile}::${selectedCommit}`;
    if (lastFetchedDiffRef.current === fetchKey) return;
    lastFetchedDiffRef.current = fetchKey;

    let isMounted = true;
    const fetchDiff = async () => {
      setIsLoadingDiff(true);
      try {
        const res = await fetch(
          `/api/workspace/git?action=diff&file=${encodeURIComponent(selectedFile)}&commit=${encodeURIComponent(selectedCommit)}`
        );
        const data = await res.json();
        if (isMounted) {
          setDiffLines(Array.isArray(data.diff) ? (data.diff as DiffLine[]) : []);
        }
      } catch {
        if (isMounted) setDiffLines([]);
      } finally {
        if (isMounted) setIsLoadingDiff(false);
      }
    };

    void fetchDiff();
    return () => {
      isMounted = false;
    };
  }, [mode, selectedFile, selectedCommit]);

  const loadWorkingDiff = useCallback(async () => {
    if (mode !== "working" || !workingFile) {
      if (mode === "working") setDiffLines([]);
      return;
    }

    setIsLoadingDiff(true);
    try {
      const scope = workingFile.staged ? "staged" : "unstaged";
      const res = await fetch(
        `/api/workspace/git?action=working-diff&file=${encodeURIComponent(workingFile.path)}&scope=${scope}`
      );
      const data = await res.json();
      setDiffLines(Array.isArray(data.diff) ? (data.diff as DiffLine[]) : []);
    } catch {
      setDiffLines([]);
    } finally {
      setIsLoadingDiff(false);
    }
  }, [mode, workingFile]);

  useEffect(() => {
    if (mode !== "working") return;
    void loadWorkingDiff();
  }, [mode, loadWorkingDiff, refreshKey]);

  const handleApplyHunk = async (
    patchText: string,
    patchMode: "stage-hunk" | "unstage-hunk" | "discard-hunk"
  ) => {
    if (isApplyingPatch) return;
    if (patchMode === "discard-hunk") {
      const confirmed = await showNativeConfirm(
        "Discard Hunk?",
        "Revert all changes inside this hunk? This cannot be undone.",
        "Discard Hunk"
      );
      if (!confirmed) return;
    }

    setIsApplyingPatch(true);
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply-patch",
          patch: patchText,
          mode: patchMode,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        void showNativeAlert("Hunk Action Failed", data.error || "Failed to apply hunk patch.", "error");
        return;
      }
      await loadWorkingDiff();
      onPatchApplied?.();
    } catch (e: unknown) {
      void showNativeAlert("Hunk Action Failed", e instanceof Error ? e.message : String(e), "error");
    } finally {
      setIsApplyingPatch(false);
    }
  };

  const rows = useMemo(
    () => buildRenderRows(diffLines, activeFilePath || "file", viewMode),
    [diffLines, activeFilePath, viewMode]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === "hunk" ? 30 : 22),
    overscan: 24,
  });

  if (mode === "history" && !selectedFile) {
    return (
      <div
        style={{
          padding: "24px",
          color: "var(--color-fg-muted)",
          fontSize: "13px",
          textAlign: "center",
        }}
      >
        Select a file in the explorer to view its commit history and diff.
      </div>
    );
  }

  if (mode === "working" && !workingFile) {
    return (
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "32px",
          gap: "10px",
          color: "var(--color-fg-muted)",
          textAlign: "center",
        }}
      >
        <Icon name="file-diff" size={28} />
        <div style={{ fontSize: "14px", fontWeight: 600, color: "var(--color-fg-default)" }}>
          No changed file selected
        </div>
        <div style={{ fontSize: "12px", maxWidth: "340px" }}>
          Click any modified, added, or untracked file in the Changes list on the left to inspect its diff and stage or discard individual hunks.
        </div>
      </div>
    );
  }

  const renderDiffBody = () => {
    if (isLoadingDiff) {
      return (
        <div style={{ display: "flex", justifyContent: "center", padding: "32px" }}>
          <Loader size="md" label="Loading diff" />
        </div>
      );
    }

    if (rows.length === 0) {
      return (
        <div
          style={{
            fontSize: "12px",
            color: "var(--color-fg-muted)",
            padding: "24px",
            textAlign: "center",
          }}
        >
          {mode === "working"
            ? "No textual diff found for this selection (clean or empty change)."
            : "No changes recorded in this commit for this file."}
        </div>
      );
    }

    const virtualItems = virtualizer.getVirtualItems();

    return (
      <div
        ref={scrollRef}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          fontFamily: "var(--font-mono)",
          fontSize: "12px",
          lineHeight: "20px",
          backgroundColor: "var(--color-bg-default)",
        }}
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: "100%",
            minWidth: viewMode === "split" ? "760px" : "max-content",
            position: "relative",
          }}
        >
          {virtualItems.map((vItem) => {
            const row = rows[vItem.index];
            if (!row) return null;

            if (row.kind === "hunk") {
              return (
                <div
                  key={`hunk-${vItem.index}`}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    padding: "0 10px",
                    backgroundColor: "var(--color-accent-subtle)",
                    borderTop: "1px solid var(--color-border-muted)",
                    borderBottom: "1px solid var(--color-border-muted)",
                    color: "var(--color-accent-fg)",
                    fontSize: "11px",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {row.content}
                  </span>
                  {mode === "working" && workingFile && (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                      {workingFile.staged ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={isApplyingPatch}
                          onClick={() => void handleApplyHunk(row.patchText, "unstage-hunk")}
                          style={{ fontSize: "10px", padding: "1px 8px", height: "20px" }}
                        >
                          Unstage Hunk
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isApplyingPatch}
                            onClick={() => void handleApplyHunk(row.patchText, "stage-hunk")}
                            style={{ fontSize: "10px", padding: "1px 8px", height: "20px" }}
                          >
                            Stage Hunk
                          </button>
                          {row.canDiscardHunk && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={isApplyingPatch}
                              onClick={() => void handleApplyHunk(row.patchText, "discard-hunk")}
                              style={{ fontSize: "10px", padding: "1px 8px", height: "20px" }}
                            >
                              Discard Hunk
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            if (row.kind === "unified-line") {
              const line = row.line;
              const isAdded = line.type === "added";
              const isRemoved = line.type === "removed";
              const bg = isAdded
                ? "var(--color-success-subtle)"
                : isRemoved
                  ? "var(--color-danger-subtle)"
                  : "transparent";
              const prefix = isAdded ? "+" : isRemoved ? "-" : " ";
              const prefixColor = isAdded
                ? "var(--color-success-fg)"
                : isRemoved
                  ? "var(--color-danger-fg)"
                  : "var(--color-fg-muted)";

              return (
                <div
                  key={`u-${vItem.index}`}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    minWidth: "100%",
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`,
                    display: "flex",
                    alignItems: "center",
                    backgroundColor: bg,
                    whiteSpace: "pre",
                  }}
                >
                  <span
                    style={{
                      width: "42px",
                      paddingRight: "6px",
                      textAlign: "right",
                      color: "var(--color-fg-subtle)",
                      userSelect: "none",
                      flexShrink: 0,
                      fontSize: "11px",
                    }}
                  >
                    {line.oldLineNumber ?? ""}
                  </span>
                  <span
                    style={{
                      width: "42px",
                      paddingRight: "8px",
                      textAlign: "right",
                      color: "var(--color-fg-subtle)",
                      borderRight: "1px solid var(--color-border-muted)",
                      userSelect: "none",
                      flexShrink: 0,
                      fontSize: "11px",
                    }}
                  >
                    {line.newLineNumber ?? ""}
                  </span>
                  <span
                    style={{
                      width: "20px",
                      textAlign: "center",
                      color: prefixColor,
                      fontWeight: 700,
                      userSelect: "none",
                      flexShrink: 0,
                    }}
                  >
                    {prefix}
                  </span>
                  <span style={{ paddingRight: "16px", color: "var(--color-fg-default)" }}>
                    {line.content}
                  </span>
                </div>
              );
            }

            // Split side-by-side line
            const renderHalf = (side: DiffLine | null, sideKind: "old" | "new") => {
              if (!side) {
                return (
                  <div
                    style={{
                      flex: 1,
                      minWidth: "360px",
                      height: "100%",
                      backgroundColor: "var(--surface-sunken)",
                      borderRight: sideKind === "old" ? "1px solid var(--color-border-default)" : "none",
                    }}
                  />
                );
              }
              const isAdded = side.type === "added";
              const isRemoved = side.type === "removed";
              const bg = isAdded
                ? "var(--color-success-subtle)"
                : isRemoved
                  ? "var(--color-danger-subtle)"
                  : "transparent";
              const lineNo =
                sideKind === "old" ? side.oldLineNumber ?? side.lineNumber : side.newLineNumber ?? side.lineNumber;
              const prefix = isAdded ? "+" : isRemoved ? "-" : " ";
              const prefixColor = isAdded
                ? "var(--color-success-fg)"
                : isRemoved
                  ? "var(--color-danger-fg)"
                  : "var(--color-fg-muted)";

              return (
                <div
                  style={{
                    flex: 1,
                    minWidth: "360px",
                    height: "100%",
                    display: "flex",
                    alignItems: "center",
                    backgroundColor: bg,
                    borderRight: sideKind === "old" ? "1px solid var(--color-border-default)" : "none",
                    overflow: "hidden",
                    whiteSpace: "pre",
                  }}
                >
                  <span
                    style={{
                      width: "44px",
                      paddingRight: "8px",
                      textAlign: "right",
                      color: "var(--color-fg-subtle)",
                      borderRight: "1px solid var(--color-border-muted)",
                      userSelect: "none",
                      flexShrink: 0,
                      fontSize: "11px",
                    }}
                  >
                    {lineNo ?? ""}
                  </span>
                  <span
                    style={{
                      width: "18px",
                      textAlign: "center",
                      color: prefixColor,
                      fontWeight: 700,
                      userSelect: "none",
                      flexShrink: 0,
                    }}
                  >
                    {prefix}
                  </span>
                  <span style={{ paddingRight: "12px", color: "var(--color-fg-default)" }}>
                    {side.content}
                  </span>
                </div>
              );
            };

            return (
              <div
                key={`s-${vItem.index}`}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  height: `${vItem.size}px`,
                  transform: `translateY(${vItem.start}px)`,
                  display: "flex",
                  alignItems: "stretch",
                }}
              >
                {renderHalf(row.left, "old")}
                {renderHalf(row.right, "new")}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  if (mode === "working" && workingFile) {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "8px 14px",
            borderBottom: "1px solid var(--color-border-default)",
            backgroundColor: "var(--surface-panel)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <Icon name="file-diff" size={14} />
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: "12px",
                fontWeight: 600,
                color: "var(--color-fg-default)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={workingFile.path}
            >
              {workingFile.path}
            </span>
            <span
              style={{
                fontSize: "10px",
                fontWeight: 600,
                padding: "1px 6px",
                borderRadius: "999px",
                backgroundColor: workingFile.staged
                  ? "var(--color-success-subtle)"
                  : "var(--color-attention-subtle)",
                color: workingFile.staged
                  ? "var(--color-success-fg)"
                  : "var(--color-attention-fg)",
                flexShrink: 0,
              }}
            >
              {workingFile.staged ? "Staged" : "Unstaged"}
            </span>
          </div>

          <div
            style={{
              display: "inline-flex",
              borderRadius: "6px",
              border: "1px solid var(--color-border-default)",
              overflow: "hidden",
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={() => setViewMode("unified")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "3px 8px",
                fontSize: "11px",
                fontWeight: 500,
                border: "none",
                cursor: "pointer",
                backgroundColor:
                  viewMode === "unified" ? "var(--color-accent-subtle)" : "transparent",
                color:
                  viewMode === "unified" ? "var(--color-accent-fg)" : "var(--color-fg-muted)",
              }}
            >
              <Icon name="rows-2" size={12} />
              <span>Unified</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("split")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "3px 8px",
                fontSize: "11px",
                fontWeight: 500,
                border: "none",
                borderLeft: "1px solid var(--color-border-default)",
                cursor: "pointer",
                backgroundColor:
                  viewMode === "split" ? "var(--color-accent-subtle)" : "transparent",
                color:
                  viewMode === "split" ? "var(--color-accent-fg)" : "var(--color-fg-muted)",
              }}
            >
              <Icon name="columns-2" size={12} />
              <span>Split</span>
            </button>
          </div>
        </div>

        {renderDiffBody()}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}
    >
      {/* File History Timeline */}
      <div
        style={{
          height: isTimelineCollapsed
            ? "40px"
            : isDiffCollapsed
              ? "calc(100% - 40px)"
              : `${timelineHeight}px`,
          display: "flex",
          flexDirection: "column",
          borderBottom: isTimelineCollapsed ? "none" : "1px solid var(--color-border-default)",
          padding: isTimelineCollapsed ? "0 12px" : "8px 12px 12px 12px",
          transition: isResizingTimeline ? "none" : "height 0.2s cubic-bezier(0.2, 0, 0, 1)",
          flexShrink: 0,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            height: isTimelineCollapsed ? "40px" : "24px",
            marginBottom: isTimelineCollapsed ? 0 : "8px",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            onClick={() => setIsTimelineCollapsed(!isTimelineCollapsed)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
            }}
          >
            <Icon name="history" size={14} style={{ color: "var(--color-fg-muted)" }} />
            <span
              style={{
                fontSize: "12px",
                fontWeight: 600,
                color: "var(--color-fg-muted)",
                letterSpacing: "0.02em",
              }}
            >
              FILE COMMIT HISTORY ({commits.length})
            </span>
          </button>

          <Tooltip
            content={isTimelineCollapsed ? "Expand History Panel" : "Collapse History Panel"}
            position="left"
          >
            <button
              type="button"
              onClick={() => setIsTimelineCollapsed(!isTimelineCollapsed)}
              aria-label={isTimelineCollapsed ? "Expand History Panel" : "Collapse History Panel"}
              style={{
                background: "none",
                border: "none",
                color: "var(--color-fg-muted)",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "4px",
                borderRadius: "4px",
              }}
            >
              <Icon name={isTimelineCollapsed ? "expand_more" : "expand_less"} size={16} />
            </button>
          </Tooltip>
        </div>

        {!isTimelineCollapsed && (
          <div style={{ flex: 1, overflowY: "auto" }}>
            {isLoadingHistory ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "16px" }}>
                <Loader size="sm" label="Loading commit history" />
              </div>
            ) : commits.length === 0 ? (
              <div style={{ fontSize: "12px", color: "var(--color-fg-muted)", padding: "8px" }}>
                No commit history found for this file.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {commits.map((commit) => (
                  <button
                    key={commit.hash}
                    type="button"
                    onClick={() => setSelectedCommit(commit.hash)}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      padding: "8px",
                      borderRadius: "6px",
                      border: `1px solid ${selectedCommit === commit.hash ? "var(--color-accent-emphasis)" : "var(--color-border-default)"}`,
                      backgroundColor:
                        selectedCommit === commit.hash
                          ? "var(--color-accent-subtle)"
                          : "var(--surface-panel)",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        gap: "8px",
                        marginBottom: "4px",
                      }}
                    >
                      <span
                        style={{
                          fontWeight: 600,
                          color: "var(--color-fg-default)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {commit.subject}
                      </span>
                      <span
                        style={{
                          fontFamily: "var(--font-mono)",
                          fontSize: "10px",
                          color: "var(--color-fg-muted)",
                          flexShrink: 0,
                        }}
                      >
                        {commit.hash.slice(0, 7)}
                      </span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: "11px",
                        color: "var(--color-fg-muted)",
                      }}
                    >
                      <span>{commit.author}</span>
                      <span>{new Date(commit.date).toLocaleDateString()}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Horizontal resizer */}
      {!isTimelineCollapsed && !isDiffCollapsed && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize commit history panel"
          tabIndex={0}
          onMouseDown={(e) => {
            e.preventDefault();
            setIsResizingTimeline(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setTimelineHeight((h) => Math.max(90, h - 20));
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setTimelineHeight((h) => h + 20);
            }
          }}
          style={{
            height: "4px",
            cursor: "row-resize",
            backgroundColor: isResizingTimeline ? "var(--color-accent-fg)" : "transparent",
            borderTop: "1px solid var(--color-border-default)",
            borderBottom: "1px solid var(--color-border-default)",
            flexShrink: 0,
          }}
        />
      )}

      {/* Diff Analyzer (Bottom Half) */}
      <div
        style={{
          flex: isDiffCollapsed ? 0 : 1,
          minHeight: isDiffCollapsed ? "40px" : 0,
          height: isDiffCollapsed ? "40px" : "auto",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            height: "40px",
            padding: "0 12px",
            borderBottom: isDiffCollapsed ? "none" : "1px solid var(--color-border-default)",
            backgroundColor: "var(--surface-panel)",
            flexShrink: 0,
            gap: "8px",
          }}
        >
          <button
            type="button"
            onClick={() => setIsDiffCollapsed(!isDiffCollapsed)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
            }}
          >
            <Icon name="file-diff" size={14} style={{ color: "var(--color-fg-muted)" }} />
            <span
              style={{
                fontSize: "12px",
                fontWeight: 600,
                color: "var(--color-fg-muted)",
                letterSpacing: "0.02em",
              }}
            >
              DIFF {selectedCommit ? `(${selectedCommit.slice(0, 7)})` : ""}
            </span>
          </button>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {!isDiffCollapsed && (
              <div
                style={{
                  display: "inline-flex",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  overflow: "hidden",
                }}
              >
                <button
                  type="button"
                  onClick={() => setViewMode("unified")}
                  style={{
                    padding: "2px 6px",
                    fontSize: "10px",
                    border: "none",
                    cursor: "pointer",
                    backgroundColor:
                      viewMode === "unified" ? "var(--color-accent-subtle)" : "transparent",
                    color:
                      viewMode === "unified" ? "var(--color-accent-fg)" : "var(--color-fg-muted)",
                  }}
                >
                  Unified
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("split")}
                  style={{
                    padding: "2px 6px",
                    fontSize: "10px",
                    border: "none",
                    borderLeft: "1px solid var(--color-border-default)",
                    cursor: "pointer",
                    backgroundColor:
                      viewMode === "split" ? "var(--color-accent-subtle)" : "transparent",
                    color:
                      viewMode === "split" ? "var(--color-accent-fg)" : "var(--color-fg-muted)",
                  }}
                >
                  Split
                </button>
              </div>
            )}
            <Tooltip
              content={isDiffCollapsed ? "Expand Diff Panel" : "Collapse Diff Panel"}
              position="left"
            >
              <button
                type="button"
                onClick={() => setIsDiffCollapsed(!isDiffCollapsed)}
                style={{
                  background: "none",
                  border: "none",
                  color: "var(--color-fg-muted)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  padding: "4px",
                  borderRadius: "4px",
                }}
              >
                <Icon name={isDiffCollapsed ? "expand_more" : "expand_less"} size={16} />
              </button>
            </Tooltip>
          </div>
        </div>

        {!isDiffCollapsed && renderDiffBody()}
      </div>
    </div>
  );
}
