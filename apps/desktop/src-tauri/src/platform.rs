//! Platform glue. On Windows everything maps to `autoflow_engine::windows`; other targets get
//! inert fallbacks so the crate still builds (CI type-checks it on Linux) while real input stays
//! Windows-only.

use autoflow_engine::display::{place_rect, DisplayInfo};
use autoflow_engine::schema::Rect;
use std::path::PathBuf;

/// Callbacks the platform layer needs from the app.
pub trait AppHooks: Send + Sync {
    /// Shows a desktop notification.
    fn notify(&self, title: &str, body: &str) -> Result<(), String>;
    /// Activates (forces) a Keyforge profile.
    fn switch_profile(&self, profile_id: &str) -> Result<(), String>;
    /// Folder holding template images (`<ref>.png`).
    fn images_dir(&self) -> PathBuf;
    /// Keyforge activated a profile.
    fn profile_activated(&self, profile_id: Option<&str>);
    /// A Keyforge mapping asked to start a flow.
    fn start_flow(&self, flow_id: &str);
    /// A mouse gesture matched a flow.
    fn gesture_fired(&self, flow_id: &str);
    /// Mouse gesture diagnostics.
    fn gesture_report(&self, report: &autoflow_engine::gesture::Report);
}

/// `CON`, `NUL`, `COM1`, `LPT9`, … (with or without an extension) name devices on Windows, not files.
pub(crate) fn is_windows_device_name(reference: &str) -> bool {
    let stem = reference.split('.').next().unwrap_or(reference).to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()))
}

/// Allowed characters of a template image reference (no paths, no Windows device names).
pub fn safe_ref(reference: &str) -> Option<&str> {
    let ok = !reference.is_empty()
        && reference.len() <= 200
        && reference.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        && !reference.starts_with('.')
        && !is_windows_device_name(reference);
    ok.then_some(reference)
}

/// Resolves a normalized region of a display to virtual-desktop px with the engine's rounding
/// (`placeRect`, clamped to the display) — the area `scene_capture` remembers.
pub fn scene_rect(displays: &[DisplayInfo], display_id: &str, region: &Rect) -> Result<Rect, String> {
    let d = displays.iter().find(|d| d.id == display_id).ok_or_else(|| format!("display \"{display_id}\" is not connected"))?;
    let b = d.bounds;
    let mut r = place_rect(&b, region, "normalized");
    r.w = r.w.min(b.x + b.w - r.x).max(1.0);
    r.h = r.h.min(b.y + b.h - r.y).max(1.0);
    Ok(r)
}

/// Smallest picture `image_capture` takes, in px: less is a slip of the hand and is found everywhere.
const MIN_IMAGE_SIDE: i32 = 4;

/// The virtual-desktop rectangle `(x, y, w, h)` of `region`, which is in px of a monitor (`None`: the primary one). What
/// lies over its edge is cut off; without a size it is the whole monitor.
pub fn image_rect(displays: &[DisplayInfo], display_id: Option<&str>, region: &Rect) -> Result<(i32, i32, i32, i32), String> {
    let d = match display_id {
        Some(id) => displays.iter().find(|d| d.id == id).ok_or_else(|| format!("display \"{id}\" is not connected"))?,
        None => displays.iter().find(|d| d.primary).or(displays.first()).ok_or("no display is connected")?,
    };
    if ![region.x, region.y, region.w, region.h].into_iter().all(f64::is_finite) {
        return Err("the area is not valid".into());
    }
    #[allow(clippy::cast_possible_truncation)]
    let px = |v: f64| v.round() as i32;
    let b = d.bounds;
    if region.w == 0.0 && region.h == 0.0 {
        return Ok((px(b.x), px(b.y), px(b.w), px(b.h)));
    }
    let side = |from: f64, len: f64, max: f64| (px(from.clamp(0.0, max)), px((from + len).clamp(0.0, max)));
    let ((x0, x1), (y0, y1)) = (side(region.x, region.w, b.w), side(region.y, region.h, b.h));
    if x1 - x0 < MIN_IMAGE_SIDE || y1 - y0 < MIN_IMAGE_SIDE {
        return Err(format!("the area is too small: at least {MIN_IMAGE_SIDE}×{MIN_IMAGE_SIDE} px are needed"));
    }
    Ok((px(b.x) + x0, px(b.y) + y0, x1 - x0, y1 - y0))
}

