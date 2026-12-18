//! Mouse gestures on Windows: strokes drawn while a button (right by default) is held start flows.
//!
//! - The hook sink asks the platform-independent [`Machine`] what to do with each press, pointer
//!   move and release. A press is held back only when a flow could use it (right button + these
//!   modifiers in this app); everything else goes straight through, untouched.
//! - A press that never moves past the start threshold is re-sent as an ordinary click (so the
//!   context menu still opens); one held still for [`crate::gesture::HOLD_MS`] is re-sent as a
//!   press (right-drag still works). A recognised gesture swallows the release (no context menu)
//!   and starts its flow; an unrecognised one gives the click back.
//! - Pointer moves are only dispatched by the hook while a press is tracked.
//! - Re-sent input is stamped with `INJECTED_MARKER`, so neither this sink nor Keyforge sees it again.
//! - Never in AutoFlow's own windows, excluded apps (remote desktops, VMs), full-screen apps (by
//!   default) or apps running as administrator (Windows keeps a non-elevated app's input away from
//!   them; AutoFlow never elevates).
//! - Dropping the service unregisters the sink; the hooks stop when no sink remains.

use super::hooks::{self, HookSink, RawEvent};
use super::{input, process, screen, wide};
use crate::gesture::{Binding, Effect, GestureSettings, Machine, Report, Target};
use ::windows::core::PCWSTR;
use ::windows::Win32::Foundation::{CloseHandle, COLORREF, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use ::windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, GetMonitorInfoW, InvalidateRect,
    MonitorFromPoint, MonitorFromWindow, Polyline, RoundRect, SelectObject, SetBkMode, SetTextColor, CLEARTYPE_QUALITY,
    CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DT_CALCRECT, DT_NOPREFIX, DT_SINGLELINE, FW_SEMIBOLD, HGDIOBJ, MONITORINFO,
    MONITOR_DEFAULTTONEAREST, OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, TRANSPARENT,
};
use ::windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use ::windows::Win32::System::LibraryLoader::GetModuleHandleW;
use ::windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use ::windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetAncestor, GetClassNameW, GetMessageW, GetWindowLongW,
    GetWindowRect, KillTimer, PostMessageW, PostQuitMessage, RegisterClassExW, SetLayeredWindowAttributes, SetTimer, SetWindowPos,
    ShowWindow, TranslateMessage, WindowFromPoint, GA_ROOT, GWL_STYLE, HTTRANSPARENT, HWND_TOPMOST, LWA_COLORKEY, MSG, SWP_NOACTIVATE,
    SW_HIDE, SW_SHOWNOACTIVATE, WM_APP, WM_CLOSE, WM_DESTROY, WM_NCHITTEST, WM_PAINT, WM_TIMER, WNDCLASSEXW, WS_CAPTION, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SINK: &str = "gestures";
const VK_ESCAPE: u32 = 0x1B;
/// How long the app name / elevation of a process id is trusted.
const TARGET_TTL: Duration = Duration::from_secs(10);

/// Host callbacks (called on the gesture worker thread, never on the hook thread).
pub trait GestureHost: Send + Sync {
    /// A gesture matched this flow.
    fn fire(&self, flow_id: &str);
    /// Diagnostics: a recognition, an unmatched gesture, a skip.
    fn report(&self, report: &Report);
}

/// Per process id: when it was looked up, its executable name, whether it runs elevated.
type TargetCache = HashMap<u32, (Instant, Option<String>, bool)>;

enum Work {
    Effects(Vec<Effect>),
    Quit,
}

struct Shared {
    machine: Mutex<Machine>,
    started: Instant,
    tx: mpsc::Sender<Work>,
    host: Arc<dyn GestureHost>,
    targets: Mutex<TargetCache>,
    trail: Trail,
}

impl Shared {
    fn machine(&self) -> MutexGuard<'_, Machine> {
        self.machine.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn now(&self) -> u64 {
        hooks::ms_since(self.started)
    }

    /// Trail effects are drawn right away (posting is cheap); the rest goes to the worker.
    fn dispatch(&self, effects: Vec<Effect>) {
        let mut rest = Vec::new();
        for e in effects {
            match e {
                Effect::TrailBegin(x, y) => self.trail.begin(x, y),
                Effect::TrailPoint(x, y) => self.trail.point(x, y),
                Effect::TrailEnd { label, ok } => self.trail.end(label, ok),
                other => rest.push(other),
            }
        }
        // Always wake the worker while something is in progress: it runs the hold/max timers.
        let _sent = self.tx.send(Work::Effects(rest));
    }

