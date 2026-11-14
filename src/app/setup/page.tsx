"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter as useAppRouter } from "@/lib/navigation";
import { UserProfile } from "@/lib/profiles";
import Loader from "@/components/Loader";
import GitHubConnectModal from "@/components/GitHubConnectModal";
import GitHubConnectedBadge from "@/components/GitHubConnectedBadge";
import SystemPermissionsPrompt from "@/components/SystemPermissionsPrompt";
import DevToolsSetupPrompt from "@/components/DevToolsSetupPrompt";
import LoginStep from "@/components/setup/LoginStep";
import ProfileSelectionStep from "@/components/setup/ProfileSelectionStep";
import RepoSelectionStep from "@/components/setup/RepoSelectionStep";
import type { DiagnosticScanResult, GithubUserDetail, UIRepository } from "@/components/setup/types";
import { useGithubOAuth } from "@/hooks/useGithubOAuth";
import { useFolderDrop } from "@/hooks/useFolderDrop";
import Icon from "@/components/ui/Icon";
import { showNativeAlert } from "@/lib/nativeDialog";
import {
  isLocalOnlyMode,
  markLocalOnlyMode,
  markWorkspaceReady,
} from "@/lib/launchSession";
import { consumeCloneStream } from "@/lib/cloneStream";
import {
  basenameWorkspacePath,
  joinWorkspacePath,
  parentWorkspacePath,
} from "@/lib/workspacePathJoin";

