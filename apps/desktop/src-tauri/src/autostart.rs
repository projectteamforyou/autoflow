//! Start at sign-in (Windows: `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`).
//!
//! The Run value is `"<path to AutoFlow.exe>" --autostart`, always quoted, so a path with spaces or
//! non-ASCII characters (`C:\Program Files\…`, `C:\Users\홍길동\AppData\Local\…`) is started as
//! written instead of through the unquoted-path guessing Windows does.
//!
//! The registration counts as "on" only while it points at the running AutoFlow. An entry left by
//! an earlier install in another folder (MSI → setup.exe, a reinstall elsewhere) used to read as
//! "on" in Settings while nothing started at sign-in. At start-up such an entry is repaired when the
//! person had start at sign-in on and the old program is gone ([`repair_at_startup`]).
//!
//! Task Manager → Startup apps can turn the entry off without removing it
//! (`…\Explorer\StartupApproved\Run`); that also reads as "off", and turning it on again here clears it.

/// The argument that tells AutoFlow it was started at sign-in (stay in the tray).
pub const AUTOSTART_ARG: &str = "--autostart";

/// The Run value for an executable: the quoted path and [`AUTOSTART_ARG`].
pub fn run_command(exe: &str) -> String {
    format!("\"{exe}\" {AUTOSTART_ARG}")
}

/// Splits a Run value into the program and its arguments.
///
/// Quoted values (`"C:\a b\x.exe" --x`) split at the closing quote. Unquoted values — what
/// AutoFlow before 1.3.6 wrote (`C:\Program Files\AutoFlow\AutoFlow.exe --autostart`) — split
/// after the first `.exe` that ends a word, the way Windows reads them; without one the first
/// word is the program.
pub fn parse_run_command(value: &str) -> Option<(String, String)> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Some(rest) = value.strip_prefix('"') {
        let end = rest.find('"')?;
        let program = rest[..end].trim();
        if program.is_empty() {
            return None;
        }
        return Some((program.to_owned(), rest[end + 1..].trim().to_owned()));
    }
    // ASCII lowering keeps byte offsets, so indices found in `lower` are valid in `value`.
    let lower = value.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(".exe") {
        let end = from + i + ".exe".len();
        if value[end..].chars().next().map_or(true, char::is_whitespace) {
            return Some((value[..end].to_owned(), value[end..].trim().to_owned()));
        }
        from = end;
    }
    let (program, args) = value.split_once(char::is_whitespace).unwrap_or((value, ""));
    Some((program.to_owned(), args.trim().to_owned()))
}

/// A path as Windows compares it: case-insensitive, either slash, no `\\?\` prefix.
fn path_key(path: &str) -> String {
    let path = path.trim();
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    path.replace('/', "\\").to_lowercase()
}

/// True when two paths name the same file (by spelling; Windows paths are case-insensitive).
pub fn same_path(a: &str, b: &str) -> bool {
    path_key(a) == path_key(b)
}

/// True when the Run value starts `exe`.
pub fn points_at(value: &str, exe: &str) -> bool {
    parse_run_command(value).is_some_and(|(program, _)| same_path(&program, exe))
}

/// Whether Task Manager leaves the entry on: the `StartupApproved` value's last eight bytes are zero
/// while on (a disabled entry stores the time it was turned off there). Absent or malformed = on.
pub fn startup_approved_on(bytes: Option<&[u8]>) -> bool {
    match bytes {
        Some(b) if b.len() >= 8 => b.iter().rev().take(8).all(|v| *v == 0),
        _ => true,
    }
}

/// What to do with the registration found at start-up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repair {
    /// Nothing to change (off, already right, or it belongs to another AutoFlow that still exists).
    Keep,
    /// Rewrite the value for the running AutoFlow.
    Rewrite,
}

