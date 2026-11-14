use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::ipc::Channel;

use crate::profiles::{read_profiles_store_raw, resolve_effective_token};
use crate::shell_env;
use crate::state::{http_status_error, AppState};

fn active_workspace_dir(data_dir: &Path, profile_id: Option<&str>) -> Result<PathBuf, (u16, String)> {
    let store = read_profiles_store_raw(data_dir);
    let target_id = profile_id
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .or(store.active_profile_id);
    let Some(pid) = target_id else {
        return Err((400, "No active profile selected.".to_string()));
    };
    let Some(profile) = store.profiles.into_iter().find(|p| p.id == pid) else {
        return Err((404, "Profile not found.".to_string()));
    };
    let Some(ws) = profile.workspace_path else {
        return Err((400, "Profile has no workspace directory.".to_string()));
    };
    let p = PathBuf::from(ws);
    if !p.is_dir() {
        return Err((404, "Workspace directory does not exist.".to_string()));
    }
    Ok(p)
}

fn parse_major(ver: &str) -> Option<u32> {
    let cleaned = ver.trim().trim_start_matches(|c: char| !c.is_ascii_digit());
    cleaned
        .split('.')
        .next()
        .and_then(|part| {
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u32>().ok()
        })
}

fn is_engine_compatible(actual_version: &str, engine_spec: &str) -> bool {
    let spec = engine_spec.trim();
    if spec.is_empty() || spec == "*" {
        return true;
    }
    let Some(actual_major) = parse_major(actual_version) else {
        return true;
    };
    // Check simple >=N, ^N, or ~N expressions
    for clause in spec.split("||") {
        let c = clause.trim();
        if let Some(req_major) = parse_major(c) {
            if c.starts_with(">=") {
                if actual_major >= req_major {
                    return true;
                }
            } else if c.starts_with('^') || c.starts_with('~') {
                if actual_major == req_major || (c.starts_with('^') && actual_major >= req_major) {
                    return true;
                }
            } else if actual_major == req_major || actual_major >= req_major {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

fn run_simple_version(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = shell_env::command_no_window(program);
    cmd.args(args);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn extract_github_slug(remote_url: &str) -> Option<(String, String)> {
    let trimmed = remote_url.trim().trim_end_matches(".git");
    if let Some(rest) = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))
    {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 2 {
            return Some((parts[0].to_string(), parts[1].to_string()));
        }
    }
    None
}

async fn fetch_github_releases_and_deployments(
    owner: &str,
    repo: &str,
    token: Option<&str>,
) -> (Vec<Value>, Vec<Value>) {
    let Ok(client) = reqwest::Client::builder()
        .user_agent("OmniSync-Desktop/0.2.2")
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return (Vec::new(), Vec::new());
    };

    let rel_url = format!("https://api.github.com/repos/{owner}/{repo}/releases?per_page=5");
    let dep_url = format!("https://api.github.com/repos/{owner}/{repo}/deployments?per_page=5");

    let mut rel_req = client.get(&rel_url).header("Accept", "application/vnd.github+json");
    let mut dep_req = client.get(&dep_url).header("Accept", "application/vnd.github+json");
    if let Some(tok) = token {
        rel_req = rel_req.bearer_auth(tok);
        dep_req = dep_req.bearer_auth(tok);
    }

    let (rel_res, dep_res) = tokio::join!(rel_req.send(), dep_req.send());

    let releases = match rel_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.as_array().cloned())
            .map(|arr| {
                arr.into_iter()
                    .map(|item| {
                        json!({
                            "tagName": item.get("tag_name").and_then(|v| v.as_str()).unwrap_or(""),
                            "name": item.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                            "publishedAt": item.get("published_at").and_then(|v| v.as_str()).unwrap_or(""),
                            "htmlUrl": item.get("html_url").and_then(|v| v.as_str()).unwrap_or(""),
                            "prerelease": item.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    };

    let deployments = match dep_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.as_array().cloned())
            .map(|arr| {
                arr.into_iter()
                    .map(|item| {
                        json!({
                            "id": item.get("id").and_then(|v| v.as_u64()).unwrap_or(0),
                            "environment": item.get("environment").and_then(|v| v.as_str()).unwrap_or("production"),
                            "description": item.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                            "createdAt": item.get("created_at").and_then(|v| v.as_str()).unwrap_or(""),
                            "url": Value::Null,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    };

    (releases, deployments)
}

#[tauri::command]
pub async fn diagnostics_get(
    state: tauri::State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<Value, String> {
    let ws = match active_workspace_dir(&state.data_dir, profile_id.as_deref()) {
        Ok(p) => p,
        Err((s, m)) => return Ok(http_status_error(s, m)),
    };

    let token = {
        let _g = state.store_lock.lock().ok();
        resolve_effective_token(&state.data_dir, profile_id.as_deref())
    };

    let ws_clone = ws.clone();
    let local_info = tokio::task::spawn_blocking(move || {
        let node_version = run_simple_version("node", &["--version"])
            .unwrap_or_else(|| "Not installed".to_string());
        let npm_version_raw = run_simple_version("npm", &["--version"]);
        let is_npm_available = npm_version_raw.is_some();
        let npm_version = npm_version_raw.unwrap_or_else(|| "unknown".to_string());

        let pkg_path = ws_clone.join("package.json");
        let pkg_json: Value = fs::read_to_string(&pkg_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| json!({}));

        let project_name = pkg_json
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let project_version = pkg_json
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("0.0.0")
            .to_string();
        let project_description = pkg_json
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let engines_node = pkg_json
            .get("engines")
            .and_then(|e| e.get("node"))
            .and_then(|v| v.as_str())
            .unwrap_or("*")
            .to_string();
        let engines_npm = pkg_json
            .get("engines")
            .and_then(|e| e.get("npm"))
            .and_then(|v| v.as_str())
            .unwrap_or("*")
            .to_string();

        let is_node_compatible = is_engine_compatible(&node_version, &engines_node);
        let is_npm_compatible = if is_npm_available {
            is_engine_compatible(&npm_version, &engines_npm)
        } else {
            false
        };

        let mut dependencies = Vec::new();
        let mut missing_dependencies = Vec::new();
        let node_modules_dir = ws_clone.join("node_modules");

        for section in ["dependencies", "devDependencies"] {
            if let Some(map) = pkg_json.get(section).and_then(|v| v.as_object()) {
                for (name, ver_val) in map {
                    let version = ver_val.as_str().unwrap_or("*").to_string();
                    let mod_path = node_modules_dir.join(name);
                    let installed = mod_path.is_dir();
                    if !installed {
                        missing_dependencies.push(name.clone());
                    }
                    dependencies.push(json!({
                        "name": name,
                        "version": version,
                        "installed": installed,
                        "isDev": section == "devDependencies",
                    }));
                }
            }
        }
        dependencies.sort_by(|a, b| {
            let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
            an.cmp(bn)
        });

        let total_dependencies = dependencies.len();

        let mut current_branch = String::new();
        let mut remote_url = String::new();
        let mut git_author_name = String::new();
        let mut git_author_email = String::new();

        if let Ok(repo) = git2::Repository::open(&ws_clone) {
            if let Ok(head) = repo.head() {
                current_branch = head.shorthand().unwrap_or("HEAD").to_string();
            }
            if let Ok(remote) = repo.find_remote("origin") {
                remote_url = remote.url().unwrap_or("").to_string();
            }
            if let Ok(cfg) = repo.config() {
                git_author_name = cfg.get_string("user.name").unwrap_or_default();
                git_author_email = cfg.get_string("user.email").unwrap_or_default();
            }
        }

        (
            node_version,
            engines_node,
            is_node_compatible,
            npm_version,
            is_npm_available,
            engines_npm,
            is_npm_compatible,
            project_name,
            project_version,
            project_description,
            dependencies,
            missing_dependencies,
            total_dependencies,
            current_branch,
            remote_url,
            git_author_name,
            git_author_email,
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    let (
        node_version,
        engines_node,
        is_node_compatible,
        npm_version,
        is_npm_available,
        engines_npm,
        is_npm_compatible,
        project_name,
        project_version,
        project_description,
        dependencies,
        missing_dependencies,
        total_dependencies,
        current_branch,
        remote_url,
        git_author_name,
        git_author_email,
    ) = local_info;

    let (releases, deployments) = if let Some((owner, repo)) = extract_github_slug(&remote_url) {
        fetch_github_releases_and_deployments(&owner, &repo, token.as_deref()).await
    } else {
        (Vec::new(), Vec::new())
    };

    Ok(json!({
        "nodeVersion": node_version,
        "enginesNode": engines_node,
        "isNodeCompatible": is_node_compatible,
        "npmVersion": npm_version,
        "isNpmAvailable": is_npm_available,
        "enginesNpm": engines_npm,
        "isNpmCompatible": is_npm_compatible,
        "projectName": project_name,
        "projectVersion": project_version,
        "projectDescription": project_description,
        "dependencies": dependencies,
        "missingDependencies": missing_dependencies,
        "totalDependencies": total_dependencies,
        "currentBranch": current_branch,
        "remoteUrl": remote_url,
        "gitAuthorName": git_author_name,
        "gitAuthorEmail": git_author_email,
        "releases": releases,
        "deployments": deployments,
    }))
}

#[tauri::command]
pub async fn diagnostics_run(
    state: tauri::State<'_, AppState>,
    action: String,
    clean_modules: Option<bool>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    let ws = match active_workspace_dir(&state.data_dir, None) {
        Ok(p) => p,
        Err((_, m)) => {
            let _ = on_event.send(json!({ "type": "error", "message": m }));
            return Err(m);
        }
    };

    let clean_nm = clean_modules.unwrap_or(false);
    let act = action.clone();

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        if act == "clean-modules" || (clean_nm && act == "install") {
            let nm_path = ws.join("node_modules");
            if nm_path.exists() {
                let _ = on_event.send(json!({
                    "type": "log",
                    "message": "Removing node_modules directory..."
                }));
                if let Err(e) = fs::remove_dir_all(&nm_path) {
                    let msg = format!("Failed to remove node_modules: {e}");
                    let _ = on_event.send(json!({ "type": "error", "message": msg }));
                    return Err(msg);
                }
                let _ = on_event.send(json!({
                    "type": "log",
                    "message": "Removed node_modules cleanly."
                }));
            }
            if act == "clean-modules" {
                let _ = on_event.send(json!({
                    "type": "success",
                    "message": "Clean modules completed."
                }));
                return Ok(());
            }
        }

        let npm_args: Vec<&str> = match act.as_str() {
            "clean-cache" => vec!["cache", "clean", "--force"],
            "audit-fix" => vec!["audit", "fix"],
            "install" => vec!["install"],
            other => {
                let msg = format!("Unsupported diagnostics action: {other}");
                let _ = on_event.send(json!({ "type": "error", "message": msg }));
                return Err(msg);
            }
        };

        let npm_bin = if cfg!(target_os = "windows") {
            "npm.cmd"
        } else {
            "npm"
        };

        let _ = on_event.send(json!({
            "type": "log",
            "message": format!("Running: npm {}", npm_args.join(" "))
        }));

        let mut cmd = shell_env::command_no_window(npm_bin);
        cmd.current_dir(&ws)
            .args(&npm_args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Failed to run npm: {e}");
                let _ = on_event.send(json!({ "type": "error", "message": msg }));
                return Err(msg);
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let t_out = stdout.map(|out| {
            let ev = on_event.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(out).lines().map_while(Result::ok) {
                    let _ = ev.send(json!({ "type": "log", "message": line }));
                }
            })
        });

        let t_err = stderr.map(|err| {
            let ev = on_event.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    let _ = ev.send(json!({ "type": "log", "message": line }));
                }
            })
        });

        let status = child.wait().map_err(|e| e.to_string())?;
        if let Some(h) = t_out {
            let _ = h.join();
        }
        if let Some(h) = t_err {
            let _ = h.join();
        }

        if status.success() {
            let _ = on_event.send(json!({
                "type": "success",
                "message": "Maintenance command completed."
            }));
            Ok(())
        } else {
            let msg = format!(
                "Command failed with exit code {}",
                status.code().unwrap_or(1)
            );
            let _ = on_event.send(json!({ "type": "error", "message": msg }));
            Err(msg)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
