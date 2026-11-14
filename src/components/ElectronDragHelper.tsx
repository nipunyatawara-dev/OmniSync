"use client";

import { useEffect } from "react";

function isTauriClient() {
  if (typeof window === "undefined") return false;
  return "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
}

function isMacClient() {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent.toLowerCase();
  const platform = window.navigator.platform || "";
  return /mac/i.test(platform) || ua.includes("macintosh");
}

function isElectronClient() {
  if (typeof window === "undefined") return false;
  return window.navigator.userAgent.toLowerCase().includes("electron");
}

/** Sets platform styling classes on <body> for native macOS titlebar integration. */
export default function ElectronDragHelper() {
  useEffect(() => {
    const tauri = isTauriClient();
    const electron = isElectronClient();
    if (!tauri && !electron) return;

    document.body.classList.add("electron-app");
    if (tauri) {
      document.body.classList.add("tauri-app");
    }
    if (isMacClient()) {
      document.body.classList.add("electron-mac");
    }
    return () => {
      document.body.classList.remove("electron-app", "tauri-app", "electron-mac");
    };
  }, []);

  return null;
}
