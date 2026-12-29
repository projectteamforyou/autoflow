//! [`WindowsBackend`]: the real-input [`InputBackend`] for Windows.

use super::keymap::{modifier_vk, KeySpec};
use super::{capture, clipboard, input, ocr, process, screen, shell, uia, wide, window};
use crate::actions::{file_action, http_action, run_interruptible};
use crate::display::DisplayInfo;
use crate::engine::{BackendError, ErrorCategory, InputAction, InputBackend, RunControl, ScreenInfo};
use crate::expr::default_random;
use crate::imagematch::Gray;
use crate::keys::copies;
use crate::look::{decode_look, locate, LOOK_WAIT_MS};
use crate::schema::{ClickLook, KeyAction, Modifier, Platform, Space, Target};
use crate::value::Value;
use ::windows::core::{BOOL, PCWSTR};
use ::windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use ::windows::Win32::System::Threading::GetCurrentThreadId;
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumThreadWindows, GetForegroundWindow, MessageBoxW, PostMessageW, WindowFromPoint, IDNO, IDYES, MB_ICONQUESTION, MB_SETFOREGROUND,
    MB_TOPMOST, MB_YESNO, WM_CLOSE, WM_COMMAND,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// Services the desktop shell provides to runs.
pub trait Host: Send + Sync {
    /// Shows a notification (`notify` step).
    fn notify(&self, title: &str, body: &str) -> Result<(), BackendError>;
    /// Activates a Keyforge profile (`switchProfile` step).
    fn switch_profile(&self, profile_id: &str) -> Result<(), BackendError>;
    /// Local file of a template image reference (`findImage`, image targets).
    fn image_path(&self, reference: &str) -> Option<PathBuf>;
    /// For the app's log.
    fn note(&self, _text: &str) {}
    /// Asks a yes/no question (`confirm` step). Defaults to a topmost message box.
    fn confirm(&self, message: &str, control: &RunControl) -> Result<bool, BackendError> {
        message_box_confirm(message, control)
    }
}

unsafe extern "system" fn close_window(hwnd: HWND, _: LPARAM) -> BOOL {
    // SAFETY: posting to a window of our own helper thread. A MB_YESNO box has no Cancel button, so
    // WM_CLOSE is ignored ("ESC has no effect"); pressing its No button (WM_COMMAND IDNO) dismisses it.
    let _ignored = unsafe { PostMessageW(Some(hwnd), WM_COMMAND, WPARAM(IDNO.0 as usize), LPARAM(0)) };
    let _ignored = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
    BOOL(1)
}

/// How long an aborted question keeps looking for its message box (see [`dismiss_message_box`]).
const DISMISS_WINDOW: Duration = Duration::from_secs(1);

/// Topmost Yes/No message box that closes itself when the run is stopped or the step's deadline
/// passes.
pub fn message_box_confirm(message: &str, control: &RunControl) -> Result<bool, BackendError> {
    let (tx, rx) = mpsc::channel();
    let tid = Arc::new(AtomicU32::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let (tid2, cancelled2) = (Arc::clone(&tid), Arc::clone(&cancelled));
    let text = wide(message);
    let caption = wide("AutoFlow");
    std::thread::Builder::new()
        .name("autoflow-confirm".into())
        .spawn(move || {
            // SAFETY: no preconditions.
            tid2.store(unsafe { GetCurrentThreadId() }, Ordering::SeqCst);
            // Stopped before the box exists: do not show it at all (dropping `tx` tells the waiter).
            if cancelled2.load(Ordering::SeqCst) {
                return;
            }
            // SAFETY: strings are NUL-terminated and outlive the modal call.
            let answer = unsafe {
                MessageBoxW(
                    None,
                    PCWSTR(text.as_ptr()),
                    PCWSTR(caption.as_ptr()),
                    MB_YESNO | MB_ICONQUESTION | MB_TOPMOST | MB_SETFOREGROUND,
                )
            };
            let _sent = tx.send(answer == IDYES);
        })
        .map_err(|e| BackendError::new(ErrorCategory::Internal, format!("cannot show the question: {e}")))?;
    loop {
        if control.interrupted() {
            cancelled.store(true, Ordering::SeqCst);
            dismiss_message_box(&tid, &rx);
            return Err(BackendError::aborted());
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(answer) => return Ok(answer),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(BackendError::new(ErrorCategory::Internal, "the question closed unexpectedly"))
            }
        }
    }
}

