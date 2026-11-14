import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type EnvMap = Record<string, string | undefined>;

export type ShellSpawnOptions = {
  cwd?: string;
  env?: EnvMap;
  shell?: string;
};

export type ShellInvocation = {
  id: string;
  kind: "powershell" | "cmd" | "posix";
  executable: string;
};

const STRIPPED_ENV_KEYS = new Set([
  "TURBO_CACHE_DIR",
  "NEXT_RUNTIME",
  "TURBOPACK",
  "__NEXT_PRIVATE_STANDALONE_CONFIG",
  "npm_config_prefix",
]);

const TRUSTED_COMMANDS = new Set([
  "git",
  "npm",
  "npx",
  "node",
  "pnpm",
  "yarn",
  "bun",
  "brew",
  "gh",
  "code",
  "cursor",
  "zed",
  "windsurf",
  "agy",
  "antigravity",
  "xcode-select",
]);

let cachedLoginPath: string | null = null;
const cachedCommands = new Map<string, string>();

export function clearShellEnvCache() {
  cachedLoginPath = null;
  cachedCommands.clear();
}

function stripTerminalNoise(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function extractBetweenMarkers(output: string, marker: string): string | null {
  const cleaned = stripTerminalNoise(output);
  const start = cleaned.indexOf(marker);
  if (start === -1) return null;
  const after = start + marker.length;
  const end = cleaned.indexOf(marker, after);
  if (end === -1) return null;
  return cleaned.slice(after, end).trim();
}

export function defaultShellId(): string {
  if (process.platform === "win32") {
    return "powershell";
  }
  const base = path.basename(process.env.SHELL || "").toLowerCase();
  if (base === "zsh" || base === "bash" || base === "fish" || base === "sh") {
    return base;
  }
  return process.platform === "darwin" ? "zsh" : "bash";
}

export function resolveShellInvocation(shellId?: string): ShellInvocation {
  const id = (shellId || defaultShellId()).toLowerCase();
  if (process.platform === "win32") {
    if (id === "cmd") {
      return { id: "cmd", kind: "cmd", executable: "cmd.exe" };
    }
    return {
      id: "powershell",
      kind: "powershell",
      executable: "powershell.exe",
    };
  }

  const candidateFromEnv = process.env.SHELL;
  const executable =
    candidateFromEnv && path.isAbsolute(candidateFromEnv)
      ? candidateFromEnv
      : id === "zsh"
        ? "/bin/zsh"
        : id === "fish"
          ? "fish"
          : id === "sh"
            ? "/bin/sh"
            : "/bin/bash";

  return { id, kind: "posix", executable };
}

export function buildLoginCommandArgv(
  commandLine: string,
  options: { cwd?: string; shell?: string } = {}
): { executable: string; args: string[]; windowsHide?: boolean } {
  const inv = resolveShellInvocation(options.shell);
  if (inv.kind === "powershell") {
    const script = options.cwd
      ? `Set-Location -LiteralPath '${options.cwd.replace(/'/g, "''")}'; ${commandLine}`
      : commandLine;
    return {
      executable: inv.executable,
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      windowsHide: true,
    };
  }

  if (inv.kind === "cmd") {
    const script = options.cwd ? `cd /d "${options.cwd}" && ${commandLine}` : commandLine;
    return {
      executable: inv.executable,
      args: ["/d", "/s", "/c", script],
      windowsHide: true,
    };
  }

  const script = options.cwd
    ? `cd '${options.cwd.replace(/'/g, "'\\''")}' && ${commandLine}`
    : commandLine;
  return {
    executable: inv.executable,
    args: ["-ilc", script],
  };
}

export function getLoginShellPath(): string {
  if (cachedLoginPath !== null) {
    return cachedLoginPath;
  }

  if (process.platform === "win32") {
    cachedLoginPath = process.env.PATH || "";
    return cachedLoginPath;
  }

  const parts: string[] = [];
  const seen = new Set<string>();
  const pushPart = (p: string) => {
    const trimmed = stripTerminalNoise(p).trim();
    if (!trimmed || !trimmed.startsWith("/") || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(trimmed);
  };

  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const marker = "__OMNI_PATH__";
    const raw = execFileSync(shell, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const extracted = extractBetweenMarkers(raw, marker);
    if (extracted) {
      for (const seg of extracted.split(":")) {
        pushPart(seg);
      }
    }
  } catch {
    // Fall back to process PATH and common directories below
  }

  for (const seg of (process.env.PATH || "").split(":")) {
    pushPart(seg);
  }

  const fallbacks = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    path.join(os.homedir(), ".cargo", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  for (const dir of fallbacks) {
    pushPart(dir);
  }

  cachedLoginPath = parts.join(":");
  return cachedLoginPath;
}

export function augmentProcessEnv(base: EnvMap = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || STRIPPED_ENV_KEYS.has(k)) continue;
    out[k] = v;
  }

  const sep = process.platform === "win32" ? ";" : ":";
  const merged = new Set<string>();
  const addAll = (val?: string) => {
    if (!val) return;
    for (const item of val.split(sep)) {
      const cleaned = stripTerminalNoise(item).trim();
      if (cleaned) merged.add(cleaned);
    }
  };

  addAll(out.PATH);
  addAll(getLoginShellPath());
  out.PATH = Array.from(merged).join(sep);
  return out;
}

export function resolveCommand(name: string): string {
  const trimmed = name.trim();
  if (process.platform === "win32") {
    return trimmed;
  }
  if (!TRUSTED_COMMANDS.has(trimmed)) {
    throw new Error(`Refusing to resolve untrusted command: ${trimmed}`);
  }
  if (cachedCommands.has(trimmed)) {
    return cachedCommands.get(trimmed)!;
  }

  for (const dir of getLoginShellPath().split(":")) {
    if (!dir.startsWith("/")) continue;
    const candidate = path.join(dir, trimmed);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      cachedCommands.set(trimmed, candidate);
      return candidate;
    } catch {
      // Keep scanning PATH entries
    }
  }

  return trimmed;
}

export function spawnLoginCommand(
  commandLine: string,
  options: ShellSpawnOptions = {}
): ChildProcess {
  const built = buildLoginCommandArgv(commandLine, {
    cwd: options.cwd,
    shell: options.shell,
  });
  return spawn(built.executable, built.args, {
    cwd: options.cwd,
    env: augmentProcessEnv(options.env || process.env),
    windowsHide: built.windowsHide,
  });
}

export function spawnTool(
  name: string,
  args: string[],
  options: ShellSpawnOptions = {}
): ChildProcess {
  const executable = resolveCommand(name);
  return spawn(executable, args, {
    cwd: options.cwd,
    env: augmentProcessEnv(options.env || process.env),
    windowsHide: process.platform === "win32",
  });
}
