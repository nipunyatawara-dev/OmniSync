use std::env;
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::AppHandle;

use crate::profiles::read_profiles_store_raw;
use crate::settings::{default_clone_parent, read_global_settings};
use crate::shell_env;
use crate::state::{http_status_error, node_platform_name, AppState};
use crate::watcher;

#[tauri::command]
pub fn system_paths() -> Value {
    let home_dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let username = env::var("USER")
        .or_else(|_| env::var("USERNAME"))
        .unwrap_or_else(|_| "user".to_string());
    let clone_parent = default_clone_parent();

    json!({
        "homeDir": home_dir,
        "username": username,
        "defaultCloneParent": clone_parent,
    })
}

#[tauri::command]
pub fn platform_launch_options(state: tauri::State<'_, AppState>) -> Value {
    let guard = state.launch.lock().expect("launch lock");
    json!({
        "launchOptions": guard.launch_options,
    })
}

fn spawn_ide(ide: &str, custom_cmd: &str, target_path: &str) -> Result<(), String> {
    let ide_lower = ide.trim().to_lowercase();

    if ide_lower == "custom" {
        let trimmed = custom_cmd.trim();
        if trimmed.is_empty() {
            return Err("Custom IDE command is empty.".into());
        }
        let mut parts = trimmed.split_whitespace();
        let bin = parts.next().ok_or("Missing IDE executable.")?;
        let extra_args: Vec<&str> = parts.collect();
        let mut cmd = shell_env::command_no_window(bin);
        cmd.args(&extra_args).arg(target_path);
        cmd.spawn()
            .map_err(|e| format!("Failed to launch custom IDE: {e}"))?;
        return Ok(());
    }

    let (cli_candidates, mac_app_name): (&[&str], Option<&str>) = match ide_lower.as_str() {
        "cursor" => (&["cursor"], Some("Cursor")),
        "windsurf" => (&["windsurf"], Some("Windsurf")),
        "zed" => (&["zed"], Some("Zed")),
        "antigravity" | "agy" => (&["agy", "antigravity"], Some("Antigravity")),
        "xcode" => (&["xed"], Some("Xcode")),
        "finder" | "explorer" | "folder" => {
            open::that(target_path).map_err(|e| e.to_string())?;
            return Ok(());
        }
        _ => (&["code"], Some("Visual Studio Code")),
    };

    for bin in cli_candidates {
        if let Some(resolved) = shell_env::resolve_executable(bin) {
            let mut cmd = shell_env::command_no_window(&resolved.to_string_lossy());
            cmd.arg(target_path);
            if cmd.spawn().is_ok() {
                return Ok(());
            }
        }
    }

    #[cfg(target_os = "macos")]
    if let Some(app_name) = mac_app_name {
        let mut cmd = shell_env::command_no_window("open");
        cmd.args(["-a", app_name, target_path]);
        if let Ok(status) = cmd.status() {
            if status.success() {
                return Ok(());
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    let _ = mac_app_name;

    // Fallback to OS default opener
    open::that(target_path).map_err(|e| format!("Failed to open IDE or path: {e}"))
}

#[tauri::command]
pub fn platform_launch_target(state: tauri::State<'_, AppState>, payload: Value) -> Value {
    let Some(obj) = payload.as_object() else {
        return http_status_error(400, "Invalid launch payload.");
    };

    if let Some(url) = obj
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("https://")
            || lower.starts_with("http://")
            || lower.starts_with("mailto:"))
        {
            return http_status_error(403, "Only http, https, and mailto URLs are permitted.");
        }
        return match open::that(url) {
            Ok(_) => json!({ "success": true }),
            Err(e) => http_status_error(500, format!("Failed to open external URL: {e}")),
        };
    }

    let (active_ws, active_ide, default_ide, custom_ide) = {
        let _g = state.store_lock.lock().ok();
        let store = read_profiles_store_raw(&state.data_dir);
        let settings = read_global_settings(&state.data_dir);
        let active = store
            .active_profile_id
            .as_deref()
            .and_then(|aid| store.profiles.iter().find(|p| p.id == aid));
        (
            active.and_then(|p| p.workspace_path.clone()),
            active.and_then(|p| p.ide.clone()),
            settings
                .get("defaultIde")
                .and_then(|v| v.as_str())
                .unwrap_or("vscode")
                .to_string(),
            settings
                .get("customIdeCommand")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        )
    };

    let target_path = obj
        .get("path")
        .or_else(|| obj.get("workspacePath"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(active_ws);

    let Some(path_str) = target_path else {
        return http_status_error(400, "No target workspace path provided.");
    };

    let chosen_ide = obj
        .get("ide")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(active_ide)
        .unwrap_or(default_ide);

    match spawn_ide(&chosen_ide, &custom_ide, &path_str) {
        Ok(_) => json!({ "success": true, "ide": chosen_ide, "path": path_str }),
        Err(e) => http_status_error(500, e),
    }
}

#[tauri::command]
pub fn platform_reveal_path(target_path: String) -> bool {
    let p = PathBuf::from(target_path.trim());
    if !p.exists() {
        return false;
    }

    #[cfg(target_os = "macos")]
    {
        return shell_env::command_no_window("open")
            .args(["-R", &p.to_string_lossy()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
    }
    #[cfg(target_os = "windows")]
    {
        let arg = format!("/select,{}", p.to_string_lossy());
        return shell_env::command_no_window("explorer")
            .arg(arg)
            .spawn()
            .is_ok();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let dir = if p.is_dir() {
            p.as_path()
        } else {
            p.parent().unwrap_or(p.as_path())
        };
        open::that(dir).is_ok()
    }
}

#[cfg(target_os = "macos")]
fn probe_dir_readable(path: PathBuf) -> bool {
    if !path.exists() {
        return true;
    }
    fs::read_dir(path).is_ok()
}

#[tauri::command]
pub fn platform_check_permissions() -> Value {
    let platform = node_platform_name();
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().unwrap_or_default();
        let desktop = probe_dir_readable(home.join("Desktop"));
        let documents = probe_dir_readable(home.join("Documents"));
        let downloads = probe_dir_readable(home.join("Downloads"));
        let fda = desktop && documents && downloads;
        return json!({
            "platform": platform,
            "fullDiskAccess": fda,
            "folders": {
                "desktop": desktop,
                "documents": documents,
                "downloads": downloads,
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        json!({
            "platform": platform,
            "fullDiskAccess": true,
            "folders": {
                "desktop": true,
                "documents": true,
                "downloads": true,
            }
        })
    }
}

#[tauri::command]
pub fn platform_request_folder_access(folder: String) -> Value {
    let trimmed = folder.trim();
    let target = if let Some(home) = dirs::home_dir() {
        match trimmed.to_ascii_lowercase().as_str() {
            "desktop" => home.join("Desktop"),
            "documents" => home.join("Documents"),
            "downloads" => home.join("Downloads"),
            _ => PathBuf::from(trimmed),
        }
    } else {
        PathBuf::from(trimmed)
    };

    let granted = if target.exists() {
        fs::read_dir(&target).is_ok()
    } else {
        true
    };

    json!({
        "granted": granted,
        "folder": target.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub fn platform_open_privacy_settings(pane: String) -> bool {
    #[cfg(target_os = "macos")]
    {
        let anchor = if pane.to_ascii_lowercase().contains("files") {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"
        } else {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        };
        return open::that(anchor).is_ok();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = pane;
        return open::that("ms-settings:privacy-broadfilesystemaccess").is_ok();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = pane;
        false
    }
}

#[tauri::command]
pub fn platform_set_window_title(window: tauri::Window, title: String) -> bool {
    window.set_title(&title).is_ok()
}

#[tauri::command]
pub fn platform_update_dock_menu(_payload: Option<Value>) -> bool {
    true
}

#[tauri::command]
pub fn platform_show_context_menu(
    window: tauri::Window,
    app: AppHandle,
    items: Value,
) -> Result<(), String> {
    let Some(arr) = items.as_array() else {
        return Ok(());
    };

    let mut builder = MenuBuilder::new(&app);
    for (idx, item) in arr.iter().enumerate() {
        let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("normal");
        if item_type == "separator" {
            builder = builder.separator();
            continue;
        }
        let label = item
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if label.is_empty() {
            continue;
        }
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("ctx_{idx}"));
        let enabled = item
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let menu_item = MenuItemBuilder::with_id(id, label)
            .enabled(enabled)
            .build(&app)
            .map_err(|e| e.to_string())?;
        builder = builder.item(&menu_item);
    }

    let menu = builder.build().map_err(|e| e.to_string())?;
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn platform_set_watched_workspace(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    path: Option<String>,
) -> bool {
    watcher::set_watched_workspace(&app, &state, path.as_deref()).is_ok()
}
