"use client";

import React, { useCallback, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

export interface FileNode {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  children?: FileNode[];
  childrenLoaded?: boolean;
}

interface FileTreeProps {
  tree: FileNode[];
  selectedFile: string | null;
  onSelectFile: (relativePath: string) => void;
  onExpandDirectory?: (relativePath: string) => Promise<void> | void;
}

interface FlatRow {
  node: FileNode;
  level: number;
}

function flattenVisible(tree: FileNode[], expanded: Set<string>, level = 0): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const node of tree) {
    rows.push({ node, level });
    if (node.isDirectory && expanded.has(node.relativePath) && node.children?.length) {
      rows.push(...flattenVisible(node.children, expanded, level + 1));
    }
  }
  return rows;
}

function updateNodeChildren(
  nodes: FileNode[],
  relativePath: string,
  children: FileNode[]
): FileNode[] {
  return nodes.map((node) => {
    if (node.relativePath === relativePath) {
      return { ...node, children, childrenLoaded: true };
    }
    if (node.children?.length) {
      return { ...node, children: updateNodeChildren(node.children, relativePath, children) };
    }
    return node;
  });
}

const ROW_HEIGHT = 28;

export default function FileTree({
  tree,
  selectedFile,
  onSelectFile,
  onExpandDirectory,
}: FileTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [localTree, setLocalTree] = useState<FileNode[]>(tree);
  const parentRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef<Set<string>>(new Set());

  React.useEffect(() => {
    setLocalTree(tree);
  }, [tree]);

  const rows = useMemo(() => flattenVisible(localTree, expanded), [localTree, expanded]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const ensureChildren = useCallback(
    async (relativePath: string) => {
      if (loadingRef.current.has(relativePath)) return;
      loadingRef.current.add(relativePath);
      try {
        if (onExpandDirectory) {
          await onExpandDirectory(relativePath);
          return;
        }
        const res = await fetch(
          `/api/workspace/files?path=${encodeURIComponent(relativePath)}`
        );
        const data = await res.json();
        if (!res.ok) return;
        const children = (data.children as FileNode[]) || [];
        setLocalTree((prev) => updateNodeChildren(prev, relativePath, children));
      } finally {
        loadingRef.current.delete(relativePath);
      }
    },
    [onExpandDirectory]
  );

  const toggleExpand = useCallback(
    async (node: FileNode) => {
      const path = node.relativePath;
      const willExpand = !expanded.has(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      if (willExpand && !node.childrenLoaded) {
        await ensureChildren(path);
      }
    },
    [expanded, ensureChildren]
  );

  const handleRowClick = useCallback(
    (node: FileNode) => {
      if (node.isDirectory) {
        void toggleExpand(node);
      } else {
        onSelectFile(node.relativePath);
      }
    },
    [onSelectFile, toggleExpand]
  );

  const focusRowByIndex = useCallback(
    (targetIndex: number) => {
      if (targetIndex < 0 || targetIndex >= rows.length) return;
      virtualizer.scrollToIndex(targetIndex);
      requestAnimationFrame(() => {
        const el = parentRef.current?.querySelector<HTMLElement>(`[data-row-index="${targetIndex}"]`);
        el?.focus();
      });
    },
    [rows.length, virtualizer]
  );

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent, node: FileNode, rowIndex: number, level: number) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleRowClick(node);
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (rowIndex < rows.length - 1) {
          focusRowByIndex(rowIndex + 1);
        }
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (rowIndex > 0) {
          focusRowByIndex(rowIndex - 1);
        }
        return;
      }

      if (e.key === "ArrowRight") {
        e.preventDefault();
        if (node.isDirectory) {
          const isOpen = expanded.has(node.relativePath);
          if (!isOpen) {
            void toggleExpand(node);
          } else if (rowIndex < rows.length - 1 && rows[rowIndex + 1].level > level) {
            focusRowByIndex(rowIndex + 1);
          }
        }
        return;
      }

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (node.isDirectory && expanded.has(node.relativePath)) {
          void toggleExpand(node);
        } else if (level > 0) {
          // Find parent row with level = level - 1
          for (let i = rowIndex - 1; i >= 0; i--) {
            if (rows[i].level === level - 1) {
              focusRowByIndex(i);
              break;
            }
          }
        }
        return;
      }
    },
    [expanded, handleRowClick, rows, toggleExpand, focusRowByIndex]
  );

  const handleContextMenu = useCallback(
    async (e: React.MouseEvent, node: FileNode) => {
      e.preventDefault();
      if (!window.electron?.showContextMenu) return;

      const items = node.isDirectory
        ? [
            { id: "toggle", label: expanded.has(node.relativePath) ? "Collapse Folder" : "Expand Folder" },
            { type: "separator" as const },
            { id: "reveal", label: "Reveal in Finder" },
            { id: "copy-rel-path", label: "Copy Relative Path" },
            { type: "separator" as const },
            { id: "open-vscode", label: "Open in VS Code" },
            { id: "open-cursor", label: "Open in Cursor" },
          ]
        : [
            { id: "open", label: "Open in Editor" },
            { type: "separator" as const },
            { id: "reveal", label: "Reveal in Finder" },
            { id: "copy-rel-path", label: "Copy Relative Path" },
            { type: "separator" as const },
            { id: "open-vscode", label: "Open with VS Code" },
            { id: "open-cursor", label: "Open with Cursor" },
            { id: "open-xcode", label: "Open with Xcode" },
          ];

      const action = await window.electron.showContextMenu(items);
      if (!action) return;

      if (action === "open") {
        onSelectFile(node.relativePath);
      } else if (action === "toggle") {
        void toggleExpand(node);
      } else if (action === "reveal") {
        void window.electron.revealInFinder?.(node.relativePath);
      } else if (action === "copy-rel-path") {
        void navigator.clipboard?.writeText(node.relativePath);
      } else if (action === "open-vscode") {
        void fetch("/api/workspace/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "ide", ide: "vscode", file: node.relativePath }),
        });
      } else if (action === "open-cursor") {
        void fetch("/api/workspace/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "ide", ide: "codex", file: node.relativePath }),
        });
      } else if (action === "open-xcode") {
        void fetch("/api/workspace/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "xcode", file: node.relativePath }),
        });
      }
    },
    [expanded, onSelectFile, toggleExpand]
  );

  return (
    <div
      ref={parentRef}
      role="tree"
      aria-label="Workspace files"
      style={{ padding: "8px", overflowY: "auto", height: "100%", fontSize: "13px" }}
    >
      <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const { node, level } = rows[virtualRow.index];
          const isSelected = selectedFile === node.relativePath;
          const isOpen = expanded.has(node.relativePath);

          return (
            <div
              key={node.relativePath}
              data-row-index={virtualRow.index}
              role="treeitem"
              aria-expanded={node.isDirectory ? isOpen : undefined}
              aria-selected={isSelected}
              tabIndex={0}
              onClick={() => handleRowClick(node)}
              onContextMenu={(e) => handleContextMenu(e, node)}
              onKeyDown={(e) => handleRowKeyDown(e, node, virtualRow.index, level)}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
                display: "flex",
                alignItems: "center",
                padding: "4px 8px",
                paddingLeft: `${level * 16 + 8}px`,
                borderRadius: "4px",
                cursor: "pointer",
                backgroundColor: isSelected ? "var(--color-bg-active)" : "transparent",
                color: isSelected ? "var(--color-accent-fg)" : "var(--color-fg-default)",
                fontWeight: isSelected ? "600" : "normal",
                fontSize: "13px",
                userSelect: "none",
                boxSizing: "border-box",
              }}
            >
              {node.isDirectory ? (
                <span style={{ marginRight: "6px", display: "flex", alignItems: "center", width: "16px" }}>
                  {isOpen ? (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--color-fg-muted)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  ) : (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--color-fg-muted)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                  )}
                </span>
              ) : (
                <span style={{ marginRight: "6px", display: "flex", alignItems: "center", width: "16px" }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--color-fg-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                    <polyline points="14 2 14 8 20 8" />
                  </svg>
                </span>
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {node.name}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
