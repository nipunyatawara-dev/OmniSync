use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static LOGIN_PATH: OnceLock<String> = OnceLock::new();

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        env::var_os("HOME").map(PathBuf::from)
    }
}

fn default_extra_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let home = home_dir();

    #[cfg(target_os = "macos")]
    {
        paths.push(PathBuf::from("/opt/homebrew/bin"));
        paths.push(PathBuf::from("/opt/homebrew/sbin"));
        paths.push(PathBuf::from("/usr/local/bin"));
        paths.push(PathBuf::from("/usr/local/sbin"));
        paths.push(PathBuf::from("/Library/Apple/usr/bin"));
        paths.push(PathBuf::from("/usr/bin"));
        paths.push(PathBuf::from("/bin"));
        paths.push(PathBuf::from("/usr/sbin"));
        paths.push(PathBuf::from("/sbin"));
    }

    #[cfg(target_os = "linux")]
    {
        paths.push(PathBuf::from("/usr/local/bin"));
        paths.push(PathBuf::from("/usr/bin"));
        paths.push(PathBuf::from("/bin"));
        paths.push(PathBuf::from("/snap/bin"));
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(pf) = env::var_os("ProgramFiles") {
            let pf = PathBuf::from(pf);
            paths.push(pf.join("Git").join("cmd"));
            paths.push(pf.join("Git").join("bin"));
            paths.push(pf.join("nodejs"));
            paths.push(pf.join("GitHub CLI"));
        }
        if let Some(local_app) = env::var_os("LOCALAPPDATA") {
            let la = PathBuf::from(local_app);
            paths.push(la.join("Programs").join("Git").join("cmd"));
            paths.push(la.join("Programs").join("Microsoft VS Code").join("bin"));
        }
    }

    if let Some(h) = home {
        paths.push(h.join(".cargo").join("bin"));
        paths.push(h.join(".local").join("bin"));
        paths.push(h.join(".volta").join("bin"));
        paths.push(h.join(".fnm"));

        // Pick up newest nvm node version if present on Unix
        #[cfg(not(target_os = "windows"))]
        {
            let nvm_dir = h.join(".nvm").join("versions").join("node");
            if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok().map(|entry| entry.path().join("bin")))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                if let Some(latest) = versions.pop() {
                    paths.push(latest);
                }
            }
        }
    }

    paths
}

#[cfg(not(target_os = "windows"))]
fn probe_unix_login_path() -> Option<String> {
    let shell = env::var("SHELL").unwrap_or_else(|_| {
        if Path::new("/bin/zsh").exists() {
            "/bin/zsh".to_string()
        } else {
            "/bin/bash".to_string()
        }
    });

    let output = Command::new(&shell)
        .args(["-ilc", "printf '__OMNI_PATH__%s__OMNI_PATH__' \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;

    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let marker = "__OMNI_PATH__";
    let start = stdout.find(marker)? + marker.len();
    let end = stdout[start..].find(marker)? + start;
    let extracted = stdout[start..end].trim();
    if extracted.is_empty() {
        None
    } else {
        Some(extracted.to_string())
    }
}

#[cfg(target_os = "windows")]
fn probe_unix_login_path() -> Option<String> {
    None
}

/// Returns the combined PATH string suitable for spawning CLIs from a GUI app.
pub fn resolved_path() -> &'static str {
    LOGIN_PATH
        .get_or_init(|| {
            let mut seen = Vec::<PathBuf>::new();

            if let Some(login_p) = probe_unix_login_path() {
                for seg in env::split_paths(&login_p) {
                    if !seg.as_os_str().is_empty() && !seen.contains(&seg) {
                        seen.push(seg);
                    }
                }
            }

            if let Some(cur) = env::var_os("PATH") {
                for seg in env::split_paths(&cur) {
                    if !seg.as_os_str().is_empty() && !seen.contains(&seg) {
                        seen.push(seg);
                    }
                }
            }

            for extra in default_extra_paths() {
                if extra.is_dir() && !seen.contains(&extra) {
                    seen.push(extra);
                }
            }

            env::join_paths(seen)
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|_| env::var("PATH").unwrap_or_default())
        })
        .as_str()
}

/// Creates a Command configured with resolved PATH and hidden console window on Windows.
pub fn command_no_window(program: &str) -> Command {
    let mut cmd = Command::new(program);
    cmd.env("PATH", resolved_path());
    cmd.stdin(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// Finds an executable binary on the resolved PATH or fallback directories.
pub fn resolve_executable(name: &str) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let exts: Vec<String> = {
        let pathext = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        let mut list = vec![String::new()];
        for ext in pathext.split(';') {
            let trimmed = ext.trim();
            if !trimmed.is_empty() {
                list.push(trimmed.to_string());
            }
        }
        list
    };

    #[cfg(not(target_os = "windows"))]
    let exts = vec![String::new()];

    for dir in env::split_paths(resolved_path()) {
        for ext in &exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}
