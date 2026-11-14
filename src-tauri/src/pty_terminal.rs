use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::profiles::read_profiles_store_raw;
use crate::settings::read_global_settings;
use crate::shell_env;
use crate::state::{http_status_error, AppState, PtySessionHandle};

fn default_workspace_cwd(data_dir: &Path) -> PathBuf {
    let store = read_profiles_store_raw(data_dir);
    if let Some(pid) = store.active_profile_id {
        if let Some(profile) = store.profiles.into_iter().find(|p| p.id == pid) {
            if let Some(ws) = profile.workspace_path {
                let p = PathBuf::from(ws);
                if p.is_dir() {
                    return p;
                }
            }
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn configured_shell(data_dir: &Path) -> String {
    let settings = read_global_settings(data_dir);
    if let Some(shell) = settings.get("terminalShell").and_then(|v| v.as_str()) {
        let s = shell.trim();
        if !s.is_empty() {
            return s.to_string();
        }
    }
    #[cfg(target_os = "windows")]
    {
        if shell_env::resolve_executable("pwsh").is_some() {
            "pwsh.exe".to_string()
        } else {
            "powershell.exe".to_string()
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    }
}

fn format_prompt(cwd: &Path) -> String {
    let display = if let Some(home) = dirs::home_dir() {
        if let Ok(rel) = cwd.strip_prefix(&home) {
            let s = rel.to_string_lossy().replace('\\', "/");
            if s.is_empty() {
                "~".to_string()
            } else {
                format!("~/{s}")
            }
        } else {
            cwd.to_string_lossy().into_owned()
        }
    } else {
        cwd.to_string_lossy().into_owned()
    };

    #[cfg(target_os = "windows")]
    {
        format!("{display}>")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{display} $")
    }
}

fn ensure_cwd(state: &AppState) -> PathBuf {
    let mut guard = state.terminal.lock().expect("terminal lock");
    if let Some(existing) = guard.cwd.as_ref() {
        if existing.is_dir() {
            return existing.clone();
        }
    }
    let resolved = default_workspace_cwd(&state.data_dir);
    guard.cwd = Some(resolved.clone());
    resolved
}

#[tauri::command]
pub fn terminal_snapshot(state: tauri::State<'_, AppState>, since: Option<u64>) -> Value {
    let cwd = ensure_cwd(&state);
    let shell_name = Path::new(&configured_shell(&state.data_dir))
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("shell")
        .to_string();

    let guard = state.terminal.lock().expect("terminal lock");
    let min_id = since.unwrap_or(0);
    let lines: Vec<_> = guard
        .lines
        .iter()
        .filter(|l| l.id > min_id)
        .cloned()
        .collect();

    json!({
        "prompt": format_prompt(&cwd),
        "shell": shell_name,
        "lines": lines,
        "latestId": guard.latest_id(),
    })
}

#[tauri::command]
pub fn terminal_clear(state: tauri::State<'_, AppState>) -> Value {
    if let Ok(mut guard) = state.terminal.lock() {
        guard.lines.clear();
    }
    json!({ "success": true })
}

#[tauri::command]
pub async fn terminal_run_command(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    command: String,
) -> Result<Value, String> {
    let data_dir = state.data_dir.clone();
    let terminal_arc = Arc::clone(&state.terminal);
    let cwd = ensure_cwd(&state);
    let shell = configured_shell(&data_dir);
    let shell_name = Path::new(&shell)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("shell")
        .to_string();

    let trimmed = command.trim().to_string();
    let start_latest = {
        let mut guard = terminal_arc.lock().map_err(|_| "lock poisoned".to_string())?;
        if trimmed == "clear" || trimmed == "cls" {
            guard.lines.clear();
            return Ok(json!({
                "success": true,
                "exitCode": 0,
                "prompt": format_prompt(&cwd),
                "shell": shell_name,
                "lines": [],
                "latestId": guard.latest_id(),
            }));
        }

        let prompt_line = format!("{} {}", format_prompt(&cwd), command);
        let entry = guard.push_line("input", prompt_line);
        let _ = app.emit("terminal:output", json!({ "line": entry }));
        guard.latest_id()
    };

    if trimmed.is_empty() {
        let guard = terminal_arc.lock().map_err(|_| "lock poisoned".to_string())?;
        return Ok(json!({
            "success": true,
            "exitCode": 0,
            "prompt": format_prompt(&cwd),
            "shell": shell_name,
            "lines": [],
            "latestId": guard.latest_id(),
        }));
    }

    // Handle built-in directory navigation cleanly across commands
    if trimmed == "cd" || trimmed.starts_with("cd ") {
        let arg = trimmed.strip_prefix("cd").unwrap_or("").trim();
        let target = if arg.is_empty() || arg == "~" {
            default_workspace_cwd(&data_dir)
        } else if let Some(rest) = arg.strip_prefix("~/") {
            dirs::home_dir()
                .unwrap_or_else(|| cwd.clone())
                .join(rest)
        } else {
            let p = PathBuf::from(arg.trim_matches('"').trim_matches('\''));
            if p.is_absolute() {
                p
            } else {
                cwd.join(p)
            }
        };

        let mut guard = terminal_arc.lock().map_err(|_| "lock poisoned".to_string())?;
        if target.is_dir() {
            let canon = std::fs::canonicalize(&target).unwrap_or(target);
            guard.cwd = Some(canon.clone());
            let new_lines: Vec<_> = guard
                .lines
                .iter()
                .filter(|l| l.id >= start_latest)
                .cloned()
                .collect();
            return Ok(json!({
                "success": true,
                "exitCode": 0,
                "prompt": format_prompt(&canon),
                "shell": shell_name,
                "lines": new_lines,
                "latestId": guard.latest_id(),
            }));
        } else {
            let err_line = guard.push_line(
                "stderr",
                format!("cd: no such directory: {}", target.to_string_lossy()),
            );
            let _ = app.emit("terminal:output", json!({ "line": err_line }));
            let new_lines: Vec<_> = guard
                .lines
                .iter()
                .filter(|l| l.id >= start_latest)
                .cloned()
                .collect();
            return Ok(json!({
                "success": false,
                "exitCode": 1,
                "prompt": format_prompt(&cwd),
                "shell": shell_name,
                "lines": new_lines,
                "latestId": guard.latest_id(),
            }));
        }
    }

    let app_clone = app.clone();
    let term_for_block = Arc::clone(&terminal_arc);
    let cwd_clone = cwd.clone();
    let shell_clone = shell.clone();
    let cmd_clone = command.clone();

    let exit_code = tokio::task::spawn_blocking(move || -> i32 {
        let mut cmd = shell_env::command_no_window(&shell_clone);
        cmd.current_dir(&cwd_clone)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            if shell_clone.to_lowercase().contains("cmd") {
                cmd.args(["/C", &cmd_clone]);
            } else {
                cmd.args(["-NoProfile", "-Command", &cmd_clone]);
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            cmd.args(["-c", &cmd_clone]);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                if let Ok(mut guard) = term_for_block.lock() {
                    let line = guard.push_line("stderr", format!("Failed to spawn shell: {e}"));
                    let _ = app_clone.emit("terminal:output", json!({ "line": line }));
                }
                return 1;
            }
        };

        let child_pid = child.id();
        if let Ok(mut guard) = term_for_block.lock() {
            guard.running_pid = Some(child_pid);
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let t_out = stdout.map(|out| {
            let term = Arc::clone(&term_for_block);
            let app_c = app_clone.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(out);
                for text in reader.lines().map_while(Result::ok) {
                    if let Ok(mut guard) = term.lock() {
                        let line = guard.push_line("stdout", text);
                        let _ = app_c.emit("terminal:output", json!({ "line": line }));
                    }
                }
            })
        });

        let t_err = stderr.map(|err| {
            let term = Arc::clone(&term_for_block);
            let app_c = app_clone.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(err);
                for text in reader.lines().map_while(Result::ok) {
                    if let Ok(mut guard) = term.lock() {
                        let line = guard.push_line("stderr", text);
                        let _ = app_c.emit("terminal:output", json!({ "line": line }));
                    }
                }
            })
        });

        let status = child.wait();
        if let Some(h) = t_out {
            let _ = h.join();
        }
        if let Some(h) = t_err {
            let _ = h.join();
        }

        if let Ok(mut guard) = term_for_block.lock() {
            if guard.running_pid == Some(child_pid) {
                guard.running_pid = None;
            }
        }

        status.ok().and_then(|s| s.code()).unwrap_or(1)
    })
    .await
    .map_err(|e| e.to_string())?;

    let guard = terminal_arc.lock().map_err(|_| "lock poisoned".to_string())?;
    let active_cwd = guard.cwd.clone().unwrap_or(cwd);
    let new_lines: Vec<_> = guard
        .lines
        .iter()
        .filter(|l| l.id >= start_latest)
        .cloned()
        .collect();

    Ok(json!({
        "success": exit_code == 0,
        "exitCode": exit_code,
        "prompt": format_prompt(&active_cwd),
        "shell": shell_name,
        "lines": new_lines,
        "latestId": guard.latest_id(),
    }))
}