#[cfg(windows)]
mod imp {
    use super::{safe_ref, AppHooks};
    use autoflow_engine::bridge::{DeviceInfo, SceneCaptured, WindowEntry};
    use autoflow_engine::display::DisplayInfo;
    use autoflow_engine::engine::{BackendError, ErrorCategory};
    use autoflow_engine::gesture::{Binding as GestureBinding, GestureSettings, Report};
    use autoflow_engine::input_profile::InputProfile;
    use autoflow_engine::record::RecordedEvent;
    use autoflow_engine::schema::Rect;
    use autoflow_engine::schema::{Hotkey, Modifier, Platform};
    use autoflow_engine::windows::{self as win, gestures, keyforge, recorder};
    use autoflow_engine::{InputBackend, RunControl, ScreenInfo};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;

    struct EngineHost(Arc<dyn AppHooks>);

    impl win::Host for EngineHost {
        fn notify(&self, title: &str, body: &str) -> Result<(), BackendError> {
            self.0.notify(title, body).map_err(|e| BackendError::new(ErrorCategory::Environment, e))
        }
        fn switch_profile(&self, profile_id: &str) -> Result<(), BackendError> {
            self.0.switch_profile(profile_id).map_err(|e| BackendError::new(ErrorCategory::Target, e))
        }
        fn image_path(&self, reference: &str) -> Option<PathBuf> {
            safe_ref(reference).map(|r| self.0.images_dir().join(format!("{r}.png")))
        }
        fn note(&self, text: &str) {
            crate::crash::note(text);
        }
    }

    struct KfHost(Arc<dyn AppHooks>);

    impl keyforge::KeyforgeHost for KfHost {
        fn profile_activated(&self, profile_id: Option<&str>) {
            self.0.profile_activated(profile_id);
        }
        fn start_flow(&self, flow_id: &str) {
            self.0.start_flow(flow_id);
        }
    }

    struct GestureHost(Arc<dyn AppHooks>);

    impl gestures::GestureHost for GestureHost {
        fn fire(&self, flow_id: &str) {
            self.0.gesture_fired(flow_id);
        }
        fn report(&self, report: &Report) {
            self.0.gesture_report(report);
        }
    }

    /// Process-wide initialisation (DPI awareness).
    pub fn init() {
        win::init_process();
    }

    /// Real-input backend. `keep_clipboard`: what the user had copied is put back at the end.
    pub fn real_backend(
        hooks: Arc<dyn AppHooks>,
        start_keys: Vec<Modifier>,
        keep_clipboard: bool,
    ) -> Result<Box<dyn InputBackend>, String> {
        let backend = win::WindowsBackend::new(Arc::new(EngineHost(hooks))).started_with(start_keys);
        Ok(Box::new(if keep_clipboard { backend.keeping_clipboard() } else { backend }))
    }

    /// Primary screen.
    pub fn screen_info() -> ScreenInfo {
        win::screen::primary_screen_info()
    }

    /// `device_info` payload.
    pub fn device_info(app_version: &str) -> DeviceInfo {
        let (os, version, build) = win::device::os_version();
        DeviceInfo {
            platform: Platform::Windows,
            os,
            os_version: version,
            app_version: app_version.to_owned(),
            engine_version: autoflow_engine::ENGINE_VERSION.to_owned(),
            screens: win::screen::device_screens(),
            api_level: Some(build),
            manufacturer: None,
            input_devices: win::device::input_devices(),
        }
    }

    /// Keeps the computer from falling asleep under a run, and its screen on (`screen`).
    pub fn keep_awake(screen: bool) -> Option<win::power::KeepAwake> {
        win::power::KeepAwake::new(screen)
    }
    /// Secret lookup for `{{secret:name}}`.
    pub fn secret_get(name: &str) -> Option<String> {
        win::credentials::get(name)
    }
    /// Stores a secret.
    pub fn secret_set(name: &str, value: &str) -> Result<(), String> {
        win::credentials::set(name, value).map_err(|e| e.message)
    }
    /// Deletes a secret.
    pub fn secret_delete(name: &str) -> Result<(), String> {
        win::credentials::delete(name).map_err(|e| e.message)
    }
    /// Secret names.
    pub fn secret_list() -> Vec<String> {
        win::credentials::list()
    }

    /// Opens a Settings page.
    pub fn open_settings(page: &str) -> Result<(), String> {
        win::shell::open_settings(page).map_err(|e| e.message)
    }

