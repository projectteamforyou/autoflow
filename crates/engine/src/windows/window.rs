//! Top-level window lookup (`EnumWindows`) and window operations.

use super::input;
use super::keymap::KeySpec;
use super::process::{exe_name, foreground, same_app, window_pid, window_title};
use crate::actions::run_interruptible;
use crate::engine::{BackendError, ErrorCategory, RunControl};
use crate::schema::{Rect, WindowMatch, WindowOp};
use ::windows::core::BOOL;
use ::windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetShellWindow, GetWindowRect, IsIconic, IsWindowVisible, IsZoomed, PostMessageW,
    SetForegroundWindow, SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_MAXIMIZE, SW_MINIMIZE,
    SW_RESTORE, WM_CLOSE,
};
use std::time::{Duration, Instant};

/// The window (a handle as a number) is the one in front.
pub fn is_foreground(hwnd: isize) -> bool {
    // SAFETY: plain Win32 query.
    unsafe { GetForegroundWindow() }.0 as isize == hwnd
}

/// A visible top-level window.
#[derive(Debug, Clone)]
pub struct WindowInfo {
    /// Handle.
    pub hwnd: HWND,
    /// Title.
    pub title: String,
    /// Executable name.
    pub app: String,
}

unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
    // SAFETY: `data` is the `&mut Vec<HWND>` passed by `windows()` during the synchronous call.
    let out = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
    // SAFETY: plain Win32 query on a handle provided by EnumWindows.
    if unsafe { IsWindowVisible(hwnd) }.as_bool() {
        out.push(hwnd);
    }
    BOOL(1)
}

#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(hwnd: HWND, attribute: u32, value: *mut std::ffi::c_void, size: u32) -> i32;
}

/// "Visible" but not on screen: a suspended Store app (Settings, Calculator…) that Windows keeps
/// around hidden, or a window on another virtual desktop.
fn cloaked(hwnd: HWND) -> bool {
    const DWMWA_CLOAKED: u32 = 14;
    let mut value = 0u32;
    // SAFETY: `value` is a DWORD out-param of the size passed, as DWMWA_CLOAKED requires.
    let hr = unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, std::ptr::addr_of_mut!(value).cast(), 4) };
    hr >= 0 && value != 0
}

/// Visible top-level windows with a title, in Z order (topmost first); cloaked ones come last, so a
/// match prefers a window the user can see.
pub fn windows() -> Vec<WindowInfo> {
    let mut handles: Vec<HWND> = Vec::new();
    // SAFETY: the callback only pushes into `handles`, which outlives the call.
    let _ok = unsafe { EnumWindows(Some(collect), LPARAM(std::ptr::addr_of_mut!(handles) as isize)) };
    handles.sort_by_cached_key(|h| cloaked(*h));
    handles
        .into_iter()
        .filter_map(|hwnd| {
            let title = window_title(hwnd);
            if title.is_empty() {
                return None;
            }
            let app = exe_name(window_pid(hwnd)).unwrap_or_default();
            Some(WindowInfo { hwnd, title, app })
        })
        .collect()
}

/// Distinct `(title, app)` pairs of the visible titled windows in Z order, at most `max` — what a
/// window picker offers (several windows of one app often share a title).
pub fn titles(max: usize) -> Vec<(String, String)> {
    let mut seen = std::collections::HashSet::new();
    windows().into_iter().map(|w| (w.title, w.app)).filter(|pair| seen.insert(pair.clone())).take(max).collect()
}

/// First window matching a title substring (case-insensitive) and/or executable name.
pub fn find(m: &WindowMatch) -> Option<WindowInfo> {
    let title = m.title.as_deref().map(str::to_lowercase).filter(|t| !t.is_empty());
    let app = m.app.as_deref().filter(|a| !a.trim().is_empty());
    if title.is_none() && app.is_none() {
        return None;
    }
    windows()
        .into_iter()
        .find(|w| title.as_ref().map_or(true, |t| w.title.to_lowercase().contains(t)) && app.map_or(true, |a| same_app(&w.app, a)))
}

/// `windowActive()`: the window in front is of the program `q` or has it in its title, ignoring case.
pub fn is_active(q: &str) -> bool {
    foreground().is_some_and(|(app, title)| in_title(&title, &q.to_lowercase()) || is_app(&app, q))
}

