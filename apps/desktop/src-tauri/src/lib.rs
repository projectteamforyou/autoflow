//! AutoFlow for Windows — Tauri 2 shell.
//!
//! - Frontend: the AutoFlow web app build (`apps/web/dist`), talking to native code through the
//!   bridge in `packages/core/src/bridge.ts` ([`commands`]) and the `autoflow://event` channel.
//! - Runs execute in the Rust engine (`autoflow_engine`) on background threads, so they keep
//!   going while the window is hidden in the tray.
//! - Safety: Halt (Ctrl+Alt+Esc by default, or the tray menu) stops every run within one sleep
//!   slice; the secure desktop is never automated.
//! - Single instance, start-up registration (autostart), window position memory (window-state).

pub mod approvals;
pub mod commands;
pub mod images;
pub mod platform;
pub mod runs;
pub mod state;
pub mod tray;
pub mod triggers;
pub mod window_prefs;

use state::{lock, AppState, Hooks};
use std::sync::Arc;
use tauri::{Manager, RunEvent, WindowEvent};

/// Shows and focuses the main window.
pub fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _shown = w.show();
        let _unminimized = w.unminimize();
        let _focused = w.set_focus();
    }
    tray::refresh(app);
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    platform::init();
    let data_dir = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("autoflow"));
    let images_dir = data_dir.join("images");
    let _created = std::fs::create_dir_all(&images_dir);
    app.manage(AppState::new(images_dir, data_dir.join("approved.json"), data_dir.join("window.json")));
    let handle = app.handle().clone();

    let hk_app = handle.clone();
    match platform::Hotkeys::start(Arc::new(move |id| triggers::on_hotkey(&hk_app, id))) {
        Ok(h) => {
            *lock(&app.state::<AppState>().hotkeys) = Some(h);
            if let Err(e) = triggers::register_halt(&handle) {
                eprintln!("autoflow: emergency stop hotkey unavailable: {e}");
            }
        }
        Err(e) => eprintln!("autoflow: global hotkeys unavailable: {e}"),
    }
    match platform::Keyforge::start(Arc::new(Hooks { app: handle.clone() })) {
        Ok(k) => *lock(&app.state::<AppState>().keyforge) = Some(k),
        Err(e) => eprintln!("autoflow: Keyforge unavailable: {e}"),
    }
    match platform::Gestures::start(Arc::new(Hooks { app: handle.clone() })) {
        Ok(g) => *lock(&app.state::<AppState>().gestures) = Some(g),
        Err(e) => eprintln!("autoflow: mouse gestures unavailable: {e}"),
    }
    triggers::spawn_watcher(handle.clone());
    commands::spawn_display_watcher(handle.clone());
    // Without a tray icon (Explorer not ready at sign-in, shell extension trouble) the app still works:
    // the window stays reachable and starting AutoFlow again shows it (single instance).
    let tray_ok = match tray::create(&handle) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("autoflow: tray icon unavailable: {e}");
            false
        }
    };
    if lock(&app.state::<AppState>().window_prefs).always_on_top {
        if let Some(w) = app.get_webview_window("main") {
            let _pinned = w.set_always_on_top(true);
        }
    }

    // Started by Windows at sign-in: stay in the tray (only when there is one to come back from).
    if tray_ok && std::env::args().any(|a| a == "--autostart") {
        if let Some(w) = app.get_webview_window("main") {
            let _hidden = w.hide();
        }
    }
    Ok(())
}

/// Longest wait at quit for stopped runs to let go of keys and buttons.
const QUIT_GRACE: std::time::Duration = std::time::Duration::from_millis(1000);

fn shutdown(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        runs::halt_all(app, "quit");
        // The process exits right after this returns, which would kill the run threads before the
        // engine's stop path releases what a run still holds (keys, mouse buttons) and before the
        // input backend is dropped. A stopped run ends within one sleep slice; give them a moment.
        runs::wait_idle(app, QUIT_GRACE);
        // Dropping Keyforge restores pointer settings and removes hooks.
        lock(&state.keyforge).take();
        // Dropping the gesture service unhooks the mouse and hides the trail.
        lock(&state.gestures).take();
        lock(&state.recorder).take();
        lock(&state.hotkeys).take();
    }
}

