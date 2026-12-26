//! Low-level keyboard and mouse hooks (`WH_KEYBOARD_LL`, `WH_MOUSE_LL`) on a dedicated
//! message-loop thread, fanned out to registered [`HookSink`]s (the recorder, Keyforge and mouse
//! gestures).
//!
//! The hook thread runs only while at least one sink is registered. Callbacks must stay fast
//! (Windows silently unhooks slow hooks), so sinks hand work to their own threads. Because the whole PC
//! can be too busy for a moment, the thread also checks that input still reaches it and reinstalls the
//! hooks when it does not (see [`missed_input`]).

use super::keymap::{key_name, produced_text, Produced};
use super::INJECTED_MARKER;
use crate::schema::{Modifier, MouseButton};
use ::windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use ::windows::Win32::System::LibraryLoader::GetModuleHandleW;
use ::windows::Win32::System::SystemInformation::GetTickCount;
use ::windows::Win32::System::Threading::GetCurrentThreadId;
use ::windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetKeyState, GetLastInputInfo, LASTINPUTINFO};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId, PeekMessageW, PostThreadMessageW, SetTimer,
    SetWindowsHookExW, UnhookWindowsHookEx, HC_ACTION, HHOOK, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT,
    PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
    WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_TIMER, WM_USER,
    WM_XBUTTONDOWN, WM_XBUTTONUP,
};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// A physical (or foreign-injected) input event seen by the hooks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawEvent {
    /// Key transition.
    Key {
        /// Virtual key.
        vk: u32,
        /// W3C key name (layout aware).
        key: String,
        /// Name of the key itself: what it is without Shift, Ctrl or AltGr. The same on press and release, which
        /// `key` is not (Shift let go in between, no character on release).
        base: String,
        /// The key's name with only Shift as it is held (`?` for Shift+/), also inside a Ctrl chord (key down only).
        symbol: Option<String>,
        /// The accent of a dead key (key down only).
        dead: Option<char>,
        /// Character produced (key down only).
        text: Option<String>,
        /// Key pressed (false = released).
        down: bool,
        /// Modifiers held besides this key.
        modifiers: Vec<Modifier>,
        /// Injected by any software.
        injected: bool,
        /// Injected by AutoFlow itself.
        ours: bool,
    },
    /// Mouse button transition.
    Button {
        /// Button.
        button: MouseButton,
        /// Pressed.
        down: bool,
        /// X (physical).
        x: i32,
        /// Y (physical).
        y: i32,
        /// Injected by any software.
        injected: bool,
        /// Injected by AutoFlow itself.
        ours: bool,
    },
    /// Wheel notch(es); `delta` uses the Windows sign (positive = up / right).
    Wheel {
        /// Horizontal wheel.
        horizontal: bool,
        /// Delta (120 per notch).
        delta: i32,
        /// X (physical).
        x: i32,
        /// Y (physical).
        y: i32,
        /// Injected by any software.
        injected: bool,
        /// Injected by AutoFlow itself.
        ours: bool,
    },
    /// Pointer position, sent only while a sink asked for moves ([`want_moves`]).
    Move {
        /// X (physical).
        x: i32,
        /// Y (physical).
        y: i32,
        /// Injected by any software.
        injected: bool,
        /// Injected by AutoFlow itself.
        ours: bool,
    },
}

/// Pointer moves are dispatched only while this is set (a gesture being drawn): every mouse move
/// of the whole system passes through the hook, so it stays a single atomic load otherwise.
static WANT_MOVES: AtomicBool = AtomicBool::new(false);

/// Starts or stops dispatching [`RawEvent::Move`].
pub fn want_moves(on: bool) {
    WANT_MOVES.store(on, Ordering::SeqCst);
}

/// Receives hook events; returning `true` swallows the event.
pub trait HookSink: Send + Sync {
    /// Called on the hook thread. Must return within a few milliseconds.
    fn on_event(&self, e: &RawEvent) -> bool;
}

