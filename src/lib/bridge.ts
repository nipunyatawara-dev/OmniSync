import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { ContextMenuItem, MessageBoxOptions, MessageBoxResult, PrivacyPane, ProtectedFolderName, RecentWorkspaceItem } from "@/types/electron";
import type { DiffLine, GitCommit, GitWorkingFile, MergeBranchesResult, MergePreviewResult, MergeState } from "@/lib/git";
import type { GlobalSettings } from "@/lib/globalSettingsTypes";
import type { UserProfile } from "@/lib/profiles";
import type { DiagnosticDetails, RepoCommit } from "@/types/dashboard";
import type { RunnerStatus } from "@/lib/runner";
import type { TerminalLine } from "@/lib/dashboardTerminalTypes";

export interface StreamEvent {
  type: "log" | "error" | "success" | "done";
  message?: string;
  path?: string;
  tools?: unknown[];
  ready?: boolean;
}

export interface CommitChangedFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "C" | string;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

function parseUrlParts(input: RequestInfo | URL): { pathname: string; searchParams: URLSearchParams } | null {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  if (raw.startsWith("/api/")) {
    const parsed = new URL(raw, "http://omnisync.local");
    return { pathname: parsed.pathname, searchParams: parsed.searchParams };
  }

  try {
    const parsed = new URL(raw);
    if (parsed.pathname.startsWith("/api/") && (parsed.hostname === "omnisync.local" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.protocol === "tauri:" || parsed.protocol === "asset:")) {
      return { pathname: parsed.pathname, searchParams: parsed.searchParams };
    }
  } catch {
    return null;
  }

  return null;
}

function jsonResponse(payload: unknown, fallbackStatus = 200): Response {
  let status = fallbackStatus;
  let body = payload;

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.__httpStatus === "number") {
      status = rec.__httpStatus;
      const clone = { ...rec };
      delete clone.__httpStatus;
      body = clone;
    } else if (typeof rec.error === "string" && status === 200 && !rec.success) {
      status = 400;
    }
  }

  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorResponseFromCatch(err: unknown, fallbackMessage: string): Response {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
      const status = typeof parsed.status === "number" ? parsed.status : 500;
      return new Response(JSON.stringify(parsed), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
  } catch {
    // Plain error message
  }
  return new Response(JSON.stringify({ error: raw || fallbackMessage }), {
    status: 500,
    headers: { "Content-Type": "application/json" },
  });
}

function ndjsonChannelResponse(
  invokeCommand: string,
  buildArgs: (onEvent: Channel<StreamEvent>) => Record<string, unknown>
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const safeEnqueue = (event: StreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const onEvent = new Channel<StreamEvent>();
      onEvent.onmessage = (msg) => {
        safeEnqueue(msg);
        if (msg.type === "success" || msg.type === "done" || msg.type === "error") {
          // Close only after command settles unless already final; we still close in finally below.
        }
      };

      invoke(invokeCommand, buildArgs(onEvent))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          safeEnqueue({ type: "error", message });
        })
        .finally(() => {
          safeClose();
        });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
    },
  });
}

