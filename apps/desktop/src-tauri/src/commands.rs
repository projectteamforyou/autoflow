//! Tauri commands implementing `BridgeCommands` from `packages/core/src/bridge.ts`.
//!
//! Command names are identical to the bridge (`invoke("run_start", { flow, approvedRisk, … })`);
//! argument keys arrive in camelCase and results serialize to the bridge's JSON shapes.
//! Errors reject the `invoke` promise with a human-readable string.

use crate::images;
use crate::platform;
use crate::quick::{self, QuickFlow};
use crate::run_window::RunWindow;
use crate::runs::{self, Origin};
use crate::state::{emit, labels, lock, notify_quietly, AppState};
use crate::triggers;
use autoflow_engine::bridge::{
    ActiveRuns, BridgeEvent, DeviceInfo, HotkeyAction, ImageCaptured, NativePermission, PermissionStatus, PickedPoint, ProfilesApplied,
    RecordingResult, RunStarted, SceneCaptured, TriggersSynced, WindowEntry,
};
use autoflow_engine::display::{on_display, DisplayInfo};
use autoflow_engine::input_profile::{parse_profile, InputProfile};
use autoflow_engine::record::RecordedEvent;
use autoflow_engine::schema::{parse_flow, Hotkey, Rect};
use autoflow_engine::Value;
use indexmap::IndexMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindowBuilder};
#[cfg(not(windows))]
use tauri_plugin_autostart::ManagerExt;

/// `device_info`
#[tauri::command]
pub fn device_info(app: AppHandle) -> DeviceInfo {
    platform::device_info(&app.package_info().version.to_string())
}

fn status(permission: NativePermission) -> PermissionStatus {
    let (granted, detail) = match permission {
        NativePermission::InputMonitoring | NativePermission::Accessibility => (
            true,
            Some("Windows needs no permission for input automation. Apps running as administrator only accept input from an elevated AutoFlow, and the secure desktop (UAC, lock screen) is never automated.".to_owned()),
        ),
        NativePermission::Notifications => (true, Some("Turn notifications on or off in Settings › System › Notifications.".to_owned())),
        NativePermission::Overlay | NativePermission::BatteryOptimization => (true, None),
        NativePermission::Location | NativePermission::NotificationListener => (false, Some("Not available on Windows.".to_owned())),
    };
    PermissionStatus { permission, granted, detail }
}

const ALL_PERMISSIONS: [NativePermission; 7] = [
    NativePermission::Accessibility,
    NativePermission::Overlay,
    NativePermission::Notifications,
    NativePermission::Location,
    NativePermission::NotificationListener,
    NativePermission::BatteryOptimization,
    NativePermission::InputMonitoring,
];

/// `permissions_status`
#[tauri::command]
pub fn permissions_status() -> Vec<PermissionStatus> {
    ALL_PERMISSIONS.into_iter().map(status).collect()
}

/// `permission_request` — Windows has no runtime permission prompts; reports the status and
/// opens the matching Settings page for notifications (`async`: see `open_settings`).
#[tauri::command]
pub async fn permission_request(app: AppHandle, permission: NativePermission) -> PermissionStatus {
    if permission == NativePermission::Notifications {
        let _opened = off_ui_thread("opening Settings", || platform::open_settings("notifications")).await;
    }
    let s = status(permission);
    emit(&app, &BridgeEvent::Permission { permission, granted: s.granted });
    s
}

/// Flows that the flow being started (or the registered triggers) call through `runFlow` but that the
/// app has not been given any other way: manual flows are never part of `triggers_sync`. Without them
/// the call fails with "flow not found" and the risk check cannot see what the call would do.
/// Invalid entries are skipped; the call itself then reports the missing flow.
fn remember_called_flows(app: &AppHandle, library: Option<Vec<serde_json::Value>>) {
    let Some(library) = library else { return };
    let flows: Vec<_> = library.iter().filter_map(|v| parse_flow(v).ok()).collect();
    let state = app.state::<AppState>();
    let mut known = lock(&state.library);
    for flow in flows {
        known.insert(flow.id.clone(), flow);
    }
}

