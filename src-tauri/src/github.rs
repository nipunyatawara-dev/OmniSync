use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::Stdio;

use serde_json::{json, Value};
use tauri::ipc::Channel;
use url::Url;

use crate::profiles::{
    clear_github_session_record, encrypt_secret, read_github_session, read_profiles_store_raw,
    resolve_effective_token, save_github_session_record, write_profiles_store_raw,
};
use crate::safety::validate_clone_destination;
use crate::settings::{read_oauth_client_id, read_oauth_client_secret};
use crate::shell_env;
use crate::state::{http_status_error, AppState};

fn github_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("OmniSync-Desktop/0.2.2")
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))
}

async fn fetch_github_profile_json(token: &str) -> Result<Value, (u16, String)> {
    let client = github_http_client().map_err(|e| (500, e))?;
    let resp = client
        .get("https://api.github.com/user")
        .header("Accept", "application/vnd.github+json")
        .bearer_auth(token.trim())
        .send()
        .await
        .map_err(|e| (502, format!("Failed to reach GitHub API: {e}")))?;

    let status = resp.status().as_u16();
    let json_val: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| json!({ "message": "Invalid response from GitHub API" }));

    if status == 401 || status == 403 {
        let msg = json_val
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Invalid or expired GitHub token.")
            .to_string();
        return Err((401, msg));
    }
    if !(200..300).contains(&status) {
        let msg = json_val
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("GitHub user request failed.")
            .to_string();
        return Err((status, msg));
    }

    Ok(json_val)
}