/// Closes the helper thread's message box after a stop or a passed deadline, and waits until that
/// thread is done with it.
///
/// A stop can land before the helper thread has created the box: a single look would find no window
/// and the box would then appear and stay, with nobody waiting for the answer. The helper thread
/// checks the cancelled flag right before showing, and this keeps pressing "No" on whatever that
/// thread shows until it reports back (an answer, or its end without one) — normally a few
/// milliseconds, at most [`DISMISS_WINDOW`].
fn dismiss_message_box(tid: &AtomicU32, done: &mpsc::Receiver<bool>) {
    let until = Instant::now() + DISMISS_WINDOW;
    loop {
        let id = tid.load(Ordering::SeqCst);
        if id != 0 {
            // SAFETY: enumerates the helper thread's windows to dismiss the message box.
            let _ignored = unsafe { EnumThreadWindows(id, Some(close_window), LPARAM(0)) };
        }
        // An answer or a disconnect both mean the helper thread no longer shows (or will show) a box.
        if !matches!(done.recv_timeout(Duration::from_millis(15)), Err(mpsc::RecvTimeoutError::Timeout)) || Instant::now() >= until {
            return;
        }
    }
}

/// Real input backend. Cheap to create; one per run.
///
/// Keys pressed by `key` steps with `action: "down"` (and their modifiers) are remembered until
/// the matching `up`; whatever is still held is released when the run is stopped and when the
/// backend is dropped at the end of the run, so a halted flow never leaves Shift/Win/… stuck.
/// A pause lets go of them too and the resume presses them again (see [`HeldKeys`]).
pub struct WindowsBackend {
    host: Arc<dyn Host>,
    held: HeldKeys,
    /// Modifiers of the hotkey that started the run, until the first input (see [`input::wait_for_hotkey_release`]).
    start_keys: Vec<crate::schema::Modifier>,
    /// Gives the clipboard back to the user at the end.
    keep: Option<clipboard::Keep>,
}

/// Keys a run holds down, and whether a pause has let go of them for now.
///
/// Pure bookkeeping, so the pause / resume / stop sequence is testable without sending input:
/// every method returns the key events to send (`(key, up)`, in order).
#[derive(Debug, Default)]
pub(crate) struct HeldKeys {
    keys: Vec<KeySpec>,
    /// A pause released `keys`; they are physically up until [`HeldKeys::resume`].
    suspended: bool,
}

impl HeldKeys {
    pub(crate) fn down(&mut self, keys: impl IntoIterator<Item = KeySpec>) {
        for k in keys {
            if !self.keys.iter().any(|h| h.vk == k.vk) {
                self.keys.push(k);
            }
        }
    }

    pub(crate) fn up(&mut self, vks: &[u16]) {
        self.keys.retain(|h| !vks.contains(&h.vk));
    }

    /// Pause: the key-ups to send (most recent first). The list is kept for the resume.
    pub(crate) fn suspend(&mut self) -> Vec<KeySpec> {
        if self.suspended || self.keys.is_empty() {
            return Vec::new();
        }
        self.suspended = true;
        self.keys.iter().rev().copied().collect()
    }

    /// Resume: the key-downs to send again, in the order they were first pressed.
    pub(crate) fn resume(&mut self) -> Vec<KeySpec> {
        if !std::mem::take(&mut self.suspended) {
            return Vec::new();
        }
        self.keys.clone()
    }

    /// Stop / end of the run: the key-ups to send (most recent first) and forget everything.
    /// Keys a pause already let go of are not released a second time.
    pub(crate) fn release_all(&mut self) -> Vec<KeySpec> {
        let keys = std::mem::take(&mut self.keys);
        if std::mem::take(&mut self.suspended) {
            return Vec::new();
        }
        keys.into_iter().rev().collect()
    }
}

impl WindowsBackend {
    /// A backend using `host` for notifications, questions, profiles and template images.
    pub fn new(host: Arc<dyn Host>) -> Self {
        super::init_process();
        Self { host, held: HeldKeys::default(), start_keys: Vec::new(), keep: None }
    }