    fn target_at(&self, x: i32, y: i32) -> Target {
        // SAFETY: plain Win32 queries on window handles that may vanish (they then return null / fail).
        let root = unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) };
        if root.is_invalid() || root.0 as isize == TRAIL_HWND.load(Ordering::Relaxed) {
            return Target::default();
        }
        let pid = process::window_pid(root);
        // SAFETY: no preconditions.
        let own = pid == unsafe { GetCurrentProcessId() };
        let (app, elevated) = {
            let mut cache = self.targets.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            match cache.get(&pid) {
                Some((at, app, elevated)) if at.elapsed() < TARGET_TTL => (app.clone(), *elevated),
                _ => {
                    let app = process::exe_name(pid);
                    let elevated = !own && pid != 0 && is_elevated(pid) && !self_elevated();
                    if cache.len() > 256 {
                        cache.clear();
                    }
                    cache.insert(pid, (Instant::now(), app.clone(), elevated));
                    (app, elevated)
                }
            }
        };
        Target { app, own, fullscreen: is_fullscreen(root), elevated }
    }
}

/// Whether a process runs elevated. A process AutoFlow cannot inspect (protected, other session)
/// counts as elevated: its input is out of reach either way.
fn is_elevated(pid: u32) -> bool {
    // SAFETY: the handles are closed before returning; the out-params are valid.
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return true };
        let elevated = token_elevated(process).unwrap_or(true);
        let _closed = CloseHandle(process);
        elevated
    }
}

fn token_elevated(process: HANDLE) -> Option<bool> {
    let mut token = HANDLE::default();
    // SAFETY: `token` is a valid out-param and is closed below.
    unsafe {
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let mut e = TOKEN_ELEVATION::default();
        let mut len = 0u32;
        let size = u32::try_from(std::mem::size_of::<TOKEN_ELEVATION>()).unwrap_or(4);
        let ok = GetTokenInformation(token, TokenElevation, Some(std::ptr::from_mut(&mut e).cast()), size, &mut len).is_ok();
        let _closed = CloseHandle(token);
        ok.then_some(e.TokenIsElevated != 0)
    }
}

/// AutoFlow itself runs as administrator (then elevated apps are reachable).
fn self_elevated() -> bool {
    static SELF: OnceLock<bool> = OnceLock::new();
    // SAFETY: the pseudo handle needs no closing.
    *SELF.get_or_init(|| token_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false))
}

