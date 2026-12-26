//! Keeps the computer awake while a flow runs.
//!
//! A flow that mostly waits or watches the screen makes no input of its own, so Windows went to sleep under it at the
//! idle time-out and the flow stood still until somebody woke the computer. The screen may still turn off, unless
//! the flow looks at it: a dark or locked screen never shows the picture that is waited for. Closing the lid or choosing
//! "Sleep" still works: only the idle time-out is held off.

use std::sync::Mutex;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Power::{
    PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired, PowerRequestSystemRequired, PowerSetRequest,
};
use windows::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};

/// One run's wish to stay awake; ends with the value.
#[derive(Debug)]
pub struct KeepAwake {
    request: HANDLE,
    /// The screen stays on as well.
    screen: bool,
    held: Mutex<bool>,
}

// SAFETY: a power request is a kernel object that any thread may set, clear and close.
unsafe impl Send for KeepAwake {}
// SAFETY: as above; `held` is behind a mutex.
unsafe impl Sync for KeepAwake {}

impl KeepAwake {
    /// `screen`: keep the screen on, too. `None` when Windows refuses the request: the run goes on without it.
    pub fn new(screen: bool) -> Option<Self> {
        // Shown by `powercfg /requests`.
        let mut why: Vec<u16> = "AutoFlow is running a flow\0".encode_utf16().collect();
        let context = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(why.as_mut_ptr()) },
        };
        // SAFETY: `context` and the string it points to live until the call returns; Windows keeps a copy.
        let request = unsafe { PowerCreateRequest(&context) }.ok()?;
        Some(Self { request, screen, held: Mutex::new(false) })
    }

    /// Holds the time-out off, or lets it run again (a paused flow must not keep a computer awake all night).
    pub fn set(&self, awake: bool) {
        let mut held = self.held.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if *held == awake {
            return;
        }
        // SAFETY: `request` is open for as long as `self` lives.
        let done = unsafe {
            if awake {
                if self.screen {
                    let _best_effort = PowerSetRequest(self.request, PowerRequestDisplayRequired);
                }
                PowerSetRequest(self.request, PowerRequestSystemRequired)
            } else {
                if self.screen {
                    let _best_effort = PowerClearRequest(self.request, PowerRequestDisplayRequired);
                }
                PowerClearRequest(self.request, PowerRequestSystemRequired)
            }
        };
        if done.is_ok() {
            *held = awake;
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.set(false);
        // SAFETY: opened in `new`, closed only here.
        let _closed = unsafe { CloseHandle(self.request) };
    }
}

#[cfg(test)]
mod tests {
    use super::KeepAwake;

    #[test]
    fn set_and_cleared_from_any_thread() {
        for screen in [false, true] {
            let Some(k) = KeepAwake::new(screen) else { return };
            k.set(true);
            k.set(true);
            std::thread::scope(|s| {
                s.spawn(|| k.set(false));
            });
            k.set(true);
            drop(k);
        }
    }
}
