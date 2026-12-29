//! Input recording for `record_start` / `record_stop`.
//!
//! The hook sink only timestamps and forwards events; a worker thread converts them into
//! [`RecordedEvent`]s, decides sensitivity (UI Automation `IsPassword` on the focused control,
//! falling back to foreground-window heuristics) and masks sensitive keys before anything leaves
//! the process. AutoFlow's own injected input is never recorded.

use super::hooks::{self, ms_since, HookSink, RawEvent};
use super::{capture, process, screen, uia};
use crate::engine::ScreenInfo;
use crate::imagematch::Gray;
use crate::look::{encode_look, look_area};
use crate::record::RecordedEvent;
use crate::schema::{ClickLook, LookMiss, Modifier, MouseButton};
use ::windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use ::windows::Win32::System::Threading::GetCurrentProcessId;
use ::windows::Win32::UI::Input::Ime::ImmGetDefaultIMEWnd;
use ::windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetKeyboardLayout};
use ::windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId, SendMessageTimeoutW, WindowFromPoint, GA_ROOT,
    SMTO_ABORTIFHUNG,
};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SINK: &str = "recorder";

/// Receives each recorded event as it happens (for live UI updates).
pub type RecordCallback = Arc<dyn Fn(&RecordedEvent) + Send + Sync>;

struct Sink {
    start: Instant,
    tx: mpsc::Sender<(u64, RawEvent)>,
    skip_own: bool,
    /// Buttons and keys pressed on a window of this process: their release is skipped as well.
    skipped: Mutex<HashSet<Held>>,
    /// Keys that were down when the recording began (the recording key itself): nothing of them until they are let go.
    before: Mutex<HashSet<u32>>,
}

#[derive(PartialEq, Eq, Hash)]
enum Held {
    Button(MouseButton),
    Key(u32),
}

fn own_window(hwnd: HWND) -> bool {
    let mut pid = 0;
    // SAFETY: plain queries; an invalid window leaves the pid at 0.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) != 0 && pid == GetCurrentProcessId() }
}

/// Keys that are down now, by their virtual key code.
fn keys_down() -> HashSet<u32> {
    // From 7 on: the codes before it are mouse buttons.
    // SAFETY: GetAsyncKeyState has no preconditions.
    (7..=254).filter(|vk| unsafe { GetAsyncKeyState(*vk) } < 0).filter_map(|vk| u32::try_from(vk).ok()).collect()
}

impl Sink {
    /// The end (or the repeats) of a press from before the recording.
    fn held_since_before(&self, e: &RawEvent) -> bool {
        let RawEvent::Key { vk, down, .. } = e else { return false };
        let mut before = self.before.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if *down {
            before.contains(vk)
        } else {
            before.remove(vk)
        }
    }

    /// Input meant for AutoFlow itself is not part of the macro: the click on Stop ended every recording, and on
    /// replay, with this window out of the way, it landed on whatever was underneath.
    fn for_us(&self, e: &RawEvent) -> bool {
        if !self.skip_own {
            return false;
        }
        // SAFETY: plain queries.
        // The top-level window: the page itself is drawn by a child window of the browser process.
        let at = |x: i32, y: i32| own_window(unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) });
        let mut skipped = self.skipped.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match e {
            RawEvent::Button { button, down: true, x, y, .. } => {
                let own = at(*x, *y);
                if own {
                    skipped.insert(Held::Button(*button));
                }
                own
            }
            RawEvent::Button { button, down: false, .. } => skipped.remove(&Held::Button(*button)),
            RawEvent::Wheel { x, y, .. } => at(*x, *y),
            RawEvent::Key { vk, down: true, .. } => {
                // SAFETY: plain query.
                let own = own_window(unsafe { GetForegroundWindow() });
                if own {
                    skipped.insert(Held::Key(*vk));
                }
                own
            }
            RawEvent::Key { vk, down: false, .. } => skipped.remove(&Held::Key(*vk)),
            RawEvent::Move { .. } => false,
        }
    }
}

/// Whether the window in front has a keyboard whose letter keys can also type Hangul, kana or Chinese.
fn cjk_layout() -> bool {
    // SAFETY: plain queries.
    let layout = unsafe { GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None)) }.0 as usize & 0x3FF;
    matches!(layout, 0x04 | 0x11 | 0x12)
}

