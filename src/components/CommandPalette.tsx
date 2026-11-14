"use client";

import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { FileNode } from "@/components/FileTree";
import { Icon } from "@/components/ui/Icon";
import { applyThemeMode } from "@/lib/accentTheme";
import type { DashboardTab } from "@/types/dashboard";

type IconName = ComponentProps<typeof Icon>["name"];

interface CommandItem {
  id: string;
  label: string;
  category: string;
  icon: IconName;
  shortcut?: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  branches: string[];
  currentBranch: string;
  fileTree: FileNode[];
  onSwitchTab: (tab: DashboardTab) => void;
  onGitSync: (action: "fetch" | "pull" | "push") => void;
  onSwitchBranch: (branch: string) => Promise<void>;
  onToggleTerminal: () => void;
  onToggleRunner: () => void;
  onOpenIde: () => void;
  onOpenFile: (relativePath: string) => void;
  onSwitchWorkspaceSetup: () => void;
}

function flattenFiles(nodes: FileNode[], limit = 250): FileNode[] {
  const result: FileNode[] = [];
  const stack = [...nodes];
  while (stack.length > 0 && result.length < limit) {
    const node = stack.shift();
    if (!node) continue;
    if (node.isDirectory) {
      if (node.children && node.children.length > 0) {
        stack.unshift(...node.children);
      }
    } else {
      result.push(node);
    }
  }
  return result;
}