/// Decides whether the Run value `value` should be rewritten for `exe`.
///
/// Only an entry that is on (present, not turned off in Task Manager) is touched. It is rewritten
/// when it starts this AutoFlow but is not in the current form (unquoted, other arguments), or when
/// the program it starts no longer exists (`registered_exists` is false: the old install was
/// removed or moved). An entry for another copy that still exists — a portable AutoFlow next to an
/// installed one, a developer build — is left alone, so opening one copy never moves the sign-in
/// start away from the other.
pub fn repair_action(value: Option<&str>, approved_on: bool, exe: &str, registered_exists: bool) -> Repair {
    let Some(value) = value else { return Repair::Keep };
    if !approved_on || value.trim() == run_command(exe) {
        return Repair::Keep;
    }
    if points_at(value, exe) || !registered_exists {
        Repair::Rewrite
    } else {
        Repair::Keep
    }
}

/// The running executable as a string (`None` when it cannot be found or is not valid Unicode).
#[cfg(windows)]
pub fn current_exe() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let exe = exe.to_str()?.to_owned();
    Some(exe.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(exe))
}

/// `RegGetValueW` flags for a string value: `RRF_RT_REG_SZ` alone. Without `RRF_NOEXPAND` a
/// REG_EXPAND_SZ value is expanded and then counts as REG_SZ, so it is read too; adding
/// `RRF_RT_REG_EXPAND_SZ` without `RRF_NOEXPAND` makes every call fail with ERROR_INVALID_PARAMETER.
#[cfg_attr(not(windows), allow(dead_code))]
const STRING_FLAGS: u32 = 0x0000_0002;

#[cfg(windows)]
mod reg {
    //! The few registry calls the Run entry needs (advapi32, no extra crate).

    use std::ffi::c_void;

    /// `HKEY_CURRENT_USER` (the predefined handle is the sign-extended 0x80000001).
    pub const HKCU: isize = -0x7FFF_FFFF;
    /// `HKEY_LOCAL_MACHINE` (0x80000002, sign-extended).
    pub const HKLM: isize = -0x7FFF_FFFE;
    pub const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    pub const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    /// `StartupApproved` data for an entry that is on.
    pub const APPROVED_ON: [u8; 12] = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

    const ERROR_SUCCESS: i32 = 0;
    pub const ERROR_FILE_NOT_FOUND: i32 = 2;
    pub const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_MORE_DATA: i32 = 234;
    const RRF_RT_REG_BINARY: u32 = 0x0000_0008;
    const REG_SZ: u32 = 1;
    const REG_BINARY: u32 = 3;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            sub_key: *const u16,
            value: *const u16,
            flags: u32,
            ty: *mut u32,
            data: *mut c_void,
            cb: *mut u32,
        ) -> i32;
        fn RegSetKeyValueW(hkey: isize, sub_key: *const u16, value: *const u16, ty: u32, data: *const c_void, cb: u32) -> i32;
        fn RegDeleteKeyValueW(hkey: isize, sub_key: *const u16, value: *const u16) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Reads a value as bytes (`Ok(None)` when the key or value does not exist).
    fn get(root: isize, key: &str, name: &str, flags: u32) -> Result<Option<Vec<u8>>, i32> {
        let (key, name) = (wide(key), wide(name));
        let mut buf: Vec<u8> = Vec::new();
        for _ in 0..4 {
            let mut cb = u32::try_from(buf.len()).unwrap_or(u32::MAX);
            let data = if buf.is_empty() { std::ptr::null_mut() } else { buf.as_mut_ptr().cast::<c_void>() };
            // SAFETY: both names are NUL-terminated UTF-16; `data` is null or points to `cb` writable bytes.
            let rc = unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), flags, std::ptr::null_mut(), data, &mut cb) };
            match rc {
                ERROR_SUCCESS if !buf.is_empty() => {
                    buf.truncate(cb as usize);
                    return Ok(Some(buf));
                }
                // First call (size only) or the value grew in between: retry with room for it.
                ERROR_SUCCESS | ERROR_MORE_DATA => buf = vec![0; cb.max(2) as usize + 2],
                ERROR_FILE_NOT_FOUND => return Ok(None),
                other => return Err(other),
            }
        }
        Err(ERROR_MORE_DATA)
    }

    /// Reads a string value (REG_SZ, or REG_EXPAND_SZ with variables expanded).
    pub fn get_string(root: isize, key: &str, name: &str) -> Result<Option<String>, i32> {
        Ok(get(root, key, name, super::STRING_FLAGS)?.map(|bytes| {
            let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|u| *u != 0).collect();
            String::from_utf16_lossy(&units)
        }))
    }

    /// Reads a binary value.
    pub fn get_binary(root: isize, key: &str, name: &str) -> Result<Option<Vec<u8>>, i32> {
        get(root, key, name, RRF_RT_REG_BINARY)
    }

    fn set(root: isize, key: &str, name: &str, ty: u32, data: &[u8]) -> Result<(), i32> {
        let (key, name) = (wide(key), wide(name));
        let cb = u32::try_from(data.len()).map_err(|_| ERROR_MORE_DATA)?;
        // SAFETY: names are NUL-terminated UTF-16; `data` holds `cb` readable bytes. The key is created if missing.
        let rc = unsafe { RegSetKeyValueW(root, key.as_ptr(), name.as_ptr(), ty, data.as_ptr().cast::<c_void>(), cb) };
        if rc == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(rc)
        }
    }

    /// Writes a REG_SZ value.
    pub fn set_string(root: isize, key: &str, name: &str, value: &str) -> Result<(), i32> {
        let bytes: Vec<u8> = wide(value).into_iter().flat_map(u16::to_le_bytes).collect();
        set(root, key, name, REG_SZ, &bytes)
    }

    /// Writes a value of any type (tests only: REG_EXPAND_SZ entries written by older installers).
    #[cfg(test)]
    pub fn set_raw_for_test(root: isize, key: &str, name: &str, ty: u32, data: &[u8]) -> Result<(), i32> {
        set(root, key, name, ty, data)
    }

    /// Writes a REG_BINARY value.
    pub fn set_binary(root: isize, key: &str, name: &str, data: &[u8]) -> Result<(), i32> {
        set(root, key, name, REG_BINARY, data)
    }

    /// Removes a value (a missing key or value is not an error).
    pub fn delete(root: isize, key: &str, name: &str) -> Result<(), i32> {
        let (key, name) = (wide(key), wide(name));
        // SAFETY: both names are NUL-terminated UTF-16.
        let rc = unsafe { RegDeleteKeyValueW(root, key.as_ptr(), name.as_ptr()) };
        match rc {
            ERROR_SUCCESS | ERROR_FILE_NOT_FOUND => Ok(()),
            other => Err(other),
        }
    }
}