/// The input method that turns keys into characters in the window in front, if one is switched on. The hook sees the
/// keys before it does: 한글 arrives as "gksrmf", and typed back like that it stays Latin.
fn active_ime() -> Option<&'static str> {
    const WM_IME_CONTROL: u32 = 0x0283;
    const IMC_GETCONVERSIONMODE: usize = 1;
    const IMC_GETOPENSTATUS: usize = 5;
    // SAFETY: plain queries; the messages are bounded by a timeout.
    unsafe {
        let hwnd = GetForegroundWindow();
        let layout = GetKeyboardLayout(GetWindowThreadProcessId(hwnd, None)).0 as usize & 0x3FF;
        if !matches!(layout, 0x04 | 0x11 | 0x12) {
            return None;
        }
        let ime = ImmGetDefaultIMEWnd(hwnd);
        if ime.is_invalid() {
            return None;
        }
        let ask = |what: usize| {
            let mut out = 0usize;
            let sent = SendMessageTimeoutW(ime, WM_IME_CONTROL, WPARAM(what), LPARAM(0), SMTO_ABORTIFHUNG, 50, Some(&mut out));
            if sent.0 == 0 {
                0
            } else {
                out
            }
        };
        // IME_CMODE_NATIVE: Hangul, kana or Chinese characters rather than Latin letters.
        if ask(IMC_GETCONVERSIONMODE) & 1 == 0 {
            return None;
        }
        if layout == 0x12 {
            return Some("hangul");
        }
        (ask(IMC_GETOPENSTATUS) != 0).then_some("other")
    }
}

impl HookSink for Sink {
    fn on_event(&self, e: &RawEvent) -> bool {
        let ours = match e {
            RawEvent::Key { ours, .. } | RawEvent::Button { ours, .. } | RawEvent::Wheel { ours, .. } => *ours,
            // Moves are only dispatched while a gesture is drawn; recordings capture clicks, not paths.
            RawEvent::Move { .. } => return false,
        };
        if !ours && !self.held_since_before(e) && !self.for_us(e) {
            let _sent = self.tx.send((ms_since(self.start), e.clone()));
        }
        false
    }
}

fn sensitive_title() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    #[allow(clippy::unwrap_used)] // constant pattern
    R.get_or_init(|| {
        Regex::new(r"(?i)(password|passwort|mot de passe|contraseña|senha|비밀번호|암호|パスワード|密码|密碼|sign[ -]?in|log[ -]?in|로그인|credential|bitwarden|1password|keepass|lastpass)").unwrap()
    })
}

struct Sensitivity {
    checked_at: Option<Instant>,
    value: bool,
    /// The focus may just have moved (Tab, Enter): an answer from before it did must not stand for the next field.
    settling: Option<Instant>,
}

impl Sensitivity {
    fn current(&mut self) -> bool {
        let settling = self.settling.is_some_and(|t| t.elapsed() < Duration::from_millis(1000));
        if self.checked_at.is_some_and(|t| t.elapsed() < Duration::from_millis(if settling { 15 } else { 250 })) {
            return self.value;
        }
        let by_uia = uia::focused_is_password();
        self.value = by_uia.unwrap_or_else(|| process::foreground().is_some_and(|(_, title)| sensitive_title().is_match(&title)));
        self.checked_at = Some(Instant::now());
        self.value
    }
}

/// A press older than this has already changed what is under the pointer (the menu closed, the page moved on).
const LOOK_MAX_AGE_MS: u64 = 80;
/// A name that took longer may be that of what is there after the click.
const NAME_MAX_AGE_MS: u64 = 250;

/// Picture of what was clicked, for a click step that finds it again.
fn picture(x: i32, y: i32) -> Option<ClickLook> {
    let (l, t, w, h) = look_area(x, y, screen::display_area(x, y)?)?;
    let shot = capture::capture(l, t, w, h).ok()?;
    let png = encode_look(&Gray::from_bgra(shot.w, shot.h, &shot.bgra))?;
    Some(ClickLook { png, dx: x - l, dy: y - t, on_miss: LookMiss::Point })
}

fn on_taskbar(x: i32, y: i32) -> bool {
    let mut class = [0u16; 64];
    // SAFETY: plain queries; the buffer is valid for the call.
    let n = unsafe { GetClassNameW(GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT), &mut class) };
    n > 0 && matches!(super::from_wide(&class).as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}