    /// Default browser.
    pub fn open_external(url: &str) -> Result<(), String> {
        win::shell::open_url(url).map_err(|e| e.message)
    }

    /// Crosshair overlay.
    pub fn pick_point() -> Result<(i32, i32), String> {
        win::picker::pick_point(Duration::from_secs(60)).map_err(|e| e.message)
    }

    /// Connected monitors (same ids and order the engine uses).
    pub fn displays() -> Vec<DisplayInfo> {
        win::screen::displays()
    }

    /// Captures a normalized region of a display: dHash + PNG thumbnail.
    pub fn scene_capture(display_id: &str, region: &Rect) -> Result<SceneCaptured, String> {
        let r = super::scene_rect(&displays(), display_id, region)?;
        #[allow(clippy::cast_possible_truncation)]
        let i = |v: f64| v.round() as i32;
        let (hash, thumb, width, height) = win::capture::scene_capture(i(r.x), i(r.y), i(r.w), i(r.h)).map_err(|e| e.message)?;
        Ok(SceneCaptured { hash, thumb, width, height })
    }

    /// A region of a monitor (see [`super::image_rect`]) as PNG, with its size.
    pub fn image_capture(display_id: Option<&str>, region: &Rect) -> Result<(Vec<u8>, u32, u32), String> {
        let (x, y, w, h) = super::image_rect(&displays(), display_id, region)?;
        let png = win::capture::png(x, y, w, h).map_err(|e| e.message)?;
        Ok((png, w.unsigned_abs(), h.unsigned_abs()))
    }

    /// The window is the one in front.
    pub fn in_front(window: &tauri::WebviewWindow) -> bool {
        window.hwnd().is_ok_and(|h| win::window::is_foreground(h.0 as isize))
    }

    /// Reads a shortcut (inside [`flow_shortcut`]'s thread).
    pub fn read_shortcut(path: &std::path::Path) -> Option<crate::shortcuts::Starts> {
        win::shortcut::read(path).map(|s| (s.target, s.args))
    }
    /// Writes one.
    pub fn write_shortcut(path: &std::path::Path, starts: &crate::shortcuts::Starts, text: &str) -> Result<(), String> {
        win::shortcut::write(path, &win::shortcut::Shortcut { target: starts.0.clone(), args: starts.1.clone() }, text)
    }
    /// Puts a shortcut that runs a flow on the desktop.
    pub fn flow_shortcut(flow_id: &str, name: &str) -> Result<(), String> {
        let exe = crate::autostart::current_exe().ok_or("AutoFlow does not know where it is installed")?;
        win::shell::on_sta(|| {
            let dir = win::shortcut::desktop()?;
            crate::shortcuts::create(&dir, &exe, flow_id, name, &read_shortcut, &write_shortcut).map(|_| ())
        })
        .map_err(|e| e.message)?
    }

    /// Native yes/no dialog (used to approve risky hotkey-started runs).
    pub fn ask(message: &str, control: &RunControl) -> bool {
        win::backend::message_box_confirm(message, control).unwrap_or(false)
    }

    /// Visible titled windows, topmost first, de-duplicated (at most `max`).
    pub fn windows_list(max: usize) -> Vec<WindowEntry> {
        win::window::titles(max).into_iter().map(|(title, app)| WindowEntry { title, app }).collect()
    }

    /// Foreground `(app, title)`.
    pub fn foreground() -> Option<(String, String)> {
        win::process::foreground()
    }
    /// Lower-cased running process names.
    pub fn running_processes() -> std::collections::HashSet<String> {
        win::process::running_processes()
    }
    /// `(on AC, battery %)`.
    pub fn power_status() -> Option<(bool, Option<u8>)> {
        win::process::power_status()
    }
    /// Case-insensitive executable comparison.
    pub fn same_app(a: &str, b: &str) -> bool {
        win::process::same_app(a, b)
    }

    /// Global hotkeys.
    pub struct Hotkeys(win::hotkeys::HotkeyService);