/// A borderless window covering its whole monitor (games, video players, slideshows). The desktop
/// itself (Progman / WorkerW) also covers the monitor and is not full screen.
fn is_fullscreen(root: HWND) -> bool {
    let mut r = RECT::default();
    let mut info = MONITORINFO { cbSize: u32::try_from(std::mem::size_of::<MONITORINFO>()).unwrap_or(40), ..Default::default() };
    // SAFETY: valid out-params; the handle may be stale (the calls then fail).
    unsafe {
        if GetWindowRect(root, &mut r).is_err() {
            return false;
        }
        if !GetMonitorInfoW(MonitorFromWindow(root, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() {
            return false;
        }
        let style = u32::from_ne_bytes(GetWindowLongW(root, GWL_STYLE).to_ne_bytes());
        if style & WS_CAPTION.0 == WS_CAPTION.0 {
            return false;
        }
        let mut class = [0u16; 32];
        let n = usize::try_from(GetClassNameW(root, &mut class)).unwrap_or(0).min(class.len());
        let class = String::from_utf16_lossy(&class[..n]);
        if class == "Progman" || class == "WorkerW" {
            return false;
        }
    }
    let m = info.rcMonitor;
    r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
}

/// Display scale at a point (1.0 = 96 DPI).
fn scale_at(x: i32, y: i32) -> f64 {
    let (mut dx, mut dy) = (96u32, 96u32);
    // SAFETY: valid out-params.
    let ok = unsafe { GetDpiForMonitor(MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, &mut dx, &mut dy) }
        .is_ok();
    if ok && dx > 0 {
        f64::from(dx) / 96.0
    } else {
        1.0
    }
}

struct Sink(Arc<Shared>);

impl HookSink for Sink {
    fn on_event(&self, e: &RawEvent) -> bool {
        let s = &self.0;
        match e {
            // Input injected by other software (on-screen keyboards, remote tools) never draws gestures.
            RawEvent::Button { injected: true, .. } | RawEvent::Move { injected: true, .. } | RawEvent::Key { injected: true, .. } => false,
            RawEvent::Button { button, down: true, x, y, .. } => {
                let modifiers = hooks::held_modifiers(0);
                if !s.machine().wants(*button, &modifiers) {
                    // A press nobody draws with may still end one in progress (the same button again).
                    return false;
                }
                // Looked up outside the machine lock: a few cheap Win32 calls, cached per process.
                let target = s.target_at(*x, *y);
                let scale = scale_at(*x, *y);
                let now = s.now();
                let (swallow, effects, tracking) = {
                    let mut m = s.machine();
                    let (swallow, effects) = m.down(*button, &modifiers, *x, *y, scale, &target, now);
                    (swallow, effects, m.tracking())
                };
                hooks::want_moves(tracking);
                s.dispatch(effects);
                swallow
            }
            RawEvent::Button { button, down: false, .. } => {
                let (swallow, effects, tracking, busy) = {
                    let mut m = s.machine();
                    if !m.busy() {
                        return false;
                    }
                    let (swallow, effects) = m.up(*button);
                    (swallow, effects, m.tracking(), m.busy())
                };
                hooks::want_moves(tracking);
                if !effects.is_empty() || !busy {
                    s.dispatch(effects);
                }
                swallow
            }
            RawEvent::Move { x, y, .. } => {
                let effects = s.machine().moved(*x, *y);
                if !effects.is_empty() {
                    s.dispatch(effects);
                }
                false
            }
            // Esc with a modifier held (Ctrl+Alt+Esc is the default emergency stop) is never ours.
            RawEvent::Key { vk: VK_ESCAPE, down: true, modifiers, .. } if modifiers.is_empty() => {
                let (swallow, effects) = s.machine().escape();
                if swallow {
                    hooks::want_moves(false);
                    s.dispatch(effects);
                }
                swallow
            }
            _ => false,
        }
    }
}

fn worker(shared: &Arc<Shared>, rx: &mpsc::Receiver<Work>) {
    loop {
        let busy = shared.machine().busy();
        let work = if busy {
            match rx.recv_timeout(Duration::from_millis(40)) {
                Ok(w) => Some(w),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        } else {
            match rx.recv() {
                Ok(w) => Some(w),
                Err(_) => return,
            }
        };
        match work {
            Some(Work::Quit) => return,
            Some(Work::Effects(list)) => run_effects(shared, list),
            None => {}
        }
        let (effects, tracking) = {
            let now = shared.now();
            let mut m = shared.machine();
            (m.tick(now), m.tracking())
        };
        if !effects.is_empty() {
            hooks::want_moves(tracking);
            run_effects(shared, effects);
        }
    }
}

fn run_effects(shared: &Arc<Shared>, list: Vec<Effect>) {
    for e in list {
        match e {
            Effect::ReplayDown(b) => {
                let _sent = input::button(b, false);
                let more = shared.machine().down_replayed();
                run_effects(shared, more);
            }
            Effect::ReplayUp(b) => {
                let _sent = input::button(b, true);
            }
            Effect::ReplayClick { button, x, y } => {
                let _sent = input::click_at(button, x, y);
            }
            Effect::Fire(flow_id) => shared.host.fire(&flow_id),
            Effect::Report(r) => shared.host.report(&r),
            Effect::TrailBegin(x, y) => shared.trail.begin(x, y),
            Effect::TrailPoint(x, y) => shared.trail.point(x, y),
            Effect::TrailEnd { label, ok } => shared.trail.end(label, ok),
        }
    }
}

/// Mouse gestures while alive; dropping it removes the sink (and the hooks, if nothing else uses them).
pub struct GestureService {
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
}

impl GestureService {
    /// Starts with no bindings; call [`GestureService::configure`].
    pub fn start(host: Arc<dyn GestureHost>) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            machine: Mutex::new(Machine::default()),
            started: Instant::now(),
            tx,
            host,
            targets: Mutex::new(HashMap::new()),
            trail: Trail::default(),
        });
        let w = Arc::clone(&shared);
        let worker = std::thread::Builder::new()
            .name("autoflow-gestures".into())
            .spawn(move || worker(&w, &rx))
            .map_err(|e| format!("cannot start the gesture thread: {e}"))?;
        Ok(GestureService { shared, worker: Some(worker) })
    }

    /// Applies bindings and settings. The mouse hook runs only while gestures are on and some
    /// flow uses one.
    pub fn configure(&self, bindings: Vec<Binding>, settings: GestureSettings) -> Result<(), String> {
        let active = settings.enabled && !bindings.is_empty();
        let trail = settings.trail;
        let leftover = {
            let mut m = self.shared.machine();
            if active {
                m.configure(bindings, settings)
            } else {
                // The hook goes away: a held-back press is given back as a whole click now (its
                // release will not be seen any more).
                let out = m.reset();
                let _none = m.configure(bindings, settings);
                out
            }
        };
        if !leftover.is_empty() {
            self.shared.dispatch(leftover);
        }
        if active && trail {
            self.shared.trail.ensure();
        } else {
            self.shared.trail.close();
        }
        if active {
            hooks::add_sink(SINK, Arc::new(Sink(Arc::clone(&self.shared))))
        } else {
            hooks::want_moves(false);
            hooks::remove_sink(SINK);
            Ok(())
        }
    }
}

