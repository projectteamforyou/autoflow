//! Panics never end AutoFlow silently.
//!
//! The release build has no console (`windows_subsystem = "windows"`), so a panic used to close the
//! app with no trace at all — the person just saw AutoFlow vanish (or never appear). In particular
//! Tauri creates the main window (WebView2) *inside* `App::run` and turns a failure there into a
//! panic ("Failed to setup app: …"), so a missing or broken WebView2 runtime closed AutoFlow without
//! the start-up message `lib.rs` shows for errors returned by `build`.
//!
//! The hook installed here:
//! - appends every panic (thread, message, place) to `<app data>/crash.log` (kept small), so support
//!   can ask for it;
//! - on the main thread, where a panic always ends the app, tells the person what happened and what
//!   to do next before the process goes away.
//!
//! Smaller problems that nobody is told about go to `autoflow.log` ([`note`]).
//!
//! Panics on run threads are caught and reported as a failed run (`runs.rs`); they are only logged.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

/// Where panics are logged (`None` until [`install`]).
static LOG_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Above this size the log starts over, so it never grows without bound.
const MAX_LOG_BYTES: u64 = 256 * 1024;

/// Prefix of the panic Tauri raises when creating the windows or running the setup hook fails.
const SETUP_PANIC: &str = "Failed to setup app";

/// What the person is told after a panic on the main thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    /// AutoFlow could not open (window / WebView2 creation or setup failed): the start-up message.
    Startup(String),
    /// AutoFlow was already running and has to close.
    Crashed(String),
}

/// The text of a panic payload.
pub fn payload_text(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_owned())
}

/// One log entry.
pub fn entry(unix_secs: u64, thread: &str, message: &str, location: Option<&str>) -> String {
    let at = location.map(|l| format!(" at {l}")).unwrap_or_default();
    format!("[{unix_secs}] v{} thread '{thread}' panicked{at}: {message}\n", env!("CARGO_PKG_VERSION"))
}

/// What to tell the person, or `None` when the panic is not on the main thread (it does not end the
/// app by itself and is handled where it happened).
pub fn notice(thread: Option<&str>, message: &str) -> Option<Notice> {
    if thread != Some("main") {
        return None;
    }
    Some(if message.starts_with(SETUP_PANIC) { Notice::Startup(message.to_owned()) } else { Notice::Crashed(message.to_owned()) })
}

/// Appends `text` to the log at `path`, starting the file over once it is larger than
/// [`MAX_LOG_BYTES`]. Best effort: a log that cannot be written is skipped.
pub fn append(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let too_big = std::fs::metadata(path).is_ok_and(|m| m.len() > MAX_LOG_BYTES);
    let mut f = std::fs::OpenOptions::new().create(true).write(true).append(!too_big).truncate(too_big).open(path)?;
    f.write_all(text.as_bytes())
}

/// Writes a problem nobody is told about otherwise (a hotkey that could not be registered, a setting that was not saved)
/// to `autoflow.log` beside `crash.log`: the release build has no console. The same problem again within ten minutes is
/// left out.
pub fn note(text: &str) {
    static LAST: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());
    eprintln!("autoflow: {text}");
    {
        let mut last = LAST.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        last.retain(|(_, at)| at.elapsed() < QUIET);
        if last.iter().any(|(t, _)| t == text) {
            return;
        }
        last.push((text.to_owned(), Instant::now()));
    }
    let log = LOG_PATH.lock().ok().and_then(|p| p.clone());
    if let Some(path) = log.map(|p| p.with_file_name("autoflow.log")) {
        let _logged = append(&path, &note_line(&chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(), text));
    }
}

/// How long the same problem is not written again.
const QUIET: std::time::Duration = std::time::Duration::from_secs(600);

fn note_line(time: &str, text: &str) -> String {
    format!("[{time}] {}\n", text.replace(['\r', '\n'], " "))
}