fn ensure_pty_session(app: &AppHandle, state: &AppState) -> Result<(), String> {
    let cwd = ensure_cwd(state);
    let shell = configured_shell(&state.data_dir);
    let terminal_arc = Arc::clone(&state.terminal);

    let mut guard = terminal_arc.lock().map_err(|_| "lock poisoned".to_string())?;
    if guard.pty.is_some() {
        return Ok(());
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 96,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to open PTY: {e}"))?;

    let mut cmd = CommandBuilder::new(&shell);
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("PATH", shell_env::resolved_path());

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to start interactive shell: {e}"))?;

    let child_pid = child.process_id();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

    guard.pty = Some(PtySessionHandle {
        writer,
        master: pair.master,
        child_pid,
    });

    let term_reader = Arc::clone(&terminal_arc);
    let app_reader = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending = String::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    pending.push_str(&chunk);
                    while let Some(pos) = pending.find('\n') {
                        let line_text = pending[..pos].trim_end_matches('\r').to_string();
                        pending.drain(..=pos);
                        if let Ok(mut g) = term_reader.lock() {
                            let line = g.push_line("stdout", line_text);
                            let _ = app_reader.emit("terminal:output", json!({ "line": line }));
                        }
                    }
                    if !pending.is_empty() && pending.len() > 2048 {
                        let flush = std::mem::take(&mut pending);
                        if let Ok(mut g) = term_reader.lock() {
                            let line = g.push_line("stdout", flush);
                            let _ = app_reader.emit("terminal:output", json!({ "line": line }));
                        }
                    }
                }
            }
        }
        let _ = child.wait();
        if let Ok(mut g) = term_reader.lock() {
            g.pty = None;
        }
    });

    Ok(())
}