impl Drop for GestureService {
    fn drop(&mut self) {
        hooks::want_moves(false);
        hooks::remove_sink(SINK);
        let _reset = self.shared.machine().reset();
        let _sent = self.shared.tx.send(Work::Quit);
        if let Some(w) = self.worker.take() {
            let _joined = w.join();
        }
        self.shared.trail.close();
    }
}

/* ------------------------------------------------------------------ trail overlay */

/// The overlay window, for [`Shared::target_at`] (it must never count as the app under the pointer).
static TRAIL_HWND: AtomicIsize = AtomicIsize::new(0);

const MSG_BEGIN: u32 = WM_APP + 1;
const MSG_POINT: u32 = WM_APP + 2;
const MSG_END: u32 = WM_APP + 3;
const TIMER_HIDE: usize = 1;
/// Colour keyed out by the layered window (everything painted in it is see-through).
const KEY: COLORREF = COLORREF(0x00FF_00FF);
const INK: COLORREF = COLORREF(0x00EB_6325); // #2563EB (BGR)
const INK_MISS: COLORREF = COLORREF(0x0080_7A71); // #717A80
const LABEL_TEXT: COLORREF = COLORREF(0x00FF_FFFF);

#[derive(Default)]
struct TrailState {
    points: Vec<POINT>,
    origin: (i32, i32),
    label: String,
    ok: bool,
    ending: bool,
    pen: i32,
    dirty: Option<RECT>,
}

#[derive(Default)]
struct Trail {
    state: Arc<Mutex<TrailState>>,
    thread: Mutex<Option<(isize, JoinHandle<()>)>>,
}

fn trail_state() -> &'static Mutex<Option<Arc<Mutex<TrailState>>>> {
    static S: Mutex<Option<Arc<Mutex<TrailState>>>> = Mutex::new(None);
    &S
}