type Sinks = Vec<(&'static str, Arc<dyn HookSink>)>;

static SINKS: RwLock<Sinks> = RwLock::new(Vec::new());
static CAPS_ON: AtomicBool = AtomicBool::new(false);
/// CapsLock is physically down: a held key auto-repeats WM_KEYDOWN while Windows toggles the lock only once.
static CAPS_DOWN: AtomicBool = AtomicBool::new(false);

/// Modifier keys a hand holds down, one bit each (see [`modifier_bit`]). `GetAsyncKeyState` also knows the ones AutoFlow
/// let go of or pressed itself, so it cannot say which to press again.
static BY_HAND: AtomicU32 = AtomicU32::new(0);

fn modifier_bit(vk: u32) -> u32 {
    match vk {
        0xA0..=0xA5 => 1 << (vk - 0xA0),
        0x10 => 1,
        0x11 => 1 << 2,
        0x12 => 1 << 4,
        0x5B => 1 << 6,
        0x5C => 1 << 7,
        _ => 0,
    }
}

/// A hand is on this modifier, whatever AutoFlow sent since. Known while the hooks run.
pub(crate) fn held_by_hand(m: Modifier) -> bool {
    let bits = match m {
        Modifier::Shift => 0b11,
        Modifier::Ctrl => 0b1100,
        Modifier::Alt => 0b11_0000,
        Modifier::Meta => 0b1100_0000,
    };
    BY_HAND.load(Ordering::SeqCst) & bits != 0
}

/// `GetTickCount` of the last event either hook was called for.
static LAST_SEEN: AtomicU32 = AtomicU32::new(0);
/// How often the hook thread checks that input still reaches it.
const WATCHDOG_MS: u32 = 10_000;

fn seen_now() {
    // SAFETY: no preconditions.
    LAST_SEEN.store(unsafe { GetTickCount() }, Ordering::Relaxed);
}

/// The system got input clearly later than the hooks did. Windows removes a hook that answered too
/// late without telling the app ("there is no way for the application to know"), and remaps, gestures
/// and recording would be dead until a restart. Input the hooks never see (touch, an elevated window)
/// also looks like this; reinstalling is harmless then. Tick counts wrap after 49 days.
fn missed_input(last_input: u32, last_seen: u32) -> bool {
    let late = last_input.wrapping_sub(last_seen);
    late > 1000 && late < u32::MAX / 2
}

/// The two installed hooks, removed on drop. Lives on the hook thread.
struct Installed {
    keyboard: HHOOK,
    mouse: HHOOK,
}

impl Installed {
    fn new() -> Option<Self> {
        // SAFETY: the hook procedures live in this module for the whole process; the calling thread
        // pumps messages.
        unsafe {
            let module = GetModuleHandleW(None).ok().map(|m| ::windows::Win32::Foundation::HINSTANCE(m.0));
            let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0).ok()?;
            match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0) {
                Ok(mouse) => {
                    seen_now();
                    Some(Self { keyboard, mouse })
                }
                Err(_) => {
                    let _ignored = UnhookWindowsHookEx(keyboard);
                    None
                }
            }
        }
    }
}

impl Drop for Installed {
    fn drop(&mut self) {
        // SAFETY: handles from SetWindowsHookExW; removing one Windows already dropped just fails.
        unsafe {
            let _ignored = UnhookWindowsHookEx(self.keyboard);
            let _ignored = UnhookWindowsHookEx(self.mouse);
        }
    }
}

/// Reinstalls the hooks when input no longer reaches them. Returns whether it did.
fn revive(hooks: &mut Option<Installed>) -> bool {
    let mut last = LASTINPUTINFO { cbSize: u32::try_from(std::mem::size_of::<LASTINPUTINFO>()).unwrap_or(8), dwTime: 0 };
    // SAFETY: `last` is a valid out-param with its size set.
    let known = unsafe { GetLastInputInfo(&mut last) }.as_bool();
    if hooks.is_some() && !(known && missed_input(last.dwTime, LAST_SEEN.load(Ordering::Relaxed))) {
        return false;
    }
    // Old ones first: both sets installed at once would report an event twice.
    *hooks = None;
    *hooks = Installed::new();
    hooks.is_some()
}