#[tauri::command]
pub async fn github_device_code(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    let client_id = {
        let _g = state.store_lock.lock().ok();
        read_oauth_client_id(&state.data_dir)
    };
    let client = github_http_client()?;
    let resp = client
        .post("https://github.com/login/device/code")
        .header("Accept", "application/json")
        .json(&json!({
            "client_id": client_id,
            "scope": "repo read:user user:email",
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to contact GitHub Device Flow: {e}"))?;

    let status = resp.status().as_u16();
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) || body.get("error").is_some() {
        let msg = body
            .get("error_description")
            .or_else(|| body.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("Failed to initialize GitHub Device Flow.");
        return Ok(http_status_error(status.max(400), msg));
    }

    Ok(json!({
        "deviceCode": body.get("device_code").and_then(|v| v.as_str()).unwrap_or(""),
        "userCode": body.get("user_code").and_then(|v| v.as_str()).unwrap_or(""),
        "verificationUri": body.get("verification_uri").and_then(|v| v.as_str()).unwrap_or("https://github.com/login/device"),
        "interval": body.get("interval").and_then(|v| v.as_u64()).unwrap_or(5),
        "expiresIn": body.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(900),
    }))
}

#[tauri::command]
pub async fn github_device_poll(
    state: tauri::State<'_, AppState>,
    device_code: String,
) -> Result<Value, String> {
    let (client_id, client_secret) = {
        let _g = state.store_lock.lock().ok();
        (
            read_oauth_client_id(&state.data_dir),
            read_oauth_client_secret(&state.data_dir),
        )
    };

    let mut payload = json!({
        "client_id": client_id,
        "device_code": device_code.trim(),
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
    });
    if let Some(sec) = client_secret {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("client_secret".into(), json!(sec));
        }
    }

    let client = github_http_client()?;
    let resp = client
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Network error polling GitHub OAuth: {e}"))?;

    let body: Value = resp.json().await.map_err(|e| e.to_string())?;

    if let Some(err) = body.get("error").and_then(|v| v.as_str()) {
        if err == "authorization_pending" || err == "slow_down" {
            return Ok(json!({ "status": "pending" }));
        }
        let desc = body
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or(err);
        return Ok(json!({ "status": "error", "error": desc }));
    }

    let Some(access_token) = body.get("access_token").and_then(|v| v.as_str()) else {
        return Ok(json!({ "status": "error", "error": "Missing access token in GitHub response." }));
    };

    let user = match fetch_github_profile_json(access_token).await {
        Ok(u) => u,
        Err((_, msg)) => return Ok(json!({ "status": "error", "error": msg })),
    };

    let username = user
        .get("login")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let avatar_url = user
        .get("avatar_url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    {
        let _g = state.store_lock.lock().ok();
        let _ = save_github_session_record(
            &state.data_dir,
            access_token,
            username.clone(),
            avatar_url.clone(),
        );
        // Sync to active profile if one is currently selected
        let mut store = read_profiles_store_raw(&state.data_dir);
        if let Some(aid) = store.active_profile_id.clone() {
            if let Some(profile) = store.profiles.iter_mut().find(|p| p.id == aid) {
                profile.git_token = Some(encrypt_secret(&state.data_dir, access_token));
                profile.github_username = username.clone();
                profile.github_avatar_url = avatar_url.clone();
                let _ = write_profiles_store_raw(&state.data_dir, &store);
            }
        }
    }

    Ok(json!({
        "status": "success",
        "username": username,
        "avatarUrl": avatar_url,
    }))
}

#[tauri::command]
pub async fn github_repos(
    state: tauri::State<'_, AppState>,
    bearer_token: Option<String>,
) -> Result<Value, String> {
    let token_opt = bearer_token
        .as_deref()
        .map(|t| t.trim().trim_start_matches("Bearer ").trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let _g = state.store_lock.lock().ok();
            resolve_effective_token(&state.data_dir, None)
        });

    let Some(token) = token_opt else {
        return Ok(http_status_error(401, "GitHub account not connected."));
    };

    let client = github_http_client()?;
    let resp = client
        .get("https://api.github.com/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member")
        .header("Accept", "application/vnd.github+json")
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch GitHub repositories: {e}"))?;

    let status = resp.status().as_u16();
    let json_val: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !(200..300).contains(&status) {
        let msg = json_val
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("GitHub repository list request failed.");
        return Ok(http_status_error(status, msg));
    }

    let repos: Vec<Value> = json_val
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|r| {
                    json!({
                        "id": r.get("id").and_then(|v| v.as_u64()).unwrap_or(0),
                        "name": r.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        "fullName": r.get("full_name").and_then(|v| v.as_str()).unwrap_or(""),
                        "description": r.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        "cloneUrl": r.get("clone_url").and_then(|v| v.as_str()).unwrap_or(""),
                        "private": r.get("private").and_then(|v| v.as_bool()).unwrap_or(false),
                        "owner": r.get("owner").and_then(|o| o.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({ "repos": repos }))
}

#[tauri::command]
pub async fn github_validate(token: String) -> Result<Value, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Ok(http_status_error(400, "Token is required."));
    }
    match fetch_github_profile_json(trimmed).await {
        Ok(u) => Ok(json!({
            "valid": true,
            "login": u.get("login").and_then(|v| v.as_str()).unwrap_or(""),
            "name": u.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            "avatarUrl": u.get("avatar_url").and_then(|v| v.as_str()).unwrap_or(""),
        })),
        Err((status, msg)) => Ok(http_status_error(status, msg)),
    }
}

#[tauri::command]
pub async fn github_user(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    let token = {
        let _g = state.store_lock.lock().ok();
        resolve_effective_token(&state.data_dir, None)
    };
    let Some(tok) = token else {
        return Ok(http_status_error(401, "Not connected to GitHub."));
    };
    match fetch_github_profile_json(&tok).await {
        Ok(u) => Ok(json!({
            "login": u.get("login").and_then(|v| v.as_str()).unwrap_or(""),
            "name": u.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            "avatarUrl": u.get("avatar_url").and_then(|v| v.as_str()).unwrap_or(""),
            "htmlUrl": u.get("html_url").and_then(|v| v.as_str()).unwrap_or(""),
            "bio": u.get("bio").and_then(|v| v.as_str()).unwrap_or(""),
            "publicRepos": u.get("public_repos").and_then(|v| v.as_u64()).unwrap_or(0),
        })),
        Err((status, msg)) => Ok(http_status_error(status, msg)),
    }
}

#[tauri::command]
pub fn github_session_save(
    state: tauri::State<'_, AppState>,
    token: String,
    login: Option<String>,
    avatar_url: Option<String>,
) -> Value {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return http_status_error(400, "GitHub token is required.");
    }
    let _g = state.store_lock.lock().ok();
    match save_github_session_record(&state.data_dir, trimmed, login, avatar_url) {
        Ok(_) => json!({ "success": true }),
        Err(e) => http_status_error(500, e),
    }
}

#[tauri::command]
pub fn github_session_clear(state: tauri::State<'_, AppState>) -> Value {
    let _g = state.store_lock.lock().ok();
    clear_github_session_record(&state.data_dir);
    json!({ "success": true })
}

fn validate_github_clone_url(raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid clone URL.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS GitHub clone URLs are permitted.".to_string());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host != "github.com" {
        return Err("Clone host must be github.com.".to_string());
    }
    Ok(parsed.to_string())
}

