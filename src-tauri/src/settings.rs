use std::env;
use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};

use crate::profiles::{decrypt_secret, encrypt_secret, read_profiles_store_raw};
use crate::shell_env;
use crate::state::{http_status_error, AppState};

pub const BUNDLED_GITHUB_OAUTH_CLIENT_ID: &str = "Ov23li8zIwN0BXPmjmA4";

fn default_shell_path() -> String {
    #[cfg(target_os = "windows")]
    {
        if shell_env::resolve_executable("pwsh").is_some() {
            "pwsh.exe".to_string()
        } else {
            "powershell.exe".to_string()
        }
    }
    #[cfg(target_os = "macos")]
    {
        env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

pub fn default_clone_parent() -> String {
    let home = if cfg!(target_os = "windows") {
        env::var("USERPROFILE").or_else(|_| env::var("HOME"))
    } else {
        env::var("HOME")
    }
    .unwrap_or_else(|_| ".".to_string());

    std::path::PathBuf::from(home)
        .join("Documents")
        .join("GitHub")
        .to_string_lossy()
        .into_owned()
}

pub fn default_global_settings() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("theme".into(), json!("dark"));
    m.insert("accentColor".into(), json!("cyan"));
    m.insert("uiScale".into(), json!(100));
    m.insert("compactMode".into(), json!(false));
    m.insert("defaultIde".into(), json!("vscode"));
    m.insert("customIdeCommand".into(), json!(""));
    m.insert("terminalShell".into(), json!(default_shell_path()));
    m.insert("terminalFontSize".into(), json!(13));
    m.insert("defaultClonePath".into(), json!(default_clone_parent()));
    m.insert("autoFetchEnabled".into(), json!(true));
    m.insert("autoFetchIntervalMinutes".into(), json!(5));
    m.insert("gitUsername".into(), json!(""));
    m.insert("gitEmail".into(), json!(""));
    m.insert("defaultBranch".into(), json!("main"));
    m.insert("showHiddenFiles".into(), json!(false));
    m.insert("confirmDestructiveActions".into(), json!(true));
    m.insert(
        "protectedBranches".into(),
        json!(["main", "master", "production"]),
    );
    m
}

pub fn read_global_settings(data_dir: &Path) -> Map<String, Value> {
    let mut settings = default_global_settings();
    let config_path = data_dir.join("config.json");
    if let Ok(raw) = fs::read_to_string(&config_path) {
        if let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(&raw) {
            let source_map = match parsed.get("settings") {
                Some(Value::Object(inner)) if !parsed.contains_key("theme") => inner,
                _ => &parsed,
            };
            for (k, v) in source_map {
                settings.insert(k.clone(), v.clone());
            }
        }
    }
    settings
}

pub fn write_global_settings(
    data_dir: &Path,
    updates: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let mut current = read_global_settings(data_dir);
    for (k, v) in updates {
        current.insert(k.clone(), v.clone());
    }
    let serialized = serde_json::to_string_pretty(&Value::Object(current.clone()))
        .map_err(|e| e.to_string())?;
    let config_path = data_dir.join("config.json");
    let tmp_path = data_dir.join("config.json.tmp");
    fs::write(&tmp_path, &serialized).map_err(|e| e.to_string())?;
    fs::rename(&tmp_path, &config_path).map_err(|e| e.to_string())?;
    Ok(current)
}

fn read_git_config_key(repo_path: &Path, key: &str) -> Option<String> {
    if let Ok(repo) = git2::Repository::open(repo_path) {
        if let Ok(cfg) = repo.config() {
            if let Ok(val) = cfg.get_string(key) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn write_git_config_key(repo_path: &Path, key: &str, value: &str) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return;
    }
    let _ = shell_env::command_no_window("git")
        .current_dir(repo_path)
        .args(["config", key, trimmed])
        .output();
}

pub fn active_workspace_path(data_dir: &Path) -> Option<std::path::PathBuf> {
    let store = read_profiles_store_raw(data_dir);
    let active_id = store.active_profile_id?;
    let profile = store.profiles.into_iter().find(|p| p.id == active_id)?;
    let ws = profile.workspace_path?.trim().to_string();
    if ws.is_empty() {
        return None;
    }
    let path = std::path::PathBuf::from(ws);
    if path.is_dir() {
        Some(path)
    } else {
        None
    }
}

#[tauri::command]
pub fn settings_get(state: tauri::State<'_, AppState>) -> Value {
    let _guard = state.store_lock.lock().ok();
    let mut settings = read_global_settings(&state.data_dir);

    if let Some(ws) = active_workspace_path(&state.data_dir) {
        let username_empty = settings
            .get("gitUsername")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if username_empty {
            if let Some(name) = read_git_config_key(&ws, "user.name") {
                settings.insert("gitUsername".into(), json!(name));
            }
        }

        let email_empty = settings
            .get("gitEmail")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if email_empty {
            if let Some(email) = read_git_config_key(&ws, "user.email") {
                settings.insert("gitEmail".into(), json!(email));
            }
        }

        let branch_empty = settings
            .get("defaultBranch")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if branch_empty {
            if let Some(branch) = read_git_config_key(&ws, "init.defaultBranch") {
                settings.insert("defaultBranch".into(), json!(branch));
            }
        }
    }

    json!({ "settings": Value::Object(settings) })
}

#[tauri::command]
pub fn settings_save(state: tauri::State<'_, AppState>, updates: Value) -> Value {
    let _guard = state.store_lock.lock().ok();
    let update_map = match updates {
        Value::Object(map) => {
            if let Some(Value::Object(inner)) = map.get("settings") {
                inner.clone()
            } else {
                map
            }
        }
        _ => return http_status_error(400, "Invalid settings payload."),
    };

    match write_global_settings(&state.data_dir, &update_map) {
        Ok(saved) => {
            if let Some(ws) = active_workspace_path(&state.data_dir) {
                if let Some(name) = update_map.get("gitUsername").and_then(|v| v.as_str()) {
                    write_git_config_key(&ws, "user.name", name);
                }
                if let Some(email) = update_map.get("gitEmail").and_then(|v| v.as_str()) {
                    write_git_config_key(&ws, "user.email", email);
                }
            }
            json!({ "success": true, "settings": Value::Object(saved) })
        }
        Err(err) => http_status_error(500, err),
    }
}

pub fn read_oauth_client_id(data_dir: &Path) -> String {
    let path = data_dir.join("oauth.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
            if let Some(cid) = obj.get("clientId").and_then(|v| v.as_str()) {
                let trimmed = cid.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    BUNDLED_GITHUB_OAUTH_CLIENT_ID.to_string()
}

pub fn read_oauth_client_secret(data_dir: &Path) -> Option<String> {
    let path = data_dir.join("oauth.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
            if let Some(enc) = obj.get("clientSecret").and_then(|v| v.as_str()) {
                let dec = decrypt_secret(data_dir, enc);
                if !dec.trim().is_empty() {
                    return Some(dec);
                }
            }
        }
    }
    None
}

#[tauri::command]
pub fn auth_config_get(state: tauri::State<'_, AppState>) -> Value {
    let _guard = state.store_lock.lock().ok();
    let path = state.data_dir.join("oauth.json");
    let mut configured = false;
    let mut client_id = String::new();

    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
            if let Some(cid) = obj.get("clientId").and_then(|v| v.as_str()) {
                if !cid.trim().is_empty() {
                    client_id = cid.trim().to_string();
                    configured = true;
                }
            }
        }
    }

    if client_id.is_empty() {
        client_id = BUNDLED_GITHUB_OAUTH_CLIENT_ID.to_string();
    }

    json!({
        "hasConfig": true,
        "hasCustomConfig": configured,
        "clientId": client_id,
    })
}

#[tauri::command]
pub fn auth_config_save(
    state: tauri::State<'_, AppState>,
    client_id: String,
    client_secret: String,
) -> Value {
    let _guard = state.store_lock.lock().ok();
    let cid = client_id.trim();
    if cid.is_empty() {
        return http_status_error(400, "GitHub OAuth Client ID is required.");
    }

    if let Err(e) = fs::create_dir_all(&state.data_dir) {
        return http_status_error(500, e.to_string());
    }

    let enc_secret = if client_secret.trim().is_empty() {
        String::new()
    } else {
        encrypt_secret(&state.data_dir, client_secret.trim())
    };

    let payload = json!({
        "clientId": cid,
        "clientSecret": enc_secret,
    });

    let path = state.data_dir.join("oauth.json");
    if let Err(e) = fs::write(
        &path,
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    ) {
        return http_status_error(500, e.to_string());
    }

    json!({ "success": true })
}