/// `run_start`
// One parameter per field of the bridge call: the list is the wire contract, not a design choice.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn run_start(
    app: AppHandle,
    flow: serde_json::Value,
    inputs: Option<IndexMap<String, serde_json::Value>>,
    approved_risk: bool,
    approved_screen_change: bool,
    dry_run: Option<bool>,
    transient: Option<bool>,
    library: Option<Vec<serde_json::Value>>,
) -> Result<RunStarted, String> {
    remember_called_flows(&app, library);
    let flow = parse_flow(&flow).map_err(|issues| {
        let list: Vec<String> = issues.iter().take(5).map(ToString::to_string).collect();
        format!("invalid flow: {}", list.join("; "))
    })?;
    let inputs: IndexMap<String, Value> = inputs.unwrap_or_default().iter().map(|(k, v)| (k.clone(), Value::from_json(v))).collect();
    let origin = Origin::Ui { approved_risk, approved_screen: approved_screen_change, transient: transient.unwrap_or(false) };
    runs::start(&app, flow, inputs, origin, dry_run.unwrap_or(false)).map(|run_id| RunStarted { run_id })
}

/// `run_pause`
#[tauri::command]
pub fn run_pause(app: AppHandle, run_id: String) -> Result<(), String> {
    runs::handle(&app, &run_id).map(|h| h.pause())
}

/// `run_resume`
#[tauri::command]
pub fn run_resume(app: AppHandle, run_id: String) -> Result<(), String> {
    runs::handle(&app, &run_id).map(|h| h.resume())
}

/// `run_stop`
#[tauri::command]
pub fn run_stop(app: AppHandle, run_id: String, reason: Option<String>) -> Result<(), String> {
    runs::handle(&app, &run_id).map(|h| h.stop(reason.as_deref().unwrap_or("user")))
}

/// `runs_active`
#[tauri::command]
pub fn runs_active(app: AppHandle) -> ActiveRuns {
    runs::active(&app)
}

/// `halt_all`
#[tauri::command]
pub fn halt_all(app: AppHandle) {
    runs::halt_all(&app, "halt");
}

/// `triggers_sync`
#[tauri::command]
pub fn triggers_sync(
    app: AppHandle,
    flows: Vec<serde_json::Value>,
    emergency_stop: Hotkey,
    library: Option<Vec<serde_json::Value>>,
    gestures: Option<autoflow_engine::gesture::GestureSettings>,
    known: Option<Vec<String>>,
    record_key: Option<Hotkey>,
) -> TriggersSynced {
    // Deleted flows: a "run flow" step or a key mapping must not start them any more.
    if let Some(known) = known {
        let known: std::collections::HashSet<String> = known.into_iter().collect();
        lock(&app.state::<AppState>().library).retain(|id, _| known.contains(id));
    }
    remember_called_flows(&app, library);
    triggers::sync(&app, &flows, emergency_stop, gestures.unwrap_or_default(), record_key)
}

/// `suspend_set`
#[tauri::command]
pub fn suspend_set(app: AppHandle, on: bool) {
    triggers::suspend(&app, on);
}

/// `suspend_get`
#[tauri::command]
pub fn suspend_get(app: AppHandle) -> bool {
    triggers::is_suspended(&app)
}

/// `quick_sync`: the flows of the tray's "Run" submenu.
#[tauri::command]
pub fn quick_sync(app: AppHandle, flows: Vec<QuickFlow>) {
    let flows = quick::tidy(flows);
    {
        let state = app.state::<AppState>();
        let mut now = lock(&state.quick);
        if *now == flows {
            return;
        }
        *now = flows;
    }
    crate::tray::show_quick(&app);
}

/// `run_requests`: flows asked for before the page was there. From now on it hears `runRequest`.
#[tauri::command]
pub fn run_requests(state: State<'_, AppState>) -> Vec<String> {
    lock(&state.requests).take()
}

/// Someone asked for a flow outside the window. The page starts it, with the questions of its Run button.
pub fn request_run(app: &AppHandle, flow_id: &str) {
    if lock(&app.state::<AppState>().requests).ask(flow_id) {
        emit(app, &BridgeEvent::RunRequest { flow_id: flow_id.to_owned() });
    }
}

/// `flow_shortcut` — `async`: the desktop may be a slow (network, OneDrive) folder.
#[tauri::command]
pub async fn flow_shortcut(flow_id: String, name: String) -> Result<(), String> {
    off_ui_thread("making the shortcut", move || platform::flow_shortcut(&flow_id, &name)).await?
}

/// `window_show`: a page that has something to ask or to show while its window is minimized or in the tray.
#[tauri::command]
pub fn window_show(app: AppHandle) {
    crate::show_main(&app);
}

