//! Replacing small app files (`window.json`, `approved.json`, template images) safely on Windows.
//!
//! Each file is written under a temporary name and renamed over the old one, so a crash never
//! leaves half a file. On Windows that rename fails for a moment while another program has the
//! file open without allowing deletes — typically an antivirus scanner (Defender included) or a
//! backup / sync tool looking at the file that was just written. Without a retry the setting was
//! simply not saved ("settings that don't stick"); a few short retries ride that out.

use std::path::Path;
use std::time::Duration;

/// Attempts at the rename, and the pause after a failed one (≈ 0.75 s at most in all).
const ATTEMPTS: u32 = 6;
const PAUSE: Duration = Duration::from_millis(150);

/// Whether a failed rename is worth another try: access denied / sharing or lock violations
/// (Windows error 5, 32, 33), which a scanner holding the file causes, and nothing else.
pub fn is_transient(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::PermissionDenied || (cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33)))
}

/// Runs `op` until it succeeds, fails for a reason [`is_transient`] rejects, or the attempts run out.
pub fn retry<T>(mut op: impl FnMut() -> std::io::Result<T>, pause: Duration) -> std::io::Result<T> {
    let mut attempt = 1;
    loop {
        match op() {
            Err(e) if attempt < ATTEMPTS && is_transient(&e) => {
                attempt += 1;
                std::thread::sleep(pause);
            }
            other => return other,
        }
    }
}

/// Writes `bytes` to `tmp`, then renames it over `path` (retrying while the file is held by a
/// scanner). The temporary file is removed when the replacement fails.
pub fn replace(path: &Path, tmp: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let result = retry(|| std::fs::write(tmp, bytes), PAUSE).and_then(|()| retry(|| std::fs::rename(tmp, path), PAUSE));
    if result.is_err() {
        let _removed = std::fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Error, ErrorKind};

    #[test]
    fn a_held_file_is_retried_and_other_errors_are_not() {
        let mut calls = 0;
        let r = retry(
            || {
                calls += 1;
                if calls < 3 {
                    Err(Error::from(ErrorKind::PermissionDenied))
                } else {
                    Ok(calls)
                }
            },
            Duration::ZERO,
        );
        assert_eq!(r.expect("third try works"), 3);

        let mut calls = 0;
        let r: std::io::Result<()> = retry(
            || {
                calls += 1;
                Err(Error::from(ErrorKind::NotFound))
            },
            Duration::ZERO,
        );
        assert!(r.is_err());
        assert_eq!(calls, 1, "a missing folder is not retried");

        let mut calls = 0;
        let r: std::io::Result<()> = retry(
            || {
                calls += 1;
                Err(Error::from(ErrorKind::PermissionDenied))
            },
            Duration::ZERO,
        );
        assert!(r.is_err());
        assert_eq!(calls, ATTEMPTS, "gives up after a bounded number of tries");
    }

    #[test]
    fn replace_writes_and_overwrites() {
        let dir = std::env::temp_dir().join(format!("autoflow-files-{}", std::process::id()));
        let _removed = std::fs::remove_dir_all(&dir);
        let path = dir.join("a").join("x.json");
        let tmp = path.with_extension("json.tmp");
        replace(&path, &tmp, b"1").expect("first");
        replace(&path, &tmp, b"22").expect("over");
        assert_eq!(std::fs::read(&path).expect("read"), b"22");
        assert!(!tmp.exists());
        let _removed = std::fs::remove_dir_all(&dir);
    }
}
