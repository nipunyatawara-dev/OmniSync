pub mod devtools;
pub mod diagnostics;
pub mod git_engine;
pub mod github;
pub mod platform;
pub mod profiles;
pub mod pty_terminal;
pub mod runner;
pub mod safety;
pub mod settings;
pub mod shell_env;
pub mod state;
pub mod watcher;
pub mod workspace;

use serde_json::json;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager};

use state::AppState;

fn build_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    let app_sub = SubmenuBuilder::new(app, "OmniSync")
        .item(&PredefinedMenuItem::about(app, Some("About OmniSync"), None)?)
        .separator()
        .item(
            &MenuItemBuilder::with_id("open-settings", "Settings...")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::services(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;

    let file_sub = SubmenuBuilder::new(app, "File")
        .item(
            &MenuItemBuilder::with_id("switch-workspace", "Switch Repository...")
                .accelerator("CmdOrCtrl+O")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("command-palette", "Command Palette...")
                .accelerator("CmdOrCtrl+K")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let edit_sub = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let view_sub = SubmenuBuilder::new(app, "View")
        .item(
            &MenuItemBuilder::with_id("nav:dashboard", "Overview")
                .accelerator("CmdOrCtrl+1")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("nav:files", "Changes & Code")
                .accelerator("CmdOrCtrl+2")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("nav:history", "History & Branches")
                .accelerator("CmdOrCtrl+3")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("nav:diagnostics", "Diagnostics")
                .accelerator("CmdOrCtrl+4")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("nav:settings", "Workspace Settings")
                .accelerator("CmdOrCtrl+5")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("toggle-terminal", "Toggle Terminal")
                .accelerator("Ctrl+`")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, None)?)
        .build()?;

    let repo_sub = SubmenuBuilder::new(app, "Repository")
        .item(
            &MenuItemBuilder::with_id("git:fetch", "Fetch Origin")
                .accelerator("CmdOrCtrl+Shift+F")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("git:pull", "Pull Origin")
                .accelerator("CmdOrCtrl+Shift+L")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("git:push", "Push Origin")
                .accelerator("CmdOrCtrl+Shift+P")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("git:branch", "Switch Branch...")
                .accelerator("CmdOrCtrl+B")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("open-ide", "Open in External IDE")
                .accelerator("CmdOrCtrl+Shift+E")
                .build(app)?,
        )
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_sub, &file_sub, &edit_sub, &view_sub, &repo_sub])
        .build()
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let app_data = app.path().app_data_dir().ok();
            let state = AppState::new(app_data);

            // Restore initial workspace watcher if an active profile already has a workspace
            let initial_ws = {
                let _g = state.store_lock.lock().ok();
                crate::settings::active_workspace_path(&state.data_dir)
                    .map(|p| p.to_string_lossy().into_owned())
            };

            if let Ok(menu) = build_app_menu(app.handle()) {
                let _ = app.set_menu(menu);
            }

            if let Some(ws) = initial_ws.as_deref() {
                let _ = crate::watcher::set_watched_workspace(app.handle(), &state, Some(ws));
            }

            app.manage(state);

            let handle = app.handle().clone();
            app.on_menu_event(move |_app_ref, event| {
                let action_id = event.id().as_ref().to_string();
                let _ = handle.emit("menu:action", json!({ "action": action_id }));
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            profiles::profiles_list,
            profiles::profiles_action,
            settings::settings_get,
            settings::settings_save,
            settings::auth_config_get,
            settings::auth_config_save,
            github::github_device_code,
            github::github_device_poll,
            github::github_repos,
            github::github_validate,
            github::github_user,
            github::github_session_save,
            github::github_session_clear,
            github::github_clone,
            platform::system_paths,
            devtools::devtools_status,
            devtools::devtools_action,
            workspace::workspace_list_files,
            workspace::workspace_read_file,
            workspace::workspace_read_file_bytes,
            workspace::workspace_write_file,
            git_engine::git_query,
            git_engine::git_mutate,
            diagnostics::diagnostics_get,
            diagnostics::diagnostics_run,
            runner::runner_status,
            runner::runner_action,
            pty_terminal::terminal_snapshot,
            pty_terminal::terminal_run_command,
            pty_terminal::terminal_clear,
            pty_terminal::terminal_pty_write,
            pty_terminal::terminal_pty_interrupt,
            pty_terminal::terminal_pty_resize,
            platform::platform_launch_options,
            platform::platform_launch_target,
            platform::platform_reveal_path,
            platform::platform_check_permissions,
            platform::platform_request_folder_access,
            platform::platform_open_privacy_settings,
            platform::platform_set_window_title,
            platform::platform_update_dock_menu,
            platform::platform_show_context_menu,
            platform::platform_set_watched_workspace,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OmniSync Tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                if let Ok(mut guard) = state.runner.lock() {
                    if let Some(pid) = guard.pid.take() {
                        #[cfg(unix)]
                        {
                            let neg = format!("-{pid}");
                            let _ = crate::shell_env::command_no_window("kill")
                                .args(["-TERM", &neg])
                                .output();
                        }
                        #[cfg(target_os = "windows")]
                        {
                            let _ = crate::shell_env::command_no_window("taskkill")
                                .args(["/F", "/T", "/PID", &pid.to_string()])
                                .output();
                        }
                    }
                }
            }
        }
    });
}