struct HookThread {
    thread_id: u32,
    join: JoinHandle<()>,
}

static THREAD: Mutex<Option<HookThread>> = Mutex::new(None);

fn down(vk: i32) -> bool {
    // SAFETY: GetAsyncKeyState has no preconditions.
    let state = unsafe { GetAsyncKeyState(vk) };
    state < 0
}

pub(crate) fn held_modifiers(except_vk: u32) -> Vec<Modifier> {
    let mut m = Vec::new();
    let is = |group: &[u32]| group.contains(&except_vk);
    if !is(&[0x11, 0xA2, 0xA3]) && down(0x11) {
        m.push(Modifier::Ctrl);
    }
    if !is(&[0x12, 0xA4, 0xA5]) && down(0x12) {
        m.push(Modifier::Alt);
    }
    if !is(&[0x10, 0xA0, 0xA1]) && down(0x10) {
        m.push(Modifier::Shift);
    }
    if !is(&[0x5B, 0x5C]) && (down(0x5B) || down(0x5C)) {
        m.push(Modifier::Meta);
    }
    m
}

fn dispatch(e: &RawEvent) -> bool {
    let sinks = SINKS.read().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut swallow = false;
    for (_, s) in sinks.iter() {
        // The hook procs are `extern "system"`: a panic unwinding out of them aborts the process (and
        // with it every run and the emergency stop). A failing sink is skipped and never swallows input.
        swallow |= std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.on_event(e))).unwrap_or(false);
    }
    swallow
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    seen_now();
    if code == HC_ACTION as i32 {
        // SAFETY: for HC_ACTION, lparam points to a KBDLLHOOKSTRUCT owned by the system.
        let k = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let msg = u32::try_from(wparam.0).unwrap_or(0);
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        if is_down || is_up {
            let injected = k.flags.0 & LLKHF_INJECTED.0 != 0;
            let ours = injected && k.dwExtraInfo == INJECTED_MARKER;
            if k.vkCode == 0x14 {
                // Injected presses (a flow's `key` step, another remapper) change the real lock state too.
                if is_down && !CAPS_DOWN.swap(true, Ordering::SeqCst) {
                    CAPS_ON.fetch_xor(true, Ordering::SeqCst);
                } else if is_up {
                    CAPS_DOWN.store(false, Ordering::SeqCst);
                }
            }
            let bit = modifier_bit(k.vkCode);
            if bit != 0 && !ours {
                if is_down {
                    BY_HAND.fetch_or(bit, Ordering::SeqCst);
                } else {
                    BY_HAND.fetch_and(!bit, Ordering::SeqCst);
                }
            }
            // SAFETY: plain Win32 queries.
            let thread = unsafe { GetWindowThreadProcessId(GetForegroundWindow(), None) };
            let plain = |shift: bool| {
                let on_key = produced_text(k.vkCode, k.scanCode, shift, false, false, thread).map(Produced::symbol);
                key_name(k.vkCode, on_key.as_deref())
            };
            // Letters and digits by their key code: Ctrl+C is C on a Russian keyboard too, and the digit row is 1-0 on a
            // French one, as the editor stores them. The layout decides only what the other keys are.
            let base = if matches!(k.vkCode, 0x30..=0x39 | 0x41..=0x5A) { key_name(k.vkCode, None) } else { plain(false) };
            let (mut text, mut dead, mut symbol) = (None, None, None);
            if is_down {
                let shift = down(0x10);
                let altgr = down(0xA5) && down(0x11);
                if shift {
                    symbol = Some(plain(true));
                }
                let ctrl_chord = down(0x11) && !altgr;
                if !ctrl_chord {
                    match produced_text(k.vkCode, k.scanCode, shift, CAPS_ON.load(Ordering::SeqCst), altgr, thread) {
                        Some(Produced::Dead(c)) => dead = Some(c),
                        other => text = other.and_then(Produced::text),
                    }
                }
            }
            let e = RawEvent::Key {
                vk: k.vkCode,
                key: if text.is_some() { key_name(k.vkCode, text.as_deref()) } else { base.clone() },
                base,
                symbol,
                dead,
                text,
                down: is_down,
                modifiers: held_modifiers(k.vkCode),
                injected,
                ours,
            };
            if dispatch(&e) {
                return LRESULT(1);
            }
        }
    }
    // SAFETY: forwards to the next hook as required.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    seen_now();
    if code == HC_ACTION as i32 {
        let msg = u32::try_from(wparam.0).unwrap_or(0);
        if msg == WM_MOUSEMOVE && !WANT_MOVES.load(Ordering::Relaxed) {
            // SAFETY: forwards to the next hook as required.
            return unsafe { CallNextHookEx(None, code, wparam, lparam) };
        }
        // SAFETY: for HC_ACTION, lparam points to an MSLLHOOKSTRUCT owned by the system.
        let m = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let injected = m.flags & LLMHF_INJECTED != 0;
        let ours = injected && m.dwExtraInfo == INJECTED_MARKER;
        let hi = i16::from_ne_bytes(u16::try_from(m.mouseData >> 16).unwrap_or(0).to_ne_bytes());
        let (x, y) = (m.pt.x, m.pt.y);
        let button = |b: MouseButton, down: bool| Some(RawEvent::Button { button: b, down, x, y, injected, ours });
        let e = match msg {
            WM_LBUTTONDOWN => button(MouseButton::Left, true),
            WM_LBUTTONUP => button(MouseButton::Left, false),
            WM_RBUTTONDOWN => button(MouseButton::Right, true),
            WM_RBUTTONUP => button(MouseButton::Right, false),
            WM_MBUTTONDOWN => button(MouseButton::Middle, true),
            WM_MBUTTONUP => button(MouseButton::Middle, false),
            WM_XBUTTONDOWN | WM_XBUTTONUP => {
                let b = if hi == 2 { MouseButton::X2 } else { MouseButton::X1 };
                button(b, msg == WM_XBUTTONDOWN)
            }
            WM_MOUSEMOVE => Some(RawEvent::Move { x, y, injected, ours }),
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                Some(RawEvent::Wheel { horizontal: msg == WM_MOUSEHWHEEL, delta: i32::from(hi), x, y, injected, ours })
            }
            _ => None,
        };
        if let Some(e) = e {
            if dispatch(&e) {
                return LRESULT(1);
            }
        }
    }
    // SAFETY: forwards to the next hook as required.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