/// Tells the user why AutoFlow could not open (most often a missing or broken WebView2 runtime).
#[cfg(windows)]
fn startup_error(detail: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut std::ffi::c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    let text = format!(
        "AutoFlow could not start.\n\n{detail}\n\nIf this keeps happening, install or repair the Microsoft Edge WebView2 Runtime (https://go.microsoft.com/fwlink/p/?LinkId=2124703), then start AutoFlow again.\n\nAutoFlow를 시작할 수 없습니다. Microsoft Edge WebView2 런타임을 설치하거나 복구한 뒤 다시 실행해 주세요."
    );
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (text, caption) = (wide(&text), wide("AutoFlow"));
    const MB_OK_ICONERROR_SETFOREGROUND: u32 = 0x0000_0010 | 0x0001_0000;
    // SAFETY: both pointers are NUL-terminated UTF-16 buffers that outlive the call; a null owner window is allowed.
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_OK_ICONERROR_SETFOREGROUND);
    }
}

#[cfg(not(windows))]
fn startup_error(_detail: &str) {}

/// Builds and runs the app.
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| show_main(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--autostart"])))
        // Remember size/position, but never the hidden-in-tray visibility.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .setup(setup)
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    let (action, hint_due, title, body) = {
                        let state = app.state::<AppState>();
                        let mut prefs = lock(&state.window_prefs);
                        let due = prefs.close_action == window_prefs::CloseAction::Tray && !prefs.tray_hint_shown;
                        if due {
                            prefs.tray_hint_shown = true;
                        }
                        (prefs.close_action, due, prefs.labels.still_running.clone(), prefs.labels.still_running_body.clone())
                    };
                    // No tray icon to come back from: closing must not leave an invisible app behind.
                    let action = if app.tray_by_id("autoflow").is_some() { action } else { window_prefs::CloseAction::Quit };
                    match action {
                        // Quitting stops running flows first (RunEvent::Exit → shutdown).
                        window_prefs::CloseAction::Quit => app.exit(0),
                        // Closing keeps AutoFlow (hotkeys, schedules, running flows) alive in the tray.
                        window_prefs::CloseAction::Tray => {
                            api.prevent_close();
                            let _hidden = window.hide();
                            if hint_due {
                                // Once: a user who did not know about the tray would think AutoFlow quit.
                                state::notify_problem(app, &title, &body);
                                let state = app.state::<AppState>();
                                let prefs = lock(&state.window_prefs).clone();
                                if let Err(e) = window_prefs::save(&state.window_prefs_path, &prefs) {
                                    eprintln!("autoflow: cannot save window preferences: {e}");
                                }
                            }
                            tray::refresh(app);
                        }
                    }
                }
                // Minimize to tray: a minimized window leaves the taskbar and lives in the tray.
                WindowEvent::Resized(_) => {
                    let to_tray = lock(&app.state::<AppState>().window_prefs).minimize_to_tray && app.tray_by_id("autoflow").is_some();
                    if to_tray && window.is_minimized().unwrap_or(false) {
                        let _hidden = window.hide();
                        tray::refresh(app);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::device_info,
            commands::permissions_status,
            commands::permission_request,
            commands::run_start,
            commands::run_pause,
            commands::run_resume,
            commands::run_stop,
            commands::halt_all,
            commands::triggers_sync,
            commands::record_start,
            commands::record_stop,
            commands::pick_point,
            commands::profiles_apply,
            commands::secret_set,
            commands::secret_delete,
            commands::secret_list,
            commands::open_settings,
            commands::autostart_set,
            commands::autostart_get,
            commands::open_external,
            commands::displays_list,
            commands::displays_identify,
            commands::deck_pin,
            commands::scene_capture,
            commands::image_import,
            commands::image_list,
            commands::image_delete,
            commands::windows_list,
            commands::window_prefs_get,
            commands::window_prefs_set,
        ]);
    match builder.build(tauri::generate_context!()) {
        Ok(app) => app.run(|handle, event| {
            if let RunEvent::Exit = event {
                shutdown(handle);
            }
        }),
        Err(e) => {
            eprintln!("autoflow: failed to start: {e}");
            // Started from the Start menu there is no console: without a message the click just does nothing.
            startup_error(&e.to_string());
            std::process::exit(1);
        }
    }
}
