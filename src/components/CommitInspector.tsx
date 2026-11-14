"use client";

import { useEffect, useState } from "react";
import type { DiffLine } from "@/lib/git";
import Loader from "@/components/Loader";
import Icon from "@/components/ui/Icon";

interface CommitChangedFile {
  path: string;
  status: string;
}

interface CommitInspectorProps {
  commitHash: string;
  onClose?: () => void;
}

function fileBadgeColor(status: string): string {
  switch (status) {
    case "A":
      return "var(--color-success-fg)";
    case "D":
      return "var(--color-danger-fg)";
    case "R":
    case "C":
      return "var(--color-accent-fg)";
    default:
      return "var(--color-attention-fg)";
  }
}

export default function CommitInspector({ commitHash, onClose }: CommitInspectorProps) {
  const [files, setFiles] = useState<CommitChangedFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffLines, setDiffLines] = useState<DiffLine[]>([]);
  const [isLoadingFiles, setIsLoadingFiles] = useState(true);
  const [isLoadingDiff, setIsLoadingDiff] = useState(false);

  useEffect(() => {
    let active = true;
    setIsLoadingFiles(true);
    setFiles([]);
    setSelectedFile(null);
    setDiffLines([]);

    fetch(`/api/workspace/git?action=commit-files&commit=${encodeURIComponent(commitHash)}`)
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data.files) ? (data.files as CommitChangedFile[]) : [];
        setFiles(list);
        if (list.length > 0) {
          setSelectedFile(list[0].path);
        }
      })
      .catch(() => {
        if (active) setFiles([]);
      })
      .finally(() => {
        if (active) setIsLoadingFiles(false);
      });

    return () => {
      active = false;
    };
  }, [commitHash]);

  useEffect(() => {
    if (!selectedFile) {
      setDiffLines([]);
      return;
    }

    let active = true;
    setIsLoadingDiff(true);
    fetch(
      `/api/workspace/git?action=diff&commit=${encodeURIComponent(commitHash)}&file=${encodeURIComponent(selectedFile)}`
    )
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        setDiffLines(Array.isArray(data.diff) ? (data.diff as DiffLine[]) : []);
      })
      .catch(() => {
        if (active) setDiffLines([]);
      })
      .finally(() => {
        if (active) setIsLoadingDiff(false);
      });

    return () => {
      active = false;
    };
  }, [commitHash, selectedFile]);

  return (
    <div
      style={{
        marginTop: "8px",
        borderRadius: "8px",
        border: "1px solid var(--color-border-default)",
        backgroundColor: "var(--surface-panel)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 12px",
          borderBottom: "1px solid var(--color-border-default)",
          backgroundColor: "var(--surface-elevated)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Icon name="git-commit" size={14} style={{ color: "var(--color-accent-fg)" }} />
          <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--color-fg-default)" }}>
            Commit {commitHash.slice(0, 7)}
          </span>
          <span style={{ fontSize: "11px", color: "var(--color-fg-muted)" }}>
            {isLoadingFiles ? "Loading files..." : `${files.length} changed file${files.length === 1 ? "" : "s"}`}
          </span>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close commit inspector"
            style={{
              background: "none",
              border: "none",
              color: "var(--color-fg-muted)",
              cursor: "pointer",
              padding: "2px 4px",
              display: "inline-flex",
              alignItems: "center",
            }}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>

      {isLoadingFiles ? (
        <div style={{ display: "flex", justifyContent: "center", padding: "20px" }}>
          <Loader size="sm" label="Loading changed files" />
        </div>
      ) : files.length === 0 ? (
        <div style={{ padding: "16px", fontSize: "12px", color: "var(--color-fg-muted)" }}>
          No file changes found in this commit.
        </div>
      ) : (
        <div style={{ display: "flex", height: "280px", minHeight: 0 }}>
          <div
            style={{
              width: "240px",
              flexShrink: 0,
              borderRight: "1px solid var(--color-border-default)",
              overflowY: "auto",
              padding: "6px",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            {files.map((f) => {
              const active = selectedFile === f.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => setSelectedFile(f.path)}
                  title={f.path}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "6px",
                    padding: "5px 8px",
                    borderRadius: "5px",
                    border: "none",
                    backgroundColor: active ? "var(--color-accent-subtle)" : "transparent",
                    color: active ? "var(--color-accent-fg)" : "var(--color-fg-default)",
                    cursor: "pointer",
                    textAlign: "left",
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
                    {f.path}
                  </span>
                  <span
                    style={{
                      fontSize: "10px",
                      fontWeight: 700,
                      fontFamily: "var(--font-mono)",
                      color: fileBadgeColor(f.status),
                      flexShrink: 0,
                    }}
                  >
                    {f.status}
                  </span>
                </button>
              );
            })}
          </div>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "auto",
              backgroundColor: "var(--color-bg-default)",
              fontFamily: "var(--font-mono)",
              fontSize: "11px",
              lineHeight: "19px",
            }}
          >
            {isLoadingDiff ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "24px" }}>
                <Loader size="sm" label="Loading diff" />
              </div>
            ) : diffLines.length === 0 ? (
              <div style={{ padding: "16px", color: "var(--color-fg-muted)" }}>
                No diff lines for this file.
              </div>
            ) : (
              <div style={{ minWidth: "max-content", padding: "4px 0" }}>
                {diffLines.map((line, idx) => {
                  if (line.type === "hunk") {
                    return (
                      <div
                        key={idx}
                        style={{
                          padding: "2px 10px",
                          backgroundColor: "var(--color-accent-subtle)",
                          color: "var(--color-accent-fg)",
                          borderTop: "1px solid var(--color-border-muted)",
                          borderBottom: "1px solid var(--color-border-muted)",
                          whiteSpace: "pre",
                        }}
                      >
                        {line.content}
                      </div>
                    );
                  }
                  const isAdded = line.type === "added";
                  const isRemoved = line.type === "removed";
                  return (
                    <div
                      key={idx}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        whiteSpace: "pre",
                        backgroundColor: isAdded
                          ? "var(--color-success-subtle)"
                          : isRemoved
                            ? "var(--color-danger-subtle)"
                            : "transparent",
                      }}
                    >
                      <span
                        style={{
                          width: "38px",
                          paddingRight: "6px",
                          textAlign: "right",
                          color: "var(--color-fg-subtle)",
                          userSelect: "none",
                          flexShrink: 0,
                        }}
                      >
                        {line.oldLineNumber ?? ""}
                      </span>
                      <span
                        style={{
                          width: "38px",
                          paddingRight: "6px",
                          textAlign: "right",
                          color: "var(--color-fg-subtle)",
                          borderRight: "1px solid var(--color-border-muted)",
                          userSelect: "none",
                          flexShrink: 0,
                        }}
                      >
                        {line.newLineNumber ?? ""}
                      </span>
                      <span
                        style={{
                          width: "18px",
                          textAlign: "center",
                          color: isAdded
                            ? "var(--color-success-fg)"
                            : isRemoved
                              ? "var(--color-danger-fg)"
                              : "var(--color-fg-muted)",
                          fontWeight: 700,
                          flexShrink: 0,
                        }}
                      >
                        {isAdded ? "+" : isRemoved ? "-" : " "}
                      </span>
                      <span style={{ paddingRight: "14px", color: "var(--color-fg-default)" }}>
                        {line.content}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
