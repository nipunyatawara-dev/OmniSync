use std::io::{BufRead, BufReader};
use std::process::Stdio;

use serde_json::{json, Value};
use tauri::ipc::Channel;

use crate::shell_env;
use crate::state::node_platform_name;

fn probe_tool_version(program: &str, args: &[&str]) -> (bool, Option<String>) {
    let Some(_) = shell_env::resolve_executable(program) else {
        return (false, None);
    };
    let mut cmd = shell_env::command_no_window(program);
    cmd.args(args);
    match cmd.output() {
        Ok(out) if out.status.success() => {
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let first = raw.lines().next().unwrap_or("").trim().to_string();
            (true, if first.is_empty() { None } else { Some(first) })
        }
        _ => (false, None),
    }
}

fn collect_devtools_report() -> (Vec<Value>, bool) {
    let platform = node_platform_name();
    let (git_ok, git_ver) = probe_tool_version("git", &["--version"]);
    let (node_ok, node_ver) = probe_tool_version("node", &["--version"]);
    let (gh_ok, gh_ver) = probe_tool_version("gh", &["--version"]);

    let git_hint = match platform {
        "darwin" => "xcode-select --install or brew install git",
        "win32" => "winget install --id Git.Git -e",
        _ => "sudo apt install git",
    };
    let node_hint = match platform {
        "darwin" => "brew install node",
        "win32" => "winget install --id OpenJS.NodeJS.LTS -e",
        _ => "Install Node.js LTS via package manager or nvm",
    };
    let gh_hint = match platform {
        "darwin" => "brew install gh",
        "win32" => "winget install --id GitHub.cli -e",
        _ => "Install GitHub CLI (gh) via package manager",
    };

    let tools = vec![
        json!({
            "id": "git",
            "label": "Git CLI",
            "description": "Required for cloning repositories, syncing remotes, pushing, and merging.",
            "required": true,
            "installed": git_ok,
            "version": git_ver,
            "installHint": git_hint,
        }),
        json!({
            "id": "node",
            "label": "Node.js",
            "description": "Required for JavaScript package diagnostics, npm maintenance, and local dev servers.",
            "required": true,
            "installed": node_ok,
            "version": node_ver,
            "installHint": node_hint,
        }),
        json!({
            "id": "gh",
            "label": "GitHub CLI (gh)",
            "description": "Optional CLI companion for pull requests and advanced GitHub automation.",
            "required": false,
            "installed": gh_ok,
            "version": gh_ver,
            "installHint": gh_hint,
        }),
    ];

    (tools, git_ok && node_ok)
}

#[tauri::command]
pub fn devtools_status() -> Value {
    let (tools, ready) = collect_devtools_report();
    json!({
        "tools": tools,
        "ready": ready,
        "platform": node_platform_name(),
    })
}

fn installer_command_for_tool(tool: &str) -> Result<(&'static str, Vec<&'static str>), String> {
    let platform = node_platform_name();
    match (platform, tool) {
        ("darwin", "git") => {
            if shell_env::resolve_executable("brew").is_some() {
                Ok(("brew", vec!["install", "git"]))
            } else {
                Err("Homebrew not found. Run `xcode-select --install` in Terminal.".into())
            }
        }
        ("darwin", "node") => {
            if shell_env::resolve_executable("brew").is_some() {
                Ok(("brew", vec!["install", "node"]))
            } else {
                Err("Homebrew not found. Install Node.js from nodejs.org or Homebrew.".into())
            }
        }
        ("darwin", "gh") => {
            if shell_env::resolve_executable("brew").is_some() {
                Ok(("brew", vec!["install", "gh"]))
            } else {
                Err("Homebrew not found. Install GitHub CLI from cli.github.com.".into())
            }
        }
        ("win32", "git") => Ok(("winget", vec!["install", "--id", "Git.Git", "-e", "--source", "winget"])),
        ("win32", "node") => Ok(("winget", vec!["install", "--id", "OpenJS.NodeJS.LTS", "-e", "--source", "winget"])),
        ("win32", "gh") => Ok(("winget", vec!["install", "--id", "GitHub.cli", "-e", "--source", "winget"])),
        _ => Err(format!("Automatic install for '{tool}' is not configured on {platform}. Use your OS package manager.")),
    }
}

#[tauri::command]
pub async fn devtools_action(
    action: String,
    tool: Option<String>,
    on_event: Channel<Value>,
) -> Result<(), String> {
    let target_tool = tool.unwrap_or_default();

    if action == "install" && !target_tool.trim().is_empty() {
        let on_ev = on_event.clone();
        let res = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let (prog, args) = installer_command_for_tool(target_tool.trim())?;
            let _ = on_ev.send(json!({
                "type": "log",
                "message": format!("Running: {} {}", prog, args.join(" "))
            }));

            let mut cmd = shell_env::command_no_window(prog);
            cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Failed to start {prog}: {e}"))?;

            if let Some(stdout) = child.stdout.take() {
                let ev_out = on_ev.clone();
                std::thread::spawn(move || {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        let _ = ev_out.send(json!({ "type": "log", "message": line }));
                    }
                });
            }

            if let Some(stderr) = child.stderr.take() {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let _ = on_ev.send(json!({ "type": "log", "message": line }));
                }
            }

            let status = child.wait().map_err(|e| e.to_string())?;
            if !status.success() {
                return Err(format!("{prog} exited with code {}", status.code().unwrap_or(1)));
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;

        if let Err(err_msg) = res {
            let _ = on_event.send(json!({ "type": "error", "message": err_msg }));
        }
    }

    let (tools, ready) = collect_devtools_report();
    let _ = on_event.send(json!({
        "type": "done",
        "tools": tools,
        "ready": ready,
    }));
    Ok(())
}
