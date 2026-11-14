import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { isTauriRuntime, installTauriRuntimeBridge, bridge } from "./bridge";
import {
  clearWorkspaceReady,
  isSetupForced,
  isWorkspaceReady,
  markWorkspaceReady,
} from "./launchSession";

describe("bridge runtime detection", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      // @ts-expect-error test cleanup
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it("returns false when window or Tauri globals are absent", () => {
    expect(isTauriRuntime()).toBe(false);
    // @ts-expect-error mock window
    globalThis.window = {};
    expect(isTauriRuntime()).toBe(false);
  });

  it("returns true when __TAURI_INTERNALS__ is present", () => {
    // @ts-expect-error mock tauri window
    globalThis.window = { __TAURI_INTERNALS__: {} };
    expect(isTauriRuntime()).toBe(true);
  });

  it("installs without throwing outside Tauri", () => {
    expect(() => installTauriRuntimeBridge()).not.toThrow();
    expect(typeof bridge.git.getWorkingDiff).toBe("function");
    expect(typeof bridge.git.discardFile).toBe("function");
    expect(typeof bridge.git.createBranch).toBe("function");
    expect(typeof bridge.git.getCommitFiles).toBe("function");
    expect(typeof bridge.git.applyPatch).toBe("function");
  });
});

describe("launchSession routing flags", () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    const storageMock = {
      getItem: vi.fn((k: string) => store.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        store.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        store.delete(k);
      }),
    };
    // @ts-expect-error mock window
    globalThis.window = { sessionStorage: storageMock, localStorage: storageMock };
    // @ts-expect-error mock sessionStorage
    globalThis.sessionStorage = storageMock;
    // @ts-expect-error mock localStorage
    globalThis.localStorage = storageMock;
  });

  afterEach(() => {
    // @ts-expect-error cleanup
    delete globalThis.window;
    // @ts-expect-error cleanup
    delete globalThis.sessionStorage;
    // @ts-expect-error cleanup
    delete globalThis.localStorage;
  });

  it("marks workspace ready and clears force-setup flag", () => {
    clearWorkspaceReady();
    expect(isWorkspaceReady()).toBe(false);
    expect(isSetupForced()).toBe(true);

    markWorkspaceReady();
    expect(isWorkspaceReady()).toBe(true);
    expect(isSetupForced()).toBe(false);
  });
});