/// Runs blocking platform work on the runtime's blocking pool.
///
/// Synchronous Tauri commands run on the main (UI) thread. Anything that can wait on another
/// process — UI Automation, the recorder worker, the shell — therefore freezes the AutoFlow window
/// for as long as that process is hung. Commands that do such work are `async` and hand it here.
async fn off_ui_thread<T: Send + 'static>(what: &str, work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| format!("{what} failed: {e}"))
}

/// Text of a notification.
#[derive(Debug, serde::Deserialize)]
pub struct Hint {
    title: String,
    body: String,
}

fn capped(text: &str) -> String {
    text.chars().take(400).collect()
}

/// `record_start` — a recording left running (the page that started it went away without
/// `record_stop`) is stopped and replaced; its events are dropped.
///
/// AutoFlow's window makes room for the app that is recorded and comes back with `record_stop`; `hint` (what is going on
/// and which key ends it, in the app's language) is shown as a notification meanwhile.
///
/// `async`: stopping a stale recording joins its worker (see `record_stop`).
#[tauri::command]
pub async fn record_start(app: AppHandle, mask_sensitive: bool, looks: Option<bool>, hint: Option<Hint>) -> Result<(), String> {
    off_ui_thread("recording", move || {
        let state = app.state::<AppState>();
        let _op = lock(&state.recording_op);
        let stale = lock(&state.recorder).take();
        if let Some(stale) = stale {
            let _dropped = stale.stop();
        }
        let emitter = app.clone();
        let cb = Arc::new(move |e: &RecordedEvent| emit(&emitter, &BridgeEvent::Recording { event: e.clone() }));
        let full_app = app.clone();
        let on_full = Arc::new(move || {
            // The page ends a recording on this event, as for the emergency stop.
            emit(&full_app, &BridgeEvent::Hotkey { action: HotkeyAction::Halt, flow_id: None });
            let texts = labels(&full_app);
            notify_quietly(&full_app, &texts.recording_full, &texts.recording_full_body);
        });
        let aside = RunWindow::new(&app);
        // Started by its key in another app, AutoFlow's window may be somewhere behind it: it stays there. Brought back
        // from the taskbar at the end it would come in front.
        let in_the_way = app.get_webview_window("main").map_or(true, |w| platform::in_front(&w) || w.is_always_on_top().unwrap_or(false));
        if in_the_way {
            aside.engage();
        }
        // An error lets go of `aside`, which brings the window back.
        let recorder = platform::Recorder::start(mask_sensitive, looks.unwrap_or(false), cb, on_full)?;
        *lock(&state.recorder) = Some(recorder);
        let _before = lock(&state.recording_window).replace(aside);
        if let Some(hint) = hint {
            notify_quietly(&app, &capped(&hint.title), &capped(&hint.body));
        }
        Ok(())
    })
    .await?
}

/// `record_stop`
///
/// `async`: stopping joins the recorder worker, which may be inside a UI Automation call
/// (password-field check) to a hung app. As a synchronous command that wait froze the AutoFlow
/// window; now only this call waits.
#[tauri::command]
pub async fn record_stop(app: AppHandle) -> Result<RecordingResult, String> {
    off_ui_thread("recording", move || {
        let state = app.state::<AppState>();
        let _op = lock(&state.recording_op);
        // Dropped at the end, when the recorder no longer listens.
        let _aside = lock(&state.recording_window).take();
        let rec = lock(&state.recorder).take().ok_or("no recording is in progress")?;
        let (events, screen) = rec.stop();
        Ok(RecordingResult { events, screen })
    })
    .await?
}

/// `pick_point` — hides AutoFlow, shows the crosshair overlay and restores the window.
#[tauri::command]
pub async fn pick_point(app: AppHandle) -> Result<PickedPoint, String> {
    let window = app.get_webview_window("main");
    if let Some(w) = &window {
        let _hidden = w.hide();
    }
    let picked = tauri::async_runtime::spawn_blocking(platform::pick_point).await;
    // Before looking at the outcome: whatever went wrong, the window must come back.
    if let Some(w) = &window {
        let _shown = w.show();
        let _focused = w.set_focus();
    }
    let (x, y) = picked.map_err(|e| format!("picker failed: {e}"))??;
    let screen = platform::screen_info();
    let display_id = platform::displays().into_iter().find(|d| on_display(&d.bounds, f64::from(x), f64::from(y))).map(|d| d.id);
    emit(&app, &BridgeEvent::PointPicked { x, y, screen, display_id: display_id.clone() });
    Ok(PickedPoint { x, y, screen, display_id })
}