fn start_thread() -> Result<HookThread, String> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<u32, String>>();
    // SAFETY: reads the toggle state once to seed CapsLock tracking.
    CAPS_ON.store(unsafe { GetKeyState(0x14) } & 1 != 0, Ordering::SeqCst);
    let held = [0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C].into_iter().filter(|vk| down(*vk));
    BY_HAND.store(held.map(|vk| modifier_bit(u32::try_from(vk).unwrap_or(0))).sum(), Ordering::SeqCst);
    let join = std::thread::Builder::new()
        .name("autoflow-hooks".into())
        .spawn(move || {
            // SAFETY: hooks are installed, pumped and removed on this thread.
            unsafe {
                let mut msg = MSG::default();
                let _has = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
                let mut hooks = Installed::new();
                if hooks.is_none() {
                    let _sent = ready_tx.send(Err("Windows refused to install the input hooks".into()));
                    return;
                }
                let _sent = ready_tx.send(Ok(GetCurrentThreadId()));
                // A thread timer: ends with the thread.
                let _timer = SetTimer(None, 0, WATCHDOG_MS, None);
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    if msg.message == WM_TIMER {
                        let _revived = revive(&mut hooks);
                    }
                }
            }
        })
        .map_err(|e| format!("cannot start the hook thread: {e}"))?;
    let thread_id = ready_rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "hook thread did not start".to_owned())??;
    Ok(HookThread { thread_id, join })
}

