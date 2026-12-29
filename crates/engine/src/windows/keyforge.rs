//! Keyforge on Windows: applies [`InputProfile`]s through the low-level hooks.
//!
//! - A watcher thread follows the foreground app every 500 ms and activates the matching
//!   profile ([`resolve_active_profile`]); a `switchProfile` step can force one.
//! - The hook sink feeds physical events to the [`Remapper`] and swallows what it maps.
//!   AutoFlow's own output (marked with `INJECTED_MARKER`) is always ignored, so remaps can never
//!   loop; input injected by other software (on-screen keyboards, other remappers) is ignored too
//!   unless [`Keyforge::set_remap_foreign_injected`] opts in. The emergency stop combination
//!   always passes through.
//! - An executor thread injects outputs, runs repeats and expands text.
//! - Pointer settings of the active profile are applied for the session only (not persisted)
//!   and restored when the profile deactivates.

use super::hooks::{self, HookSink, RawEvent};
use super::keymap::{key_spec, KeySpec};
use super::{clipboard, input, process, shell};
use crate::engine::RunControl;
use crate::expr::{interpolate, system_now, ExprEnv, Vars};
use crate::input_profile::{
    find_conflicts, resolve_active_profile, InputProfile, MediaAction, MouseSettings, ProfileContext, WheelDirection,
};
use crate::remap::{ButtonAction, RemapAction, RemapInput, Remapper};
use crate::schema::{Hotkey, KeyAction, Modifier};
use crate::value::Value;
use ::windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetDoubleClickTime, SetDoubleClickTime, SwapMouseButton};
use ::windows::Win32::UI::WindowsAndMessaging::{
    SystemParametersInfoW, SPI_GETMOUSE, SPI_GETMOUSESPEED, SPI_GETWHEELSCROLLLINES, SPI_SETMOUSE, SPI_SETMOUSESPEED,
    SPI_SETWHEELSCROLLLINES, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SINK: &str = "keyforge";

/// Host callbacks used by Keyforge.
pub trait KeyforgeHost: Send + Sync {
    /// The active profile changed (`None` = no profile).
    fn profile_activated(&self, profile_id: Option<&str>);
    /// A mapping asked to start a flow.
    fn start_flow(&self, flow_id: &str);
}

#[derive(Default)]
struct State {
    profiles: Vec<InputProfile>,
    enabled: bool,
    /// Everything rests until it is resumed, whatever is applied meanwhile.
    suspended: bool,
    forced: Option<String>,
    active: Option<String>,
    remapper: Remapper,
    invert_wheel: bool,
    emergency: Option<Hotkey>,
    remap_foreign_injected: bool,
    /// `apply` cleared a profile that was active: the next evaluation must deactivate it (restore
    /// the pointer settings, tell the host) even when it finds no profile again.
    refresh: bool,
}

struct Shared {
    state: Mutex<State>,
    exec: Mutex<Option<mpsc::Sender<Exec>>>,
    started: Instant,
    host: Arc<dyn KeyforgeHost>,
    saved_mouse: Mutex<Option<SavedMouse>>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn send(&self, msg: Exec) {
        if let Some(tx) = self.exec.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref() {
            let _sent = tx.send(msg);
        }
    }
}

enum Exec {
    Actions(Vec<RemapAction>),
    Wheel(i32, bool),
    StopRepeats,
    Quit,
}

struct Sink(Arc<Shared>);

fn wheel_direction(horizontal: bool, delta: i32) -> WheelDirection {
    match (horizontal, delta > 0) {
        (false, true) => WheelDirection::Up,
        (false, false) => WheelDirection::Down,
        (true, true) => WheelDirection::Right,
        (true, false) => WheelDirection::Left,
    }
}

impl HookSink for Sink {
    fn on_event(&self, e: &RawEvent) -> bool {
        let (injected, ours) = match e {
            RawEvent::Key { injected, ours, .. } | RawEvent::Button { injected, ours, .. } | RawEvent::Wheel { injected, ours, .. } => {
                (*injected, *ours)
            }
            RawEvent::Move { .. } => return false,
        };
        if ours {
            return false;
        }
        let now = super::hooks::ms_since(self.0.started);
        let mut st = self.0.lock();
        if !st.enabled || st.active.is_none() || (injected && !st.remap_foreign_injected) {
            return false;
        }
        let input = match e {
            RawEvent::Key { vk, base: key, symbol, text, down, modifiers, .. } => {
                let numpad = super::keymap::numpad_name(*vk).map(str::to_owned);
                // Never let a remap capture the emergency stop, even with extra modifiers held
                // (e.g. a Shift a flow left down).
                if let Some(h) = &st.emergency {
                    let k = crate::keys::canonical_key(key);
                    let wanted = crate::keys::canonical_key(&h.key);
                    if *down && (k == wanted || (numpad.is_some() && numpad == wanted)) && includes_all(modifiers, &h.modifiers) {
                        return false;
                    }
                }
                if *down {
                    RemapInput::KeyDown {
                        key: key.clone(),
                        symbol: symbol.clone(),
                        numpad,
                        text: text.clone(),
                        modifiers: modifiers.clone(),
                    }
                } else {
                    RemapInput::KeyUp { key: key.clone() }
                }
            }
            RawEvent::Button { button, down, .. } => {
                if *down {
                    RemapInput::MouseDown { button: *button }
                } else {
                    RemapInput::MouseUp { button: *button }
                }
            }
            RawEvent::Wheel { horizontal, delta, .. } => {
                let d = st.remapper.handle(&RemapInput::Wheel { direction: wheel_direction(*horizontal, *delta) }, now);
                if d.swallow {
                    drop(st);
                    self.0.send(Exec::Actions(d.actions));
                    return true;
                }
                if st.invert_wheel {
                    drop(st);
                    self.0.send(Exec::Wheel(-*delta, *horizontal));
                    return true;
                }
                return false;
            }
            RawEvent::Move { .. } => return false,
        };
        let d = st.remapper.handle(&input, now);
        drop(st);
        if !d.actions.is_empty() {
            self.0.send(Exec::Actions(d.actions));
        }
        d.swallow
    }
}

/// True when every modifier of `wanted` is in `held` (extra held modifiers are ignored).
fn includes_all(held: &[Modifier], wanted: &[Modifier]) -> bool {
    wanted.iter().all(|m| held.contains(m))
}

/* --------------------------------------------------------------- executor */

fn media_key(a: MediaAction) -> KeySpec {
    let vk = match a {
        MediaAction::PlayPause => 0xB3,
        MediaAction::Next => 0xB0,
        MediaAction::Previous => 0xB1,
        MediaAction::VolumeUp => 0xAF,
        MediaAction::VolumeDown => 0xAE,
        MediaAction::Mute => 0xAD,
    };
    KeySpec { vk, extended: true, implied: [false; 3] }
}

/// Down as far as the apps can tell, whoever pressed it.
fn is_down(m: Modifier) -> bool {
    let vks: &[i32] = match m {
        Modifier::Ctrl => &[0x11],
        Modifier::Alt => &[0x12],
        Modifier::Shift => &[0x10],
        Modifier::Meta => &[0x5B, 0x5C],
    };
    // SAFETY: GetAsyncKeyState has no preconditions.
    vks.iter().any(|vk| {
        let state = unsafe { GetAsyncKeyState(*vk) };
        state < 0
    })
}

fn expand_template(template: &str) -> String {
    let mut vars = Vars::new();
    vars.insert("clipboard".into(), Value::Str(clipboard::get_text().unwrap_or_default()));
    let now = system_now;
    let random = crate::expr::default_random;
    interpolate(template, &ExprEnv { vars: &vars, now: &now, random: &random, window: None }, None).unwrap_or_else(|_| template.to_owned())
}

/// Lets go of (`up`) or presses again the modifiers a hand holds. Alt or Win pressed and let go of with nothing in between
/// opens a menu; a key without a meaning in between prevents it.
fn step_aside(modifiers: &[Modifier], up: bool) {
    if modifiers.is_empty() {
        return;
    }
    let menu = modifiers.iter().any(|m| matches!(m, Modifier::Alt | Modifier::Meta));
    let nothing = KeySpec { vk: 0xE8, extended: false, implied: [false; 3] };
    if menu && up {
        let _ignored = input::key_press(nothing, &[]);
    }
    let _ignored = input::modifiers_transition(modifiers, up);
    if menu && !up {
        let _ignored = input::key_press(nothing, &[]);
    }
}

/// Does `work` with the modifiers of `release` let go. `back`: they are pressed again, if a hand is still on them.
fn without<T>(release: &[Modifier], back: bool, work: impl FnOnce() -> T) -> T {
    step_aside(&release.iter().copied().filter(|m| is_down(*m)).collect::<Vec<_>>(), true);
    let r = work();
    if back {
        step_aside(&release.iter().copied().filter(|m| hooks::held_by_hand(*m)).collect::<Vec<_>>(), false);
    }
    r
}

fn run_action(a: &RemapAction, host: &Arc<dyn KeyforgeHost>, control: &RunControl) {
    let r = match a {
        // Pressed and let go of apart: the modifiers come back with the release.
        RemapAction::Key { key, modifiers, action, release } => without(release, *action != KeyAction::Down, || match key_spec(key) {
            Some(spec) => match action {
                KeyAction::Press => input::key_press(spec, modifiers),
                KeyAction::Down => input::key_transition(spec, modifiers, false),
                KeyAction::Up => input::key_transition(spec, modifiers, true),
            },
            None if *action != KeyAction::Up && key.chars().count() == 1 => input::type_text(key, 0, control),
            None => Ok(()),
        }),
        RemapAction::Mouse { button, action, release } => without(release, *action != ButtonAction::Down, || match action {
            ButtonAction::Down => input::button(*button, false),
            ButtonAction::Up => input::button(*button, true),
            ButtonAction::Click => input::button(*button, false).and_then(|()| input::button(*button, true)),
        }),
        RemapAction::Text { text, release } => without(release, true, || input::type_text(text, 0, control)),
        // The last character may need Shift ("!"), which would make a line break of the text Shift+Enter.
        RemapAction::Expand { backspaces, template } => without(&[Modifier::Shift], true, || {
            let bs = KeySpec { vk: 0x08, extended: false, implied: [false; 3] };
            let mut r = Ok(());
            for _ in 0..*backspaces {
                r = r.and_then(|()| input::key_press(bs, &[]));
            }
            r.and_then(|()| input::type_text(&expand_template(template), 0, control))
        }),
        RemapAction::Launch { app } => shell::launch_app(app, &[]),
        RemapAction::Flow { flow_id } => {
            host.start_flow(flow_id);
            Ok(())
        }
        RemapAction::Media { action } => input::key_press(media_key(*action), &[]),
        RemapAction::StartRepeat { .. } | RemapAction::StopRepeat { .. } | RemapAction::LayersChanged { .. } => Ok(()),
    };
    // Remap failures (e.g. blocked by UIPI) must never disturb typing; they are dropped.
    let _ignored = r;
}

/// The next message, or a time-out when `due` has come. Waiting for a message ends at a tick of the Windows clock
/// (15.6 ms); the last stretch is slept in short, exact pieces.
fn receive(rx: &mpsc::Receiver<Exec>, due: Option<Instant>) -> Result<Exec, mpsc::RecvTimeoutError> {
    const EXACT: Duration = Duration::from_millis(20);
    loop {
        let left = due.map_or(Duration::from_secs(3600), |d| d.saturating_duration_since(Instant::now()));
        if left > EXACT {
            return rx.recv_timeout(left - EXACT);
        }
        match rx.try_recv() {
            Ok(m) => return Ok(m),
            Err(mpsc::TryRecvError::Disconnected) => return Err(mpsc::RecvTimeoutError::Disconnected),
            Err(mpsc::TryRecvError::Empty) if left.is_zero() => return Err(mpsc::RecvTimeoutError::Timeout),
            Err(mpsc::TryRecvError::Empty) => std::thread::sleep(left.min(Duration::from_millis(4))),
        }
    }
}

fn executor(rx: mpsc::Receiver<Exec>, host: Arc<dyn KeyforgeHost>) {
    let control = RunControl::new();
    let mut repeats: HashMap<String, (Instant, Duration, RemapAction)> = HashMap::new();
    loop {
        match receive(&rx, repeats.values().map(|(due, _, _)| *due).min()) {
            Ok(Exec::Quit) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(Exec::StopRepeats) => repeats.clear(),
            Ok(Exec::Wheel(delta, horizontal)) => {
                let _ignored = if horizontal { input::wheel(i64::from(delta), 0) } else { input::wheel(0, -i64::from(delta)) };
            }
            Ok(Exec::Actions(actions)) => {
                for a in actions {
                    match a {
                        RemapAction::StartRepeat { id, every_ms, output } => {
                            run_action(&output, &host, &control);
                            let every = Duration::from_millis(every_ms.max(10));
                            repeats.insert(id, (Instant::now() + every, every, *output));
                        }
                        RemapAction::StopRepeat { id } => {
                            repeats.remove(&id);
                        }
                        other => run_action(&other, &host, &control),
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let now = Instant::now();
        for (due, every, action) in repeats.values_mut() {
            if *due <= now {
                run_action(action, &host, &control);
                // From when it was due, so that a little lateness does not add up.
                *due = (*due + *every).max(now);
            }
        }
    }
}

/* ------------------------------------------------------------ mouse settings */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SavedMouse {
    speed: u32,
    wheel_lines: u32,
    double_click: u32,
    accel: [i32; 3],
    swapped: bool,
}

const NO_PERSIST: SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS = SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0);

fn read_mouse() -> SavedMouse {
    let mut speed = 10u32;
    let mut lines = 3u32;
    let mut accel = [6i32, 10, 1];
    // SAFETY: out-params sized for each SPI_GET* action.
    unsafe {
        let _a = SystemParametersInfoW(SPI_GETMOUSESPEED, 0, Some(std::ptr::addr_of_mut!(speed).cast()), NO_PERSIST);
        let _b = SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, Some(std::ptr::addr_of_mut!(lines).cast()), NO_PERSIST);
        let _c = SystemParametersInfoW(SPI_GETMOUSE, 0, Some(accel.as_mut_ptr().cast()), NO_PERSIST);
        SavedMouse { speed, wheel_lines: lines, double_click: GetDoubleClickTime(), accel, swapped: input::buttons_swapped() }
    }
}

fn write_mouse(
    speed: Option<u32>,
    lines: Option<u32>,
    double_click: Option<u32>,
    precision: Option<bool>,
    swap: Option<bool>,
    base: &SavedMouse,
) {
    // SAFETY: SPI_SET* values are passed by value in pvParam/uiParam as documented.
    unsafe {
        if let Some(s) = speed {
            let _r = SystemParametersInfoW(SPI_SETMOUSESPEED, 0, Some(s.clamp(1, 20) as usize as *mut _), NO_PERSIST);
        }
        if let Some(l) = lines {
            let _r = SystemParametersInfoW(SPI_SETWHEELSCROLLLINES, l.clamp(1, 100), None, NO_PERSIST);
        }
        if let Some(d) = double_click {
            let _r = SetDoubleClickTime(d.clamp(100, 900));
        }
        if let Some(p) = precision {
            let mut a = base.accel;
            a[2] = i32::from(p);
            let _r = SystemParametersInfoW(SPI_SETMOUSE, 0, Some(a.as_mut_ptr().cast()), NO_PERSIST);
        }
        if let Some(sw) = swap {
            let _prev = SwapMouseButton(sw);
        }
    }
}

/// Puts the user's own settings back exactly as they were read. No clamping here: "one screen at a
/// time" scrolling is `WHEEL_PAGESCROLL` (`u32::MAX`), and other values outside a profile's range are
/// the user's choice too.
fn restore_mouse(orig: &SavedMouse) {
    let mut accel = orig.accel;
    // SAFETY: as in `write_mouse`.
    unsafe {
        let _r = SystemParametersInfoW(SPI_SETMOUSESPEED, 0, Some(orig.speed as usize as *mut _), NO_PERSIST);
        let _r = SystemParametersInfoW(SPI_SETWHEELSCROLLLINES, orig.wheel_lines, None, NO_PERSIST);
        let _r = SetDoubleClickTime(orig.double_click);
        let _r = SystemParametersInfoW(SPI_SETMOUSE, 0, Some(accel.as_mut_ptr().cast()), NO_PERSIST);
        let _prev = SwapMouseButton(orig.swapped);
    }
}

fn apply_mouse(shared: &Shared, settings: Option<&MouseSettings>) {
    let mut saved = shared.saved_mouse.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let wants = settings.is_some_and(|m| {
        m.pointer_speed.is_some()
            || m.wheel_lines.is_some()
            || m.double_click_ms.is_some()
            || m.enhance_precision.is_some()
            || m.swap_buttons.is_some()
    });
    if let Some(orig) = saved.take() {
        restore_mouse(&orig);
    }
    if let (true, Some(m)) = (wants, settings) {
        let orig = read_mouse();
        write_mouse(m.pointer_speed, m.wheel_lines, m.double_click_ms, m.enhance_precision, m.swap_buttons, &orig);
        *saved = Some(orig);
    }
}

/* ------------------------------------------------------------------ public */

/// Running Keyforge service.
pub struct Keyforge {
    shared: Arc<Shared>,
    stop: Arc<AtomicBool>,
    watcher: Option<JoinHandle<()>>,
    exec: Option<JoinHandle<()>>,
}

fn reevaluate(shared: &Shared) {
    let ctx = {
        let fg = process::foreground();
        ProfileContext { app: fg.as_ref().map(|f| f.0.clone()), window: fg.map(|f| f.1), device: None, date: None }
    };
    let mut st = shared.lock();
    let app = ctx.app.clone();
    st.remapper.set_app(app);
    let next = if !st.enabled || st.suspended {
        None
    } else if let Some(forced) = st.forced.clone().filter(|f| st.profiles.iter().any(|p| &p.id == f && p.enabled)) {
        st.profiles.iter().find(|p| p.id == forced).cloned()
    } else {
        resolve_active_profile(&st.profiles, &ctx).cloned()
    };
    let next_id = next.as_ref().map(|p| p.id.clone());
    let refresh = std::mem::take(&mut st.refresh);
    if next_id == st.active && !refresh {
        return;
    }
    let releases = st.remapper.set_profile(next.clone());
    st.invert_wheel = next.as_ref().is_some_and(|p| p.mouse.invert_wheel == Some(true));
    st.active.clone_from(&next_id);
    drop(st);
    if !releases.is_empty() {
        shared.send(Exec::Actions(releases));
    }
    apply_mouse(shared, next.as_ref().map(|p| &p.mouse));
    shared.host.profile_activated(next_id.as_deref());
}

impl Keyforge {
    /// Starts the watcher and executor threads (hooks are installed only while a profile is
    /// active).
    ///
    /// # Errors
    /// Fails when a thread cannot be created.
    pub fn start(host: Arc<dyn KeyforgeHost>) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
            exec: Mutex::new(Some(tx)),
            started: Instant::now(),
            host: Arc::clone(&host),
            saved_mouse: Mutex::new(None),
        });
        let exec =
            std::thread::Builder::new().name("autoflow-keyforge".into()).spawn(move || executor(rx, host)).map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        let (s2, stop2) = (Arc::clone(&shared), Arc::clone(&stop));
        let watcher = std::thread::Builder::new()
            .name("autoflow-keyforge-watch".into())
            .spawn(move || {
                let mut hooked = false;
                while !stop2.load(Ordering::SeqCst) {
                    reevaluate(&s2);
                    let want = s2.lock().active.is_some();
                    if want && !hooked {
                        hooked = hooks::add_sink(SINK, Arc::new(Sink(Arc::clone(&s2)))).is_ok();
                    } else if !want && hooked {
                        hooks::remove_sink(SINK);
                        hooked = false;
                    }
                    std::thread::sleep(Duration::from_millis(500));
                }
                if hooked {
                    hooks::remove_sink(SINK);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { shared, stop, watcher: Some(watcher), exec: Some(exec) })
    }

    /// Replaces the profiles. Returns the active profile and conflict warnings.
    pub fn apply(
        &self,
        profiles: Vec<InputProfile>,
        enabled: bool,
        flow_hotkeys: &[(String, Hotkey)],
        emergency: Hotkey,
    ) -> (Option<String>, Vec<String>) {
        let mut warnings = Vec::new();
        for p in &profiles {
            for c in find_conflicts(p, flow_hotkeys) {
                let layer = c.layer_id.as_deref().map(|l| format!(" in layer {l}")).unwrap_or_default();
                warnings.push(format!("{}: {:?} {}{layer} ({})", p.name, c.kind, c.detail, c.mapping_ids.join(", ")));
            }
            if p.mouse.dpi_stages.is_some() || p.mouse.polling_rate_hz.is_some() {
                warnings.push(format!("{}: DPI stages and polling rate need the mouse vendor's software", p.name));
            }
        }
        {
            let mut st = self.shared.lock();
            st.profiles = profiles;
            st.enabled = enabled;
            st.emergency = Some(emergency);
            // Re-apply below even when the same profile (or none) comes out again: the previous
            // profile's pointer settings must be restored and the host told when nothing is active.
            if st.active.take().is_some() {
                st.refresh = true;
            }
            let releases = st.remapper.set_profile(None);
            drop(st);
            if !releases.is_empty() {
                self.shared.send(Exec::Actions(releases));
            }
        }
        reevaluate(&self.shared);
        (self.shared.lock().active.clone(), warnings)
    }

    /// Forces a profile (`switchProfile` step); `None` returns to automatic selection.
    pub fn force(&self, profile_id: Option<String>) -> Result<(), String> {
        {
            let mut st = self.shared.lock();
            if let Some(id) = &profile_id {
                if !st.profiles.iter().any(|p| &p.id == id) {
                    return Err(format!("profile \"{id}\" is not installed on this PC"));
                }
            }
            st.forced = profile_id;
        }
        reevaluate(&self.shared);
        Ok(())
    }

    /// Stops every auto-repeat and releases whatever the active profile holds down (Halt). The
    /// profile stays active; its mappings start fresh.
    pub fn stop_repeats(&self) {
        let releases = {
            let mut st = self.shared.lock();
            let current = st.active.as_ref().and_then(|id| st.profiles.iter().find(|p| &p.id == id).cloned());
            st.remapper.set_profile(current)
        };
        self.shared.send(Exec::StopRepeats);
        if !releases.is_empty() {
            self.shared.send(Exec::Actions(releases));
        }
    }

    /// Suspends every mapping and pointer setting, or resumes them. Profiles applied or forced meanwhile count afterwards.
    pub fn suspend(&self, on: bool) {
        self.shared.lock().suspended = on;
        if on {
            self.shared.send(Exec::StopRepeats);
        }
        reevaluate(&self.shared);
    }

    /// Also remap input injected by other software (on-screen keyboards, other tools). Off by
    /// default to avoid ping-pong loops with other remappers; AutoFlow's own output is never
    /// remapped either way.
    pub fn set_remap_foreign_injected(&self, on: bool) {
        self.shared.lock().remap_foreign_injected = on;
    }

    /// Updates the emergency stop combination remaps must never capture (the emergency stop can
    /// change without the profiles being re-applied).
    pub fn set_emergency(&self, emergency: Hotkey) {
        self.shared.lock().emergency = Some(emergency);
    }

    /// Currently active profile id.
    pub fn active(&self) -> Option<String> {
        self.shared.lock().active.clone()
    }
}

impl Drop for Keyforge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(w) = self.watcher.take() {
            let _joined = w.join();
        }
        // The hooks are gone, so nothing would release a remapped key that is still held (Caps Lock as
        // Ctrl): let go of it before the executor ends, or it stays stuck after AutoFlow quits.
        let releases = self.shared.lock().remapper.set_profile(None);
        if !releases.is_empty() {
            self.shared.send(Exec::Actions(releases));
        }
        apply_mouse(&self.shared, None);
        self.shared.send(Exec::Quit);
        if let Some(e) = self.exec.take() {
            let _joined = e.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suspended_mappings_stay_off_through_everything_applied_meanwhile() {
        struct NoHost;
        impl KeyforgeHost for NoHost {
            fn profile_activated(&self, _: Option<&str>) {}
            fn start_flow(&self, _: &str) {}
        }
        let k = Keyforge::start(Arc::new(NoHost)).expect("starts");
        let profile = || {
            crate::input_profile::parse_profile(&serde_json::json!({
                "schemaVersion": "1.0", "id": "p", "name": "p", "layers": [{ "id": "base", "name": "Base" }],
                "createdAt": "2026-12-21T00:00:00.000Z", "updatedAt": "2026-12-21T00:00:00.000Z"
            }))
            .expect("profile")
        };
        let apply = || k.apply(vec![profile()], true, &[], crate::schema::default_stop_hotkey()).0;
        assert_eq!(apply().as_deref(), Some("p"));
        k.suspend(true);
        assert_eq!(k.active(), None);
        assert_eq!(apply(), None);
        k.force(Some("p".into())).expect("known");
        assert_eq!(k.active(), None);
        k.suspend(false);
        assert_eq!(k.active().as_deref(), Some("p"));
    }

    /// Session-only values (`NO_PERSIST`), and the machine's own are put back at the end.
    #[test]
    fn deactivating_a_profile_restores_unusual_pointer_settings_exactly() {
        struct NoHost;
        impl KeyforgeHost for NoHost {
            fn profile_activated(&self, _: Option<&str>) {}
            fn start_flow(&self, _: &str) {}
        }
        let machine = read_mouse();
        // "One screen at a time" and a double-click time above what a profile may set.
        let unusual = SavedMouse { wheel_lines: u32::MAX, double_click: 1500, ..machine };
        restore_mouse(&unusual);
        let before = read_mouse();
        let shared = Shared {
            state: Mutex::new(State::default()),
            exec: Mutex::new(None),
            started: Instant::now(),
            host: Arc::new(NoHost),
            saved_mouse: Mutex::new(None),
        };
        let settings = MouseSettings { wheel_lines: Some(5), double_click_ms: Some(400), ..Default::default() };
        apply_mouse(&shared, Some(&settings));
        let during = read_mouse();
        apply_mouse(&shared, None);
        let after = read_mouse();
        restore_mouse(&machine);
        assert_eq!(after, before);
        // A session without an interactive window station may refuse the changes altogether.
        if before == unusual {
            assert_eq!((during.wheel_lines, during.double_click), (5, 400));
        }
    }
}