/// `displays_list`
#[tauri::command]
pub fn displays_list() -> Vec<DisplayInfo> {
    platform::displays()
}

#[allow(clippy::cast_possible_truncation)]
fn px(v: f64) -> i32 {
    v.round() as i32
}

/// `displays_identify` — a transparent, click-through-free overlay window per monitor showing its
/// number (the same numbering as the Stage panel), closed again after `durationMs` (default 2.5 s).
///
/// `async` on purpose: a synchronous command runs on the main thread, and creating a window there
/// deadlocks on Windows (WebView2 needs the event loop the command is blocking) — see the note on
/// `WebviewWindowBuilder`. An async command runs on the runtime's pool and the builder hands the
/// creation to the main thread.
#[tauri::command]
pub async fn displays_identify(app: AppHandle, duration_ms: Option<u64>) -> Result<(), String> {
    let displays = platform::displays();
    if displays.is_empty() {
        return Err("monitor identification is only available in the Windows build".into());
    }
    let mut labels = Vec::new();
    for (i, d) in displays.iter().enumerate() {
        let label = format!("identify-{}", i + 1);
        if let Some(old) = app.get_webview_window(&label) {
            let _closed = old.close();
        }
        let size = (d.bounds.w.min(d.bounds.h) * 0.4).clamp(160.0, 520.0);
        let url = format!("index.html#/identify?n={}&primary={}", i + 1, u8::from(d.primary));
        let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title("AutoFlow")
            .visible(false)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .build()
            .map_err(|e| format!("cannot show the monitor number: {e}"))?;
        let _sized = window.set_size(PhysicalSize::new(px(size).unsigned_abs(), px(size).unsigned_abs()));
        let _moved = window
            .set_position(PhysicalPosition::new(px(d.bounds.x + (d.bounds.w - size) / 2.0), px(d.bounds.y + (d.bounds.h - size) / 2.0)));
        let _shown = window.show();
        labels.push(label);
    }
    let wait = Duration::from_millis(duration_ms.unwrap_or(2500).clamp(500, 10_000));
    let closer = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        for l in labels {
            if let Some(w) = closer.get_webview_window(&l) {
                let _closed = w.close();
            }
        }
    });
    Ok(())
}

/// `deck_pin` — moves the AutoFlow window onto a monitor (the "deck") and maximizes it there.
#[tauri::command]
pub fn deck_pin(app: AppHandle, display_id: String) -> Result<(), String> {
    let d = platform::displays()
        .into_iter()
        .find(|d| d.id == display_id)
        .ok_or_else(|| format!("display \"{display_id}\" is not connected"))?;
    let w = app.get_webview_window("main").ok_or("the AutoFlow window is not open")?;
    let wa = d.work_area;
    let _unmax = w.unmaximize();
    w.set_position(PhysicalPosition::new(px(wa.x + 24.0), px(wa.y + 24.0))).map_err(|e| e.to_string())?;
    let _sized = w.set_size(PhysicalSize::new(px(wa.w - 48.0).max(900).unsigned_abs(), px(wa.h - 48.0).max(600).unsigned_abs()));
    let _max = w.maximize();
    let _shown = w.show();
    Ok(())
}

/// `scene_capture` — remembers a normalized region of a monitor as a Scene (hash + thumbnail).
#[tauri::command]
pub async fn scene_capture(display_id: String, region: Rect) -> Result<SceneCaptured, String> {
    let ok = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
    if !(ok(region.x) && ok(region.y) && ok(region.w) && ok(region.h)) || region.w <= 0.0 || region.h <= 0.0 {
        return Err("the scene region must be a normalized rectangle inside the display".into());
    }
    tauri::async_runtime::spawn_blocking(move || platform::scene_capture(&display_id, &region))
        .await
        .map_err(|e| format!("capture failed: {e}"))?
}

/// AutoFlow's window hidden for a moment; it comes back as it was when this is dropped, whatever happened.
struct Hidden(Option<(tauri::WebviewWindow, bool)>);

impl Hidden {
    /// Longest wait for the window to go, and what the screen gets to draw what was behind it.
    const GONE: Duration = Duration::from_secs(1);
    const SETTLE: Duration = Duration::from_millis(300);

