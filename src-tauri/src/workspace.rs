use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::profiles::read_profiles_store_raw;
use crate::safety::{resolve_workspace_dir, resolve_workspace_path};
use crate::settings::read_global_settings;
use crate::state::{http_status_error, AppState};

const MAX_TEXT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_BINARY_ASSET_BYTES: u64 = 16 * 1024 * 1024;

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    ".idea",
    ".vscode",
    "User data",
];

fn active_workspace_root(data_dir: &Path) -> Result<PathBuf, (u16, String)> {
    let store = read_profiles_store_raw(data_dir);
    let Some(pid) = store.active_profile_id else {
        return Err((400, "No active profile selected.".to_string()));
    };
    let Some(profile) = store.profiles.into_iter().find(|p| p.id == pid) else {
        return Err((404, "Active profile not found.".to_string()));
    };
    let Some(ws) = profile.workspace_path else {
        return Err((400, "Active profile has no workspace folder.".to_string()));
    };
    let p = PathBuf::from(ws);
    if !p.is_dir() {
        return Err((404, "Workspace folder not found on disk.".to_string()));
    }
    fs::canonicalize(&p).map_err(|e| (500, e.to_string()))
}

pub fn infer_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "md" | "markdown" => "text/markdown",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" | "jsx" => "text/typescript",
        "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "txt" | "yml" | "yaml" | "toml" => {
            "text/plain"
        }
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

fn has_binary_extension(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "ico"
            | "bmp"
            | "pdf"
            | "zip"
            | "tar"
            | "gz"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "mp3"
            | "mp4"
            | "wav"
            | "exe"
            | "dll"
            | "so"
            | "dylib"
            | "bin"
            | "wasm"
            | "sqlite"
            | "db"
    )
}

#[tauri::command]
pub fn workspace_list_files(state: tauri::State<'_, AppState>, relative_dir: Option<String>) -> Value {
    let root = match active_workspace_root(&state.data_dir) {
        Ok(r) => r,
        Err((s, m)) => return http_status_error(s, m),
    };

    let target = match resolve_workspace_dir(&root, relative_dir.as_deref()) {
        Ok(t) => t,
        Err((s, m)) => return http_status_error(s, m),
    };

    if !target.is_dir() {
        return http_status_error(400, "Requested path is not a directory.");
    }

    let settings = read_global_settings(&state.data_dir);
    let show_hidden = settings
        .get("showHiddenFiles")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let entries = match fs::read_dir(&target) {
        Ok(rd) => rd,
        Err(e) => return http_status_error(500, format!("Failed to read directory: {e}")),
    };

    let mut list: Vec<(bool, String, String)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let is_dir = ft.is_dir();
        let entry_path = entry.path();
        let rel = entry_path
            .strip_prefix(&root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        list.push((is_dir, name, rel));
    }

    list.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
    });

    let children: Vec<Value> = list
        .into_iter()
        .map(|(is_dir, name, relative_path)| {
            json!({
                "name": name,
                "relativePath": relative_path,
                "isDirectory": is_dir,
            })
        })
        .collect();

    let rel_dir = target
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();

    json!({
        "children": children,
        "path": rel_dir,
        "rootPath": root.to_string_lossy().into_owned(),
        "showHiddenFiles": show_hidden,
    })
}

#[tauri::command]
pub fn workspace_read_file(state: tauri::State<'_, AppState>, relative_file: String) -> Value {
    let root = match active_workspace_root(&state.data_dir) {
        Ok(r) => r,
        Err((s, m)) => return http_status_error(s, m),
    };
    let target = match resolve_workspace_path(&root, &relative_file) {
        Ok(p) => p,
        Err((s, m)) => return http_status_error(s, m),
    };
    if !target.is_file() {
        return http_status_error(404, "File not found.");
    }
    let Ok(meta) = fs::metadata(&target) else {
        return http_status_error(500, "Failed to inspect file metadata.");
    };
    if meta.len() > MAX_TEXT_FILE_BYTES {
        return http_status_error(413, "File exceeds the 2 MB viewer limit.");
    }

    let mime = infer_mime_type(&target);
    if has_binary_extension(&target) {
        return json!({
            "isBinary": true,
            "mimeType": mime,
        });
    }

    let Ok(bytes) = fs::read(&target) else {
        return http_status_error(500, "Failed to read file contents.");
    };

    if bytes.iter().take(8192).any(|&b| b == 0) {
        return json!({
            "isBinary": true,
            "mimeType": mime,
        });
    }

    match String::from_utf8(bytes) {
        Ok(content) => json!({
            "content": content,
            "isBinary": false,
            "mimeType": mime,
        }),
        Err(_) => json!({
            "isBinary": true,
            "mimeType": mime,
        }),
    }
}

#[tauri::command]
pub fn workspace_read_file_bytes(state: tauri::State<'_, AppState>, relative_file: String) -> Value {
    let root = match active_workspace_root(&state.data_dir) {
        Ok(r) => r,
        Err((s, m)) => return http_status_error(s, m),
    };
    let target = match resolve_workspace_path(&root, &relative_file) {
        Ok(p) => p,
        Err((s, m)) => return http_status_error(s, m),
    };
    if !target.is_file() {
        return http_status_error(404, "File not found.");
    }
    let Ok(meta) = fs::metadata(&target) else {
        return http_status_error(500, "Failed to inspect file.");
    };
    if meta.len() > MAX_BINARY_ASSET_BYTES {
        return http_status_error(413, "Binary file exceeds 16 MB asset limit.");
    }
    match fs::read(&target) {
        Ok(bytes) => json!({
            "bytes": bytes,
            "mimeType": infer_mime_type(&target),
        }),
        Err(e) => http_status_error(500, e.to_string()),
    }
}

#[tauri::command]
pub fn workspace_write_file(
    state: tauri::State<'_, AppState>,
    file: String,
    content: String,
) -> Value {
    if content.len() as u64 > MAX_TEXT_FILE_BYTES {
        return http_status_error(413, "Content exceeds 2 MB write limit.");
    }

    let root = match active_workspace_root(&state.data_dir) {
        Ok(r) => r,
        Err((s, m)) => return http_status_error(s, m),
    };
    let target = match resolve_workspace_path(&root, &file) {
        Ok(p) => p,
        Err((s, m)) => return http_status_error(s, m),
    };

    if let Some(parent) = target.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return http_status_error(500, format!("Failed to prepare parent directory: {e}"));
        }
    }

    match fs::write(&target, content.as_bytes()) {
        Ok(_) => json!({ "success": true }),
        Err(e) => http_status_error(500, format!("Failed to save file: {e}")),
    }
}