    /// What the user had copied is put back when the run ends.
    #[must_use]
    pub fn keeping_clipboard(mut self) -> Self {
        let host = Arc::clone(&self.host);
        self.keep = Some(clipboard::Keep::new(move |text| host.note(text)));
        self
    }

    /// The run was started by a hotkey with these modifiers: its first input waits until they are let go.
    #[must_use]
    pub fn started_with(mut self, modifiers: Vec<crate::schema::Modifier>) -> Self {
        self.start_keys = modifiers;
        self
    }

    fn track_down(&mut self, spec: KeySpec, modifiers: &[crate::schema::Modifier]) {
        let implied = input::all_modifiers(spec, modifiers);
        self.held.down(implied.iter().map(|m| modifier_vk(*m)).chain(std::iter::once(spec)));
    }

    fn track_up(&mut self, spec: KeySpec, modifiers: &[crate::schema::Modifier]) {
        let released: Vec<u16> =
            input::all_modifiers(spec, modifiers).iter().map(|m| modifier_vk(*m).vk).chain(std::iter::once(spec.vk)).collect();
        self.held.up(&released);
    }

    /// Releases every key still held down by this run (most recent first).
    pub fn release_all(&mut self) {
        let up = self.held.release_all();
        if !up.is_empty() {
            let _ignored = input::keys_up(&up);
        }
    }

    fn template(&self, reference: &str) -> Result<PathBuf, BackendError> {
        self.host
            .image_path(reference)
            .filter(|p| p.exists())
            .ok_or_else(|| BackendError::new(ErrorCategory::Target, format!("template image \"{reference}\" is not on this PC")))
    }

    fn resolve(&self, t: &Target, control: &RunControl) -> Result<(i32, i32), BackendError> {
        let p = match screen::resolve_basic(t, &default_random)? {
            Some(p) => p,
            None => match t {
                Target::Element { selector } => {
                    // Like an image target: a window that is still opening gets three seconds.
                    let until = Instant::now() + Duration::from_secs(3);
                    let r = loop {
                        let found = uia::find_element(selector, control);
                        // Paused while it was looked for: look again afterwards, the window may be elsewhere by then.
                        if control.is_paused() {
                            control.wait_while_paused().map_err(|_| BackendError::aborted())?;
                            continue;
                        }
                        match found {
                            Err(e) if e.category == Some(ErrorCategory::Target) && !e.aborted && Instant::now() < until => {
                                input::pause(200, control)?;
                            }
                            other => break other?,
                        }
                    };
                    ((r.left + r.right) / 2, (r.top + r.bottom) / 2)
                }
                Target::Image(img) => {
                    let path = self.template(&img.reference)?;
                    let region = img.region.map(|r| {
                        #[allow(clippy::cast_possible_truncation)]
                        let i = |v: f64| v.round() as i32;
                        (i(r.x), i(r.y), i(r.w), i(r.h))
                    });
                    capture::find_on_screen(&path, img.confidence, region, crate::engine::IMAGE_WAIT_MS, control)?.ok_or_else(|| {
                        BackendError::new(ErrorCategory::Target, format!("image \"{}\" not found on screen", img.reference))
                    })?
                }
                _ => return Err(BackendError::new(ErrorCategory::Internal, "unresolved target")),
            },
        };
        if !screen::on_screen(p.0, p.1) {
            return Err(BackendError::new(ErrorCategory::Target, format!("point ({}, {}) is outside every monitor", p.0, p.1)));
        }
        Ok(p)
    }
}

/// Fails when Windows would silently drop AutoFlow's input to `hwnd` (an app running as
/// administrator while AutoFlow is not): the run reports why instead of "succeeding" with nothing
/// clicked or typed.
fn check_reachable(hwnd: HWND) -> Result<(), BackendError> {
    match process::elevated_owner(hwnd) {
        Some(app) => Err(BackendError::new(ErrorCategory::Permission, crate::engine::elevated_target_message(&app))),
        None => Ok(()),
    }
}

/// [`check_reachable`] for the window under a point (where a click or wheel lands).
fn check_reachable_at(x: i32, y: i32) -> Result<(), BackendError> {
    // SAFETY: plain Win32 query; a point outside every window gives null (then nothing is checked).
    check_reachable(unsafe { WindowFromPoint(POINT { x, y }) })
}