    fn new(app: &AppHandle) -> Self {
        let shown =
            app.get_webview_window("main").filter(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false)).map(|w| {
                let front = platform::in_front(&w);
                (w, front)
            });
        if let Some((w, _)) = &shown {
            let _hidden = w.hide();
            let until = std::time::Instant::now() + Self::GONE;
            while w.is_visible().unwrap_or(false) && std::time::Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            std::thread::sleep(Self::SETTLE);
        }
        Self(shown)
    }
}

impl Drop for Hidden {
    fn drop(&mut self) {
        if let Some((w, front)) = self.0.take() {
            let _shown = w.show();
            if front {
                let _focused = w.set_focus();
            }
        }
    }
}

/// `image_capture` — a picture of a part of a monitor, without AutoFlow's window in it. An empty `ref`: it is not stored.
#[tauri::command]
pub async fn image_capture(app: AppHandle, r#ref: String, region: Rect, display_id: Option<String>) -> Result<ImageCaptured, String> {
    /// One at a time: the second would take the window for one that was hidden before.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    off_ui_thread("taking the picture", move || {
        images::check_name(&r#ref)?;
        platform::image_rect(&platform::displays(), display_id.as_deref(), &region)?;
        let (png, width, height) = {
            let _one = lock(&ONE);
            let _hidden = Hidden::new(&app);
            platform::image_capture(display_id.as_deref(), &region)?
        };
        let data_url = images::keep(&app.state::<AppState>().images_dir, &r#ref, &png)?;
        Ok(ImageCaptured { width, height, data_url })
    })
    .await?
}

/// `image_import` — stores a template image (`data:image/png;base64,…`) as `<images>/<ref>.png`.
/// Decoding and checking a large PNG takes a moment, so it runs off the main thread.
#[tauri::command]
pub async fn image_import(app: AppHandle, r#ref: String, data_url: String) -> Result<(), String> {
    let dir = app.state::<AppState>().images_dir.clone();
    tauri::async_runtime::spawn_blocking(move || images::import(&dir, &r#ref, &data_url))
        .await
        .map_err(|e| format!("import failed: {e}"))?
}

/// `image_list` — references of the stored template images, sorted.
#[tauri::command]
pub fn image_list(state: State<'_, AppState>) -> Vec<String> {
    images::list(&state.images_dir)
}

/// `image_delete`
#[tauri::command]
pub fn image_delete(state: State<'_, AppState>, r#ref: String) -> Result<(), String> {
    images::delete(&state.images_dir, &r#ref)
}

/// Most windows `windows_list` returns: plenty for a picker, and bounded however many are open.
const MAX_LISTED_WINDOWS: usize = 200;

/// `windows_list` — visible titled windows (topmost first, de-duplicated) for window pickers.
///
/// `async`: reads the title and process of every top-level window, so it stays off the UI thread.
#[tauri::command]
pub async fn windows_list() -> Result<Vec<WindowEntry>, String> {
    off_ui_thread("listing windows", || platform::windows_list(MAX_LISTED_WINDOWS)).await
}

/// Emits `BridgeEvent::Displays` whenever monitors are added, removed, moved or rescaled.
pub fn spawn_display_watcher(app: AppHandle) {
    let spawned = std::thread::Builder::new().name("autoflow-displays".into()).spawn(move || {
        let mut last = platform::displays();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let now = platform::displays();
            if now != last {
                emit(&app, &BridgeEvent::Displays { displays: now.clone() });
                last = now;
            }
        }
    });
    if let Err(e) = spawned {
        crate::crash::note(&format!("display watcher unavailable: {e}"));
    }
}

/// `profiles_apply` — `library` carries the flows mappings start ("run flow"), which may be manual
/// flows the app never synced as triggers.
#[tauri::command]
pub fn profiles_apply(
    app: AppHandle,
    state: State<'_, AppState>,
    profiles: Vec<serde_json::Value>,
    enabled: bool,
    library: Option<Vec<serde_json::Value>>,
) -> Result<ProfilesApplied, String> {
    remember_called_flows(&app, library);
    let mut warnings = Vec::new();
    let mut valid: Vec<InputProfile> = Vec::new();
    for raw in &profiles {
        match parse_profile(raw) {
            Ok(p) => valid.push(p),
            Err(issues) => {
                let id = raw.get("id").and_then(serde_json::Value::as_str).unwrap_or("?");
                warnings.push(format!("profile {id} was skipped: {}", issues.first().map_or_else(String::new, ToString::to_string)));
            }
        }
    }
    let flow_hotkeys = lock(&state.flow_hotkeys).clone();
    let emergency = lock(&state.emergency).clone();
    let kf = lock(&state.keyforge);
    let kf = kf.as_ref().ok_or("Keyforge is not available")?;
    let (active, mut w) = kf.apply(valid, enabled, &flow_hotkeys, emergency);
    warnings.append(&mut w);
    Ok(ProfilesApplied { active, warnings })
}

/// `secret_set`
#[tauri::command]
pub fn secret_set(name: String, value: String) -> Result<(), String> {
    platform::secret_set(&name, &value)
}

/// `secret_delete`
#[tauri::command]
pub fn secret_delete(name: String) -> Result<(), String> {
    platform::secret_delete(&name)
}

/// `secret_list`
#[tauri::command]
pub fn secret_list() -> Vec<String> {
    platform::secret_list()
}

/// `open_settings` — `async`: the shell call can take seconds (or wait on a busy Explorer).
#[tauri::command]
pub async fn open_settings(page: String) -> Result<(), String> {
    off_ui_thread("opening Settings", move || platform::open_settings(&page)).await?
}

/// `open_external` — https only, so a compromised page cannot launch local files or other schemes.
/// `async`: starting the browser goes through the shell, which can take seconds.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    if !url.starts_with("https://") || url.len() > 2048 {
        return Err("only https links can be opened".into());
    }
    off_ui_thread("opening the link", move || platform::open_external(&url)).await?
}