async function readRequestBodyJson(init?: RequestInit): Promise<Record<string, unknown>> {
  if (!init?.body) return {};
  if (typeof init.body === "string") {
    try {
      return JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

async function routeApiRequest(
  pathname: string,
  searchParams: URLSearchParams,
  method: string,
  init?: RequestInit,
  fallbackFetch?: typeof window.fetch
): Promise<Response> {
  if (!isTauriRuntime()) {
    if (!fallbackFetch) throw new Error(`Backend unavailable for ${pathname}`);
    return fallbackFetch(pathname + (searchParams.toString() ? `?${searchParams.toString()}` : ""), init);
  }

  try {
    if (pathname === "/api/profiles") {
      if (method === "GET") {
        return jsonResponse(await invoke("profiles_list"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(await invoke("profiles_action", { payload: body }));
    }

    if (pathname === "/api/settings") {
      if (method === "GET") {
        return jsonResponse(await invoke("settings_get"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(await invoke("settings_save", { updates: body }));
    }

    if (pathname === "/api/auth/config") {
      if (method === "GET") {
        return jsonResponse(await invoke("auth_config_get"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(
        await invoke("auth_config_save", {
          clientId: String(body.clientId ?? ""),
          clientSecret: String(body.clientSecret ?? ""),
        })
      );
    }

    if (pathname === "/api/auth/device/code") {
      return jsonResponse(await invoke("github_device_code"));
    }

    if (pathname === "/api/auth/device/poll") {
      const body = await readRequestBodyJson(init);
      return jsonResponse(
        await invoke("github_device_poll", {
          deviceCode: String(body.deviceCode ?? ""),
        })
      );
    }

    if (pathname === "/api/github/repos") {
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization");
      const bearerToken = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
      return jsonResponse(await invoke("github_repos", { bearerToken }));
    }

    if (pathname === "/api/github/validate") {
      const body = await readRequestBodyJson(init);
      return jsonResponse(await invoke("github_validate", { token: String(body.token ?? "") }));
    }

    if (pathname === "/api/github/user") {
      return jsonResponse(await invoke("github_user"));
    }

    if (pathname === "/api/github/session") {
      if (method === "DELETE") {
        return jsonResponse(await invoke("github_session_clear"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(
        await invoke("github_session_save", {
          token: String(body.token ?? ""),
          login: typeof body.login === "string" ? body.login : null,
          avatarUrl: typeof body.avatarUrl === "string" ? body.avatarUrl : null,
        })
      );
    }

    if (pathname === "/api/github/clone") {
      const body = await readRequestBodyJson(init);
      return ndjsonChannelResponse("github_clone", (onEvent) => ({
        cloneUrl: String(body.cloneUrl ?? ""),
        localPath: String(body.localPath ?? ""),
        onEvent,
      }));
    }

    if (pathname === "/api/system/paths") {
      return jsonResponse(await invoke("system_paths"));
    }

    if (pathname === "/api/system/devtools") {
      if (method === "GET") {
        return jsonResponse(await invoke("devtools_status"));
      }
      const body = await readRequestBodyJson(init);
      if (body.action === "refresh") {
        return jsonResponse(await invoke("devtools_status"));
      }
      return ndjsonChannelResponse("devtools_action", (onEvent) => ({
        action: String(body.action ?? ""),
        tool: typeof body.tool === "string" ? body.tool : null,
        onEvent,
      }));
    }

    if (pathname === "/api/workspace/files") {
      const relativeDir = searchParams.get("path");
      return jsonResponse(await invoke("workspace_list_files", { relativeDir }));
    }

    if (pathname === "/api/workspace/file-content") {
      if (method === "POST") {
        const body = await readRequestBodyJson(init);
        return jsonResponse(
          await invoke("workspace_write_file", {
            file: String(body.file ?? ""),
            content: body.content,
          })
        );
      }
      const relativeFile = searchParams.get("file") ?? "";
      const raw = searchParams.get("raw") === "1";
      if (raw) {
        const result = (await invoke("workspace_read_file_bytes", {
          relativeFile,
        })) as { bytes: number[]; mimeType: string };
        return new Response(new Uint8Array(result.bytes), {
          status: 200,
          headers: {
            "Content-Type": result.mimeType || "application/octet-stream",
            "Cache-Control": "private, no-store",
          },
        });
      }
      return jsonResponse(await invoke("workspace_read_file", { relativeFile }));
    }

    if (pathname === "/api/workspace/git") {
      if (method === "GET") {
        return jsonResponse(
          await invoke("git_query", {
            action: searchParams.get("action") ?? "",
            profileId: searchParams.get("profileId"),
            branches: searchParams.get("branches"),
            file: searchParams.get("file"),
            commit: searchParams.get("commit"),
            scope: searchParams.get("scope"),
          })
        );
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(await invoke("git_mutate", { payload: body }));
    }

    if (pathname === "/api/workspace/diagnostics") {
      if (method === "GET") {
        return jsonResponse(
          await invoke("diagnostics_get", {
            profileId: searchParams.get("profileId"),
          })
        );
      }
      const body = await readRequestBodyJson(init);
      return ndjsonChannelResponse("diagnostics_run", (onEvent) => ({
        action: String(body.action ?? ""),
        cleanModules: typeof body.cleanModules === "boolean" ? body.cleanModules : null,
        onEvent,
      }));
    }

    if (pathname === "/api/workspace/runner") {
      if (method === "GET") {
        return jsonResponse(await invoke("runner_status"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(
        await invoke("runner_action", {
          action: String(body.action ?? ""),
        })
      );
    }

    if (pathname === "/api/workspace/launch") {
      if (method === "GET") {
        return jsonResponse(await invoke("platform_launch_options"));
      }
      const body = await readRequestBodyJson(init);
      return jsonResponse(await invoke("platform_launch_target", { payload: body }));
    }

    if (pathname === "/api/workspace/terminal") {
      if (method === "DELETE") {
        return jsonResponse(await invoke("terminal_clear"));
      }
      if (method === "POST") {
        const body = await readRequestBodyJson(init);
        return jsonResponse(
          await invoke("terminal_run_command", {
            command: String(body.command ?? ""),
          })
        );
      }
      const sinceRaw = searchParams.get("since");
      const since = sinceRaw ? Number(sinceRaw) : null;
      return jsonResponse(await invoke("terminal_snapshot", { since }));
    }

    return new Response(JSON.stringify({ error: `Unknown endpoint: ${pathname}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: unknown) {
    return errorResponseFromCatch(err, `IPC request failed for ${pathname}`);
  }
}

let bridgeInstalled = false;

/** Installs Tauri fetch interception, window.electron compatibility, and backend event relays. */
export function installTauriRuntimeBridge(): void {
  if (bridgeInstalled || typeof window === "undefined") return;
  if (!isTauriRuntime()) return;
  bridgeInstalled = true;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const parts = parseUrlParts(input);
    if (parts) {
      const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
      return routeApiRequest(parts.pathname, parts.searchParams, method, init, nativeFetch);
    }
    return nativeFetch(input, init);
  };

  window.electron = {
    selectDirectory: async () => {
      const selected = await openDialog({ directory: true, multiple: false });
      return typeof selected === "string" ? selected : null;
    },
    setWindowTitle: async (title: string) => {
      await invoke("platform_set_window_title", { title });
      return true;
    },
    showContextMenu: async (items: ContextMenuItem[]) => {
      return (await invoke("platform_show_context_menu", { items })) as string | null;
    },
    revealInFinder: async (targetPath: string) => {
      return Boolean(await invoke("platform_reveal_path", { targetPath }));
    },
    showMessageBox: async (options: MessageBoxOptions): Promise<MessageBoxResult> => {
      return (await invoke("platform_show_message_box", { options })) as MessageBoxResult;
    },
    updateDockMenu: async (recentWorkspaces: RecentWorkspaceItem[]) => {
      return Boolean(await invoke("platform_update_dock_menu", { recentWorkspaces }));
    },
    checkSystemPermissions: async () => {
      return await invoke("platform_check_permissions");
    },
    openPrivacySettings: async (pane: PrivacyPane) => {
      return Boolean(await invoke("platform_open_privacy_settings", { pane }));
    },
    requestFolderAccess: async (folder: ProtectedFolderName) => {
      return await invoke("platform_request_folder_access", { folder });
    },
    onMenuAction: (callback: (action: string, payload?: unknown) => void) => {
      let unlisten: UnlistenFn | null = null;
      let cancelled = false;
      void listen<{ action: string; payload?: unknown }>("menu:action", (event) => {
        if (!cancelled && event.payload?.action) {
          callback(event.payload.action, event.payload.payload);
        }
      }).then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    onSystemThemeUpdated: (callback: (data: { shouldUseDarkColors: boolean; themeSource?: string }) => void) => {
      const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
      if (!mq) return () => {};
      const handler = () => callback({ shouldUseDarkColors: mq.matches, themeSource: "system" });
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    },
  };

  void listen("workspace:files-changed", () => {
    window.dispatchEvent(new CustomEvent("omnisync:files-changed"));
  });
  void listen("workspace:git-changed", () => {
    window.dispatchEvent(new CustomEvent("omnisync:git-changed"));
  });
  void listen("terminal:output", (event) => {
    window.dispatchEvent(new CustomEvent("omnisync:terminal-output", { detail: event.payload }));
  });
  void listen("runner:output", (event) => {
    window.dispatchEvent(new CustomEvent("omnisync:runner-output", { detail: event.payload }));
  });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/** Typed client bridge for direct calls across UI components and hooks. */
export const bridge = {
  profiles: {
    list: () =>
      fetchJson<{ profiles: UserProfile[]; activeProfileId: string | null; githubConnected: boolean }>(
        "/api/profiles"
      ),
    select: (id: string, password?: string) =>
      fetchJson<{ success: boolean }>("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "select", id, password }),
      }),
    create: (payload: Record<string, unknown>) =>
      fetchJson<{ success: boolean; profile: UserProfile }>("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", ...payload }),
      }),
    update: (id: string, updates: Partial<UserProfile>) =>
      fetchJson<{ success: boolean; profile: UserProfile }>("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update", id, updates }),
      }),
    delete: (id: string) =>
      fetchJson<{ success: boolean }>("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", id }),
      }),
  },
  settings: {
    get: () => fetchJson<{ settings: GlobalSettings }>("/api/settings"),
    save: (updates: Partial<GlobalSettings>) =>
      fetchJson<{ success: boolean; settings: GlobalSettings }>("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      }),
  },
  workspace: {
    getFiles: (relativeDir = "") =>
      fetchJson<{ children: Array<{ name: string; relativePath: string; isDirectory: boolean }> }>(
        relativeDir ? `/api/workspace/files?path=${encodeURIComponent(relativeDir)}` : "/api/workspace/files"
      ),
    readFile: (file: string) =>
      fetchJson<{ content?: string; isBinary?: boolean; mimeType?: string }>(
        `/api/workspace/file-content?file=${encodeURIComponent(file)}`
      ),
    writeFile: (file: string, content: string) =>
      fetchJson<{ success: boolean }>("/api/workspace/file-content", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file, content }),
      }),
    getRawFileUrl: (file: string) => `/api/workspace/file-content?file=${encodeURIComponent(file)}&raw=1`,
  },
  git: {
    getStatus: () =>
      fetchJson<{
        sync: { ahead: number; behind: number; upstream: string };
        branchProtected: boolean;
        autoFetchEnabled: boolean;
        autoFetchIntervalMinutes: number;
        mergeState: MergeState;
      }>("/api/workspace/git?action=status"),
    getWorkingStatus: () =>
      fetchJson<{ files: GitWorkingFile[]; mergeState: MergeState }>(
        "/api/workspace/git?action=working-status"
      ),
    getBranches: () =>
      fetchJson<{ branches: string[]; current: string }>("/api/workspace/git?action=branches"),
    getFileCommits: (file: string) =>
      fetchJson<{ commits: GitCommit[] }>(
        `/api/workspace/git?action=commits&file=${encodeURIComponent(file)}`
      ),
    getAllCommits: (branches?: string[]) => {
      const qs = branches && branches.length > 0 ? `&branches=${encodeURIComponent(branches.join(","))}` : "";
      return fetchJson<{ commits: RepoCommit[]; avatars: Record<string, string> }>(
        `/api/workspace/git?action=all-commits${qs}`
      );
    },
    getCommitDiff: (commit: string, file: string) =>
      fetchJson<{ diff: DiffLine[] }>(
        `/api/workspace/git?action=diff&commit=${encodeURIComponent(commit)}&file=${encodeURIComponent(file)}`
      ),
    getCommitFiles: (commit: string) =>
      fetchJson<{ files: CommitChangedFile[] }>(
        `/api/workspace/git?action=commit-files&commit=${encodeURIComponent(commit)}`
      ),
    getWorkingDiff: (file: string, scope: "staged" | "unstaged" | "all" = "all") =>
      fetchJson<{ diff: DiffLine[] }>(
        `/api/workspace/git?action=working-diff&file=${encodeURIComponent(file)}&scope=${scope}`
      ),
    discardFile: (file: string) =>
      fetchJson<{ success: boolean; files: GitWorkingFile[] }>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "discard-file", file }),
      }),
    applyPatch: (patch: string, cached: boolean, reverse = false) =>
      fetchJson<{ success: boolean; files: GitWorkingFile[] }>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "apply-patch", patch, cached, reverse }),
      }),
    createBranch: (branch: string, fromBranch?: string) =>
      fetchJson<{ success: boolean; current: string; branches: string[] }>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create-branch", branch, fromBranch }),
      }),
    switchBranch: (branch: string) =>
      fetchJson<{ success: boolean; current: string; branchProtected: boolean }>(
        "/api/workspace/git",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "switch-branch", branch }),
        }
      ),
    stageFiles: (files: string[]) =>
      fetchJson<{ success: boolean; files: GitWorkingFile[] }>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stage", files }),
      }),
    unstageFiles: (files: string[]) =>
      fetchJson<{ success: boolean; files: GitWorkingFile[] }>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unstage", files }),
      }),
    commit: (message: string, amend = false) =>
      fetchJson<{ success: boolean; sync: { ahead: number; behind: number; upstream: string } }>(
        "/api/workspace/git",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "commit", message, amend }),
        }
      ),
    mergePreview: (source: string, target: string) =>
      fetchJson<MergePreviewResult>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "merge-preview", source, target }),
      }),
    mergeBranches: (source: string, target: string) =>
      fetchJson<MergeBranchesResult>("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "merge-branches", source, target }),
      }),
  },
  terminal: {
    snapshot: (since?: number) =>
      fetchJson<{ prompt: string; shell: string; lines: TerminalLine[]; latestId: number }>(
        typeof since === "number" ? `/api/workspace/terminal?since=${since}` : "/api/workspace/terminal"
      ),
    runCommand: (command: string) =>
      fetchJson<{ success: boolean; exitCode: number; lines: TerminalLine[]; latestId: number }>(
        "/api/workspace/terminal",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ command }),
        }
      ),
    clear: () => fetchJson<{ success: boolean }>("/api/workspace/terminal", { method: "DELETE" }),
    interrupt: async () => {
      if (isTauriRuntime()) {
        await invoke("terminal_pty_interrupt");
      }
    },
    ptyWrite: async (data: string) => {
      if (isTauriRuntime()) {
        await invoke("terminal_pty_write", { data });
      }
    },
  },
  runner: {
    status: () =>
      fetchJson<{ status: RunnerStatus; logs: string[]; runCommand: string; port: number }>(
        "/api/workspace/runner"
      ),
    start: () =>
      fetchJson<{ success: boolean; status: RunnerStatus }>("/api/workspace/runner", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      }),
    stop: () =>
      fetchJson<{ success: boolean; status: RunnerStatus }>("/api/workspace/runner", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop" }),
      }),
  },
  diagnostics: {
    get: (profileId?: string) =>
      fetchJson<DiagnosticDetails>(
        profileId ? `/api/workspace/diagnostics?profileId=${encodeURIComponent(profileId)}` : "/api/workspace/diagnostics"
      ),
  },
  devtools: {
    status: () => fetchJson<{ tools: unknown[]; ready: boolean; platform: string }>("/api/system/devtools"),
  },
  platform: {
    selectFolder: async () => window.electron?.selectDirectory?.() ?? null,
    revealPath: async (targetPath: string) => Boolean(await window.electron?.revealInFinder?.(targetPath)),
    launchTarget: (type: string, opts?: Record<string, unknown>) =>
      fetchJson<{ success: boolean }>("/api/workspace/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, ...opts }),
      }),
    setWatchedWorkspace: async (path: string | null) => {
      if (isTauriRuntime()) {
        await invoke("platform_set_watched_workspace", { path });
      }
    },
  },
};