/// [`check_reachable`] for the foreground window (where keys and typed text go).
fn check_reachable_focus() -> Result<(), BackendError> {
    // SAFETY: plain Win32 query.
    check_reachable(unsafe { GetForegroundWindow() })
}

impl InputBackend for WindowsBackend {
    fn platform(&self) -> Platform {
        Platform::Windows
    }

    fn screen(&mut self) -> Option<ScreenInfo> {
        Some(screen::primary_screen_info())
    }

    fn displays(&mut self) -> Vec<DisplayInfo> {
        screen::displays()
    }

    fn locate_look(&mut self, target: &Target, look: &ClickLook, control: &RunControl) -> Result<Option<Target>, BackendError> {
        let Some((x, y)) = screen::resolve_basic(target, &default_random)? else { return Ok(Some(target.clone())) };
        let tpl = decode_look(&look.png)?;
        let home = (x - look.dx, y - look.dy);
        let deadline = Instant::now() + Duration::from_millis(LOOK_WAIT_MS);
        loop {
            // Asked again each time: a monitor may come or go while waiting.
            let Some(area) = screen::display_area(x, y) else { return Ok(None) };
            let found = locate(&tpl, home, (look.dx, look.dy), area, control, &mut |(l, t, w, h)| {
                match capture::capture(l, t, w, h) {
                    Ok(s) => Ok(Gray::from_bgra(s.w, s.h, &s.bgra)),
                    Err(e) if e.aborted => Err(e),
                    // A screen that cannot be read just now is one the picture is not on: `onMiss` decides.
                    Err(_) => Ok(Gray { w: 0, h: 0, px: Vec::new() }),
                }
            })?;
            if let Some((l, t)) = found {
                if (l, t) == home {
                    return Ok(Some(target.clone()));
                }
                let (x, y) = (f64::from(l + look.dx), f64::from(t + look.dy));
                return Ok(Some(Target::Point { x, y, space: Space::Screen, monitor: None, display: None }));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            input::pause(150, control)?;
        }
    }

    fn window_is(&self, q: &str, active: bool) -> Option<bool> {
        Some(if active { window::is_active(q) } else { window::is_open(q) })
    }

    fn pointer_position(&mut self) -> Option<(f64, f64)> {
        screen::cursor_pos().ok().map(|(x, y)| (f64::from(x), f64::from(y)))
    }

    fn perform(&mut self, action: &InputAction, control: &RunControl) -> Result<Value, BackendError> {
        if control.is_stopped() {
            self.release_all();
            return Err(BackendError::aborted());
        }
        let r = self.perform_inner(action, control);
        if let (Some(k), InputAction::Key { .. } | InputAction::Click { .. }) = (&mut self.keep, action) {
            k.after_input();
        }
        // Only a stop releases held keys: an action pre-empted by a step timeout also reports
        // `aborted`, but `onError` continue / retry may carry on and still rely on a key held by
        // an earlier key-down step (whatever is left is released when the backend is dropped).
        if control.is_stopped() {
            self.release_all();
        }
        r
    }

    fn confirm(&mut self, message: &str, control: &RunControl) -> Result<bool, BackendError> {
        self.host.confirm(message, control)
    }

    fn on_pause(&mut self) {
        suspend_held(&mut self.held);
    }

    fn on_resume(&mut self) {
        resume_held(&mut self.held);
    }
}

fn suspend_held(held: &mut HeldKeys) {
    let up = held.suspend();
    if !up.is_empty() {
        let _ignored = input::keys_up(&up);
    }
}

fn resume_held(held: &mut HeldKeys) {
    let down = held.resume();
    if !down.is_empty() {
        // Best effort, like the release: a locked or secure desktop rejects SendInput, and the
        // keys stay listed so the stop / end of the run still releases them.
        let _ignored = input::keys_down(&down);
    }
}

/// Waits out a pause that lands in the middle of an action, letting go of held keys meanwhile.
fn hold_for_pause(held: &mut HeldKeys, control: &RunControl) -> Result<(), BackendError> {
    suspend_held(held);
    if control.wait_while_paused().is_err() || control.is_stopped() {
        return Err(BackendError::aborted());
    }
    resume_held(held);
    Ok(())
}

impl Drop for WindowsBackend {
    fn drop(&mut self) {
        self.release_all();
    }
}

impl WindowsBackend {
    #[allow(clippy::too_many_lines)]
    fn perform_inner(&mut self, action: &InputAction, control: &RunControl) -> Result<Value, BackendError> {
        let is_input = matches!(
            action,
            InputAction::Click { .. }
                | InputAction::Move { .. }
                | InputAction::Drag { .. }
                | InputAction::Scroll { .. }
                | InputAction::Key { .. }
                | InputAction::Type { .. }
        );
        if is_input {
            input::ensure_default_desktop()?;
            input::wait_for_hotkey_release(&std::mem::take(&mut self.start_keys), control)?;
        }
        if let (Some(k), InputAction::Key { key, modifiers, action: KeyAction::Press | KeyAction::Down }) = (&self.keep, action) {
            let ctrl_held = self.held.keys.iter().any(|h| h.vk == 0x11);
            if copies(key, modifiers) || (ctrl_held && copies(key, &[Modifier::Ctrl])) {
                k.before_copy_keys(control)?;
            }
        }
        match action {
            InputAction::Click { target, button, clicks, hold_ms, modifiers } => {
                let (x, y) = self.resolve(target, control)?;
                check_reachable_at(x, y)?;
                // Where the pointer is already: a move back to where it just was would pull at a mouse being moved by hand.
                if !matches!(target, Target::Current) {
                    input::move_to(x, y)?;
                }
                let at = (!matches!(target, Target::Current)).then_some((x, y));
                let held = &mut self.held;
                input::click(*button, *clicks, *hold_ms, modifiers, at, control, &mut || hold_for_pause(held, control))?;
            }
            InputAction::Move { target, duration_ms } => {
                let to = self.resolve(target, control)?;
                if *duration_ms > 0 {
                    let held = &mut self.held;
                    input::glide_to(screen::cursor_pos()?, to, *duration_ms, control, &mut || hold_for_pause(held, control))?;
                } else {
                    input::move_to(to.0, to.1)?;
                }
            }
            InputAction::Drag { from, to, duration_ms, button } => {
                let a = self.resolve(from, control)?;
                let b = self.resolve(to, control)?;
                check_reachable_at(a.0, a.1)?;
                input::move_to(a.0, a.1)?;
                input::button(*button, false)?;
                let guard = input::HeldGuard::new(Some(*button), &[]);
                input::pause(30, control)?;
                // A pause stops it where it is, with the button down: letting go would drop what is dragged there.
                let held = &mut self.held;
                input::glide_to(a, b, (*duration_ms).max(20), control, &mut || hold_for_pause(held, control))?;
                guard.release()?;
            }
            InputAction::Scroll { dx, dy, target } => {
                if let Some(t) = target {
                    let (x, y) = self.resolve(t, control)?;
                    check_reachable_at(x, y)?;
                    input::move_to(x, y)?;
                } else if let Ok((x, y)) = screen::cursor_pos() {
                    check_reachable_at(x, y)?;
                }
                input::wheel(*dx, *dy)?;
            }
            InputAction::Key { key, modifiers, action } => match super::keymap::key_spec(key) {
                Some(spec) => match action {
                    KeyAction::Press => {
                        check_reachable_focus()?;
                        input::key_press(spec, modifiers)?;
                    }
                    KeyAction::Down => {
                        check_reachable_focus()?;
                        input::key_transition(spec, modifiers, false)?;
                        self.track_down(spec, modifiers);
                    }
                    KeyAction::Up => {
                        input::key_transition(spec, modifiers, true)?;
                        self.track_up(spec, modifiers);
                    }
                },
                None if key.chars().count() == 1 && *action == KeyAction::Press && modifiers.is_empty() => {
                    check_reachable_focus()?;
                    input::type_text(key, 0, control)?;
                }
                None => return Err(BackendError::new(ErrorCategory::Validation, format!("unknown key \"{key}\""))),
            },
            InputAction::Type { text, per_char_delay_ms } => {
                check_reachable_focus()?;
                // A long (slow) text stops typing during a pause, like the interpreter between steps.
                let held = &mut self.held;
                input::type_text_pausable(text, *per_char_delay_ms, control, &mut || hold_for_pause(held, control))?;
            }
            InputAction::LaunchApp { app, args } => {
                let (app, args) = (app.clone(), args.clone());
                run_interruptible(control, move || shell::launch_app(&app, &args))?;
            }
            InputAction::OpenUrl { url } => {
                let url = url.clone();
                run_interruptible(control, move || shell::open_url(&url))?;
            }
            InputAction::Window { op, match_, rect } => window::apply(*op, match_, rect.as_ref(), control)?,
            InputAction::AndroidGlobal { .. } => {
                return Err(BackendError::new(ErrorCategory::Unsupported, "Android system actions are not available on Windows"));
            }
            InputAction::ClipboardSet { value } => match &self.keep {
                Some(k) => k.set_text(value, control)?,
                None => clipboard::set_text(value)?,
            },
            InputAction::ClipboardGet => return clipboard::get_text().map(Value::Str),
            InputAction::Notify { title, body } => self.host.notify(title, body)?,
            InputAction::Http { method, url, headers, body } => return http_action(control, *method, url, headers, body.as_deref()),
            InputAction::File { op, path, dest, content } => return file_action(*op, path, dest.as_deref(), content.as_deref()),
            InputAction::Ocr { region } => {
                #[allow(clippy::cast_possible_truncation)]
                let i = |v: f64| v.round() as i32;
                return ocr::recognize(i(region.x), i(region.y), i(region.w), i(region.h), control).map(Value::Str);
            }
            InputAction::FindImage { reference, confidence, timeout_ms, region } => {
                let path = self.template(reference)?;
                #[allow(clippy::cast_possible_truncation)]
                let region = region.map(|r| (r.x.round() as i32, r.y.round() as i32, r.w.round() as i32, r.h.round() as i32));
                return Ok(capture::find_on_screen(&path, *confidence, region, *timeout_ms, control)?
                    .map_or(Value::Null, |(x, y)| Value::List(vec![Value::from(i64::from(x)), Value::from(i64::from(y))])));
            }
            #[allow(clippy::cast_possible_truncation)]
            InputAction::Pixel { x, y } => return capture::pixel_hex(x.round() as i32, y.round() as i32).map(Value::Str),
            #[allow(clippy::cast_possible_truncation)]
            InputAction::SceneHash { region: r } => {
                let i = |v: f64| v.round() as i32;
                return capture::scene_hash(i(r.x), i(r.y), i(r.w), i(r.h)).map(Value::Str);
            }
            InputAction::SwitchProfile { profile_id } => self.host.switch_profile(profile_id)?,
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::{HeldKeys, KeySpec};

    fn key(vk: u16) -> KeySpec {
        KeySpec { vk, extended: false, implied: [false; 3] }
    }
    fn vks(keys: &[KeySpec]) -> Vec<u16> {
        keys.iter().map(|k| k.vk).collect()
    }

    #[test]
    fn a_pause_lets_go_and_the_resume_presses_again_in_order() {
        let mut h = HeldKeys::default();
        h.down([key(0x10), key(0x5B), key(0x57)]); // Shift, Win, W
        h.down([key(0x10)]); // already held: not listed twice
        assert_eq!(vks(&h.suspend()), [0x57, 0x5B, 0x10]);
        assert!(h.suspend().is_empty(), "a second pause sends nothing");
        assert_eq!(vks(&h.resume()), [0x10, 0x5B, 0x57]);
        assert!(h.resume().is_empty(), "a second resume sends nothing");
        h.up(&[0x57]);
        assert_eq!(vks(&h.release_all()), [0x5B, 0x10]);
        assert!(h.release_all().is_empty());
    }

    #[test]
    fn a_stop_during_the_pause_never_presses_again_nor_releases_twice() {
        let mut h = HeldKeys::default();
        h.down([key(0x11), key(0x41)]);
        assert_eq!(vks(&h.suspend()), [0x41, 0x11]);
        // Stop / Halt while paused: the keys are already up.
        assert!(h.release_all().is_empty());
        assert!(h.resume().is_empty(), "nothing left to press after the stop");
    }

    #[test]
    fn nothing_held_means_nothing_sent() {
        let mut h = HeldKeys::default();
        assert!(h.suspend().is_empty());
        assert!(h.resume().is_empty());
        assert!(h.release_all().is_empty());
    }
}
