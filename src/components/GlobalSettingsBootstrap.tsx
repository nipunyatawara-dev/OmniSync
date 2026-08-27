"use client";

import { useEffect, useState } from "react";
import { applyAccentTheme, applyThemeMode } from "@/lib/accentTheme";
import type { AccentColor, ThemeMode } from "@/lib/globalSettingsTypes";
import { syncGlobalSettingsToLocalStorage } from "@/lib/globalSettingsClient";

/** Loads persisted global settings on app boot and applies client-side theme tokens. */
export default function GlobalSettingsBootstrap() {
  const [currentMode, setCurrentMode] = useState<ThemeMode>("system");

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        const res = await fetch("/api/settings");
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled || !data.settings) return;

        syncGlobalSettingsToLocalStorage(data.settings);
        applyAccentTheme((data.settings.accentColor || "default") as AccentColor);
        const mode = (data.settings.themeMode || "system") as ThemeMode;
        setCurrentMode(mode);
        applyThemeMode(mode);
      } catch {
        const cachedAccent = localStorage.getItem("omnisync_global_accent") as AccentColor | null;
        if (cachedAccent) applyAccentTheme(cachedAccent);
        const cachedTheme = (localStorage.getItem("omnisync_global_theme_mode") || "system") as ThemeMode;
        setCurrentMode(cachedTheme);
        applyThemeMode(cachedTheme);
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // Listen to OS appearance changes when mode is "system"
  useEffect(() => {
    if (currentMode !== "system") return;

    if (typeof window !== "undefined" && window.electron?.onSystemThemeUpdated) {
      const unsubscribe = window.electron.onSystemThemeUpdated(() => {
        applyThemeMode("system");
      });
      return () => unsubscribe?.();
    }

    if (typeof window !== "undefined" && window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const handler = () => applyThemeMode("system");
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
  }, [currentMode]);

  return null;
}
