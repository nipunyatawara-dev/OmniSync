"use client";

import { useEffect, useMemo, useState } from "react";

const NAVIGATE_EVENT = "omnisync:navigate";

function getCurrentUrl(): string {
  if (typeof window === "undefined") return "/";
  return `${window.location.pathname || "/"}${window.location.search || ""}`;
}

export function navigateTo(url: string, replace = false): void {
  if (typeof window === "undefined") return;
  const next = url.startsWith("/") ? url : `/${url}`;
  if (replace) {
    window.history.replaceState({}, "", next);
  } else {
    window.history.pushState({}, "", next);
  }
  window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: next }));
}

function useLocationSnapshot(): string {
  const [url, setUrl] = useState<string>(() => getCurrentUrl());

  useEffect(() => {
    const sync = () => setUrl(getCurrentUrl());
    window.addEventListener("popstate", sync);
    window.addEventListener(NAVIGATE_EVENT, sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener(NAVIGATE_EVENT, sync);
    };
  }, []);

  return url;
}

export function useRouter() {
  return useMemo(
    () => ({
      push: (href: string) => navigateTo(href, false),
      replace: (href: string) => navigateTo(href, true),
      back: () => {
        if (typeof window !== "undefined") window.history.back();
      },
      refresh: () => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: getCurrentUrl() }));
        }
      },
    }),
    []
  );
}

export function usePathname(): string {
  const url = useLocationSnapshot();
  const qIndex = url.indexOf("?");
  return qIndex === -1 ? url || "/" : url.slice(0, qIndex) || "/";
}

export function useSearchParams(): URLSearchParams {
  const url = useLocationSnapshot();
  return useMemo(() => {
    const qIndex = url.indexOf("?");
    return new URLSearchParams(qIndex === -1 ? "" : url.slice(qIndex + 1));
  }, [url]);
}
