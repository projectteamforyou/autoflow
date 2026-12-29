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
pub mod autostart;
pub mod commands;
pub mod crash;
pub mod files;
pub mod images;
mod intervals;
mod outbox;
pub mod platform;
pub mod quick;
pub mod run_keys;
pub mod run_window;
pub mod runs;
pub mod shortcuts;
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
    accept_second_instance_from_lower_rights(&app.config().identifier);
    let data_dir = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("autoflow"));
    crash::set_log_dir(&data_dir);
    let images_dir = data_dir.join("images");
    let _created = std::fs::create_dir_all(&images_dir);
    app.manage(AppState::new(images_dir, data_dir.join("approved.json"), data_dir.join("intervals.json"), data_dir.join("window.json")));
    let handle = app.handle().clone();
    app.state::<AppState>().outbox.start(&handle);

    let hk_app = handle.clone();
    match platform::Hotkeys::start(Arc::new(move |id| triggers::on_hotkey(&hk_app, id))) {
        Ok(h) => {
            *lock(&app.state::<AppState>().hotkeys) = Some(h);
            if let Err(e) = triggers::register_halt(&handle) {
                crate::crash::note(&format!("emergency stop hotkey unavailable: {e}"));
            }
        }
        Err(e) => crate::crash::note(&format!("global hotkeys unavailable: {e}")),
    }
    match platform::Keyforge::start(Arc::new(Hooks { app: handle.clone() })) {
        Ok(k) => *lock(&app.state::<AppState>().keyforge) = Some(k),
        Err(e) => crate::crash::note(&format!("Keyforge unavailable: {e}")),
    }
    match platform::Gestures::start(Arc::new(Hooks { app: handle.clone() })) {
        Ok(g) => *lock(&app.state::<AppState>().gestures) = Some(g),
        Err(e) => crate::crash::note(&format!("mouse gestures unavailable: {e}")),
    }
    // Point an unquoted or stale start-at-sign-in entry (install moved) back at this AutoFlow.
    #[cfg(windows)]
    autostart::repair_at_startup(&app.package_info().name);
    triggers::spawn_watcher(handle.clone());
    commands::spawn_display_watcher(handle.clone());
    // Without a tray icon (Explorer not ready at sign-in, shell extension trouble) the app still works:
    // the window stays reachable and starting AutoFlow again shows it (single instance).
    let tray_ok = match tray::create(&handle) {
        Ok(()) => true,
        Err(e) => {
            crate::crash::note(&format!("tray icon unavailable: {e}"));
            false
        }
    };
    if lock(&app.state::<AppState>().window_prefs).always_on_top {
        if let Some(w) = app.get_webview_window("main") {
            let _pinned = w.set_always_on_top(true);
        }
    }

    // Started by a flow's shortcut: the page asks for this once it is there.
    if let Some(flow_id) = quick::run_argument(std::env::args_os()) {
        commands::request_run(&handle, &flow_id);
    }

    // Started by Windows at sign-in: stay in the tray (only when there is one to come back from).
    if tray_ok && std::env::args_os().any(|a| a == "--autostart") {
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

/// Shows a blocking error box (on a helper thread, so the caller's window messages are not pumped
/// while it is open — the caller may be in the middle of a panic inside the event loop).
#[cfg(windows)]
fn error_box(text: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut std::ffi::c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (text, caption) = (wide(text), wide("AutoFlow"));
    let shown = std::thread::Builder::new().name("autoflow-error-box".into()).spawn(move || {
        const MB_OK_ICONERROR_SETFOREGROUND_TOPMOST: u32 = 0x0000_0010 | 0x0001_0000 | 0x0004_0000;
        // SAFETY: both pointers are NUL-terminated UTF-16 buffers that outlive the call; a null owner window is allowed.
        unsafe {
            MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_OK_ICONERROR_SETFOREGROUND_TOPMOST);
        }
    });
    if let Ok(handle) = shown {
        let _closed = handle.join();
    }
}

#[cfg(not(windows))]
fn error_box(_text: &str) {}

/// Tells the user why AutoFlow could not open (most often a missing or broken WebView2 runtime).
fn startup_error(detail: &str) {
    error_box(&format!(
        "AutoFlow could not start.\n\n{detail}\n\nIf this keeps happening, install or repair the Microsoft Edge WebView2 Runtime (https://go.microsoft.com/fwlink/p/?LinkId=2124703), then start AutoFlow again.\n\nAutoFlow를 시작할 수 없습니다. Microsoft Edge WebView2 런타임을 설치하거나 복구한 뒤 다시 실행해 주세요."
    ));
}