#[tauri::command]
pub fn terminal_pty_write(app: AppHandle, state: tauri::State<'_, AppState>, data: String) -> Value {
    if let Err(e) = ensure_pty_session(&app, &state) {
        return http_status_error(500, e);
    }

    let mut guard = state.terminal.lock().expect("terminal lock");
    if let Some(pty) = guard.pty.as_mut() {
        if let Err(e) = pty.writer.write_all(data.as_bytes()).and_then(|_| pty.writer.flush()) {
            return http_status_error(500, format!("PTY write failed: {e}"));
        }
    }
    json!({ "success": true })
}

#[tauri::command]
pub fn terminal_pty_interrupt(app: AppHandle, state: tauri::State<'_, AppState>) -> Value {
    let mut guard = state.terminal.lock().expect("terminal lock");

    if let Some(pty) = guard.pty.as_mut() {
        let _ = pty.writer.write_all(b"\x03");
        let _ = pty.writer.flush();
    }

    if let Some(pid) = guard.running_pid {
        #[cfg(not(target_os = "windows"))]
        {
            let _ = shell_env::command_no_window("kill")
                .args(["-INT", &pid.to_string()])
                .output();
        }
        #[cfg(target_os = "windows")]
        {
            let _ = shell_env::command_no_window("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .output();
        }
        let line = guard.push_line("stderr", "^C Interrupted".to_string());
        let _ = app.emit("terminal:output", json!({ "line": line }));
    }

    json!({ "success": true })
}

#[tauri::command]
pub fn terminal_pty_resize(state: tauri::State<'_, AppState>, cols: u16, rows: u16) -> Value {
    let mut guard = state.terminal.lock().expect("terminal lock");
    if let Some(pty) = guard.pty.as_mut() {
        let _ = pty.master.resize(PtySize {
            rows: rows.max(4),
            cols: cols.max(20),
            pixel_width: 0,
            pixel_height: 0,
        });
    }
    json!({ "success": true })
}
