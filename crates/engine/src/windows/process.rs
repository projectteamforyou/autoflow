//! Process helpers: executable names, foreground app, running processes, power state.

use super::from_wide;
use ::windows::core::PWSTR;
use ::windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
use ::windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use ::windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use ::windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use ::windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, InternalGetWindowText, GA_ROOT,
};
use std::collections::HashSet;
use std::sync::OnceLock;

/// Executable file name (e.g. `msedge.exe`) of a process id.
pub fn exe_name(pid: u32) -> Option<String> {
    // SAFETY: the handle is closed before returning; the buffer is valid for the call.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = u32::try_from(buf.len()).unwrap_or(1024);
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _closed = CloseHandle(h);
        if !ok {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..usize::try_from(len).unwrap_or(0).min(buf.len())]);
        path.rsplit(['\\', '/']).next().map(str::to_owned)
    }
}

/// Window title.
///
/// `InternalGetWindowText` reads the stored caption without sending `WM_GETTEXT`. `GetWindowTextW`
/// sends that message when the window belongs to this process (the AutoFlow window, the monitor
/// numbers), which blocks until the window's thread answers: a run, the trigger watcher or Keyforge
/// would stall while the UI thread is busy, and a quit that joins Keyforge's watcher from the UI
/// thread could deadlock (the process would then stay alive and keep the single-instance lock).
pub fn window_title(hwnd: HWND) -> String {
    let mut buf = vec![0u16; 512];
    loop {
        // SAFETY: the buffer is valid for the call; the handle may be stale (the call then returns 0).
        let got = usize::try_from(unsafe { InternalGetWindowText(hwnd, &mut buf) }).unwrap_or(0).min(buf.len());
        // A full buffer may mean the title was cut: try once more with room for any title.
        if got + 1 < buf.len() || buf.len() >= 32_768 {
            return String::from_utf16_lossy(&buf[..got]);
        }
        buf = vec![0u16; 32_768];
    }
}

/// Process id owning a window.
pub fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    // SAFETY: `pid` is a valid out-param.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

/// Foreground window's executable name and title.
pub fn foreground() -> Option<(String, String)> {
    // SAFETY: plain Win32 call.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() {
        return None;
    }
    let app = exe_name(window_pid(hwnd)).unwrap_or_default();
    Some((app, window_title(hwnd)))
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

/// Whether a process runs elevated (as administrator); `None` when AutoFlow cannot tell
/// (protected processes, other sessions).
pub fn is_elevated(pid: u32) -> Option<bool> {
    // SAFETY: the handle is closed before returning.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let elevated = token_elevated(process);
        let _closed = CloseHandle(process);
        elevated
    }
}

/// AutoFlow itself runs as administrator (then elevated apps are reachable).
pub fn self_elevated() -> bool {
    static SELF: OnceLock<bool> = OnceLock::new();
    // SAFETY: the pseudo handle needs no closing.
    *SELF.get_or_init(|| token_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false))
}

/// The app (executable name) owning `hwnd` when Windows keeps AutoFlow's input away from it: it
/// runs as administrator and AutoFlow does not (User Interface Privilege Isolation). Injected
/// clicks and keys then vanish without any error, so a run would "succeed" while doing nothing.
/// `None` when the input can reach the window, or when that cannot be told for sure.
pub fn elevated_owner(hwnd: HWND) -> Option<String> {
    if hwnd.is_invalid() || self_elevated() {
        return None;
    }
    // SAFETY: plain Win32 query on a handle that may be stale (it then returns null).
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let pid = window_pid(if root.is_invalid() { hwnd } else { root });
    // SAFETY: no preconditions.
    if pid == 0 || pid == unsafe { GetCurrentProcessId() } {
        return None;
    }
    is_elevated(pid)?.then(|| exe_name(pid).unwrap_or_default())
}

/// Lower-cased executable names of all running processes.
pub fn running_processes() -> HashSet<String> {
    let mut out = HashSet::new();
    // SAFETY: the snapshot handle is closed before returning; the entry struct is sized.
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut e = PROCESSENTRY32W { dwSize: u32::try_from(std::mem::size_of::<PROCESSENTRY32W>()).unwrap_or(568), ..Default::default() };
        if Process32FirstW(snap, &mut e).is_ok() {
            loop {
                out.insert(from_wide(&e.szExeFile).to_lowercase());
                if Process32NextW(snap, &mut e).is_err() {
                    break;
                }
            }
        }
        let _closed = CloseHandle(snap);
    }
    out
}

/// `(on AC power, battery percent)` when known.
pub fn power_status() -> Option<(bool, Option<u8>)> {
    let mut s = SYSTEM_POWER_STATUS::default();
    // SAFETY: `s` is a valid out-param.
    unsafe { GetSystemPowerStatus(&mut s) }.ok()?;
    let ac = s.ACLineStatus == 1;
    let pct = (s.BatteryLifePercent <= 100).then_some(s.BatteryLifePercent);
    Some((ac, pct))
}

/// Case-insensitive app match: `msedge`, `msedge.exe` and `MSEDGE.EXE` are the same app.
pub fn same_app(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let l = s.trim().to_lowercase();
        let l = l.rsplit(['\\', '/']).next().unwrap_or("").to_owned();
        l.strip_suffix(".exe").map_or(l.clone(), str::to_owned)
    };
    norm(a) == norm(b)
}
