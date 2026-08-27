"use client";

import { useEffect } from "react";

function isMacElectronClient() {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent.toLowerCase();
  if (!ua.includes("electron")) return false;
  const platform = window.navigator.platform || "";
  return /mac/i.test(platform) || ua.includes("macintosh");
}

function isElectronClient() {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent.toLowerCase();
  return ua.includes("electron");
}

/** Sets platform styling classes on <body> for native macOS chrome integration. */
export default function ElectronDragHelper() {
  useEffect(() => {
    if (!isElectronClient()) return;
    document.body.classList.add("electron-app");
    if (isMacElectronClient()) {
      document.body.classList.add("electron-mac");
    }
    return () => {
      document.body.classList.remove("electron-app", "electron-mac");
    };
  }, []);

  return null;
}