impl Trail {
    fn lock(&self) -> MutexGuard<'_, TrailState> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Creates the overlay thread (called from `configure`, never from the hook thread: it waits
    /// for the window). The `thread` lock is not held while waiting: the hook thread takes it to
    /// post trail points, and a hook that stalls is removed by Windows.
    fn ensure(&self) {
        if self.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner).is_some() {
            return;
        }
        *trail_state().lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::clone(&self.state));
        let (tx, rx) = mpsc::channel::<isize>();
        let Ok(join) = std::thread::Builder::new().name("autoflow-gesture-trail".into()).spawn(move || run_overlay(&tx)) else { return };
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(h) if h != 0 => {
                let mut t = self.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if t.is_none() {
                    *t = Some((h, join));
                } else if let Some((kept, _)) = t.as_ref() {
                    // Another `ensure` won the race: close this second overlay (and point back to the kept one).
                    TRAIL_HWND.store(*kept, Ordering::Relaxed);
                    drop(t);
                    // SAFETY: asks our own overlay window to close; its thread then exits.
                    let _posted = unsafe { PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0)) };
                    let _joined = join.join();
                }
            }
            // No overlay (the window could not be created): gestures work without a trail.
            _ => drop(join),
        }
    }

    fn hwnd(&self) -> Option<HWND> {
        let t = self.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        t.as_ref().map(|(h, _)| HWND(*h as *mut _))
    }

    fn post(&self, msg: u32) {
        if let Some(h) = self.hwnd() {
            // SAFETY: posting to our own overlay window.
            let _posted = unsafe { PostMessageW(Some(h), msg, WPARAM(0), LPARAM(0)) };
        }
    }

    fn begin(&self, x: i32, y: i32) {
        let pen = (4.0 * scale_at(x, y)).round();
        {
            let mut s = self.lock();
            let v = screen::virtual_screen();
            s.origin = (v.left, v.top);
            s.points.clear();
            s.points.push(POINT { x: x - v.left, y: y - v.top });
            s.label.clear();
            s.ok = false;
            s.ending = false;
            #[allow(clippy::cast_possible_truncation)]
            {
                s.pen = (pen as i32).clamp(2, 16);
            }
            s.dirty = None;
        }
        self.post(MSG_BEGIN);
    }

    fn point(&self, x: i32, y: i32) {
        {
            let mut s = self.lock();
            if s.ending || s.points.is_empty() || s.points.len() >= 8000 {
                return;
            }
            let p = POINT { x: x - s.origin.0, y: y - s.origin.1 };
            let last = s.points[s.points.len() - 1];
            let pad = s.pen + 2;
            let seg = RECT {
                left: p.x.min(last.x) - pad,
                top: p.y.min(last.y) - pad,
                right: p.x.max(last.x) + pad,
                bottom: p.y.max(last.y) + pad,
            };
            s.dirty = Some(match s.dirty {
                Some(d) => RECT {
                    left: d.left.min(seg.left),
                    top: d.top.min(seg.top),
                    right: d.right.max(seg.right),
                    bottom: d.bottom.max(seg.bottom),
                },
                None => seg,
            });
            s.points.push(p);
        }
        self.post(MSG_POINT);
    }

    fn end(&self, label: String, ok: bool) {
        {
            let mut s = self.lock();
            if s.points.is_empty() {
                return;
            }
            s.label = label;
            s.ok = ok;
            s.ending = true;
        }
        self.post(MSG_END);
    }

    fn close(&self) {
        let t = self.thread.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some((h, join)) = t {
            // SAFETY: asks our own overlay window to close; its thread then exits.
            let _posted = unsafe { PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0)) };
            let _joined = join.join();
        }
        TRAIL_HWND.store(0, Ordering::Relaxed);
    }
}

fn with_state<R>(f: impl FnOnce(&mut TrailState) -> R) -> Option<R> {
    let arc = trail_state().lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()?;
    let mut s = arc.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    Some(f(&mut s))
}

fn paint(hwnd: HWND) {
    let mut ps = PAINTSTRUCT::default();
    // SAFETY: standard WM_PAINT handling on our own window; GDI objects are released before returning.
    unsafe {
        let hdc = BeginPaint(hwnd, &mut ps);
        let key = CreateSolidBrush(KEY);
        FillRect(hdc, &ps.rcPaint, key);
        let _deleted = DeleteObject(HGDIOBJ(key.0));
        let snapshot = with_state(|s| (s.points.clone(), s.label.clone(), s.ok, s.ending, s.pen));
        if let Some((points, label, ok, ending, width)) = snapshot {
            if points.len() > 1 {
                let pen = CreatePen(PS_SOLID, width, if ending && !ok { INK_MISS } else { INK });
                let old = SelectObject(hdc, HGDIOBJ(pen.0));
                let _drawn = Polyline(hdc, &points);
                SelectObject(hdc, old);
                let _deleted = DeleteObject(HGDIOBJ(pen.0));
            }
            if ending && !label.is_empty() {
                if let Some(&last) = points.last() {
                    draw_label(hdc, last, &label, ok, width);
                }
            }
        }
        let _ended = EndPaint(hwnd, &ps);
    }
}

/// The recognised arrows in a pill next to the pointer.
fn draw_label(hdc: ::windows::Win32::Graphics::Gdi::HDC, at: POINT, label: &str, ok: bool, pen: i32) {
    let face = wide("Segoe UI Symbol");
    let mut text: Vec<u16> = label.encode_utf16().collect();
    // SAFETY: GDI calls on a valid paint DC; the font is deleted before returning.
    unsafe {
        let font = CreateFontW(
            pen * 7,
            0,
            0,
            0,
            FW_SEMIBOLD.0.try_into().unwrap_or(600),
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            0,
            PCWSTR(face.as_ptr()),
        );
        let old_font = SelectObject(hdc, HGDIOBJ(font.0));
        let mut r = RECT::default();
        DrawTextW(hdc, &mut text, &mut r, DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX);
        let pad = pen * 3;
        let (w, h) = (r.right - r.left + pad * 2, r.bottom - r.top + pad);
        let left = at.x + pen * 6;
        let top = at.y - h / 2;
        let bg = CreateSolidBrush(if ok { INK } else { INK_MISS });
        let pen_obj = CreatePen(PS_SOLID, 1, if ok { INK } else { INK_MISS });
        let old_brush = SelectObject(hdc, HGDIOBJ(bg.0));
        let old_pen = SelectObject(hdc, HGDIOBJ(pen_obj.0));
        let _drawn = RoundRect(hdc, left, top, left + w, top + h, h, h);
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        let _deleted = DeleteObject(HGDIOBJ(bg.0));
        let _deleted = DeleteObject(HGDIOBJ(pen_obj.0));
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, LABEL_TEXT);
        let mut tr = RECT { left: left + pad, top: top + pad / 2, right: left + w - pad, bottom: top + h - pad / 2 };
        DrawTextW(hdc, &mut text, &mut tr, DT_SINGLELINE | DT_NOPREFIX);
        SelectObject(hdc, old_font);
        let _deleted = DeleteObject(HGDIOBJ(font.0));
    }
}