/// Sets where panics are logged (the app data folder, once Tauri resolved it).
pub fn set_log_dir(dir: &Path) {
    *LOG_PATH.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(dir.join("crash.log"));
}

/// The app data folder before Tauri can resolve it (`%APPDATA%\<identifier>` on Windows).
pub fn default_log_dir(identifier: &str) -> PathBuf {
    std::env::var_os("APPDATA").map_or_else(std::env::temp_dir, PathBuf::from).join(identifier)
}

/// Installs the panic hook (the previous hook still runs first, e.g. printing in development).
pub fn install(identifier: &str) {
    set_log_dir(&default_log_dir(identifier));
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        previous(info);
        let message = payload_text(info.payload());
        let thread = std::thread::current();
        let location = info.location().map(ToString::to_string);
        let unix_secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let log = LOG_PATH.try_lock().ok().and_then(|p| p.clone());
        if let Some(path) = &log {
            let _logged = append(path, &entry(unix_secs, thread.name().unwrap_or("unnamed"), &message, location.as_deref()));
        }
        if let Some(notice) = notice(thread.name(), &message) {
            crate::show_fatal(&notice, log.as_deref());
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_main_thread_panics_are_shown_and_setup_failures_read_as_start_up_problems() {
        assert_eq!(notice(Some("autoflow-run"), "boom"), None);
        assert_eq!(notice(None, "boom"), None);
        let setup = "Failed to setup app: error encountered during setup hook: WebView2 error";
        assert_eq!(notice(Some("main"), setup), Some(Notice::Startup(setup.to_owned())));
        assert_eq!(notice(Some("main"), "index out of bounds"), Some(Notice::Crashed("index out of bounds".to_owned())));
    }

    #[test]
    fn payloads_and_entries_read_well() {
        let s: Box<dyn std::any::Any + Send> = Box::new("static text");
        assert_eq!(payload_text(s.as_ref()), "static text");
        let s: Box<dyn std::any::Any + Send> = Box::new(String::from("owned text"));
        assert_eq!(payload_text(s.as_ref()), "owned text");
        let s: Box<dyn std::any::Any + Send> = Box::new(42_u8);
        assert_eq!(payload_text(s.as_ref()), "unknown panic");
        let e = entry(7, "main", "boom", Some("src/lib.rs:1:2"));
        assert!(e.starts_with("[7] v") && e.ends_with("thread 'main' panicked at src/lib.rs:1:2: boom\n"), "{e}");
    }

    #[test]
    fn the_log_appends_and_starts_over_when_large() {
        let dir = std::env::temp_dir().join(format!("autoflow-crash-{}", std::process::id()));
        let _removed = std::fs::remove_dir_all(&dir);
        let path = dir.join("sub").join("crash.log");
        append(&path, "a\n").expect("append");
        append(&path, "b\n").expect("append");
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "a\nb\n");
        let big = "x".repeat(usize::try_from(MAX_LOG_BYTES).expect("fits") + 1);
        append(&path, &big).expect("append");
        append(&path, "c\n").expect("append");
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "c\n");
        let _removed = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_early_log_folder_is_named_after_the_app() {
        assert!(default_log_dir("com.example.app").ends_with("com.example.app"));
    }

    #[test]
    fn problems_are_written_down_once() {
        let dir = std::env::temp_dir().join(format!("autoflow-note-{}", std::process::id()));
        set_log_dir(&dir);
        note("the tray icon\nis missing");
        note("the tray icon\nis missing");
        note("a hotkey is taken");
        let log = std::fs::read_to_string(dir.join("autoflow.log")).expect("written");
        let _cleaned = std::fs::remove_dir_all(&dir);
        assert_eq!(log.lines().filter(|l| l.ends_with(" the tray icon is missing")).count(), 1, "{log}");
        assert!(log.lines().any(|l| l.ends_with(" a hotkey is taken")), "{log}");
    }
}