    impl Hotkeys {
        /// Starts the hotkey thread.
        pub fn start(cb: Arc<dyn Fn(i32) + Send + Sync>) -> Result<Self, String> {
            win::hotkeys::HotkeyService::start(cb).map(Hotkeys)
        }
        /// Replaces all bindings.
        pub fn set(&self, bindings: Vec<(i32, Hotkey)>) -> Vec<(i32, Result<(), String>)> {
            self.0.set(bindings)
        }
        /// Registers some bindings and unregisters others; the rest stay registered.
        pub fn update(&self, register: Vec<(i32, Hotkey)>, unregister: Vec<i32>) -> Vec<(i32, Result<(), String>)> {
            self.0.update(register, unregister)
        }
    }

    /// Recording session.
    pub struct Recorder(recorder::Recorder);

    impl Recorder {
        /// Starts recording.
        pub fn start(
            mask: bool,
            looks: bool,
            cb: Arc<dyn Fn(&RecordedEvent) + Send + Sync>,
            on_full: Arc<dyn Fn() + Send + Sync>,
        ) -> Result<Self, String> {
            recorder::Recorder::start(mask, true, looks, cb, on_full).map(Recorder)
        }
        /// Stops and returns the events.
        pub fn stop(self) -> (Vec<RecordedEvent>, ScreenInfo) {
            self.0.stop()
        }
    }

    /// Keyforge service.
    pub struct Keyforge(keyforge::Keyforge);

    impl Keyforge {
        /// Starts Keyforge.
        pub fn start(hooks: Arc<dyn AppHooks>) -> Result<Self, String> {
            keyforge::Keyforge::start(Arc::new(KfHost(hooks))).map(Keyforge)
        }
        /// Applies profiles.
        pub fn apply(
            &self,
            profiles: Vec<InputProfile>,
            enabled: bool,
            flow_hotkeys: &[(String, Hotkey)],
            emergency: Hotkey,
        ) -> (Option<String>, Vec<String>) {
            self.0.apply(profiles, enabled, flow_hotkeys, emergency)
        }
        /// Forces a profile.
        pub fn force(&self, id: Option<String>) -> Result<(), String> {
            self.0.force(id)
        }
        /// Suspends or resumes every mapping.
        pub fn suspend(&self, on: bool) {
            self.0.suspend(on);
        }
        /// The emergency stop changed: remaps must never capture the new one.
        pub fn set_emergency(&self, emergency: Hotkey) {
            self.0.set_emergency(emergency);
        }
        /// Stops every Keyforge auto-repeat (Halt).
        pub fn stop_repeats(&self) {
            self.0.stop_repeats();
        }
    }

    /// Mouse gesture service.
    pub struct Gestures(gestures::GestureService);