/// Registers (or replaces) a sink and makes sure the hooks are running.
///
/// Lock order: `THREAD`, then `SINKS` (never the other way round). Holding `THREAD` for the whole
/// call keeps a concurrent [`remove_sink`] from stopping the thread right after this sink was added.
pub fn add_sink(name: &'static str, sink: Arc<dyn HookSink>) -> Result<(), String> {
    let mut t = THREAD.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    {
        let mut sinks = SINKS.write().unwrap_or_else(std::sync::PoisonError::into_inner);
        sinks.retain(|(n, _)| *n != name);
        sinks.push((name, sink));
    }
    if t.is_none() {
        match start_thread() {
            Ok(h) => *t = Some(h),
            Err(e) => {
                SINKS.write().unwrap_or_else(std::sync::PoisonError::into_inner).retain(|(n, _)| *n != name);
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Removes a sink; the hooks stop when none remain.
///
/// Lock order: `THREAD`, then `SINKS` (see [`add_sink`]). The emptiness check and the stop happen
/// under `THREAD`, so a sink added meanwhile always finds the thread running.
pub fn remove_sink(name: &'static str) {
    let mut t = THREAD.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let empty = {
        let mut sinks = SINKS.write().unwrap_or_else(std::sync::PoisonError::into_inner);
        sinks.retain(|(n, _)| *n != name);
        sinks.is_empty()
    };
    if empty {
        if let Some(h) = t.take() {
            // SAFETY: asks the hook thread's loop to exit; it unhooks itself. The hook thread never
            // takes `THREAD`, so joining while holding it cannot deadlock (`SINKS` is released).
            let _ignored = unsafe { PostThreadMessageW(h.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
            let _joined = h.join.join();
        }
    }
}

/// Milliseconds since an instant, saturating.
pub(crate) fn ms_since(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missed_input_ignores_small_gaps_and_wraps() {
        assert!(!missed_input(5_000, 5_000));
        assert!(!missed_input(5_900, 5_000), "the hook call and the input stamp are not simultaneous");
        assert!(!missed_input(4_000, 9_000), "the hooks saw something later");
        assert!(missed_input(9_000, 5_000));
        assert!(missed_input(2_000, u32::MAX - 500), "across the tick count wrap");
        assert!(!missed_input(u32::MAX - 500, 2_000));
    }

    #[test]
    #[ignore = "installs global hooks and injects input; run explicitly with --ignored on a desktop"]
    fn hooks_windows_dropped_come_back() {
        let mut msg = MSG::default();
        let mut hooks = Installed::new();
        assert!(hooks.is_some());
        assert!(!revive(&mut hooks), "working hooks are left alone");
        let old = hooks.as_ref().map(|h| (h.keyboard, h.mouse)).unwrap_or_default();
        // What Windows does after a timeout.
        // SAFETY: handles installed above on this thread.
        unsafe {
            let _ignored = UnhookWindowsHookEx(old.0);
            let _ignored = UnhookWindowsHookEx(old.1);
        }
        std::thread::sleep(Duration::from_millis(1500));
        let move_by = |d: i32| {
            // SAFETY: plain pointer move; the pump lets the hook thread (this one) be called.
            unsafe {
                use ::windows::Win32::UI::Input::KeyboardAndMouse::{mouse_event, MOUSEEVENTF_MOVE};
                mouse_event(MOUSEEVENTF_MOVE, d, d, 0, 0);
            }
        };
        move_by(3);
        std::thread::sleep(Duration::from_millis(100));
        assert!(revive(&mut hooks), "dead hooks are reinstalled");
        LAST_SEEN.store(0, Ordering::Relaxed);
        let sender = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            move_by(-3);
        });
        let until = Instant::now() + Duration::from_millis(600);
        while Instant::now() < until {
            // SAFETY: pumps this thread's messages so the hook can be called.
            let _any = unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE) };
            std::thread::sleep(Duration::from_millis(5));
        }
        let _joined = sender.join();
        assert_ne!(LAST_SEEN.load(Ordering::Relaxed), 0, "the new hooks see input");
    }
}
