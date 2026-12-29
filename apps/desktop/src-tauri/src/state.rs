//! Shared application state managed by Tauri.

use crate::approvals::{self, Approved};
use crate::crash::note;
use crate::intervals::Intervals;
use crate::platform::{self, AppHooks};
use crate::triggers::TriggerTable;
use crate::window_prefs::{self, TrayLabels, WindowPrefs};
use autoflow_engine::bridge::{BridgeEvent, TriggerSource, BRIDGE_EVENT};
use autoflow_engine::schema::{default_stop_hotkey, Flow, Hotkey};
use autoflow_engine::RunHandle;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

/// Poison-tolerant lock: a panicked holder never wedges the app.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One active run.
pub struct RunEntry {
    /// Control handle.
    pub handle: RunHandle,
    /// Flow id.
    pub flow_id: String,
    /// When it started, Unix time in ms.
    pub started_at: u64,
    /// Combinations the flow presses itself (as [`crate::triggers::combo`]).
    pub presses: std::collections::HashSet<String>,
    /// The flow's own stop key, which works for as long as it runs.
    pub stop: Hotkey,
    /// Its pause key.
    pub pause: Option<Hotkey>,
}

/// Everything the commands share.
pub struct AppState {
    /// Run events for the window.
    pub outbox: crate::outbox::Outbox,
    /// Active runs by run id.
    pub runs: Mutex<HashMap<String, RunEntry>>,
    /// Known flows (from `triggers_sync` and `run_start`) for `runFlow` and triggers.
    pub library: Mutex<HashMap<String, Flow>>,
    /// Registered triggers.
    pub triggers: Mutex<TriggerTable>,
    /// Last trigger-initiated start per flow (cooldown).
    pub last_trigger: Mutex<HashMap<String, Instant>>,
    /// Global hotkey service.
    pub hotkeys: Mutex<Option<platform::Hotkeys>>,
    /// Stop and pause keys registered for the runs under way.
    pub run_keys: Mutex<crate::run_keys::RunKeys>,
    /// Keyforge service.
    pub keyforge: Mutex<Option<platform::Keyforge>>,
    /// Mouse gesture service.
    pub gestures: Mutex<Option<platform::Gestures>>,
    /// Flows in the tray's "Run" submenu.
    pub quick: Mutex<Vec<crate::quick::QuickFlow>>,
    /// Flows asked for from outside the window.
    pub requests: Mutex<crate::quick::Requests>,
    /// Active recording.
    pub recorder: Mutex<Option<platform::Recorder>>,
    /// Held for the whole of a `record_start` / `record_stop` (which run off the main thread and may
    /// wait for the recorder worker): one start or stop at a time, in order, while `recorder` itself
    /// is only ever locked briefly.
    pub recording_op: Mutex<()>,
    /// Keeps AutoFlow's window out of the way of a recording.
    pub recording_window: Mutex<Option<std::sync::Arc<crate::run_window::RunWindow>>>,
    /// Emergency stop combination.
    pub emergency: Mutex<Hotkey>,
    /// Flow hotkeys (for Keyforge conflict checks).
    pub flow_hotkeys: Mutex<Vec<(String, Hotkey)>>,
    /// Template images folder.
    pub images_dir: PathBuf,
    /// Flows whose risky steps were approved in the app (flow id → steps hash), so unattended
    /// runs of exactly those steps may start. Mirrors `approved_path` on disk.
    pub approved: Mutex<Approved>,
    /// `<app data>/approved.json`.
    pub approved_path: PathBuf,
    /// When interval schedules run next, kept while the app is closed.
    pub intervals: Mutex<Intervals>,
    /// The tray's Halt item, whose label shows the effective emergency stop.
    pub halt_item: Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>,
    /// Last failure notice per flow (message, when), so a schedule that fails on every firing
    /// does not raise the same toast every time.
    pub failure_notices: Mutex<HashMap<String, (String, Instant)>>,
    /// Window behaviour (close button, minimize, always on top) and the tray texts.
    pub window_prefs: Mutex<WindowPrefs>,
    /// `<app data>/window.json`.
    pub window_prefs_path: PathBuf,
    /// The tray's Show/Hide item (its text follows the window's visibility).
    pub show_item: Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>,
    /// The tray's "Always on top" check item.
    pub pin_item: Mutex<Option<tauri::menu::CheckMenuItem<tauri::Wry>>>,
    /// The tray's Quit item.
    pub quit_item: Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>,
    /// The tray's "Suspend" check item.
    pub suspend_item: Mutex<Option<tauri::menu::CheckMenuItem<tauri::Wry>>>,
    /// The tray menu and its "Run" submenu, which is only in it while there are flows to offer.
    pub run_menu: Mutex<Option<(tauri::menu::Menu<tauri::Wry>, tauri::menu::Submenu<tauri::Wry>)>>,
}