unsafe extern "system" fn trail_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let guarded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| trail_message(hwnd, msg)));
    match guarded {
        Ok(Some(r)) => r,
        // SAFETY: default handling for everything else (and after a panic, which never unwinds into Windows).
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn trail_message(hwnd: HWND, msg: u32) -> Option<LRESULT> {
    // SAFETY: every call below targets our own overlay window on its own thread.
    unsafe {
        match msg {
            WM_NCHITTEST => Some(LRESULT(HTTRANSPARENT as isize)),
            WM_PAINT => {
                paint(hwnd);
                Some(LRESULT(0))
            }
            MSG_BEGIN => {
                let _killed = KillTimer(Some(hwnd), TIMER_HIDE);
                let v = screen::virtual_screen();
                let _moved = SetWindowPos(hwnd, Some(HWND_TOPMOST), v.left, v.top, v.right - v.left, v.bottom - v.top, SWP_NOACTIVATE);
                let _ = InvalidateRect(Some(hwnd), None, false);
                let _shown = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                Some(LRESULT(0))
            }
            MSG_POINT => {
                if let Some(Some(r)) = with_state(|s| s.dirty.take()) {
                    let _ = InvalidateRect(Some(hwnd), Some(&r), false);
                }
                Some(LRESULT(0))
            }
            MSG_END => {
                let _ = InvalidateRect(Some(hwnd), None, false);
                SetTimer(Some(hwnd), TIMER_HIDE, 450, None);
                Some(LRESULT(0))
            }
            WM_TIMER => {
                let _killed = KillTimer(Some(hwnd), TIMER_HIDE);
                let _hidden = ShowWindow(hwnd, SW_HIDE);
                with_state(|s| {
                    s.points.clear();
                    s.label.clear();
                    s.ending = false;
                });
                Some(LRESULT(0))
            }
            WM_CLOSE => {
                let _destroyed = DestroyWindow(hwnd);
                Some(LRESULT(0))
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                Some(LRESULT(0))
            }
            _ => None,
        }
    }
}

fn run_overlay(ready: &mpsc::Sender<isize>) {
    let class = wide("AutoFlowGestureTrail");
    let v = screen::virtual_screen();
    // SAFETY: registers and creates a window owned by this thread, then pumps its messages.
    unsafe {
        let Ok(module) = GetModuleHandleW(PCWSTR::null()) else {
            let _sent = ready.send(0);
            return;
        };
        let instance = HINSTANCE(module.0);
        let wc = WNDCLASSEXW {
            cbSize: u32::try_from(std::mem::size_of::<WNDCLASSEXW>()).unwrap_or(80),
            lpfnWndProc: Some(trail_proc),
            hInstance: instance,
            lpszClassName: PCWSTR(class.as_ptr()),
            ..Default::default()
        };
        // Returns 0 when the class already exists (the overlay was closed and reopened), which is fine.
        let _atom = RegisterClassExW(&wc);
        let created = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            PCWSTR(class.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            v.left,
            v.top,
            v.right - v.left,
            v.bottom - v.top,
            None,
            None,
            Some(instance),
            None,
        );
        let Ok(hwnd) = created else {
            let _sent = ready.send(0);
            return;
        };
        if SetLayeredWindowAttributes(hwnd, KEY, 0, LWA_COLORKEY).is_err() {
            let _destroyed = DestroyWindow(hwnd);
            let _sent = ready.send(0);
            return;
        }
        TRAIL_HWND.store(hwnd.0 as isize, Ordering::Relaxed);
        let _sent = ready.send(hwnd.0 as isize);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            let _translated = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
