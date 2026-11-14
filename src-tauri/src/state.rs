use std::collections::VecDeque;
use std::env;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::MasterPty;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerLogEntry {
    pub id: u64,
    pub stream: String,
    pub text: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerStatusPayload {
    pub status: String,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub run_command: String,
    pub port: Option<u16>,
}

pub struct RunnerState {
    pub status: String,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub run_command: String,
    pub port: Option<u16>,
    pub workspace_path: Option<String>,
    pub logs: VecDeque<RunnerLogEntry>,
    pub next_log_id: u64,
    pub stop_signal: Option<Arc<AtomicBool>>,
}

impl Default for RunnerState {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            pid: None,
            error: None,
            run_command: String::new(),
            port: None,
            workspace_path: None,
            logs: VecDeque::with_capacity(400),
            next_log_id: 1,
            stop_signal: None,
        }
    }
}

impl RunnerState {
    pub fn push_log(&mut self, stream: &str, text: String) -> RunnerLogEntry {
        let entry = RunnerLogEntry {
            id: self.next_log_id,
            stream: stream.to_string(),
            text,
            timestamp: now_iso_approx(),
        };
        self.next_log_id += 1;
        if self.logs.len() >= 400 {
            self.logs.pop_front();
        }
        self.logs.push_back(entry.clone());
        entry
    }

    pub fn snapshot_status(&self) -> RunnerStatusPayload {
        RunnerStatusPayload {
            status: self.status.clone(),
            pid: self.pid,
            error: self.error.clone(),
            run_command: self.run_command.clone(),
            port: self.port,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalLine {
    pub id: u64,
    pub stream: String,
    pub text: String,
    pub timestamp: String,
}

pub struct PtySessionHandle {
    pub writer: Box<dyn Write + Send>,
    pub master: Box<dyn MasterPty + Send>,
    pub child_pid: Option<u32>,
}

pub struct TerminalState {
    pub cwd: Option<PathBuf>,
    pub lines: VecDeque<TerminalLine>,
    pub next_id: u64,
    pub pty: Option<PtySessionHandle>,
    pub running_pid: Option<u32>,
}

impl Default for TerminalState {
    fn default() -> Self {
        Self {
            cwd: None,
            lines: VecDeque::with_capacity(800),
            next_id: 1,
            pty: None,
            running_pid: None,
        }
    }
}

impl TerminalState {
    pub fn push_line(&mut self, stream: &str, text: String) -> TerminalLine {
        let line = TerminalLine {
            id: self.next_id,
            stream: stream.to_string(),
            text,
            timestamp: now_iso_approx(),
        };
        self.next_id += 1;
        if self.lines.len() >= 800 {
            self.lines.pop_front();
        }
        self.lines.push_back(line.clone());
        line
    }

    pub fn latest_id(&self) -> u64 {
        self.next_id.saturating_sub(1)
    }
}

pub struct WatcherHandle {
    pub workspace_path: PathBuf,
    pub stop_flag: Arc<AtomicBool>,
    pub _watcher: Box<dyn std::any::Any + Send>,
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub struct LaunchOptionsState {
    pub launch_options: Value,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub store_lock: Mutex<()>,
    pub watcher: Mutex<Option<WatcherHandle>>,
    pub runner: Arc<Mutex<RunnerState>>,
    pub terminal: Arc<Mutex<TerminalState>>,
    pub launch: Mutex<LaunchOptionsState>,
}

impl AppState {
    pub fn new(app_data_dir: Option<PathBuf>) -> Self {
        let data_dir = resolve_user_data_dir(app_data_dir);
        let _ = fs::create_dir_all(&data_dir);
        Self {
            data_dir,
            store_lock: Mutex::new(()),
            watcher: Mutex::new(None),
            runner: Arc::new(Mutex::new(RunnerState::default())),
            terminal: Arc::new(Mutex::new(TerminalState::default())),
            launch: Mutex::new(LaunchOptionsState {
                launch_options: json!({
                    "mode": "desktop",
                    "runtime": "tauri",
                    "platform": node_platform_name(),
                }),
            }),
        }
    }
}

pub fn node_platform_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "windows")]
    {
        "win32"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "linux"
    }
}

pub fn resolve_user_data_dir(app_data_dir: Option<PathBuf>) -> PathBuf {
    if let Some(env_dir) = env::var_os("OMNISYNC_USER_DATA_DIR") {
        let p = PathBuf::from(env_dir);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }

    if let Ok(cwd) = env::current_dir() {
        let direct = cwd.join("User data");
        if direct.join("profiles.json").exists() || direct.join("config.json").exists() || direct.is_dir() {
            return direct;
        }
        // Handle running cargo/tauri from src-tauri/
        if cwd.file_name().and_then(|s| s.to_str()) == Some("src-tauri") {
            if let Some(parent) = cwd.parent() {
                let parent_data = parent.join("User data");
                if parent_data.join("profiles.json").exists()
                    || parent_data.join("config.json").exists()
                    || parent_data.is_dir()
                {
                    return parent_data;
                }
            }
        }
    }

    if let Some(base) = app_data_dir {
        return base.join("User data");
    }

    env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("User data")
}

/// Builds a JSON response payload carrying an HTTP-equivalent status for bridge.ts.
pub fn http_status_error(status: u16, message: impl Into<String>) -> Value {
    json!({
        "__httpStatus": status,
        "error": message.into(),
    })
}

pub fn http_status_error_with_code(
    status: u16,
    code: &str,
    message: impl Into<String>,
    extra: Option<Value>,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("__httpStatus".to_string(), json!(status));
    obj.insert("code".to_string(), json!(code));
    obj.insert("error".to_string(), json!(message.into()));
    if let Some(Value::Object(map)) = extra {
        for (k, v) in map {
            obj.insert(k, v);
        }
    }
    Value::Object(obj)
}

pub fn now_iso_approx() -> String {
    chrono_free_timestamp()
}

fn chrono_free_timestamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_iso8601(secs)
}

pub fn format_unix_iso8601(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant civil-from-days algorithm
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}