/// `windowOpen()`: the same for any window the user could look at, also behind others or minimized. Not for the
/// desktop itself (a window of explorer.exe), nor for one that Windows hides: a Store app that was closed but is still there,
/// and what is on another virtual desktop.
pub fn is_open(q: &str) -> bool {
    let mut handles: Vec<HWND> = Vec::new();
    // SAFETY: as in `windows()`; GetShellWindow has no preconditions.
    let desktop = unsafe {
        let _ok = EnumWindows(Some(collect), LPARAM(std::ptr::addr_of_mut!(handles) as isize));
        GetShellWindow()
    };
    let q_title = q.to_lowercase();
    // Asked every 50 ms: the program is only looked up where the title is not enough, and once for each process.
    let mut apps = std::collections::HashMap::new();
    handles.into_iter().filter(|h| *h != desktop).any(|hwnd| {
        let title = window_title(hwnd);
        if title.is_empty() {
            return false;
        }
        let matches = in_title(&title, &q_title) || {
            let pid = window_pid(hwnd);
            *apps.entry(pid).or_insert_with(|| exe_name(pid).is_some_and(|app| is_app(&app, q)))
        };
        matches && !cloaked(hwnd)
    })
}

fn in_title(title: &str, lower: &str) -> bool {
    title.to_lowercase().contains(lower)
}

fn is_app(app: &str, q: &str) -> bool {
    !app.is_empty() && same_app(app, q)
}

/// Waits up to `timeout` for a matching window (apps launched just before take a moment).
pub fn wait_for(m: &WindowMatch, timeout: Duration, control: &RunControl) -> Result<WindowInfo, BackendError> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(w) = find(m) {
            return Ok(w);
        }
        if Instant::now() >= deadline {
            let what = [m.title.as_deref().map(|t| format!("title \"{t}\"")), m.app.as_deref().map(|a| format!("app {a}"))]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(", ");
            return Err(BackendError::new(ErrorCategory::Target, format!("window not found ({what})")));
        }
        input::pause(100, control)?;
    }
}

/// Brings a window to the foreground (restoring it when minimized).
pub fn focus(hwnd: HWND) -> Result<(), BackendError> {
    // SAFETY: plain Win32 calls on a window handle.
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _was_visible = ShowWindow(hwnd, SW_RESTORE);
        }
        if SetForegroundWindow(hwnd).as_bool() {
            return Ok(());
        }
    }
    // Foreground lock: a synthetic Alt tap grants this process the right to switch windows.
    let alt = KeySpec { vk: 0x12, extended: false, implied: [false; 3] };
    input::key_press(alt, &[])?;
    // SAFETY: as above.
    if unsafe { SetForegroundWindow(hwnd) }.as_bool() {
        Ok(())
    } else {
        Err(BackendError::new(ErrorCategory::Permission, "Windows refused to switch to the window"))
    }
}

#[allow(clippy::cast_possible_truncation)]
fn px(v: f64) -> i32 {
    v.round().clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32
}

/// Applies a window step.
///
/// The window is changed on a helper thread raced against the run's stop signal and the step deadline:
/// `ShowWindow` and `SetWindowPos` wait for the thread that owns the window, so a target app that is
/// not responding would otherwise block the run (Stop included) for as long as it hangs.
pub fn apply(op: WindowOp, m: &WindowMatch, rect: Option<&Rect>, control: &RunControl) -> Result<(), BackendError> {
    let w = wait_for(m, Duration::from_secs(5), control)?;
    let (hwnd, rect) = (w.hwnd.0 as isize, rect.copied());
    run_interruptible(control, move || apply_to(HWND(hwnd as *mut _), op, rect.as_ref()))
}

fn size_of(hwnd: HWND) -> Option<(i32, i32)> {
    let mut r = RECT::default();
    // SAFETY: `r` is a valid out-param.
    unsafe { GetWindowRect(hwnd, &mut r) }.ok().map(|()| (r.right - r.left, r.bottom - r.top))
}

