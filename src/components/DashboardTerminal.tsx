"use client";

import React, { useEffect, useRef, useState } from "react";
import type { TerminalLine } from "@/lib/dashboardTerminalTypes";
import { textFromLastCommand } from "@/lib/terminalCopy";

const MIN_VISIBLE = 120;

interface DashboardTerminalProps {
  lines: TerminalLine[];
  prompt: string;
  promptSuffix: string;
  input: string;
  setInput: (value: string) => void;
  height: number;
  persistHeight: (value: number) => void;
  isCollapsed: boolean;
  toggleCollapsed: () => void;
  isManualRunning: boolean;
  isSubmitting: boolean;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onSubmit: () => void;
  onClear: () => void;
  onInterrupt?: () => void;
  lineColor: (line: TerminalLine) => string;
}

export default function DashboardTerminal({
  lines,
  prompt,
  promptSuffix,
  input,
  setInput,
  height,
  persistHeight,
  isCollapsed,
  toggleCollapsed,
  isManualRunning,
  isSubmitting,
  scrollRef,
  onScroll,
  onSubmit,
  onClear,
  onInterrupt,
  lineColor,
}: DashboardTerminalProps) {
  const resizeRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const [copyLabel, setCopyLabel] = useState("Copy");

  const startResize = (event: React.MouseEvent) => {
    event.preventDefault();
    resizeRef.current = { startY: event.clientY, startHeight: height };

    const onMove = (moveEvent: MouseEvent) => {
      if (!resizeRef.current) return;
      const delta = resizeRef.current.startY - moveEvent.clientY;
      persistHeight(resizeRef.current.startHeight + delta);
    };

    const onUp = () => {
      resizeRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const copyLastOutput = async () => {
    const text = textFromLastCommand(lines);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyLabel("Copied");
      window.setTimeout(() => setCopyLabel("Copy"), 1500);
    } catch {
      setCopyLabel("Failed");
      window.setTimeout(() => setCopyLabel("Copy"), 1500);
    }
  };

  const terminalRootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "c" &&
        terminalRootRef.current?.contains(document.activeElement)
      ) {
        const selected = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!selected || isManualRunning || isSubmitting) {
          event.preventDefault();
          onInterrupt?.();
        }
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [isManualRunning, isSubmitting, onInterrupt]);

  return (
    <div
      ref={terminalRootRef}
      className="dashboard-terminal"
      style={{
        height: isCollapsed ? "36px" : `${height}px`,
        flexShrink: 0,
        borderTop: "1px solid var(--color-border-default)",
        backgroundColor: "var(--surface-terminal)",
        display: "flex",
        flexDirection: "column",
        minHeight: isCollapsed ? "36px" : `${MIN_VISIBLE}px`,
        outline: "none",
      }}
    >
      {!isCollapsed && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize terminal height"
          tabIndex={0}
          onMouseDown={startResize}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              persistHeight(height + 24);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              persistHeight(height - 24);
            }
          }}
          style={{
            height: "4px",
            cursor: "row-resize",
            backgroundColor: "transparent",
            flexShrink: 0,
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = "var(--color-border-default)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = "transparent";
          }}
        />
      )}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 12px",
          height: "32px",
          borderBottom: isCollapsed ? "none" : "1px solid var(--color-border-default)",
          flexShrink: 0,
          backgroundColor: "var(--color-bg-subtle)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={toggleCollapsed}
            style={{ padding: "2px 8px", fontSize: "11px", height: "24px" }}
            aria-expanded={!isCollapsed}
          >
            {isCollapsed ? "Show Terminal" : "Hide Terminal"}
          </button>
          {(isManualRunning || isSubmitting) && (
            <span className="badge badge-warning animate-pulse" style={{ fontSize: "9px", padding: "1px 6px" }}>
              Running
            </span>
          )}
        </div>
        {!isCollapsed && (
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            {(isManualRunning || isSubmitting) && onInterrupt && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={onInterrupt}
                style={{ padding: "2px 8px", fontSize: "11px", height: "24px" }}
                title="Send interrupt (Ctrl+C)"
              >
                Stop (Ctrl+C)
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void copyLastOutput()}
              disabled={!textFromLastCommand(lines)}
              style={{ padding: "2px 8px", fontSize: "11px", height: "24px" }}
              title="Copy from the last command through the end of the output"
            >
              {copyLabel}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={onClear}
              style={{ padding: "2px 8px", fontSize: "11px", height: "24px" }}
            >
              Clear
            </button>
          </div>
        )}
      </div>

      {!isCollapsed && (
        <>
          <div
            ref={scrollRef}
            onScroll={onScroll}
            onContextMenu={async (e) => {
              e.preventDefault();
              if (!window.electron?.showContextMenu) return;
              const hasLines = lines.length > 0;
              const action = await window.electron.showContextMenu([
                { id: "copy-last", label: "Copy Last Output", enabled: Boolean(textFromLastCommand(lines)) },
                { id: "copy-all", label: "Copy All Terminal Output", enabled: hasLines },
                { type: "separator" },
                { id: "clear", label: "Clear Terminal", enabled: hasLines },
              ]);
              if (action === "copy-last") {
                void copyLastOutput();
              } else if (action === "copy-all") {
                const allText = lines.map((l) => l.text).join("\n");
                void navigator.clipboard?.writeText(allText);
              } else if (action === "clear") {
                onClear();
              }
            }}
            style={{
              flex: 1,
              overflowY: "auto",
              padding: "10px 12px",
              fontFamily: "var(--font-mono)",
              fontSize: "12px",
              lineHeight: "18px",
              color: "var(--color-fg-default)",
              minHeight: 0,
            }}
          >
            {lines.length === 0 ? (
              <div style={{ color: "var(--color-fg-muted)" }}>
                {prompt} {promptSuffix}{" "}
                <span style={{ opacity: 0.7 }}>type a command and press Enter</span>
              </div>
            ) : (
              lines.map((line) => (
                <div
                  key={line.id}
                  style={{
                    color: lineColor(line),
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {line.text || "\u00A0"}
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!isManualRunning && !isSubmitting) {
                onSubmit();
              }
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "8px 12px",
              borderTop: "1px solid var(--color-border-default)",
              flexShrink: 0,
            }}
          >
            <span style={{ fontFamily: "var(--font-mono)", fontSize: "12px", color: "var(--color-success-fg)", whiteSpace: "nowrap" }}>
              {prompt} {promptSuffix}
            </span>
            <input
              type="text"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              readOnly={isManualRunning || isSubmitting}
              placeholder={isManualRunning ? "Running (Ctrl+C to interrupt)..." : "npm run build"}
              spellCheck={false}
              autoComplete="off"
              style={{
                flex: 1,
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--color-fg-default)",
                fontFamily: "var(--font-mono)",
                fontSize: "12px",
                padding: 0,
              }}
            />
          </form>
        </>
      )}
    </div>
  );
}