export default function CommandPalette({
  isOpen,
  onClose,
  branches,
  currentBranch,
  fileTree,
  onSwitchTab,
  onGitSync,
  onSwitchBranch,
  onToggleTerminal,
  onToggleRunner,
  onOpenIde,
  onOpenFile,
  onSwitchWorkspaceSetup,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) {
      setQuery("");
      setSelectedIndex(0);
      return;
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => clearTimeout(timer);
  }, [isOpen]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: "git-fetch",
        label: "Git: Fetch origin",
        category: "Git",
        icon: "refresh",
        keywords: "sync remote update",
        run: () => onGitSync("fetch"),
      },
      {
        id: "git-pull",
        label: "Git: Pull origin",
        category: "Git",
        icon: "arrow_downward",
        keywords: "sync download merge",
        run: () => onGitSync("pull"),
      },
      {
        id: "git-push",
        label: "Git: Push origin",
        category: "Git",
        icon: "arrow_upward",
        keywords: "sync upload publish",
        run: () => onGitSync("push"),
      },
      {
        id: "open-branch-switcher",
        label: "Git: Switch or Create Branch...",
        category: "Git",
        icon: "git-branch",
        shortcut: "⌘B",
        keywords: "checkout branch create",
        run: () => {
          window.dispatchEvent(new CustomEvent("omnisync:open-branch-switcher"));
        },
      },
      {
        id: "open-repo-switcher",
        label: "Repository: Switch Repository...",
        category: "Workspace",
        icon: "folder_open",
        shortcut: "⌘O",
        keywords: "profile switch workspace",
        run: () => {
          window.dispatchEvent(new CustomEvent("omnisync:open-repo-switcher"));
        },
      },
      {
        id: "setup-workspace",
        label: "Repository: Add or Clone Repository...",
        category: "Workspace",
        icon: "plus",
        keywords: "clone new folder setup",
        run: onSwitchWorkspaceSetup,
      },
      {
        id: "toggle-terminal",
        label: "View: Toggle Integrated Terminal",
        category: "View",
        icon: "terminal",
        shortcut: "⌃`",
        keywords: "shell pty console",
        run: onToggleTerminal,
      },
      {
        id: "toggle-runner",
        label: "Workspace: Start / Stop Dev Server",
        category: "Workspace",
        icon: "play",
        keywords: "run stop server preview",
        run: onToggleRunner,
      },
      {
        id: "open-ide",
        label: "Workspace: Open in External IDE",
        category: "Workspace",
        icon: "open_in_new",
        keywords: "vscode cursor editor zed",
        run: onOpenIde,
      },
      {
        id: "toggle-theme",
        label: "Appearance: Toggle Dark / Light Theme",
        category: "Settings",
        icon: "eye",
        keywords: "theme dark light mode",
        run: async () => {
          const isCurrentlyLight =
            document.documentElement.getAttribute("data-theme") === "light";
          const nextMode = isCurrentlyLight ? "dark" : "light";
          applyThemeMode(nextMode);
          localStorage.setItem("omnisync_global_theme_mode", nextMode);
          try {
            await fetch("/api/settings", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ themeMode: nextMode }),
            });
          } catch {
            // Ignore settings persistence errors from offline palette toggle
          }
        },
      },
      {
        id: "tab-workspace",
        label: "Go to Changes & Code Workspace",
        category: "Navigation",
        icon: "code",
        shortcut: "⌘1",
        run: () => onSwitchTab("workspace"),
      },
      {
        id: "tab-git",
        label: "Go to Git Sync & Commit History",
        category: "Navigation",
        icon: "git-merge",
        shortcut: "⌘2",
        run: () => onSwitchTab("git"),
      },
      {
        id: "tab-diagnostics",
        label: "Go to Diagnostics & Environment",
        category: "Navigation",
        icon: "build",
        shortcut: "⌘3",
        run: () => onSwitchTab("diagnostics"),
      },
      {
        id: "tab-timeline",
        label: "Go to Commit Timeline & Calendar",
        category: "Navigation",
        icon: "history",
        shortcut: "⌘4",
        run: () => onSwitchTab("timeline"),
      },
      {
        id: "tab-settings",
        label: "Go to Settings",
        category: "Navigation",
        icon: "settings",
        shortcut: "⌘5",
        run: () => onSwitchTab("settings"),
      },
    ];

    for (const branch of branches) {
      if (branch === currentBranch) continue;
      actions.push({
        id: `branch:${branch}`,
        label: `Switch branch to ${branch}`,
        category: "Branch",
        icon: "git-branch",
        keywords: branch,
        run: () => onSwitchBranch(branch),
      });
    }

    const files = flattenFiles(fileTree);
    for (const file of files) {
      actions.push({
        id: `file:${file.relativePath}`,
        label: file.relativePath,
        category: "File",
        icon: "code",
        keywords: file.name,
        run: () => {
          onSwitchTab("workspace");
          onOpenFile(file.relativePath);
        },
      });
    }

    return actions;
  }, [
    branches,
    currentBranch,
    fileTree,
    onGitSync,
    onOpenFile,
    onOpenIde,
    onSwitchBranch,
    onSwitchTab,
    onSwitchWorkspaceSetup,
    onToggleRunner,
    onToggleTerminal,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 24);
    const terms = q.split(/\s+/).filter(Boolean);
    return items
      .filter((item) => {
        const hay = `${item.label} ${item.category} ${item.keywords || ""}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 32);
  }, [items, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const executeItem = (item: CommandItem) => {
    onClose();
    void Promise.resolve(item.run()).catch(() => {});
  };

  useEffect(() => {
    if (!isOpen) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0
        );
      } else if (event.key === "Enter" && filtered[selectedIndex]) {
        event.preventDefault();
        executeItem(filtered[selectedIndex]);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  });

  if (!isOpen) return null;

  return (
    <div className="cmd-palette-backdrop">
      <button
        type="button"
        aria-label="Close command palette"
        tabIndex={-1}
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          background: "transparent",
          border: "none",
          padding: 0,
          margin: 0,
        }}
      />
      <div
        className="cmd-palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        style={{ position: "relative", zIndex: 1 }}
      >
        <div className="cmd-palette-input-row">
          <Icon name="search" size={16} style={{ color: "var(--color-fg-muted)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            className="cmd-palette-input"
            placeholder="Type a command, branch, or filename..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search commands, branches, and files"
          />
          <span className="cmd-palette-item-meta">ESC</span>
        </div>

        <div className="cmd-palette-list">
          {filtered.length === 0 ? (
            <div className="cmd-palette-empty">No matching commands, branches, or files.</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`cmd-palette-item${idx === selectedIndex ? " active" : ""}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => executeItem(item)}
              >
                <span style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
                  <Icon name={item.icon} size={14} style={{ flexShrink: 0 }} />
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {item.label}
                  </span>
                </span>
                <span style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  <span className="cmd-palette-item-meta">{item.category}</span>
                  {item.shortcut && (
                    <kbd
                      style={{
                        fontSize: "10px",
                        fontFamily: "var(--font-mono)",
                        padding: "1px 6px",
                        borderRadius: "4px",
                        border: "1px solid var(--color-border-default)",
                        backgroundColor: "var(--color-bg-default)",
                        color: "var(--color-fg-muted)",
                      }}
                    >
                      {item.shortcut}
                    </kbd>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
