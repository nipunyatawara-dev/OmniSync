use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::profiles::read_profiles_store_raw;
use crate::shell_env;
use crate::state::{http_status_error, AppState, RunnerState};

fn active_runner_config(state: &AppState) -> (Option<PathBuf>, String, Option<u16>) {
    let store = read_profiles_store_raw(&state.data_dir);
    let active = store
        .active_profile_id
        .as_deref()
        .and_then(|aid| store.profiles.iter().find(|p| p.id == aid));

    let ws = active
        .and_then(|p| p.workspace_path.as_deref())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    let cmd = active
        .and_then(|p| p.run_command.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("npm run dev")
        .to_string();

    let port = active.and_then(|p| p.port);
    (ws, cmd, port)
}

fn detect_port_in_line(line: &str) -> Option<u16> {
    let markers = [
        "http://localhost:",
        "https://localhost:",
        "http://127.0.0.1:",
        "http://[::]:",
        "http://0.0.0.0:",
    ];
    for marker in markers {
        if let Some(pos) = line.find(marker) {
            let after = &line[pos + marker.len()..];
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(port) = digits.parse::<u16>() {
                if port > 0 {
                    return Some(port);
                }
            }
        }
    }
    None
}

fn kill_process_tree(pid: u32) {
    #[cfg(unix)]
    {
        // Negative PID signals the entire process group created with process_group(0)
        let neg_pgid = format!("-{pid}");
        let _ = shell_env::command_no_window("kill")
            .args(["-TERM", &neg_pgid])
            .output();
        std::thread::sleep(std::time::Duration::from_millis(120));
        let _ = shell_env::command_no_window("kill")
            .args(["-KILL", &neg_pgid])
            .output();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = shell_env::command_no_window("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .output();
    }
}

fn stop_runner_internal(app: &AppHandle, runner_arc: &Arc<Mutex<RunnerState>>) -> Value {
    let pid_opt = {
        let mut guard = runner_arc.lock().expect("runner lock");
        if let Some(flag) = guard.stop_signal.take() {
            flag.store(true, Ordering::SeqCst);
        }
        guard.pid.take()
    };

    if let Some(pid) = pid_opt {
        kill_process_tree(pid);
    }

    let mut guard = runner_arc.lock().expect("runner lock");
    guard.status = "stopped".to_string();
    let entry = guard.push_log("system", "Application runner stopped.".to_string());
    let status = guard.snapshot_status();
    let _ = app.emit(
        "runner:output",
        json!({ "entry": entry, "status": status }),
    );
    json!({
        "success": true,
        "status": status,
        "runCommand": guard.run_command,
        "port": guard.port,
    })
}

#[tauri::command]
pub fn runner_status(state: tauri::State<'_, AppState>) -> Value {
    let (_, default_cmd, default_port) = active_runner_config(&state);
    let mut guard = state.runner.lock().expect("runner lock");
    if guard.run_command.is_empty() {
        guard.run_command = default_cmd;
    }
    if guard.port.is_none() {
        guard.port = default_port;
    }
    let status = guard.snapshot_status();
    let logs: Vec<_> = guard.logs.iter().cloned().collect();
    json!({
        "status": status,
        "logs": logs,
        "runCommand": guard.run_command,
        "port": guard.port,
    })
}

#[tauri::command]
pub fn runner_action(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    action: String,
) -> Value {
    let runner_arc = Arc::clone(&state.runner);

    match action.as_str() {
        "stop" => stop_runner_internal(&app, &runner_arc),
        "start" => {
            let (ws_opt, run_command, default_port) = active_runner_config(&state);
            let Some(ws) = ws_opt else {
                return http_status_error(400, "Active profile does not have a valid workspace directory.");
            };

            // Clean up existing process if still active
            let existing_pid = {
                let mut guard = runner_arc.lock().expect("runner lock");
                if let Some(flag) = guard.stop_signal.take() {
                    flag.store(true, Ordering::SeqCst);
                }
                guard.pid.take()
            };
            if let Some(old_pid) = existing_pid {
                kill_process_tree(old_pid);
            }

            let mut cmd = {
                #[cfg(target_os = "windows")]
                {
                    let mut c = shell_env::command_no_window("cmd");
                    c.args(["/C", &run_command]);
                    c
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let mut c = shell_env::command_no_window("/bin/sh");
                    c.args(["-c", &run_command]);
                    c.process_group(0);
                    c
                }
            };

            cmd.current_dir(&ws)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            if let Some(port) = default_port {
                cmd.env("PORT", port.to_string());
            }

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    let mut guard = runner_arc.lock().expect("runner lock");
                    guard.status = "error".to_string();
                    guard.error = Some(e.to_string());
                    let entry = guard.push_log("stderr", format!("Failed to start runner: {e}"));
                    let status = guard.snapshot_status();
                    let _ = app.emit("runner:output", json!({ "entry": entry, "status": status }));
                    return http_status_error(500, format!("Failed to start runner: {e}"));
                }
            };

            let pid = child.id();
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();

            let initial_status = {
                let mut guard = runner_arc.lock().expect("runner lock");
                guard.status = "running".to_string();
                guard.pid = Some(pid);
                guard.error = None;
                guard.run_command = run_command.clone();
                guard.port = default_port;
                guard.workspace_path = Some(ws.to_string_lossy().into_owned());
                guard.stop_signal = Some(Arc::clone(&stop_flag));
                guard.logs.clear();
                let entry = guard.push_log("system", format!("Starting: {run_command} (pid {pid})"));
                let status = guard.snapshot_status();
                let _ = app.emit("runner:output", json!({ "entry": entry, "status": status }));
                status
            };

            if let Some(out) = stdout {
                let r_arc = Arc::clone(&runner_arc);
                let app_c = app.clone();
                std::thread::spawn(move || {
                    let reader = BufReader::new(out);
                    for line_text in reader.lines().map_while(Result::ok) {
                        let detected = detect_port_in_line(&line_text);
                        if let Ok(mut guard) = r_arc.lock() {
                            if let Some(p) = detected {
                                guard.port = Some(p);
                            }
                            let entry = guard.push_line_or_log("stdout", line_text);
                            let status = guard.snapshot_status();
                            let _ = app_c.emit("runner:output", json!({ "entry": entry, "status": status }));
                        }
                    }
                });
            }

            if let Some(err) = stderr {
                let r_arc = Arc::clone(&runner_arc);
                let app_c = app.clone();
                std::thread::spawn(move || {
                    let reader = BufReader::new(err);
                    for line_text in reader.lines().map_while(Result::ok) {
                        let detected = detect_port_in_line(&line_text);
                        if let Ok(mut guard) = r_arc.lock() {
                            if let Some(p) = detected {
                                guard.port = Some(p);
                            }
                            let entry = guard.push_line_or_log("stderr", line_text);
                            let status = guard.snapshot_status();
                            let _ = app_c.emit("runner:output", json!({ "entry": entry, "status": status }));
                        }
                    }
                });
            }

            let wait_runner = Arc::clone(&runner_arc);
            let wait_app = app.clone();
            let wait_stop = Arc::clone(&stop_flag);
            std::thread::spawn(move || {
                let exit = child.wait();
                if wait_stop.load(Ordering::SeqCst) {
                    return;
                }
                if let Ok(mut guard) = wait_runner.lock() {
                    if guard.pid == Some(pid) {
                        guard.pid = None;
                        match exit {
                            Ok(st) if st.success() => {
                                guard.status = "stopped".to_string();
                                let entry = guard.push_log("system", "Process exited cleanly.".to_string());
                                let status = guard.snapshot_status();
                                let _ = wait_app.emit("runner:output", json!({ "entry": entry, "status": status }));
                            }
                            Ok(st) => {
                                guard.status = "error".to_string();
                                let msg = format!("Exited with status {}", st.code().unwrap_or(-1));
                                guard.error = Some(msg.clone());
                                let entry = guard.push_log("stderr", msg);
                                let status = guard.snapshot_status();
                                let _ = wait_app.emit("runner:output", json!({ "entry": entry, "status": status }));
                            }
                            Err(e) => {
                                guard.status = "error".to_string();
                                guard.error = Some(e.to_string());
                            }
                        }
                    }
                }
            });

            json!({
                "success": true,
                "status": initial_status,
                "runCommand": run_command,
                "port": default_port,
            })
        }
        _ => http_status_error(400, format!("Unsupported runner action: {action}")),
    }
}

trait RunnerPushExt {
    fn push_line_or_log(&mut self, stream: &str, text: String) -> crate::state::RunnerLogEntry;
}

impl RunnerPushExt for RunnerState {
    fn push_line_or_log(&mut self, stream: &str, text: String) -> crate::state::RunnerLogEntry {
        self.push_log(stream, text)
    }
}