export default function SetupPage() {
  const router = useAppRouter();

  const [step, setStep] = useState<"login" | "profile-selection" | "repo-selection">("login");
  const [isBootstrapping, setIsBootstrapping] = useState(true);

  const [gitUsername, setGitUsername] = useState("");
  const [gitToken, setGitToken] = useState("");
  const [githubConnected, setGithubConnected] = useState(false);
  const [githubUserDetail, setGithubUserDetail] = useState<GithubUserDetail | null>(null);
  const [isPatValidating, setIsPatValidating] = useState(false);
  const [manualPath, setManualPath] = useState("");

  const handleFolderDrop = useCallback((droppedPath: string) => {
    setManualPath(droppedPath);
    setStep("repo-selection");
  }, []);

  const { isDragging, dragHandlers } = useFolderDrop({
    onDropFolder: handleFolderDrop,
  });

  const handleOAuthSuccess = useCallback(async (data: { username: string; avatarUrl?: string }) => {
    setGitUsername(data.username);
    setGitToken("");
    setGithubConnected(true);
    setGithubUserDetail({
      avatarUrl: data.avatarUrl || "",
      htmlUrl: "",
      name: data.username,
      bio: "Active developer profile",
      publicRepos: 0,
      login: data.username,
    });
    setManualPath((prev) => prev || "");
    setStep("profile-selection");
  }, []);

  const oauth = useGithubOAuth({ onAuthSuccess: handleOAuthSuccess });

  const handleLogout = async () => {
    try {
      await fetch("/api/github/session", { method: "DELETE" });
      await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "select", id: null }),
      });
    } catch {}
    setGitToken("");
    setGitUsername("");
    setGithubConnected(false);
    setGithubUserDetail(null);
    setStep("login");
  };

  const [profilesList, setProfilesList] = useState<UserProfile[]>([]);
  const [repoName, setRepoName] = useState("");

  const [manualStatus, setManualStatus] = useState<"idle" | "scanning" | "success" | "error">("idle");
  const [manualScanResult, setManualScanResult] = useState<DiagnosticScanResult | null>(null);
  const [manualError, setManualError] = useState("");

  const [setupMode, setSetupMode] = useState<"clone" | "local">("clone");
  const [reposList, setReposList] = useState<UIRepository[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState("");
  const [isRepoDropdownOpen, setIsRepoDropdownOpen] = useState(false);
  const [isFetchingRepos, setIsFetchingRepos] = useState(false);
  const [clonePath, setClonePath] = useState("");
  const [defaultCloneParent, setDefaultCloneParent] = useState("");
  const [pathPlaceholder, setPathPlaceholder] = useState("~/Documents/GitHub/project");
  const [cloneStatus, setCloneStatus] = useState<"idle" | "cloning" | "success" | "error">("idle");
  const [cloneError, setCloneError] = useState("");
  const [cloneLogs, setCloneLogs] = useState<string[]>([]);
  const terminalEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (terminalEndRef.current) {
      terminalEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [cloneLogs]);

  useEffect(() => {
    const title = "OmniSync — Workspace Launcher";
    document.title = title;
    if (typeof window !== "undefined" && window.electron?.setWindowTitle) {
      window.electron.setWindowTitle(title);
    }
  }, []);

  useEffect(() => {
    fetch("/api/system/paths")
      .then((res) => res.json())
      .then((data) => {
        if (data.defaultCloneParent) {
          setDefaultCloneParent(data.defaultCloneParent);
          setPathPlaceholder(joinWorkspacePath(data.defaultCloneParent, "project"));
          setManualPath((prev) => prev || data.defaultCloneParent);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    if (step === "repo-selection") {
      Promise.resolve().then(async () => {
        if (!active) return;

        let cloneParent = defaultCloneParent;
        if (!cloneParent) {
          try {
            const pathsRes = await fetch("/api/system/paths");
            const pathsData = await pathsRes.json();
            if (pathsData.defaultCloneParent) {
              cloneParent = pathsData.defaultCloneParent;
              setDefaultCloneParent(cloneParent);
              setPathPlaceholder(`${cloneParent}/project`);
            }
          } catch {}
        }

        if (githubConnected) {
          setSetupMode("clone");
          setIsFetchingRepos(true);
          try {
            const res = await fetch("/api/github/repos");
            const data = await res.json();
            if (!active) return;
            if (data.repos) {
              setReposList(data.repos as UIRepository[]);
              if (data.repos.length > 0) {
                const firstRepo = data.repos[0];
                setSelectedRepoId(firstRepo.id.toString());
                if (cloneParent) {
                  setClonePath(joinWorkspacePath(cloneParent, firstRepo.name));
                }
              }
            } else {
              setReposList([]);
            }
          } catch (err) {
            console.error(err);
            if (active) setReposList([]);
          } finally {
            if (active) setIsFetchingRepos(false);
          }
        } else {
          setSetupMode("local");
        }
      });
    }
    return () => {
      active = false;
    };
  }, [step, githubConnected]);

  const handleRepoChange = (repoId: string) => {
    setSelectedRepoId(repoId);
    setCloneError("");
    setCloneStatus("idle");
    const repo = reposList.find((r) => r.id.toString() === repoId);
    if (repo) {
      const parentFromPath = parentWorkspacePath(clonePath);
      const defaultParent = parentFromPath || defaultCloneParent;
      if (defaultParent) {
        setClonePath(joinWorkspacePath(defaultParent, repo.name));
      }
    }
  };

  const handleChooseClonePath = async () => {
    if (typeof window !== "undefined" && window.electron) {
      const selected = await window.electron.selectDirectory();
      if (selected) {
        setClonePath(selected);
        setCloneError("");
        setCloneStatus("idle");
      }
    }
  };

  const handleChooseManualPath = async () => {
    if (typeof window !== "undefined" && window.electron) {
      const selected = await window.electron.selectDirectory();
      if (selected) {
        setManualPath(selected);
        setManualError("");
        setManualStatus("idle");
      }
    }
  };

  const runCloneAndSetup = async () => {
    if (!selectedRepoId) {
      setCloneError("Please select a repository to clone");
      return;
    }
    const repo = reposList.find((r) => r.id.toString() === selectedRepoId);
    if (!repo) return;

    if (!clonePath) {
      setCloneError("Please specify a directory path to clone into");
      return;
    }

    setCloneStatus("cloning");
    setCloneError("");
    setCloneLogs([]);

    try {
      const cloneRes = await fetch("/api/github/clone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cloneUrl: repo.cloneUrl,
          localPath: clonePath,
        }),
      });

      if (!cloneRes.ok) {
        const errText = await cloneRes.text();
        let errMsg = "Failed to clone repository";
        try {
          const errData = JSON.parse(errText);
          errMsg = errData.error || errMsg;
        } catch {
          errMsg = errText || errMsg;
        }
        throw new Error(errMsg);
      }

      if (!cloneRes.body) {
        throw new Error("No output stream received from server.");
      }

      const cloneResult = await consumeCloneStream(cloneRes.body, (message) => {
        setCloneLogs((prev) => [...prev, message]);
      });
      const resolvedClonePath = cloneResult.path || clonePath;

      setCloneLogs((prev) => [...prev, "> Starting workspace database configuration..."]);

      const workspaceRecordName = repoName || repo.name;
      const profRes = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          name: workspaceRecordName,
          profession: "Developer Workspace",
        }),
      });

      const profData = await profRes.json();
      if (!profData.success) {
        throw new Error(profData.error || "Failed to initialize workspace record");
      }

      const newProfile = profData.profile as UserProfile;

      const updateRes = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update",
          id: newProfile.id,
          updates: {
            workspacePath: resolvedClonePath,
            workspaceType: "automatic",
          },
        }),
      });
      const updateData = await updateRes.json();
      if (!updateRes.ok || updateData.success === false) {
        throw new Error(updateData.error || "Failed to save workspace path");
      }

      const diagRes = await fetch("/api/workspace/diagnostics");
      const diagData = await diagRes.json();

      if (diagData.error) {
        throw new Error(diagData.error);
      }

      setManualScanResult(diagData as DiagnosticScanResult);
      setManualStatus("success");
      setCloneStatus("success");
    } catch (err: unknown) {
      setCloneStatus("error");
      setCloneError(err instanceof Error ? err.message : "Failed to clone and setup workspace.");
    }
  };

  const fetchGithubUserDetail = async () => {
    try {
      const res = await fetch("/api/github/user");
      if (res.ok) {
        const data = await res.json();
        setGithubUserDetail({
          avatarUrl: data.avatarUrl,
          htmlUrl: data.htmlUrl,
          name: data.name || data.login,
          bio: data.bio || "Active developer profile",
          publicRepos: data.publicRepos,
          login: data.login,
        });
      }
    } catch (e) {
      console.error("Failed to fetch GitHub user details", e);
    }
  };

  const loadProfiles = async () => {
    try {
      const res = await fetch("/api/profiles");
      const data = await res.json();
      const profiles = data.profiles || [];
      setProfilesList(profiles);

      if (window.electron?.updateDockMenu && Array.isArray(profiles)) {
        void window.electron.updateDockMenu(
          profiles.map((p: UserProfile) => ({ id: p.id, name: p.name, workspacePath: p.workspacePath }))
        );
      }

      const profileWithToken = profiles.find((p: UserProfile) => p.hasGitToken);
      if (profileWithToken || data.githubConnected) {
        setGithubConnected(true);
        setGitUsername(profileWithToken?.name || "");
        fetchGithubUserDetail();
      }

      if (profiles.length > 0 || data.githubConnected || isLocalOnlyMode()) {
        setStep("profile-selection");
      }
    } catch {
    } finally {
      setIsBootstrapping(false);
    }
  };

  useEffect(() => {
    Promise.resolve().then(() => {
      loadProfiles();
      oauth.checkOauthConfig();
    });

    const params = new URLSearchParams(window.location.search);
    if (params.get("oauth_success") === "true") {
      let username = "";
      let avatarUrl = "";
      try {
        username = sessionStorage.getItem("oauth_username") || "";
        avatarUrl = sessionStorage.getItem("oauth_avatar") || "";
        sessionStorage.removeItem("oauth_username");
        sessionStorage.removeItem("oauth_avatar");
      } catch (e) {
        console.error("sessionStorage read error:", e);
      }
      if (username) {
        Promise.resolve().then(() => {
          setGitUsername(username);
          setGitToken("");
          setGithubConnected(true);
          setGithubUserDetail({
            avatarUrl,
            htmlUrl: "",
            name: username,
            bio: "Active developer profile",
            publicRepos: 0,
            login: username,
          });
          setManualPath((prev) => prev || defaultCloneParent);
          setStep("profile-selection");
        });
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    } else if (params.get("oauth_error")) {
      void showNativeAlert("GitHub Authentication Failed", params.get("oauth_error") || undefined, "error");
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);

  const handleGitLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const username = gitUsername.trim();
    const token = gitToken.trim();

    if (!username) {
      void showNativeAlert("Username Required", "Please enter a GitHub username to continue.", "warning");
      return;
    }

    if (token) {
      setIsPatValidating(true);
      try {
        const res = await fetch("/api/github/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        });
        const data = await res.json();
        if (!res.ok || !data.valid) {
          void showNativeAlert("Invalid GitHub Token", data.error || "Check the token and try again.", "error");
          return;
        }
        setGitUsername(data.login || username);
        setGitToken("");
        setGithubConnected(true);
        setGithubUserDetail({
          avatarUrl: data.avatarUrl || "",
          htmlUrl: "",
          name: data.name || data.login || username,
          bio: "Active developer profile",
          publicRepos: 0,
          login: data.login || username,
        });
      } catch {
        void showNativeAlert("Validation Error", "Failed to validate GitHub token. Check your connection and try again.", "error");
        return;
      } finally {
        setIsPatValidating(false);
      }
    } else {
      // Continue without GitHub - remember local-only so next launch skips login.
      setGithubConnected(false);
      setGithubUserDetail(null);
      markLocalOnlyMode();
    }

    setManualPath((prev) => prev || defaultCloneParent);
    setStep("profile-selection");
  };

  const handleProfileSelect = async (profileId: string) => {
    try {
      const res = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "select", id: profileId }),
      });
      const data = await res.json();
      if (data.success) {
        markWorkspaceReady();
        router.push("/");
      } else {
        void showNativeAlert("Error Selecting Workspace", data.error, "error");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      void showNativeAlert("Error Selecting Workspace", msg, "error");
    }
  };

  const runManualScan = async () => {
    if (!manualPath) {
      setManualError("Please specify a directory path");
      return;
    }

    setManualStatus("scanning");
    setManualError("");

    try {
      const workspaceRecordName =
        repoName || basenameWorkspacePath(manualPath) || "local-repo";
      const profRes = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          name: workspaceRecordName,
          profession: "Developer Workspace",
        }),
      });

      const profData = await profRes.json();
      if (!profData.success) {
        throw new Error(profData.error || "Failed to initialize workspace record");
      }

      const newProfile = profData.profile as UserProfile;

      await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update",
          id: newProfile.id,
          updates: {
            workspacePath: manualPath,
            workspaceType: "manual",
          },
        }),
      });

      const diagRes = await fetch("/api/workspace/diagnostics");
      const diagData = await diagRes.json();

      if (diagData.error) {
        throw new Error(diagData.error);
      }

      setManualScanResult(diagData as DiagnosticScanResult);
      setManualStatus("success");
    } catch (err: unknown) {
      setManualStatus("error");
      setManualError(err instanceof Error ? err.message : "Failed to scan folder. Make sure the directory exists and contains a package.json.");
    }
  };

  const handleLaunchManual = () => {
    markWorkspaceReady();
    router.push("/");
  };

  const handleSetupNewRepository = () => {
    setStep("repo-selection");
    setRepoName("");
    setCloneStatus("idle");
    setCloneError("");
    setCloneLogs([]);
    setManualScanResult(null);
  };

  if (isBootstrapping) {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", backgroundColor: "var(--color-bg-default)", gap: "16px" }}>
        <Loader size="lg" label="Loading workspace launcher" />
        <div className="animate-pulse" style={{ color: "var(--color-fg-muted)", fontSize: "14px", fontWeight: "500", letterSpacing: "-0.2px" }}>
          Loading Workspace Launcher...
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col md:flex-row w-full h-screen overflow-hidden bg-surface text-on-surface"
      {...dragHandlers}
    >
      {isDragging && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(9, 105, 218, 0.15)",
            border: "3px dashed var(--color-accent-fg)",
            borderRadius: "8px",
            zIndex: 9999,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
            backdropFilter: "blur(6px)",
            gap: "12px",
          }}
        >
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--color-accent-fg)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--color-accent-fg)" }}>
            Drop folder to open in OmniSync
          </div>
        </div>
      )}
      {step === "login" ? (
        <LoginStep
          gitUsername={gitUsername}
          setGitUsername={setGitUsername}
          gitToken={gitToken}
          setGitToken={setGitToken}
          isPatValidating={isPatValidating}
          onGitLogin={handleGitLogin}
          onGitHubSignIn={oauth.handleGitHubSignIn}
          onSkipToProfileSelection={() => {
            markLocalOnlyMode();
            setStep("profile-selection");
          }}
          showOauthConfigForm={oauth.showOauthConfigForm}
          setShowOauthConfigForm={oauth.setShowOauthConfigForm}
          oauthConfigured={oauth.oauthConfigured}
          githubClientId={oauth.githubClientId}
          inputClientId={oauth.inputClientId}
          setInputClientId={oauth.setInputClientId}
          isSavingOauthConfig={oauth.isSavingOauthConfig}
          oauthConfigError={oauth.oauthConfigError}
          setOauthConfigError={oauth.setOauthConfigError}
          onSaveOauthConfig={oauth.handleSaveOauthConfig}
        />
      ) : (
        <div className="w-full flex-1 bg-background flex flex-col overflow-hidden">
          <div className="setup-header" data-tauri-drag-region>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "14px", fontWeight: "600", color: "var(--color-fg-default)" }}>OmniSync Workspace Launcher</span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
              {githubUserDetail && (
                <GitHubConnectedBadge
                  name={githubUserDetail.name}
                  login={githubUserDetail.login}
                  avatarUrl={githubUserDetail.avatarUrl}
                />
              )}

              <button
                className="btn btn-sm"
                onClick={() => router.push("/settings?return=/setup")}
                style={{ display: "flex", alignItems: "center", gap: "4px" }}
              >
                <Icon name="settings" size={14} />
                Settings
              </button>

              <button className="btn btn-sm btn-danger" onClick={handleLogout}>
                Logout
              </button>
            </div>
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: "40px 24px", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", width: "100%" }}>
            <div className="w-full max-w-[640px] animate-fade-slide">
              <SystemPermissionsPrompt />

              {step === "profile-selection" && (
                <ProfileSelectionStep
                  profilesList={profilesList}
                  onProfileSelect={handleProfileSelect}
                  onSetupNewRepository={handleSetupNewRepository}
                />
              )}

              {step === "repo-selection" && (
                <RepoSelectionStep
                  setupMode={setupMode}
                  setSetupMode={setSetupMode}
                  githubConnected={githubConnected}
                  isFetchingRepos={isFetchingRepos}
                  reposList={reposList}
                  selectedRepoId={selectedRepoId}
                  isRepoDropdownOpen={isRepoDropdownOpen}
                  setIsRepoDropdownOpen={setIsRepoDropdownOpen}
                  clonePath={clonePath}
                  setClonePath={setClonePath}
                  pathPlaceholder={pathPlaceholder}
                  cloneStatus={cloneStatus}
                  cloneError={cloneError}
                  setCloneError={setCloneError}
                  setCloneStatus={setCloneStatus}
                  cloneLogs={cloneLogs}
                  terminalEndRef={terminalEndRef}
                  manualPath={manualPath}
                  setManualPath={setManualPath}
                  manualStatus={manualStatus}
                  manualError={manualError}
                  setManualError={setManualError}
                  setManualStatus={setManualStatus}
                  manualScanResult={manualScanResult}
                  onRepoChange={handleRepoChange}
                  onChooseClonePath={handleChooseClonePath}
                  onChooseManualPath={handleChooseManualPath}
                  onRunCloneAndSetup={runCloneAndSetup}
                  onRunManualScan={runManualScan}
                  onLaunch={handleLaunchManual}
                  onBackToWorkspaces={() => setStep("profile-selection")}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {oauth.isOAuthModalOpen && oauth.oauthState !== "idle" && (
        <GitHubConnectModal
          phase={oauth.oauthState === "success" ? "success" : "authorizing"}
          userCode={oauth.userCode}
          verificationUri={oauth.verificationUri}
          statusText={oauth.oauthStatusText}
          copiedCode={oauth.copiedCode}
          username={githubUserDetail?.login || gitUsername}
          displayName={githubUserDetail?.name}
          avatarUrl={githubUserDetail?.avatarUrl}
          onCopyCode={oauth.copyUserCode}
          onClose={oauth.closeOAuthModal}
        />
      )}

      {/* Persistent until Node, Git, and GitHub CLI are available */}
      {(step === "profile-selection" || step === "login") && <DevToolsSetupPrompt />}
    </div>
  );
}
