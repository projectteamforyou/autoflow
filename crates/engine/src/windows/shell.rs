//! `ShellExecuteExW`: URLs, apps and Settings pages. Never uses the `runas` (elevation) verb.
//!
//! Shell extensions and packaged apps are reached through COM and may need a single-threaded
//! apartment, so every call runs on its own short-lived STA thread. The functions here block until the
//! shell is done (a UAC prompt or a slow drive can take long): runs wrap them in `run_interruptible`.

use super::wide;
use crate::engine::{BackendError, ErrorCategory};
use ::windows::core::PCWSTR;
use ::windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
use ::windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
use ::windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use std::path::Path;

/// Working directory for `file`: the program's own folder when it is given by its full path (as when
/// it is started from Explorer), otherwise whatever AutoFlow runs in. Many games and portable apps
/// only find their files from there.
fn working_dir(file: &str) -> Option<&str> {
    let path = Path::new(file);
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    path.parent().and_then(Path::to_str)
}

/// Does `work` on its own short-lived STA thread and waits for it.
///
/// # Errors
/// Fails when the thread cannot be created or panics.
pub fn on_sta<T: Send>(work: impl FnOnce() -> T + Send) -> Result<T, BackendError> {
    let failed = || BackendError::new(ErrorCategory::Internal, "cannot start the launch thread");
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .name("autoflow-shell".into())
            .spawn_scoped(s, || {
                // SAFETY: COM initialisation of this new thread, balanced below.
                let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
                let r = work();
                if com.is_ok() {
                    // SAFETY: balances the successful initialisation; no COM object outlives `work`.
                    unsafe { CoUninitialize() };
                }
                r
            })
            .map_err(|_| failed())?
            .join()
            .map_err(|_| failed())
    })
}

fn shell_open(file: &str, params: Option<&str>) -> Result<(), BackendError> {
    on_sta(|| shell_execute(file, params))?
}

fn shell_execute(file: &str, params: Option<&str>) -> Result<(), BackendError> {
    let verb = wide("open");
    let file_w = wide(file);
    let params_w = params.map(wide);
    let dir_w = working_dir(file).map(wide);
    let mut info = SHELLEXECUTEINFOW {
        cbSize: u32::try_from(std::mem::size_of::<SHELLEXECUTEINFOW>()).unwrap_or(0),
        // NOASYNC is required on a thread that ends right after the call: otherwise a document handed to
        // a running app over DDE could be dropped. NO_UI: the run reports the error, no shell dialog.
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file_w.as_ptr()),
        lpParameters: params_w.as_ref().map_or(PCWSTR::null(), |p| PCWSTR(p.as_ptr())),
        lpDirectory: dir_w.as_ref().map_or(PCWSTR::null(), |d| PCWSTR(d.as_ptr())),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    // SAFETY: `info` has its size set and all strings are NUL-terminated buffers that outlive the call.
    if unsafe { ShellExecuteExW(&mut info) }.is_ok() {
        return Ok(());
    }
    // On failure `hInstApp` holds one of the SE_ERR_* codes.
    let code = info.hInstApp.0 as isize;
    let (category, why) = match code {
        2 | 3 => (ErrorCategory::Target, "file or app not found"),
        5 => (ErrorCategory::Permission, "access denied"),
        31 => (ErrorCategory::Environment, "no app is associated with this item"),
        _ => (ErrorCategory::Action, "Windows could not open it"),
    };
    Err(BackendError::new(category, format!("{why}: {file}")))
}

/// Opens an http(s) or mailto URL in the default handler.
pub fn open_url(url: &str) -> Result<(), BackendError> {
    let parsed = url::Url::parse(url).map_err(|e| BackendError::new(ErrorCategory::Validation, format!("invalid URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err(BackendError::new(ErrorCategory::Validation, "only http, https and mailto links can be opened"));
    }
    shell_open(parsed.as_str(), None)
}

/// Quotes one argument for `CommandLineToArgvW`.
pub fn quote_arg(a: &str) -> String {
    if !a.is_empty() && !a.contains([' ', '\t', '"']) {
        return a.to_owned();
    }
    let mut out = String::from('"');
    let mut backslashes = 0usize;
    for c in a.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.push_str(&"\\".repeat(backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

/// Launches an executable (path, name on PATH / App Paths) or a packaged app by AUMID
/// (`Publisher.App_hash!App`).
pub fn launch_app(app: &str, args: &[String]) -> Result<(), BackendError> {
    let app = crate::actions::expand_path(app);
    let app = app.as_str();
    crate::actions::check_launch_target(app)?;
    let is_aumid = app.contains('!') && !app.contains(['\\', '/']);
    let file = if is_aumid { format!("shell:AppsFolder\\{app}") } else { app.to_owned() };
    let params = (!args.is_empty()).then(|| args.iter().map(|a| quote_arg(a)).collect::<Vec<_>>().join(" "));
    shell_open(&file, params.as_deref())
}

/// Opens a Windows Settings page for a bridge permission page name.
pub fn open_settings(page: &str) -> Result<(), BackendError> {
    let uri = match page {
        "accessibility" => "ms-settings:easeofaccess",
        "notifications" | "notificationListener" | "overlay" => "ms-settings:notifications",
        "location" => "ms-settings:privacy-location",
        "batteryOptimization" => "ms-settings:batterysaver",
        "inputMonitoring" => "ms-settings:privacy",
        "startup" => "ms-settings:startupapps",
        _ => "ms-settings:appsfeatures",
    };
    shell_open(uri, None)
}

#[cfg(test)]
mod tests {
    use super::{quote_arg, shell_execute, working_dir};
    use crate::engine::ErrorCategory;

    #[test]
    fn quotes_like_commandlinetoargvw() {
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("with space"), "\"with space\"");
        assert_eq!(quote_arg("say \"hi\""), "\"say \\\"hi\\\"\"");
        assert_eq!(quote_arg("C:\\dir with space\\"), "\"C:\\dir with space\\\\\"");
        assert_eq!(quote_arg(""), "\"\"");
    }

    #[test]
    fn a_program_starts_in_its_own_folder() {
        let exe = std::env::current_exe().unwrap_or_default();
        assert_eq!(working_dir(exe.to_str().unwrap_or_default()), exe.parent().and_then(|p| p.to_str()));
        assert_eq!(working_dir("notepad"), None);
        assert_eq!(working_dir("https://example.com/a"), None);
        assert_eq!(working_dir("C:\\no such folder\\app.exe"), None);
    }

    #[test]
    fn a_program_really_starts_with_its_arguments_in_its_own_folder() {
        let cmd = std::env::var("ComSpec").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into());
        let out = std::env::temp_dir().join(format!("autoflow_shell_{}.txt", std::process::id()));
        let _old = std::fs::remove_file(&out);
        super::shell_open(&cmd, Some(&format!("/c cd > {}", quote_arg(&out.to_string_lossy())))).expect("launch");
        let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut said = String::new();
        while said.trim().is_empty() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(50));
            said = std::fs::read_to_string(&out).unwrap_or_default();
        }
        let _gone = std::fs::remove_file(&out);
        assert_eq!(said.trim().to_lowercase(), working_dir(&cmd).unwrap_or_default().to_lowercase());
    }

    #[test]
    fn a_missing_program_is_a_target_error() {
        let e = super::shell_open("C:\\no such folder\\app.exe", None).expect_err("must fail");
        assert_eq!(e.category, Some(ErrorCategory::Target), "{}", e.message);
        assert!(shell_execute("C:\\no such folder\\app.exe", None).is_err());
    }
}