/// AutoFlow's window is out of the way while recording: who ends it there clicked it on the taskbar first. That click is
/// not part of the macro.
fn drop_way_back(events: &mut Vec<RecordedEvent>, on_taskbar: &dyn Fn(i32, i32) -> bool) {
    let last = events.iter().rposition(|e| matches!(e, RecordedEvent::MouseDown { .. } | RecordedEvent::KeyDown { .. }));
    if let Some(i) = last.filter(|i| matches!(&events[*i], RecordedEvent::MouseDown { x, y, .. } if on_taskbar(*x, *y))) {
        events.truncate(i);
    }
}

/// Longest recording, in events (about two hours of a key held down).
const MAX_EVENTS: usize = 200_000;

/// A running recording.
pub struct Recorder {
    worker: Option<JoinHandle<Vec<RecordedEvent>>>,
    screen: ScreenInfo,
}

impl Recorder {
    /// Installs the hooks and starts recording. `skip_own`: leave out input into this process's own windows.
    /// `looks`: keep a small picture of what each click hit. `on_full`: called once when [`MAX_EVENTS`] are there and
    /// nothing more is recorded; the owner should end the recording then.
    ///
    /// # Errors
    /// Fails when the hooks cannot be installed.
    pub fn start(
        mask_sensitive: bool,
        skip_own: bool,
        looks: bool,
        on_event: RecordCallback,
        on_full: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<(u64, RawEvent)>();
        let start = Instant::now();
        let worker = std::thread::Builder::new()
            .name("autoflow-recorder".into())
            .spawn(move || {
                let mut out = Vec::new();
                let mut sens = Sensitivity { checked_at: None, value: false, settling: None };
                // Until an app is too slow to say what was clicked: the events behind it must not wait each time.
                let mut named = true;
                let mut held_sensitive: HashMap<u32, bool> = HashMap::new();
                // Monitors at recording start: each mouse event names the display it happened on.
                let displays = screen::displays();
                while let Ok((t, raw)) = rx.recv() {
                    let ev = match raw {
                        RawEvent::Key { vk, mut key, base, text, dead, down, modifiers, .. } => {
                            let sensitive = if down {
                                let s = mask_sensitive && sens.current();
                                held_sensitive.insert(vk, s);
                                s
                            } else {
                                held_sensitive.remove(&vk).unwrap_or(false)
                            };
                            if down && matches!(vk, 0x09 | 0x0D | 0x1B) {
                                sens.checked_at = None;
                                sens.settling = Some(Instant::now());
                            }
                            let sensitive = sensitive.then_some(true);
                            let e = if down {
                                let chord = modifiers.iter().any(|m| *m != Modifier::Shift);
                                // Ctrl and "+" of the number pad: by its character it would be played as Ctrl+Shift+=.
                                if let Some(pad) = super::keymap::numpad_name(vk).filter(|_| chord) {
                                    key = pad.to_owned();
                                }
                                let letter = (0x41..=0x5A).contains(&vk);
                                let ime = if sensitive.is_none() && !chord && text.is_some() { active_ime() } else { None }
                                    .filter(|i| letter || *i != "hangul");
                                if ime.is_some() {
                                    key = base;
                                } else if let Some(accent) = dead {
                                    key = accent.to_string();
                                }
                                RecordedEvent::KeyDown {
                                    t,
                                    key,
                                    modifiers,
                                    sensitive,
                                    ime: ime.map(str::to_owned),
                                    dead: (dead.is_some() && ime.is_none()).then_some(true),
                                    pad: super::keymap::numpad_name(vk).map(str::to_owned),
                                    cjk: (letter && cjk_layout()).then_some(true),
                                }
                            } else {
                                RecordedEvent::KeyUp { t, key, modifiers, sensitive }
                            };
                            e.masked()
                        }
                        RawEvent::Button { button, down, x, y, .. } => {
                            // Before anything slower: the app reacts to the press while this thread works.
                            let fresh = down && ms_since(start).saturating_sub(t) <= LOOK_MAX_AGE_MS;
                            let look = (looks && fresh).then(|| picture(x, y)).flatten();
                            let name = (named && fresh)
                                .then(|| uia::control_name_at(x, y))
                                .and_then(|r| r.map_err(|uia::NoAnswer| named = false).ok().flatten())
                                .filter(|_| ms_since(start).saturating_sub(t) <= NAME_MAX_AGE_MS);
                            let hide = (look.is_some() || name.is_some()) && mask_sensitive && sens.current();
                            let (look, name) = if hide { (None, None) } else { (look, name) };

                            sens.checked_at = None; // a click can move focus
                            let display_id = screen::display_id_at(&displays, x, y);
                            if down {
                                RecordedEvent::MouseDown { t, x, y, button, display_id, look, name }
                            } else {
                                RecordedEvent::MouseUp { t, x, y, button, display_id }
                            }
                        }
                        RawEvent::Wheel { horizontal, delta, x, y, .. } => {
                            let display_id = screen::display_id_at(&displays, x, y);
                            if horizontal {
                                RecordedEvent::Wheel { t, dx: delta, dy: 0, x, y, display_id }
                            } else {
                                RecordedEvent::Wheel { t, dx: 0, dy: -delta, x, y, display_id }
                            }
                        }
                        // Never sent by the sink (moves are dropped there).
                        RawEvent::Move { .. } => continue,
                    };
                    let _ignored = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| on_event(&ev)));
                    out.push(ev);
                    if out.len() >= MAX_EVENTS {
                        on_full();
                        break;
                    }
                }
                out
            })
            .map_err(|e| format!("cannot start the recorder: {e}"))?;
        let sink = Arc::new(Sink { start, tx, skip_own, skipped: Mutex::default(), before: Mutex::new(keys_down()) });
        hooks::add_sink(SINK, Arc::<Sink>::clone(&sink))?;
        // Let go of while the hooks were being installed: nobody saw that.
        let down = keys_down();
        sink.before.lock().unwrap_or_else(std::sync::PoisonError::into_inner).retain(|vk| down.contains(vk));
        Ok(Self { worker: Some(worker), screen: screen::primary_screen_info() })
    }

    /// Stops recording and returns every event in time order.
    pub fn stop(mut self) -> (Vec<RecordedEvent>, ScreenInfo) {
        // Dropping the sink drops its sender, which ends the worker loop.
        hooks::remove_sink(SINK);
        let mut events = self.worker.take().and_then(|w| w.join().ok()).unwrap_or_default();
        // SAFETY: plain query.
        if own_window(unsafe { GetForegroundWindow() }) {
            drop_way_back(&mut events, &on_taskbar);
        }
        (events, self.screen)
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        if self.worker.is_some() {
            hooks::remove_sink(SINK);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_click_that_brought_autoflow_back_is_left_out() {
        let down = |y| RecordedEvent::MouseDown { t: 0, x: 5, y, button: MouseButton::Left, display_id: None, look: None, name: None };
        let up = |y| RecordedEvent::MouseUp { t: 1, x: 5, y, button: MouseButton::Left, display_id: None };
        let kept = |mut events: Vec<RecordedEvent>| {
            drop_way_back(&mut events, &|_, y| y > 1000);
            events.len()
        };
        assert_eq!(kept(vec![down(10), up(10), down(1060), up(1060)]), 2);
        assert_eq!(kept(vec![down(1060), up(1060), down(10), up(10)]), 4);
        assert_eq!(kept(Vec::new()), 0);
    }

    #[test]
    #[ignore = "presses keys; run explicitly with --ignored"]
    fn the_key_that_started_the_recording_is_not_in_it() {
        use ::windows::Win32::UI::Input::KeyboardAndMouse::{keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP};
        // SAFETY: plain key events.
        let key = |vk: u8, up: bool| unsafe { keybd_event(vk, 0, if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, 0) };
        let (ctrl, f9) = (0x11, 0x78);
        key(ctrl, false);
        key(f9, false);
        assert!(keys_down().contains(&u32::from(f9)));
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let seen = move |e: &RecordedEvent| _ = tx.lock().expect("lock").send(e.clone());
        let r = Recorder::start(false, false, false, Arc::new(seen), Arc::new(|| {})).expect("recorder");
        key(f9, false); // it repeats while it is held
        key(f9, true);
        key(ctrl, true);
        // The same key again belongs to the recording.
        key(f9, false);
        key(f9, true);
        for _ in 0..2 {
            rx.recv_timeout(Duration::from_secs(5)).expect("recorded");
        }
        let (events, _) = r.stop();
        assert!(
            matches!(&events[..], [RecordedEvent::KeyDown { key: a, .. }, RecordedEvent::KeyUp { key: b, .. }] if a == "F9" && b == "F9"),
            "{events:?}"
        );
    }
}