#[tauri::command]
pub async fn github_clone(
    state: tauri::State<'_, AppState>,
    clone_url: String,
    local_path: String,
    on_event: Channel<Value>,
) -> Result<(), String> {
    let clean_url = match validate_github_clone_url(&clone_url) {
        Ok(u) => u,
        Err(e) => {
            let _ = on_event.send(json!({ "type": "error", "message": e }));
            return Err(e);
        }
    };

    let dest: PathBuf = match validate_clone_destination(&local_path) {
        Ok(p) => p,
        Err((_, msg)) => {
            let _ = on_event.send(json!({ "type": "error", "message": msg }));
            return Err(msg);
        }
    };

    if let Some(parent) = dest.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            let msg = format!("Failed to prepare clone parent folder: {e}");
            let _ = on_event.send(json!({ "type": "error", "message": msg }));
            return Err(msg);
        }
    }

    let token = {
        let _g = state.store_lock.lock().ok();
        resolve_effective_token(&state.data_dir, None)
            .or_else(|| read_github_session(&state.data_dir).map(|(t, _, _)| t))
    };

    let dest_str = dest.to_string_lossy().into_owned();
    let _ = on_event.send(json!({
        "type": "log",
        "message": format!("Cloning {} into {}...", clean_url, dest_str)
    }));

    let result = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut cmd = shell_env::command_no_window("git");
        cmd.env("GIT_TERMINAL_PROMPT", "0")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(tok) = token.as_deref().filter(|t| !t.is_empty()) {
            let instead = format!(
                "url.https://x-access-token:{}@github.com/.insteadOf=https://github.com/",
                tok.trim()
            );
            cmd.arg("-c").arg(instead);
        }

        cmd.args(["clone", "--progress", &clean_url, &dest_str]);

        let mut child = cmd.spawn().map_err(|e| format!("Failed to start git clone: {e}"))?;

        let mut err_buf = Vec::new();
        if let Some(mut stderr) = child.stderr.take() {
            let mut chunk = [0u8; 512];
            let mut acc = String::new();
            while let Ok(n) = stderr.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                err_buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&chunk[..n]);
                acc.push_str(&text);
                while let Some(pos) = acc.find(['\n', '\r']) {
                    let msg = acc[..pos].trim().to_string();
                    acc.drain(..=pos);
                    if !msg.is_empty() {
                        let safe = match token.as_deref() {
                            Some(t) if !t.is_empty() => msg.replace(t, "***"),
                            _ => msg,
                        };
                        let _ = on_event.send(json!({ "type": "log", "message": safe }));
                    }
                }
            }
            if !acc.trim().is_empty() {
                let safe = match token.as_deref() {
                    Some(t) if !t.is_empty() => acc.trim().replace(t, "***"),
                    _ => acc.trim().to_string(),
                };
                let _ = on_event.send(json!({ "type": "log", "message": safe }));
            }
        }

        let status = child.wait().map_err(|e| format!("git clone failed: {e}"))?;
        if !status.success() {
            let err_text = String::from_utf8_lossy(&err_buf).trim().to_string();
            let safe = match token.as_deref() {
                Some(t) if !t.is_empty() => err_text.replace(t, "***"),
                _ => err_text,
            };
            let msg = if safe.is_empty() {
                "git clone failed with non-zero exit code.".to_string()
            } else {
                safe
            };
            let _ = on_event.send(json!({ "type": "error", "message": msg }));
            return Err(msg);
        }

        // Scrub remote origin URL back to canonical HTTPS URL just to be certain
        let _ = shell_env::command_no_window("git")
            .current_dir(&dest)
            .args(["remote", "set-url", "origin", &clean_url])
            .output();

        let _ = on_event.send(json!({
            "type": "success",
            "path": dest_str,
            "message": "Clone completed cleanly."
        }));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?;

    result
}