    impl Gestures {
        /// Starts the service (no hook until a flow uses a gesture).
        pub fn start(hooks: Arc<dyn AppHooks>) -> Result<Self, String> {
            gestures::GestureService::start(Arc::new(GestureHost(hooks))).map(Gestures)
        }
        /// Applies bindings and settings.
        pub fn configure(&self, bindings: Vec<GestureBinding>, settings: GestureSettings) -> Result<(), String> {
            self.0.configure(bindings, settings)
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::AppHooks;
    use autoflow_engine::bridge::{DeviceInfo, SceneCaptured, WindowEntry};
    use autoflow_engine::display::DisplayInfo;
    use autoflow_engine::input_profile::InputProfile;
    use autoflow_engine::record::RecordedEvent;
    use autoflow_engine::schema::Rect;
    use autoflow_engine::schema::{Hotkey, Modifier, Platform};
    use autoflow_engine::{InputBackend, RunControl, ScreenInfo};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    const ONLY_WINDOWS: &str = "this feature is only available in the Windows build";

    static SECRETS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    /// Process-wide initialisation (nothing to do).
    pub fn init() {}

    /// Real input is Windows-only.
    pub fn real_backend(
        _hooks: Arc<dyn AppHooks>,
        _start_keys: Vec<Modifier>,
        _keep_clipboard: bool,
    ) -> Result<Box<dyn InputBackend>, String> {
        Err(ONLY_WINDOWS.into())
    }

    /// A nominal Full-HD screen.
    pub fn screen_info() -> ScreenInfo {
        ScreenInfo { width: 1920, height: 1080, scale: 1.0 }
    }

    /// Minimal device info.
    pub fn device_info(app_version: &str) -> DeviceInfo {
        DeviceInfo {
            platform: Platform::Windows,
            os: std::env::consts::OS.into(),
            os_version: "unknown".into(),
            app_version: app_version.to_owned(),
            engine_version: autoflow_engine::ENGINE_VERSION.to_owned(),
            screens: Vec::new(),
            api_level: None,
            manufacturer: None,
            input_devices: Vec::new(),
        }
    }

    fn with_secrets<T>(f: impl FnOnce(&mut HashMap<String, String>) -> T) -> T {
        let mut g = SECRETS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        f(g.get_or_insert_with(HashMap::new))
    }
    /// Nothing to keep awake here.
    pub struct KeepAwake;
    impl KeepAwake {
        /// Does nothing.
        pub fn set(&self, _awake: bool) {}
    }
    /// Never holds anything.
    pub fn keep_awake(_screen: bool) -> Option<KeepAwake> {
        None
    }
    /// In-memory secret (development builds only).
    pub fn secret_get(name: &str) -> Option<String> {
        with_secrets(|s| s.get(name).cloned())
    }
    /// In-memory secret (development builds only).
    pub fn secret_set(name: &str, value: &str) -> Result<(), String> {
        with_secrets(|s| s.insert(name.to_owned(), value.to_owned()));
        Ok(())
    }
    /// In-memory secret (development builds only).
    pub fn secret_delete(name: &str) -> Result<(), String> {
        with_secrets(|s| s.remove(name));
        Ok(())
    }
    /// In-memory secret names.
    pub fn secret_list() -> Vec<String> {
        let mut v = with_secrets(|s| s.keys().cloned().collect::<Vec<_>>());
        v.sort();
        v
    }
    /// Unsupported.
    pub fn open_settings(_page: &str) -> Result<(), String> {
        Err(ONLY_WINDOWS.into())
    }
    /// Unsupported.
    pub fn open_external(_url: &str) -> Result<(), String> {
        Err(ONLY_WINDOWS.into())
    }
    /// Unsupported.
    pub fn pick_point() -> Result<(i32, i32), String> {
        Err(ONLY_WINDOWS.into())
    }
    /// No monitors outside the Windows build.
    pub fn displays() -> Vec<DisplayInfo> {
        Vec::new()
    }
    /// Unsupported.
    pub fn scene_capture(_display_id: &str, _region: &Rect) -> Result<SceneCaptured, String> {
        Err(ONLY_WINDOWS.into())
    }
    /// Unsupported.
    pub fn image_capture(_display_id: Option<&str>, _region: &Rect) -> Result<(Vec<u8>, u32, u32), String> {
        Err(ONLY_WINDOWS.into())
    }
    /// Unknown.
    pub fn in_front(_window: &tauri::WebviewWindow) -> bool {
        true
    }
    /// Unsupported.
    pub fn flow_shortcut(_flow_id: &str, _name: &str) -> Result<(), String> {
        Err(ONLY_WINDOWS.into())
    }
    /// No native dialog: never approves.
    pub fn ask(_message: &str, _control: &RunControl) -> bool {
        false
    }
    /// No windows outside the Windows build.
    pub fn windows_list(_max: usize) -> Vec<WindowEntry> {
        Vec::new()
    }
    /// Unknown.
    pub fn foreground() -> Option<(String, String)> {
        None
    }
    /// Unknown.
    pub fn running_processes() -> std::collections::HashSet<String> {
        std::collections::HashSet::new()
    }
    /// Unknown.
    pub fn power_status() -> Option<(bool, Option<u8>)> {
        None
    }
    /// Case-insensitive comparison.
    pub fn same_app(a: &str, b: &str) -> bool {
        a.eq_ignore_ascii_case(b)
    }

    /// Hotkeys are unavailable.
    pub struct Hotkeys;
    impl Hotkeys {
        /// Unsupported.
        pub fn start(_cb: Arc<dyn Fn(i32) + Send + Sync>) -> Result<Self, String> {
            Err(ONLY_WINDOWS.into())
        }
        /// Unsupported.
        pub fn set(&self, bindings: Vec<(i32, Hotkey)>) -> Vec<(i32, Result<(), String>)> {
            bindings.into_iter().map(|(id, _)| (id, Err(ONLY_WINDOWS.to_owned()))).collect()
        }
        /// Unsupported.
        pub fn update(&self, register: Vec<(i32, Hotkey)>, _unregister: Vec<i32>) -> Vec<(i32, Result<(), String>)> {
            self.set(register)
        }
    }

    /// Recording is unavailable.
    pub struct Recorder;
    impl Recorder {
        /// Unsupported.
        pub fn start(
            _mask: bool,
            _looks: bool,
            _cb: Arc<dyn Fn(&RecordedEvent) + Send + Sync>,
            _on_full: Arc<dyn Fn() + Send + Sync>,
        ) -> Result<Self, String> {
            Err(ONLY_WINDOWS.into())
        }
        /// Nothing recorded.
        pub fn stop(self) -> (Vec<RecordedEvent>, ScreenInfo) {
            (Vec::new(), screen_info())
        }
    }

    /// Mouse gestures are unavailable.
    pub struct Gestures;
    impl Gestures {
        /// Unsupported.
        pub fn start(_hooks: Arc<dyn AppHooks>) -> Result<Self, String> {
            Err(ONLY_WINDOWS.into())
        }
        /// Unsupported.
        pub fn configure(
            &self,
            _b: Vec<autoflow_engine::gesture::Binding>,
            _s: autoflow_engine::gesture::GestureSettings,
        ) -> Result<(), String> {
            Err(ONLY_WINDOWS.into())
        }
    }

    /// Keyforge is unavailable.
    pub struct Keyforge;
    impl Keyforge {
        /// Unsupported.
        pub fn start(_hooks: Arc<dyn AppHooks>) -> Result<Self, String> {
            Err(ONLY_WINDOWS.into())
        }
        /// No-op.
        pub fn apply(&self, _p: Vec<InputProfile>, _e: bool, _f: &[(String, Hotkey)], _h: Hotkey) -> (Option<String>, Vec<String>) {
            (None, vec![ONLY_WINDOWS.to_owned()])
        }
        /// Unsupported.
        pub fn force(&self, _id: Option<String>) -> Result<(), String> {
            Err(ONLY_WINDOWS.into())
        }
        /// No-op.
        pub fn set_emergency(&self, _emergency: Hotkey) {}
        /// No-op.
        pub fn stop_repeats(&self) {}
        /// No-op.
        pub fn suspend(&self, _on: bool) {}
    }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    #[ignore = "reads the screen; run explicitly with --ignored"]
    fn a_part_of_the_screen_becomes_a_picture_of_its_size() {
        let screen = screen_info();
        let edge = Rect { x: f64::from(screen.width) - 50.0, y: 0.0, w: 80.0, h: 20.0 };
        let (png, w, h) = image_capture(None, &edge).expect("captured");
        assert_eq!((w, h), (50, 20));
        assert_eq!(autoflow_engine::imagematch::check_png(&png, 4096).expect("png"), (50, 20));
        let all = Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };
        assert_eq!(image_capture(None, &all).map(|(_, w, h)| (w, h)), Ok((screen.width, screen.height)));
    }

