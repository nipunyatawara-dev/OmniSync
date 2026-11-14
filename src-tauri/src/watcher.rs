use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;
use tauri::{AppHandle, Emitter};

use crate::state::{AppState, WatcherHandle};

enum WatchKind {
    Ignore,
    GitMeta,
    Worktree,
}

fn classify_path(root: &Path, path: &Path) -> WatchKind {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let norm = rel.to_string_lossy().replace('\\', "/");

    if norm.is_empty() {
        return WatchKind::Ignore;
    }

    for part in norm.split('/') {
        if matches!(
            part,
            "node_modules" | ".next" | "target" | "dist" | "build" | ".turbo"
        ) {
            return WatchKind::Ignore;
        }
    }

    if norm == ".git" || norm.starts_with(".git/") {
        let sub = norm.strip_prefix(".git/").unwrap_or("");
        if sub.starts_with("objects") || sub.starts_with("logs") || sub.starts_with("hooks") {
            return WatchKind::Ignore;
        }
        if sub == "HEAD"
            || sub == "index"
            || sub == "MERGE_HEAD"
            || sub == "REBASE_HEAD"
            || sub == "FETCH_HEAD"
            || sub.starts_with("refs/")
        {
            return WatchKind::GitMeta;
        }
        return WatchKind::Ignore;
    }

    WatchKind::Worktree
}

pub fn set_watched_workspace(
    app: &AppHandle,
    state: &AppState,
    workspace_path: Option<&str>,
) -> Result<(), String> {
    let mut guard = state
        .watcher
        .lock()
        .map_err(|_| "Watcher lock poisoned".to_string())?;

    let desired = workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    if let (Some(existing), Some(target)) = (guard.as_ref(), desired.as_ref()) {
        if &existing.workspace_path == target {
            return Ok(());
        }
    }

    // Stop previous watcher cleanly
    *guard = None;

    let Some(watch_root) = desired else {
        return Ok(());
    };

    let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = RecommendedWatcher::new(
        move |res| {
            let _ = tx.send(res);
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to initialize file watcher: {e}"))?;

    watcher
        .watch(&watch_root, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed to watch directory: {e}"))?;

    let stop_flag = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop_flag);
    let root_clone = watch_root.clone();
    let app_handle = app.clone();

    std::thread::spawn(move || {
        let mut pending_files = false;
        let mut pending_git = false;
        let mut last_event_at: Option<Instant> = None;

        while !thread_stop.load(Ordering::Relaxed) {
            match rx.recv_timeout(Duration::from_millis(120)) {
                Ok(Ok(event)) => {
                    for p in &event.paths {
                        match classify_path(&root_clone, p) {
                            WatchKind::GitMeta => {
                                pending_git = true;
                                last_event_at = Some(Instant::now());
                            }
                            WatchKind::Worktree => {
                                pending_files = true;
                                last_event_at = Some(Instant::now());
                            }
                            WatchKind::Ignore => {}
                        }
                    }
                }
                Ok(Err(_)) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }

            if let Some(t) = last_event_at {
                if t.elapsed() >= Duration::from_millis(250) {
                    let ws_str = root_clone.to_string_lossy().into_owned();
                    if pending_files {
                        let _ = app_handle.emit(
                            "workspace:files-changed",
                            json!({ "workspacePath": ws_str }),
                        );
                        pending_files = false;
                    }
                    if pending_git {
                        let _ = app_handle.emit(
                            "workspace:git-changed",
                            json!({ "workspacePath": ws_str }),
                        );
                        pending_git = false;
                    }
                    last_event_at = None;
                }
            }
        }
    });

    *guard = Some(WatcherHandle {
        workspace_path: watch_root,
        stop_flag,
        _watcher: Box::new(watcher),
    });

    Ok(())
}