/// Tells the user about a panic that ends AutoFlow (see [`crash`]).
pub(crate) fn show_fatal(notice: &crash::Notice, log: Option<&std::path::Path>) {
    match notice {
        crash::Notice::Startup(detail) => startup_error(detail),
        crash::Notice::Crashed(detail) => {
            let saved = log.map(|p| format!("\n\nDetails were saved to:\n{}", p.display())).unwrap_or_default();
            error_box(&format!(
                "AutoFlow ran into an unexpected problem and has to close.\n\n{detail}\n\nPlease start AutoFlow again. If this keeps happening, send us the details file below.{saved}\n\nAutoFlow에 예기치 않은 문제가 생겨 종료됩니다. 다시 실행해 주세요. 계속되면 위 파일을 보내 주세요."
            ));
        }
    }
}

/// Lets a second start of AutoFlow reach this one when this one runs as administrator.
///
/// The single-instance plugin hands the second start's arguments over with `WM_COPYDATA` to a hidden
/// window, then the second process exits. Windows drops that message when it comes from a process
/// with lower rights (User Interface Privilege Isolation): with AutoFlow started "as administrator"
/// and sitting in the tray, a normal click on the Start menu entry did nothing at all. The window
/// only shows the main window on that message or passes on which flow was asked for (`--run`, nothing else
/// is taken from the arguments), and the page treats that like a click on Run, questions included.
#[cfg(windows)]
fn accept_second_instance_from_lower_rights(identifier: &str) {
    use std::ffi::c_void;
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class: *const u16, title: *const u16) -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn ChangeWindowMessageFilterEx(hwnd: *mut c_void, message: u32, action: u32, info: *mut c_void) -> i32;
    }
    const WM_COPYDATA: u32 = 0x004A;
    const MSGFLT_ALLOW: u32 = 1;
    let wide = |s: String| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    // Same names as tauri-plugin-single-instance (without its optional `semver` feature).
    let (class, title) = (wide(format!("{identifier}-sic")), wide(format!("{identifier}-siw")));
    // SAFETY: NUL-terminated buffers that outlive the calls; the window is only changed when it
    // belongs to this process (otherwise the filter call would fail anyway).
    unsafe {
        let hwnd = FindWindowW(class.as_ptr(), title.as_ptr());
        if hwnd.is_null() {
            return;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != std::process::id() {
            return;
        }
        if ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, std::ptr::null_mut()) == 0 {
            crate::crash::note("a second start may not reach this elevated instance");
        }
    }
}

#[cfg(not(windows))]
fn accept_second_instance_from_lower_rights(_identifier: &str) {}

/// A second start of AutoFlow ended itself and handed over its arguments: it brings the window up, unless it asks for a flow
/// ([`quick::RUN_ARG`]). That runs from where the user is; the page brings the window up when it has to ask something.
fn on_second_instance(app: &tauri::AppHandle, args: &[String]) {
    match quick::run_argument(args) {
        Some(flow_id) => commands::request_run(app, &flow_id),
        None => show_main(app),
    }
}

/// Builds and runs the app.
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| on_second_instance(app, &args)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--autostart"])))
        // Remember size/position, but never the hidden-in-tray visibility.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .setup(setup)
        .on_page_load(|view, load| {
            // Loaded again: what is asked for now waits until the new page listens.
            if view.label() == "main" && load.event() == tauri::webview::PageLoadEvent::Started {
                if let Some(state) = view.try_state::<AppState>() {
                    lock(&state.requests).page_gone();
                }
            }
        })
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
                                    crate::crash::note(&format!("cannot save window preferences: {e}"));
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
            commands::runs_active,
            commands::halt_all,
            commands::triggers_sync,
            commands::suspend_set,
            commands::suspend_get,
            commands::quick_sync,
            commands::run_requests,
            commands::flow_shortcut,
            commands::window_show,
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
            commands::image_capture,
            commands::image_import,
            commands::image_list,
            commands::image_delete,
            commands::windows_list,
            commands::window_prefs_get,
            commands::window_prefs_set,
        ]);
    let context = tauri::generate_context!();
    crash::install(&context.config().identifier);
    match builder.build(context) {
        Ok(app) => app.run(|handle, event| {
            if let RunEvent::Exit = event {
                shutdown(handle);
            }
        }),
        Err(e) => {
            crate::crash::note(&format!("failed to start: {e}"));
            // Started from the Start menu there is no console: without a message the click just does nothing.
            startup_error(&e.to_string());
            std::process::exit(1);
        }
    }
}