    #[test]
    fn an_area_is_counted_from_the_corner_of_its_monitor_and_cut_at_its_edge() {
        let r = |x, y, w, h| Rect { x, y, w, h };
        let all = [
            DisplayInfo::new("main", true, r(0.0, 0.0, 2560.0, 1440.0), 1.5),
            DisplayInfo::new("left", false, r(-1920.0, -200.0, 1920.0, 1080.0), 1.0),
        ];
        let of = |id, region| image_rect(&all, id, &region);
        assert_eq!(of(None, r(10.0, 20.0, 30.0, 40.0)), Ok((10, 20, 30, 40)));
        assert_eq!(of(Some("left"), r(10.4, 20.0, 30.0, 40.0)), Ok((-1910, -180, 30, 40)));
        assert_eq!(of(Some("left"), r(1900.0, -10.0, 500.0, 50.0)), Ok((-20, -200, 20, 40)));
        assert_eq!(of(Some("left"), r(0.0, 0.0, 0.0, 0.0)), Ok((-1920, -200, 1920, 1080)));
        for small in [
            r(5.0, 5.0, 3.0, 50.0),
            r(5.0, 5.0, 50.0, 0.0),
            r(1918.0, 5.0, 50.0, 50.0),
            r(5000.0, 5.0, 50.0, 50.0),
            r(9.0, 9.0, -50.0, 50.0),
        ] {
            assert!(of(Some("left"), small).is_err(), "{small:?}");
        }
        assert!(of(None, r(f64::NAN, 0.0, 9.0, 9.0)).is_err());
        assert!(of(Some("gone"), r(0.0, 0.0, 9.0, 9.0)).is_err());
        assert!(image_rect(&[], None, &r(0.0, 0.0, 9.0, 9.0)).is_err());
    }
}