/// `autostart_set`
#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    let r = crate::autostart::set(&app.package_info().name, enabled);
    #[cfg(not(windows))]
    let r = {
        let launcher = app.autolaunch();
        if enabled { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())
    };
    r.map_err(|e| format!("cannot change start-up registration: {e}"))
}

/// `autostart_get`: whether this AutoFlow starts at sign-in (the registry is the truth; the user or
/// another tool may have changed it in Task Manager → Startup apps, and an entry left by an install
/// in another folder does not count — see [`crate::autostart`]).
#[tauri::command]
pub fn autostart_get(app: AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    let r = crate::autostart::is_enabled(&app.package_info().name);
    #[cfg(not(windows))]
    let r = app.autolaunch().is_enabled().map_err(|e| e.to_string());
    r.map_err(|e| format!("cannot read start-up registration: {e}"))
}

/// Sends the current window preferences to the web app (Settings → Window and the pin button
/// follow a change made from the tray).
fn emit_window_prefs(app: &AppHandle, prefs: &crate::window_prefs::PublicPrefs) {
    let _ignored = app.emit(autoflow_engine::bridge::BRIDGE_EVENT, serde_json::json!({ "kind": "windowPrefs", "prefs": prefs }));
}

/// Stores the preferences (best effort: a write failure only costs the setting after a restart).
fn save_window_prefs(app: &AppHandle) {
    let state = app.state::<AppState>();
    let prefs = lock(&state.window_prefs).clone();
    if let Err(e) = crate::window_prefs::save(&state.window_prefs_path, &prefs) {
        crate::crash::note(&format!("cannot save window preferences: {e}"));
    }
}

/// Puts the main window on top (or not), remembers it, and updates the tray and the web app.
pub fn set_always_on_top(app: &AppHandle, on: bool) {
    if let Some(w) = app.get_webview_window("main") {
        let _pinned = w.set_always_on_top(on);
    }
    let public = {
        let state = app.state::<AppState>();
        let mut prefs = lock(&state.window_prefs);
        prefs.always_on_top = on;
        prefs.public()
    };
    save_window_prefs(app);
    crate::tray::refresh(app);
    emit_window_prefs(app, &public);
}

/// `window_prefs_get`
#[tauri::command]
pub fn window_prefs_get(app: AppHandle) -> crate::window_prefs::PublicPrefs {
    lock(&app.state::<AppState>().window_prefs).public()
}

/// `window_prefs_set` — any subset of the preferences, plus the tray texts in the app's language.
#[tauri::command]
pub fn window_prefs_set(app: AppHandle, prefs: crate::window_prefs::PrefsPatch) -> crate::window_prefs::PublicPrefs {
    let (changed, public) = {
        let state = app.state::<AppState>();
        let mut stored = lock(&state.window_prefs);
        (stored.apply(&prefs), stored.public())
    };
    if prefs.always_on_top.is_some() {
        if let Some(w) = app.get_webview_window("main") {
            let _pinned = w.set_always_on_top(public.always_on_top);
        }
    }
    if changed {
        save_window_prefs(&app);
        crate::tray::refresh(&app);
        emit_window_prefs(&app, &public);
    }
    public
}
