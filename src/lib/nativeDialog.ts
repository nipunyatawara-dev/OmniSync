"use client";

import type { MessageBoxOptions } from "@/types/electron";

/**
 * Displays a native macOS window-attached alert sheet (or falls back to browser alert).
 */
export async function showNativeAlert(
  message: string,
  detail?: string,
  type: MessageBoxOptions["type"] = "info"
): Promise<void> {
  if (typeof window !== "undefined" && window.electron?.showMessageBox) {
    await window.electron.showMessageBox({
      type,
      title: "OmniSync",
      message,
      detail: detail || "",
      buttons: ["OK"],
      defaultId: 0,
      cancelId: 0,
    });
    return;
  }

  // Web/browser fallback
  if (typeof window !== "undefined") {
    window.alert(detail ? `${message}\n\n${detail}` : message);
  }
}

/**
 * Displays a native macOS confirmation sheet attached to the window (or falls back to browser confirm).
 * Returns true if the user confirmed (clicked action button), false if cancelled/escaped.
 */
export async function showNativeConfirm(
  message: string,
  detail?: string,
  confirmButtonText = "Continue",
  isDestructive = false
): Promise<boolean> {
  if (typeof window !== "undefined" && window.electron?.showMessageBox) {
    const result = await window.electron.showMessageBox({
      type: isDestructive ? "warning" : "question",
      title: "OmniSync",
      message,
      detail: detail || "",
      buttons: [confirmButtonText, "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    return result.response === 0;
  }

  // Web/browser fallback
  if (typeof window !== "undefined") {
    return window.confirm(detail ? `${message}\n\n${detail}` : message);
  }
  return false;
}