impl AppState {
    /// Empty state, plus the approvals remembered in `approved_path` (a missing or corrupt file
    /// means none).
    pub fn new(images_dir: PathBuf, approved_path: PathBuf, intervals_path: PathBuf, window_prefs_path: PathBuf) -> Self {
        Self {
            outbox: crate::outbox::Outbox::default(),
            runs: Mutex::new(HashMap::new()),
            library: Mutex::new(HashMap::new()),
            triggers: Mutex::new(TriggerTable::default()),
            last_trigger: Mutex::new(HashMap::new()),
            hotkeys: Mutex::new(None),
            run_keys: Mutex::default(),
            keyforge: Mutex::new(None),
            gestures: Mutex::new(None),
            quick: Mutex::default(),
            requests: Mutex::default(),
            recorder: Mutex::new(None),
            recording_op: Mutex::new(()),
            recording_window: Mutex::new(None),
            emergency: Mutex::new(default_stop_hotkey()),
            flow_hotkeys: Mutex::new(Vec::new()),
            images_dir,
            approved: Mutex::new(approvals::load(&approved_path)),
            approved_path,
            intervals: Mutex::new(Intervals::load(intervals_path)),
            halt_item: Mutex::new(None),
            failure_notices: Mutex::new(HashMap::new()),
            window_prefs: Mutex::new(window_prefs::load(&window_prefs_path)),
            window_prefs_path,
            show_item: Mutex::new(None),
            pin_item: Mutex::new(None),
            quit_item: Mutex::new(None),
            suspend_item: Mutex::new(None),
            run_menu: Mutex::new(None),
        }
    }
}

impl AppState {
    /// What decides about the keys of running flows.
    pub fn for_run_keys(&self) -> crate::run_keys::Shared<'_> {
        crate::run_keys::Shared { runs: &self.runs, triggers: &self.triggers, run_keys: &self.run_keys }
    }
}

/// Sends a bridge event to the web app (best effort).
pub fn emit(app: &AppHandle, event: &BridgeEvent) {
    let _ignored = app.emit(BRIDGE_EVENT, event);
}

/// Shows a desktop notification, with the usual sound of Windows: without a name for one it comes up silently.
pub fn notify(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    let n = app.notification().builder().title(title).body(body).sound("Default");
    n.show().map_err(|e| format!("cannot show the notification: {e}"))
}

/// The same without a sound, for what the user is just doing.
pub fn notify_quietly(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        note(&format!("cannot show a notification: {e}"));
    }
}

/// Texts of dialogs and notices in the app's language.
pub fn labels(app: &AppHandle) -> TrayLabels {
    lock(&app.state::<AppState>().window_prefs).labels.clone()
}

/// Tells the user about a problem nobody is looking at the app for (a trigger-started run that
/// failed or could not start). Best effort: with notifications off it is only logged.
pub fn notify_problem(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = notify(app, title, body) {
        note(&format!("{title}: {body} ({e})"));
    }
}

/// How long an identical failure notice for the same flow stays quiet.
const FAILURE_NOTICE_QUIET: std::time::Duration = std::time::Duration::from_secs(600);

/// [`notify_problem`] for one flow, at most once per [`FAILURE_NOTICE_QUIET`] for the same message:
/// a flow that fails the same way on every firing (not approved yet, screen changed) tells the
/// user once, not once per tick. A different message, or the same one later, is shown again.
pub fn notify_flow_problem(app: &AppHandle, flow_id: &str, title: &str, body: &str) {
    {
        let state = app.state::<AppState>();
        let mut notices = lock(&state.failure_notices);
        if notices.get(flow_id).is_some_and(|(last, at)| last == body && at.elapsed() < FAILURE_NOTICE_QUIET) {
            return;
        }
        notices.insert(flow_id.to_owned(), (body.to_owned(), Instant::now()));
    }
    notify_problem(app, title, body);
}

/// [`AppHooks`] backed by the Tauri app.
pub struct Hooks {
    /// App handle.
    pub app: AppHandle,
}

impl AppHooks for Hooks {
    fn notify(&self, title: &str, body: &str) -> Result<(), String> {
        notify(&self.app, title, body)
    }

    fn switch_profile(&self, profile_id: &str) -> Result<(), String> {
        let state = self.app.state::<AppState>();
        let kf = lock(&state.keyforge);
        match kf.as_ref() {
            // "Automatic" in the editor: the rules of the profiles decide again.
            Some(k) if profile_id == "default" => k.force(Some(profile_id.to_owned())).or_else(|_| k.force(None)),
            Some(k) => k.force(Some(profile_id.to_owned())),
            None => Err("Keyforge is not running".into()),
        }
    }

    fn images_dir(&self) -> PathBuf {
        self.app.state::<AppState>().images_dir.clone()
    }

    fn profile_activated(&self, profile_id: Option<&str>) {
        emit(&self.app, &BridgeEvent::ProfileActivated { profile_id: profile_id.map(str::to_owned) });
    }

    fn start_flow(&self, flow_id: &str) {
        crate::runs::start_triggered(&self.app, flow_id, crate::runs::Origin::Attended, TriggerSource::Keyforge);
    }

    fn gesture_fired(&self, flow_id: &str) {
        // Drawing a gesture is a person acting, like pressing a hotkey: risky flows ask first. The
        // approval dialog may wait for the user, so the gesture thread never blocks on it.
        let (app, flow) = (self.app.clone(), flow_id.to_owned());
        let spawned = std::thread::Builder::new().name("autoflow-gesture-start".into()).spawn(move || {
            crate::runs::start_triggered(&app, &flow, crate::runs::Origin::Attended, TriggerSource::Gesture);
        });
        if let Err(e) = spawned {
            note(&format!("cannot start a gesture's flow: {e}"));
        }
    }

    fn gesture_report(&self, report: &autoflow_engine::gesture::Report) {
        emit(&self.app, &BridgeEvent::Gesture { report: report.clone() });
    }
}