#[cfg(windows)]
fn os_error(code: i32) -> String {
    std::io::Error::from_raw_os_error(code).to_string()
}

/// Whether the entry under `root` starts this AutoFlow and Task Manager leaves it on.
#[cfg(windows)]
fn enabled_under(root: isize, name: &str, exe: &str) -> Result<bool, String> {
    let Some(value) = reg::get_string(root, reg::RUN, name).map_err(os_error)? else { return Ok(false) };
    if !points_at(&value, exe) {
        return Ok(false);
    }
    // Unreadable approval data: assume on, as Windows does for a missing value.
    let approved = reg::get_binary(root, reg::APPROVED, name).ok().flatten();
    Ok(startup_approved_on(approved.as_deref()))
}

/// Whether this AutoFlow starts at sign-in (`name` is the Run value name, the product name).
#[cfg(windows)]
pub fn is_enabled(name: &str) -> Result<bool, String> {
    let exe = current_exe().ok_or("cannot find the AutoFlow program file")?;
    // An elevated AutoFlow before 1.3.6 could register for all users (HKLM).
    Ok(enabled_under(reg::HKCU, name, &exe)? || enabled_under(reg::HKLM, name, &exe).unwrap_or(false))
}

/// Writes the entry for this AutoFlow and marks it on for Task Manager.
#[cfg(windows)]
fn write_entry(name: &str, exe: &str) -> Result<(), String> {
    reg::set_string(reg::HKCU, reg::RUN, name, &run_command(exe)).map_err(os_error)?;
    // Turned off in Task Manager earlier: turning it on here means on.
    if reg::get_binary(reg::HKCU, reg::APPROVED, name).ok().flatten().is_some() {
        reg::set_binary(reg::HKCU, reg::APPROVED, name, &reg::APPROVED_ON).map_err(os_error)?;
    }
    Ok(())
}