fn apply_to(hwnd: HWND, op: WindowOp, rect: Option<&Rect>) -> Result<(), BackendError> {
    let need_rect = || rect.ok_or_else(|| BackendError::new(ErrorCategory::Validation, "rect is required for move/resize"));
    // SAFETY: plain Win32 calls on a window handle obtained from EnumWindows.
    unsafe {
        match op {
            WindowOp::Focus => return focus(hwnd),
            WindowOp::Minimize => {
                let _prev = ShowWindow(hwnd, SW_MINIMIZE);
            }
            WindowOp::Maximize => {
                let _prev = ShowWindow(hwnd, SW_MAXIMIZE);
            }
            WindowOp::Restore => {
                let _prev = ShowWindow(hwnd, SW_RESTORE);
            }
            WindowOp::Close => {
                PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0))
                    .map_err(|e| BackendError::action(format!("cannot close the window: {e}")))?;
            }
            WindowOp::Move | WindowOp::Resize => {
                let r = need_rect()?;
                if IsZoomed(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                    let _prev = ShowWindow(hwnd, SW_RESTORE);
                    // Minimized while maximized: the first restore only brings the maximized window back.
                    if IsZoomed(hwnd).as_bool() {
                        let _prev = ShowWindow(hwnd, SW_RESTORE);
                    }
                }
                let mut cur = RECT::default();
                GetWindowRect(hwnd, &mut cur).map_err(|e| BackendError::action(format!("cannot read window bounds: {e}")))?;
                let (x, y, cx, cy, flags) = if op == WindowOp::Move {
                    // A move step with a size also resizes (window-layout template).
                    let sized = r.w > 0.0 && r.h > 0.0;
                    let flags = if sized { SWP_NOZORDER | SWP_NOACTIVATE } else { SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE };
                    (px(r.x), px(r.y), px(r.w), px(r.h), flags)
                } else {
                    (cur.left, cur.top, px(r.w), px(r.h), SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE)
                };
                let place = || {
                    SetWindowPos(hwnd, None, x, y, cx, cy, flags).map_err(|e| BackendError::action(format!("cannot move the window: {e}")))
                };
                place()?;
                // A window that lands on a monitor with another scale resizes itself (WM_DPICHANGED); once
                // it is there, the same call gives it the requested size.
                if !flags.contains(SWP_NOSIZE) && size_of(hwnd).is_some_and(|s| s != (cx, cy)) {
                    place()?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::windows::core::w;
    use ::windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, GetForegroundWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    #[test]
    fn a_program_is_its_file_name_and_a_title_any_part() {
        assert!(is_app("Notepad.exe", "notepad") && is_app("notepad.exe", " NOTEPAD.EXE "));
        assert!(!is_app("notepad.exe", "note") && !is_app("", ".exe") && !is_app("notepad.exe", ".exe"));
        assert!(in_title("Order 12 - SHOP", "shop"));
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetProcessWindowStation() -> isize;
        fn GetUserObjectInformationW(object: isize, index: i32, info: *mut [u32; 3], length: u32, needed: *mut u32) -> i32;
    }

    /// This process has a desktop that somebody can see (not that of a service).
    fn on_a_screen() -> bool {
        const UOI_FLAGS: i32 = 1;
        const WSF_VISIBLE: u32 = 1;
        // USEROBJECTFLAGS: fInherit, fReserved, dwFlags.
        let mut flags = [0u32; 3];
        let mut needed = 0u32;
        // SAFETY: `flags` has the 12 bytes of USEROBJECTFLAGS; the station's handle needs no closing.
        let ok = unsafe { GetUserObjectInformationW(GetProcessWindowStation(), UOI_FLAGS, &mut flags, 12, &mut needed) };
        ok != 0 && flags[2] & WSF_VISIBLE != 0
    }

    #[test]
    fn sees_an_open_window_and_that_it_closed() {
        let title = "AutoFlow window test 7f3a";
        assert!(!is_open(title) && !is_active(title));
        // SAFETY: a plain window of a system class, on this thread, destroyed below.
        let made = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("AutoFlow window test 7f3a"),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                0,
                0,
                200,
                100,
                None,
                None,
                None,
                None,
            )
        };
        // A runner without a desktop (a service) cannot make one: nothing to look at there.
        let Ok(hwnd) = made else {
            eprintln!("skipped: no window can be made here");
            return;
        };
        let exe = std::env::current_exe().expect("exe");
        let (file, stem) = (exe.file_name().unwrap_or_default().to_string_lossy(), exe.file_stem().unwrap_or_default().to_string_lossy());
        // A runner that is a service may make one, but on a desktop that nobody sees: Windows keeps it hidden, so it is not
        // "open". Only there, and only when that is what Windows says of this very window.
        // SAFETY: a plain query on the window of this test.
        let hidden = !unsafe { IsWindowVisible(hwnd) }.as_bool() || cloaked(hwnd);
        if hidden && !on_a_screen() {
            assert!(!is_open(title), "a hidden window is not open");
            // SAFETY: as above.
            unsafe { DestroyWindow(hwnd) }.expect("closed");
            eprintln!("skipped: windows are not shown here");
            return;
        }
        for q in ["WINDOW test 7F3A", &*file, &*stem, &stem.to_uppercase()] {
            assert!(is_open(q), "{q:?} is open; hidden: {hidden}, on a screen: {}, listed: {:?}", on_a_screen(), titles(50));
        }
        assert!(!is_open("window test 7f3b"));
        let started = Instant::now();
        for _ in 0..100 {
            assert!(!is_open("window test 7f3b"));
        }
        assert!(started.elapsed() < Duration::from_secs(2), "cheap enough to ask every 50 ms: {:?}", started.elapsed());
        // SAFETY: plain calls on the window of this test. A desktop without a window manager may not put it in front: then nothing is said about it.
        let front = unsafe {
            let _asked = SetForegroundWindow(hwnd);
            GetForegroundWindow() == hwnd
        };
        if front {
            assert!(is_active("window test 7f3a") && is_active(&stem) && !is_active("window test 7f3b"));
        }
        // SAFETY: as above.
        unsafe { DestroyWindow(hwnd) }.expect("closed");
        assert!(!is_open(title) && !is_active(title));
    }
}