/// Turns start at sign-in on or off for this AutoFlow.
#[cfg(windows)]
pub fn set(name: &str, enabled: bool) -> Result<(), String> {
    if enabled {
        let exe = current_exe().ok_or("cannot find the AutoFlow program file")?;
        write_entry(name, &exe)
    } else {
        reg::delete(reg::HKCU, reg::RUN, name).map_err(os_error)?;
        // An all-users entry from an elevated AutoFlow before 1.3.6: removable only when elevated.
        match reg::delete(reg::HKLM, reg::RUN, name) {
            Ok(()) => Ok(()),
            Err(reg::ERROR_ACCESS_DENIED) if reg::get_string(reg::HKLM, reg::RUN, name).ok().flatten().is_some() => {
                Err("AutoFlow is set to start for all users; turn it off in Task Manager → Startup apps".into())
            }
            Err(reg::ERROR_ACCESS_DENIED) => Ok(()),
            Err(e) => Err(os_error(e)),
        }
    }
}

/// At start-up: points an entry the person turned on back at this AutoFlow when it is unquoted or
/// starts a program that no longer exists (see [`repair_action`]). Best effort and silent.
#[cfg(windows)]
pub fn repair_at_startup(name: &str) {
    let Some(exe) = current_exe() else { return };
    let Ok(value) = reg::get_string(reg::HKCU, reg::RUN, name) else { return };
    let approved = reg::get_binary(reg::HKCU, reg::APPROVED, name).ok().flatten();
    let registered_exists =
        value.as_deref().and_then(parse_run_command).is_some_and(|(program, _)| std::path::Path::new(&program).is_file());
    if repair_action(value.as_deref(), startup_approved_on(approved.as_deref()), &exe, registered_exists) == Repair::Rewrite {
        if let Err(e) = reg::set_string(reg::HKCU, reg::RUN, name, &run_command(&exe)) {
            crate::crash::note(&format!("cannot update the start-up registration: {e}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r"C:\Program Files\AutoFlow\AutoFlow.exe";

    #[test]
    fn run_command_is_quoted() {
        assert_eq!(run_command(EXE), r#""C:\Program Files\AutoFlow\AutoFlow.exe" --autostart"#);
        let korean = r"C:\Users\홍길동\AppData\Local\AutoFlow\AutoFlow.exe";
        assert_eq!(parse_run_command(&run_command(korean)), Some((korean.to_owned(), "--autostart".to_owned())));
    }

    #[test]
    fn parses_quoted_and_legacy_values() {
        assert_eq!(parse_run_command(&run_command(EXE)), Some((EXE.to_owned(), "--autostart".to_owned())));
        // What the autostart plugin wrote before 1.3.6.
        assert_eq!(parse_run_command(&format!("{EXE} --autostart")), Some((EXE.to_owned(), "--autostart".to_owned())));
        assert_eq!(parse_run_command(EXE), Some((EXE.to_owned(), String::new())));
        assert_eq!(
            parse_run_command(r"C:\Tools\my.exe.dir\App.EXE -x"),
            Some((r"C:\Tools\my.exe.dir\App.EXE".to_owned(), "-x".to_owned()))
        );
        assert_eq!(parse_run_command(r"C:\x\run.bat /q"), Some((r"C:\x\run.bat".to_owned(), "/q".to_owned())));
        assert_eq!(parse_run_command("  "), None);
        assert_eq!(parse_run_command(r#""C:\unterminated"#), None);
        assert_eq!(parse_run_command(r#""" --autostart"#), None);
    }

    #[test]
    fn compares_paths_like_windows() {
        assert!(same_path(EXE, r"c:\program files\autoflow\AUTOFLOW.EXE"));
        assert!(same_path(EXE, r"\\?\C:\Program Files\AutoFlow\AutoFlow.exe"));
        assert!(same_path(EXE, "C:/Program Files/AutoFlow/AutoFlow.exe"));
        assert!(!same_path(EXE, r"C:\Users\a\AppData\Local\AutoFlow\AutoFlow.exe"));
        assert!(points_at(&format!("{EXE} --autostart"), EXE));
        assert!(points_at(&run_command(EXE), &EXE.to_lowercase()));
        assert!(!points_at(&run_command(r"D:\Old\AutoFlow.exe"), EXE));
    }

    #[test]
    fn string_reads_use_flags_registry_accepts() {
        // RegGetValueW returns ERROR_INVALID_PARAMETER for RRF_RT_REG_EXPAND_SZ (4) without
        // RRF_NOEXPAND (0x1000_0000), unless every type is allowed (as Wine's copy of it shows).
        fn accepted(flags: u32) -> bool {
            flags & 0x4 == 0 || flags & 0x1000_0000 != 0 || flags & 0xffff == 0xffff
        }
        assert!(!accepted(0x2 | 0x4), "what 1.3.6 round 2 passed");
        assert!(accepted(STRING_FLAGS));
        assert_eq!(STRING_FLAGS & 0xffff, 0x2, "REG_SZ (an expanded REG_EXPAND_SZ counts as one)");
    }

    #[test]
    fn task_manager_state() {
        assert!(startup_approved_on(None));
        assert!(startup_approved_on(Some(&[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])));
        assert!(!startup_approved_on(Some(&[3, 0, 0, 0, 0x10, 0x52, 0x2a, 0x1b, 0x6c, 0x3d, 0xd9, 0x01])));
        assert!(startup_approved_on(Some(&[3])));
    }

    #[test]
    fn repairs_only_entries_that_are_on_and_stale() {
        let current = run_command(EXE);
        let legacy = format!("{EXE} --autostart");
        let old = run_command(r"C:\Program Files (x86)\AutoFlow\AutoFlow.exe");
        // Off: never turned on, or turned off in Task Manager.
        assert_eq!(repair_action(None, true, EXE, false), Repair::Keep);
        assert_eq!(repair_action(Some(&old), false, EXE, false), Repair::Keep);
        // Already right.
        assert_eq!(repair_action(Some(&current), true, EXE, true), Repair::Keep);
        // Unquoted entry for this AutoFlow.
        assert_eq!(repair_action(Some(&legacy), true, EXE, true), Repair::Rewrite);
        // The old install is gone.
        assert_eq!(repair_action(Some(&old), true, EXE, false), Repair::Rewrite);
        // Another copy that still exists keeps its sign-in start.
        assert_eq!(repair_action(Some(&old), true, EXE, true), Repair::Keep);
    }

    /// Real Windows registry round trip under a throwaway HKCU key (runs on the Windows CI runner): string, expandable
    /// string, binary, missing value, delete. Catches flag combinations RegGetValueW refuses.
    #[cfg(windows)]
    #[test]
    #[allow(clippy::unwrap_used)]
    fn registry_round_trip_on_windows() {
        let key = format!(r"Software\AutoFlowTest\autostart-{}", std::process::id());
        assert_eq!(reg::get_string(reg::HKCU, &key, "missing"), Ok(None));
        reg::set_string(reg::HKCU, &key, "plain", r#""C:\Program Files\Auto Flow\자동.exe" --autostart"#).unwrap();
        assert_eq!(
            reg::get_string(reg::HKCU, &key, "plain").unwrap().as_deref(),
            Some(r#""C:\Program Files\Auto Flow\자동.exe" --autostart"#)
        );
        // REG_EXPAND_SZ (older entries) must be readable and expanded.
        let expand: Vec<u8> = "%SystemRoot%\\x.exe\0".encode_utf16().flat_map(u16::to_le_bytes).collect();
        reg::set_raw_for_test(reg::HKCU, &key, "expand", 2, &expand).unwrap();
        let got = reg::get_string(reg::HKCU, &key, "expand").unwrap().unwrap();
        assert!(!got.contains('%') && got.to_ascii_lowercase().ends_with(r"\x.exe"), "{got}");
        reg::set_binary(reg::HKCU, &key, "bin", &reg::APPROVED_ON).unwrap();
        assert_eq!(reg::get_binary(reg::HKCU, &key, "bin").unwrap().as_deref(), Some(&reg::APPROVED_ON[..]));
        for n in ["plain", "expand", "bin", "missing"] {
            reg::delete(reg::HKCU, &key, n).unwrap();
        }
        assert_eq!(reg::get_string(reg::HKCU, &key, "plain"), Ok(None));
    }
}
