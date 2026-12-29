//! Deterministic flow interpreter — mirrors `packages/core/src/engine.ts`.
//!
//! - Executes a validated [`Flow`] against an [`InputBackend`] (Windows `SendInput`, the mock
//!   backend in tests, a dry-run sandbox…).
//! - Enforces limits (duration, actions, iterations); stop is observed within one sleep slice
//!   (≤ 100 ms); pause/resume and debugger breakpoints; per-step error policies
//!   (stop / continue / retry / goto) and `try`/`catch`.
//! - Pre-run checks: unsupported steps, risky steps needing approval, screen-geometry drift.
//! - Emits [`RunEvent`]s whose JSON is identical to the TypeScript `RunEvent` union.
//! - Engine v2 (opt-in schema fields, same semantics as engine.ts): per-step `stepTimeoutMs`,
//!   retry backoff curves with cap and jitter, `limits.maxSteps` and seeded `humanize`.
//! - Multi-monitor (opt-in): display-relative targets are placed on absolute pixels here
//!   ([`crate::display`]), a missing display follows `onMissingDisplay`, Stage mode pauses when the
//!   user takes over the pointer, scene / pixel probes feed conditions, and loops can keep a
//!   `cooldownMs` rhythm.
//!
//! A run executes synchronously on the calling thread ([`FlowRun::start`]) or on a dedicated
//! thread ([`FlowRun::spawn`]); other threads control it through a cloneable [`RunHandle`]
//! backed by atomic flags and a condition variable.

use crate::capabilities::{compatibility, CompatIssue, Support};
use crate::display::{
    color_distance, display_ref_key, display_ref_label, find_display, hash_similarity, is_hash, keep_on_display, on_display, parse_color,
    place_point, place_rect, rect_on_display, sort_displays, to_hex_color, DisplayInfo,
};
use crate::expr::{default_random, eval_coord, interpolate_with, ExprEnv, ExprError, Vars};
use crate::risk::{analyze_risk, analyze_risk_with_calls, RiskReport};
use crate::schema::{
    retry_delay_ms, ClickLook, Condition, DisplayRef, ErrorStrategy, FileOp, Flow, FlowMode, HttpMethod, Humanize, ImageTarget, KeyAction,
    LogLevel, LookMiss, LoopMode, Modifier, MouseButton, Mulberry32, OnMissingDisplay, Platform, Rect, Scene, Space, Step, StepKind,
    Target, VarType, WindowMatch, WindowOp,
};
use crate::value::{js_number_to_string, Value};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// Long waits are sliced so pause, stop and limits are observed within this many ms.
pub const SLICE_MS: u64 = 100;
/// End of a wait that is timed exactly: a little more than one tick of the Windows clock. A stop waits for it.
const FINE_WAIT: Duration = Duration::from_millis(20);

/* ----------------------------------------------------------------- backend */

/// One platform action requested by the interpreter (`InputAction` in engine.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[allow(missing_docs)]
pub enum InputAction {
    Click {
        target: Target,
        button: MouseButton,
        clicks: u32,
        hold_ms: u64,
        modifiers: Vec<Modifier>,
    },
    Move {
        target: Target,
        duration_ms: u64,
    },
    Drag {
        from: Target,
        to: Target,
        duration_ms: u64,
        button: MouseButton,
    },
    Scroll {
        dx: i64,
        dy: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<Target>,
    },
    Key {
        key: String,
        modifiers: Vec<Modifier>,
        action: KeyAction,
    },
    Type {
        text: String,
        per_char_delay_ms: u64,
    },
    LaunchApp {
        app: String,
        args: Vec<String>,
    },
    OpenUrl {
        url: String,
    },
    Window {
        op: WindowOp,
        #[serde(rename = "match")]
        match_: WindowMatch,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rect: Option<Rect>,
    },
    AndroidGlobal {
        action: crate::schema::AndroidAction,
    },
    ClipboardSet {
        value: String,
    },
    ClipboardGet,
    Notify {
        title: String,
        body: String,
    },
    Http {
        method: HttpMethod,
        url: String,
        headers: IndexMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<String>,
    },
    File {
        op: FileOp,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dest: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
    },
    Ocr {
        region: Rect,
    },
    FindImage {
        #[serde(rename = "ref")]
        reference: String,
        confidence: f64,
        timeout_ms: u64,
        /// Search area in virtual-desktop px (display-scoped steps, and places beside a picture).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        region: Option<Rect>,
    },
    SwitchProfile {
        profile_id: String,
    },
    /// Probe: color of one virtual-desktop pixel as `#rrggbb`.
    Pixel {
        x: f64,
        y: f64,
    },
    /// Probe: dHash (16 hex digits) of a virtual-desktop rectangle.
    SceneHash {
        region: Rect,
    },
}

impl InputAction {
    /// The `type` discriminator.
    pub fn type_name(&self) -> &'static str {
        match self {
            InputAction::Click { .. } => "click",
            InputAction::Move { .. } => "move",
            InputAction::Drag { .. } => "drag",
            InputAction::Scroll { .. } => "scroll",
            InputAction::Key { .. } => "key",
            InputAction::Type { .. } => "type",
            InputAction::LaunchApp { .. } => "launchApp",
            InputAction::OpenUrl { .. } => "openUrl",
            InputAction::Window { .. } => "window",
            InputAction::AndroidGlobal { .. } => "androidGlobal",
            InputAction::ClipboardSet { .. } => "clipboardSet",
            InputAction::ClipboardGet => "clipboardGet",
            InputAction::Notify { .. } => "notify",
            InputAction::Http { .. } => "http",
            InputAction::File { .. } => "file",
            InputAction::Ocr { .. } => "ocr",
            InputAction::FindImage { .. } => "findImage",
            InputAction::SwitchProfile { .. } => "switchProfile",
            InputAction::Pixel { .. } => "pixel",
            InputAction::SceneHash { .. } => "sceneHash",
        }
    }
}

/// Live screen geometry (primary / virtual screen).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ScreenInfo {
    /// Width in physical px.
    pub width: u32,
    /// Height in physical px.
    pub height: u32,
    /// Scale factor (1 = 96 DPI).
    pub scale: f64,
}

/// Error categories (`ErrorCategory` in engine.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[allow(missing_docs)]
pub enum ErrorCategory {
    Validation,
    Unsupported,
    Permission,
    Environment,
    Target,
    Limit,
    Expression,
    Action,
    User,
    Internal,
    Timeout,
    Display,
}

/// Error returned by an [`InputBackend`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendError {
    /// Message shown in the ledger.
    pub message: String,
    /// Category (defaults to `action`).
    pub category: Option<ErrorCategory>,
    /// The action was interrupted because the run was stopped.
    pub aborted: bool,
}

impl BackendError {
    /// An `action` error.
    pub fn action(message: impl Into<String>) -> Self {
        Self { message: message.into(), category: None, aborted: false }
    }
    /// An error with an explicit category.
    pub fn new(category: ErrorCategory, message: impl Into<String>) -> Self {
        Self { message: message.into(), category: Some(category), aborted: false }
    }
    /// The run was stopped while the action was in progress.
    pub fn aborted() -> Self {
        Self { message: "stopped".into(), category: None, aborted: true }
    }
}

/// Why a click or key aimed at an app running as administrator did not happen, and what to do
/// about it. Windows drops a non-elevated app's input to such an app without any error, so the
/// Windows backend refuses the step with this message (category `permission`) instead of letting
/// the run report success.
pub fn elevated_target_message(app: &str) -> String {
    let app = app.trim();
    let who = if app.is_empty() { "That app".to_owned() } else { format!("\u{201c}{app}\u{201d}") };
    format!(
        "{who} is running as administrator, so Windows blocks AutoFlow's clicks and keys there. \
         To automate it, quit AutoFlow and start it as administrator (right-click AutoFlow \u{2192} Run as administrator)."
    )
}

impl std::fmt::Display for BackendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BackendError {}

/// Platform abstraction used by the interpreter (`Backend` in engine.ts).
///
/// Implementations must honour [`RunControl::interrupted`] promptly in long actions (return
/// [`BackendError::aborted`]): it covers both a stop request and the deadline of a step with
/// `stepTimeoutMs`, which the interpreter arms around every backend call.
pub trait InputBackend: Send {
    /// Platform used for capability checks.
    fn platform(&self) -> Platform;
    /// Performs one action. Returns [`Value::Null`] for actions without a result.
    fn perform(&mut self, action: &InputAction, control: &RunControl) -> Result<Value, BackendError>;
    /// Asks the user a yes/no question (confirm step).
    fn confirm(&mut self, message: &str, control: &RunControl) -> Result<bool, BackendError>;
    /// Live screen geometry, if known.
    fn screen(&mut self) -> Option<ScreenInfo> {
        None
    }
    /// Connected monitors in virtual-desktop px, any order (default: the primary screen only).
    fn displays(&mut self) -> Vec<DisplayInfo> {
        self.screen()
            .map(|s| {
                vec![DisplayInfo::new("primary", true, Rect { x: 0.0, y: 0.0, w: f64::from(s.width), h: f64::from(s.height) }, s.scale)]
            })
            .unwrap_or_default()
    }
    /// Where the thing in this picture is now, given where it was clicked (`None`: not on the screen).
    /// Backends that cannot see the screen leave the target as it is.
    fn locate_look(&mut self, target: &Target, _look: &ClickLook, _control: &RunControl) -> Result<Option<Target>, BackendError> {
        Ok(Some(target.clone()))
    }
    /// Current pointer position (Stage takeover detection); `None` when there is no pointer.
    fn pointer_position(&mut self) -> Option<(f64, f64)> {
        None
    }
    /// `windowActive()` / `windowOpen()`: is a window of the program or title `q` in front (`active`), or open at all? Asked
    /// anew each time, every 50 ms in a tight wait. `None`: there are no windows to look at here, then the answer is yes
    /// and the log says so once.
    fn window_is(&self, _q: &str, _active: bool) -> Option<bool> {
        None
    }
    /// The run is about to wait in a pause or at a breakpoint: let go of anything the backend
    /// holds down (keys from key-down steps) but remember it. Called on the run thread.
    fn on_pause(&mut self) {}
    /// The run continues after a pause: press again, in the original order, whatever
    /// [`InputBackend::on_pause`] let go of. Never called when the run was stopped meanwhile.
    fn on_resume(&mut self) {}
}

/* -------------------------------------------------------------------- clock */

/// Returned by [`Clock::sleep`] when the run was stopped during the sleep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Aborted;

/// Time source of a run.
pub trait Clock: Send + Sync {
    /// Milliseconds (epoch for the real clock).
    fn now(&self) -> u64;
    /// Sleeps `ms`, returning early with [`Aborted`] when the run is stopped.
    fn sleep(&self, ms: u64, control: &RunControl) -> Result<(), Aborted>;
    /// The monotonic instant at which this clock will read strictly past `at_ms`, used to
    /// pre-empt a blocking backend action when a step deadline passes.
    ///
    /// `None` (the default) arms nothing: virtual clocks only move when the interpreter sleeps,
    /// so a wall-clock deadline would make their deterministic results depend on real time.
    fn instant_after(&self, _at_ms: u64) -> Option<Instant> {
        None
    }
    /// How much of the time so far the computer slept (which counts against no limit).
    fn asleep(&self) -> u64 {
        0
    }
}

/// The time of day at the start of a run, going on evenly from there (`runClock` in engine.ts). With the time of day
/// itself, a clock that was put right during a run ended it at once or left a "wait for" without an end. Sleeps wake
/// at once when the run is stopped.
#[derive(Debug)]
pub struct RealClock {
    wall_ms: u64,
    start: Instant,
    /// Time awake (ms) at the start, where the system tells.
    awake: Option<u64>,
    asleep: AtomicU64,
}

impl Default for RealClock {
    fn default() -> Self {
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        Self { wall_ms: u64::try_from(ms).unwrap_or(u64::MAX), start: Instant::now(), awake: awake_ms(), asleep: AtomicU64::new(0) }
    }
}

/// Milliseconds the computer has been awake (`None`: not known here).
#[cfg(windows)]
fn awake_ms() -> Option<u64> {
    let mut t = 0u64;
    // SAFETY: `t` is a valid out-param.
    unsafe { windows::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime(&mut t) }.as_bool().then_some(t / 10_000)
}

#[cfg(not(windows))]
fn awake_ms() -> Option<u64> {
    None
}

/// Time slept, from the time that passed and the time awake. Both are read one after the other and the second only to
/// the clock tick, so a difference below a second is none, and what is known stays until it is clearly more.
fn slept(known: u64, passed: u64, awake: u64) -> u64 {
    let now = passed.saturating_sub(awake);
    if now > known + 1000 {
        now
    } else {
        known
    }
}

impl Clock for RealClock {
    fn now(&self) -> u64 {
        self.wall_ms.saturating_add(u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX))
    }
    fn asleep(&self) -> u64 {
        let (Some(before), Some(now)) = (self.awake, awake_ms()) else { return 0 };
        let passed = u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let ms = slept(self.asleep.load(Ordering::SeqCst), passed, now.saturating_sub(before));
        self.asleep.fetch_max(ms, Ordering::SeqCst).max(ms)
    }
    fn sleep(&self, ms: u64, control: &RunControl) -> Result<(), Aborted> {
        let deadline = std::time::Instant::now() + Duration::from_millis(ms);
        loop {
            if control.is_stopped() {
                return Err(Aborted);
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Ok(());
            }
            let slice = (deadline - now).min(Duration::from_millis(SLICE_MS));
            if control.wait_for_stop(slice) {
                return Err(Aborted);
            }
        }
    }
    fn instant_after(&self, at_ms: u64) -> Option<Instant> {
        // A deadline fires once the clock is strictly past it, hence the extra millisecond.
        Some(Instant::now() + Duration::from_millis(at_ms.saturating_add(1).saturating_sub(self.now())))
    }
}

/// Virtual clock for tests, previews and simulations: sleeping advances time instantly.
#[derive(Debug, Default)]
pub struct VirtualClock {
    t: AtomicU64,
}

impl VirtualClock {
    /// A clock starting at `start` ms.
    pub fn new(start: u64) -> Self {
        Self { t: AtomicU64::new(start) }
    }
    /// Moves time forward.
    pub fn advance(&self, ms: u64) {
        self.t.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for VirtualClock {
    fn now(&self) -> u64 {
        self.t.load(Ordering::SeqCst)
    }
    fn sleep(&self, ms: u64, control: &RunControl) -> Result<(), Aborted> {
        if control.is_stopped() {
            return Err(Aborted);
        }
        self.advance(ms);
        if control.is_stopped() {
            return Err(Aborted);
        }
        Ok(())
    }
}

/* ------------------------------------------------------------------- events */

/// Run lifecycle states.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[allow(missing_docs)]
pub enum RunState {
    Idle,
    Preflight,
    Countdown,
    Running,
    Paused,
    Stopped,
    Completed,
    Failed,
}

impl RunState {
    fn is_terminal(self) -> bool {
        matches!(self, RunState::Stopped | RunState::Completed | RunState::Failed)
    }
}

/// A run failure with location and category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunError {
    /// Step id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    /// Step path (`0.body.1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Message.
    pub message: String,
    /// Category.
    pub category: ErrorCategory,
}

impl RunError {
    fn new(category: ErrorCategory, message: impl Into<String>) -> Self {
        Self { step_id: None, path: None, message: message.into(), category }
    }
}

/// Structured run events (`RunEvent` in engine.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[allow(missing_docs)]
pub enum RunEvent {
    State {
        state: RunState,
        at: u64,
    },
    Countdown {
        remaining_ms: u64,
        at: u64,
    },
    StepStart {
        step_id: String,
        step_type: String,
        path: String,
        at: u64,
    },
    StepEnd {
        step_id: String,
        ok: bool,
        duration_ms: u64,
        at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempts: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<RunError>,
    },
    Breakpoint {
        step_id: String,
        at: u64,
    },
    Log {
        level: LogLevel,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        step_id: Option<String>,
        at: u64,
    },
    Var {
        name: String,
        value: Value,
        at: u64,
    },
    Retry {
        step_id: String,
        attempt: u32,
        at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delay_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Timeout {
        step_id: String,
        timeout_ms: u64,
        at: u64,
    },
    Error {
        error: RunError,
        at: u64,
    },
}

/// Final status of a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[allow(missing_docs)]
pub enum RunStatus {
    Completed,
    Stopped,
    Failed,
}

/// Outcome of a run (`RunResult` in engine.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    /// Final status.
    pub status: RunStatus,
    /// Stop reason or failure message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Failure details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RunError>,
    /// Input actions performed (including the one that exceeded the limit).
    pub actions: u64,
    /// Loop iterations.
    pub iterations: u64,
    /// Executed steps (attempts included), bounded by `limits.maxSteps`.
    pub steps: u64,
    /// `endedAt - startedAt`.
    pub duration_ms: u64,
    /// Final variables.
    pub vars: Vars,
    /// Start (after the countdown).
    pub started_at: u64,
    /// End.
    pub ended_at: u64,
}

/// Event listener. A panicking listener never breaks a run.
pub type EventSink = Arc<dyn Fn(&RunEvent) + Send + Sync>;
/// Resolves `{{secret:name}}` from the OS keystore.
pub type SecretResolver = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// Resolves flows for `runFlow` steps.
pub type FlowResolver = Arc<dyn Fn(&str) -> Option<Flow> + Send + Sync>;
/// Approves the risky steps of a run.
pub type RiskApproval = Box<dyn FnMut(&RiskReport) -> bool + Send>;
/// Approves a changed screen geometry (recorded, live).
pub type ScreenApproval = Box<dyn FnMut(&ScreenInfo, &ScreenInfo) -> bool + Send>;
/// Random source in `[0, 1)`.
pub type RandomSource = Arc<dyn Fn() -> f64 + Send + Sync>;
/// onMissingDisplay "ask": may the run use the primary display instead of the one labelled?
pub type DisplayApproval = Box<dyn FnMut(&str) -> bool + Send>;

/// Options of a run (`RunOptions` in engine.ts).
#[derive(Default)]
pub struct RunOptions {
    /// Time source (default [`RealClock`]).
    pub clock: Option<Arc<dyn Clock>>,
    /// Random source (default: per-thread SplitMix64).
    pub random: Option<RandomSource>,
    /// Event listener.
    pub on_event: Option<EventSink>,
    /// Values for variables that declare a `prompt`.
    pub inputs: IndexMap<String, Value>,
    /// Secret resolver.
    pub secret: Option<SecretResolver>,
    /// Approves risky steps (absent = not approved).
    pub confirm_risk: Option<RiskApproval>,
    /// Approves a changed screen geometry (absent = not approved).
    pub confirm_screen_change: Option<ScreenApproval>,
    /// Flow resolver for `runFlow`.
    pub resolve_flow: Option<FlowResolver>,
    /// Honour breakpoints.
    pub debug: bool,
    /// Skip the pre-start countdown.
    pub skip_countdown: bool,
    /// Max nesting of `runFlow` (default 8).
    pub max_call_depth: Option<u32>,
    /// Answers onMissingDisplay "ask" (absent = the backend's confirm dialog asks).
    pub confirm_missing_display: Option<DisplayApproval>,
}

/* ---------------------------------------------------------------- control */

#[derive(Debug)]
struct ControlState {
    state: RunState,
    paused: bool,
    stop_reason: Option<String>,
    step_once: bool,
    /// Start of the pause under way (run clock, monotonic).
    paused_at: Option<(u64, Instant)>,
    /// Length of the pauses before it, in ms of the run clock.
    paused_ms: u64,
}

/// Process-wide origin of the armed-deadline timestamps, so a deadline fits in one atomic.
fn deadline_epoch() -> Instant {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    *EPOCH.get_or_init(Instant::now)
}

fn nanos_since_epoch(at: Instant) -> u64 {
    u64::try_from(at.saturating_duration_since(deadline_epoch()).as_nanos()).unwrap_or(u64::MAX)
}

/// Shared stop / pause flags of one run.
#[derive(Debug)]
pub struct RunControl {
    stopped: AtomicBool,
    /// Deadline of the step timeout armed around the current backend call, in nanoseconds since
    /// [`deadline_epoch`]; 0 = none.
    deadline: AtomicU64,
    /// Set while paused: the armed deadline waits, and moves on by the length of the pause.
    deadline_held: AtomicBool,
    inner: Mutex<ControlState>,
    cv: Condvar,
}

impl Default for RunControl {
    fn default() -> Self {
        Self::new()
    }
}

impl RunControl {
    /// Fresh, idle control block.
    pub fn new() -> Self {
        Self {
            stopped: AtomicBool::new(false),
            deadline: AtomicU64::new(0),
            deadline_held: AtomicBool::new(false),
            inner: Mutex::new(ControlState {
                state: RunState::Idle,
                paused: false,
                stop_reason: None,
                step_once: false,
                paused_at: None,
                paused_ms: 0,
            }),
            cv: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, ControlState> {
        // A poisoned lock only means a listener panicked; the data is still consistent.
        self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// True once a stop was requested.
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    /// Current state.
    pub fn state(&self) -> RunState {
        self.lock().state
    }

    /// Waits up to `timeout` for a stop request; returns true when stopped.
    pub fn wait_for_stop(&self, timeout: Duration) -> bool {
        let guard = self.lock();
        if self.is_stopped() {
            return true;
        }
        self.wait(guard, timeout);
        self.is_stopped()
    }

    /// Waits up to `timeout` for a change, and otherwise ends on time. A condition variable wakes at the next tick of the
    /// Windows clock (15.6 ms), so "every 10 ms" was every 15.6 ms. The last stretch is `thread::sleep`, which uses a
    /// high-resolution timer of its own there (and falls back to an ordinary one).
    fn wait(&self, guard: MutexGuard<'_, ControlState>, timeout: Duration) {
        let until = Instant::now() + timeout;
        if let Some(coarse) = timeout.checked_sub(FINE_WAIT).filter(|c| !c.is_zero()) {
            let (guard, r) = self.cv.wait_timeout(guard, coarse).unwrap_or_else(std::sync::PoisonError::into_inner);
            drop(guard);
            if !r.timed_out() {
                return;
            }
        } else {
            drop(guard);
        }
        std::thread::sleep(until.saturating_duration_since(Instant::now()));
    }

    /// Time left until the armed deadline (`None` when nothing is armed, zero once it passed).
    fn deadline_left(&self) -> Option<Duration> {
        if self.deadline_held.load(Ordering::SeqCst) {
            return None;
        }
        match self.deadline.load(Ordering::SeqCst) {
            0 => None,
            at => Some(Duration::from_nanos(at.saturating_sub(nanos_since_epoch(Instant::now())))),
        }
    }

    fn deadline_passed(&self) -> bool {
        self.deadline_left().is_some_and(|left| left.is_zero())
    }

    /// True once the current action must give up: a stop was requested, or the step deadline
    /// armed around this backend call has passed. Backends poll this in blocking work and return
    /// [`BackendError::aborted`]; the interpreter then tells a stop from a step timeout.
    pub fn interrupted(&self) -> bool {
        self.is_stopped() || self.deadline_passed()
    }

    /// True when the armed step deadline has passed and the run was not stopped.
    pub fn timed_out(&self) -> bool {
        !self.is_stopped() && self.deadline_passed()
    }

    /// Like [`RunControl::wait_for_stop`], but never sleeps past the armed step deadline.
    /// Returns [`RunControl::interrupted`].
    pub fn wait_for_interrupt(&self, timeout: Duration) -> bool {
        let guard = self.lock();
        if self.interrupted() {
            return true;
        }
        let timeout = self.deadline_left().map_or(timeout, |left| left.min(timeout));
        self.wait(guard, timeout);
        self.interrupted()
    }

    /// Arms (or with `None` disarms) the step deadline observed by [`RunControl::interrupted`].
    pub(crate) fn arm_deadline(&self, at: Option<Instant>) {
        // 0 means "none", so a deadline at or before the epoch is stored as 1 (already passed).
        self.deadline.store(at.map_or(0, |t| nanos_since_epoch(t).max(1)), Ordering::SeqCst);
    }

    /// True while a pause (or a breakpoint) holds the run.
    pub fn is_paused(&self) -> bool {
        self.lock().paused
    }

    /// Blocks while paused; returns [`Aborted`] when stopped.
    pub fn wait_while_paused(&self) -> Result<(), Aborted> {
        let mut guard = self.lock();
        while guard.paused && !self.is_stopped() {
            guard = self.cv.wait_timeout(guard, Duration::from_millis(SLICE_MS)).unwrap_or_else(std::sync::PoisonError::into_inner).0;
        }
        if self.is_stopped() {
            Err(Aborted)
        } else {
            Ok(())
        }
    }
}

struct RunShared {
    id: String,
    control: RunControl,
    clock: Arc<dyn Clock>,
    sink: Option<EventSink>,
}

impl RunShared {
    fn emit(&self, e: RunEvent) {
        if let Some(sink) = &self.sink {
            let _ignored = catch_unwind(AssertUnwindSafe(|| sink(&e)));
        }
    }
    fn set_state(&self, s: RunState) {
        self.control.lock().state = s;
        self.emit(RunEvent::State { state: s, at: self.clock.now() });
    }
    fn pause(&self) {
        {
            let mut g = self.control.lock();
            if g.state != RunState::Running {
                return;
            }
            g.paused = true;
            g.state = RunState::Paused;
            g.paused_at = Some((self.awake(), Instant::now()));
            self.control.deadline_held.store(true, Ordering::SeqCst);
        }
        self.emit(RunEvent::State { state: RunState::Paused, at: self.clock.now() });
    }
    fn resume(&self) {
        {
            let mut g = self.control.lock();
            if g.state != RunState::Paused {
                return;
            }
            g.state = RunState::Running;
            g.paused = false;
            if let Some((at, instant)) = g.paused_at.take() {
                g.paused_ms = g.paused_ms.saturating_add(self.awake().saturating_sub(at));
                if self.control.deadline.load(Ordering::SeqCst) != 0 {
                    let pause = u64::try_from(instant.elapsed().as_nanos()).unwrap_or(u64::MAX / 2);
                    self.control.deadline.fetch_add(pause, Ordering::SeqCst);
                }
            }
            self.control.deadline_held.store(false, Ordering::SeqCst);
        }
        self.emit(RunEvent::State { state: RunState::Running, at: self.clock.now() });
        self.control.cv.notify_all();
    }
    fn step_over(&self) {
        {
            let mut g = self.control.lock();
            if g.state != RunState::Paused {
                return;
            }
            g.step_once = true;
        }
        self.resume();
    }
    fn stop(&self, reason: &str) {
        {
            let mut g = self.control.lock();
            if g.state.is_terminal() {
                return;
            }
            g.stop_reason = Some(reason.to_owned());
            g.paused = false;
            self.control.stopped.store(true, Ordering::SeqCst);
        }
        self.control.cv.notify_all();
    }
    /// The clock without the time the computer slept.
    fn awake(&self) -> u64 {
        self.clock.now().saturating_sub(self.clock.asleep())
    }
    /// The clock without the time spent paused or asleep (which counts against no limit).
    fn active_now(&self) -> u64 {
        let g = self.control.lock();
        g.paused_at.map_or_else(|| self.awake(), |(at, _)| at).saturating_sub(g.paused_ms)
    }
    fn take_step_once(&self) -> bool {
        std::mem::take(&mut self.control.lock().step_once)
    }
}

/// Cloneable, thread-safe handle controlling a run.
#[derive(Clone)]
pub struct RunHandle {
    shared: Arc<RunShared>,
}

impl RunHandle {
    /// Run id (`run_xxxxxxxx`).
    pub fn id(&self) -> &str {
        &self.shared.id
    }
    /// Current state.
    pub fn state(&self) -> RunState {
        self.shared.control.state()
    }
    /// Pauses a running run (no-op otherwise).
    pub fn pause(&self) {
        self.shared.pause();
    }
    /// Resumes a paused run.
    pub fn resume(&self) {
        self.shared.resume();
    }
    /// While paused at a breakpoint: execute exactly one more step, then pause again.
    pub fn step_over(&self) {
        self.shared.step_over();
    }
    /// Requests a stop; observed within one sleep slice.
    pub fn stop(&self, reason: &str) {
        self.shared.stop(reason);
    }
    /// The control block (for backends).
    pub fn control(&self) -> &RunControl {
        &self.shared.control
    }
}

/* ------------------------------------------------------------- control flow */

/// Non-local exits inside the interpreter (`Interrupt` / `RunFailure` / abort in engine.ts).
#[derive(Debug)]
enum Signal {
    Break,
    Continue,
    Stop(String),
    Goto(String),
    Abort,
    Fail(RunError),
    /// A step deadline passed; carries the deadline id so only its owner handles it.
    Timeout(u64),
}

impl From<ExprError> for Signal {
    fn from(e: ExprError) -> Self {
        Signal::Fail(RunError::new(ErrorCategory::Expression, e.message))
    }
}

impl From<Aborted> for Signal {
    fn from(_: Aborted) -> Self {
        Signal::Abort
    }
}

type Flowing<T = ()> = Result<T, Signal>;

fn not_found(image: &ImageTarget) -> Signal {
    Signal::Fail(RunError::new(ErrorCategory::Target, format!("image \"{}\" not found on screen", image.reference)))
}

fn to_run_error(mut e: RunError, step_id: &str, path: &str) -> RunError {
    if e.step_id.is_none() {
        e.step_id = Some(step_id.to_owned());
    }
    if e.path.is_none() {
        e.path = Some(path.to_owned());
    }
    e
}

/// Result of the static pre-run checks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preflight {
    /// Every not-fully-supported step.
    pub compat: Vec<CompatIssue>,
    /// Unsupported steps (block the run).
    pub blocked: Vec<CompatIssue>,
    /// Risk report.
    pub risk: RiskReport,
}

/// Static pre-run checks shared by every surface (`FlowRun.preflight`).
pub fn preflight(flow: &Flow, platform: Platform) -> Preflight {
    let compat = compatibility(&flow.steps, platform);
    let blocked = compat.iter().filter(|c| c.support == Support::Unsupported).cloned().collect();
    Preflight { compat, blocked, risk: analyze_risk(flow) }
}

/// [`preflight`] whose risk report also covers the flows reached through `runFlow` steps
/// (`FlowRun.preflight(flow, platform, resolveFlow)`).
pub fn preflight_with_calls(flow: &Flow, platform: Platform, resolve: &dyn Fn(&str) -> Option<Flow>) -> Preflight {
    Preflight { risk: analyze_risk_with_calls(flow, resolve), ..preflight(flow, platform) }
}

fn new_run_id() -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut s = String::from("run_");
    for _ in 0..8 {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let i = (default_random() * 36.0) as usize % 36;
        s.push(char::from(ALPHABET[i]));
    }
    s
}

/* -------------------------------------------------------------------- run */

/// One active step timeout.
#[derive(Debug, Clone)]
struct Deadline {
    id: u64,
    timeout_ms: u64,
    /// The step times out once the clock is strictly past this instant.
    at: u64,
}

/// Applies the humanize offset to pixel point targets (`humanizeTarget` in engine.ts).
pub fn humanize_target(t: &Target, offset_px: u32, rnd: &mut dyn FnMut() -> f64) -> Target {
    match t {
        Target::Point { x, y, space, monitor, display } if offset_px > 0 && *space != Space::Normalized => {
            let max = f64::from(offset_px);
            let mut off = || ((rnd() * (2.0 * max + 1.0)).floor()).min(2.0 * max) - max;
            let dx = off();
            let dy = off();
            Target::Point { x: x + dx, y: y + dy, space: *space, monitor: *monitor, display: display.clone() }
        }
        other => other.clone(),
    }
}

/// Default takeover distance in px (`TAKEOVER_PX`).
const TAKEOVER_PX: u32 = 24;
/// How long a click on a picture waits for it to show up; the same for a place beside one.
pub const IMAGE_WAIT_MS: u64 = 3000;

/// Monitor setup of the flow whose steps run now: a called flow's own, where it has one.
#[derive(Clone)]
struct ScreenScope {
    stage: Option<crate::schema::Stage>,
    scenes: Option<Vec<Scene>>,
    on_missing: Option<OnMissingDisplay>,
}

/// One execution of a flow (`FlowRun` in engine.ts). Can be started once.
pub struct FlowRun {
    flow: Arc<Flow>,
    backend: Box<dyn InputBackend>,
    opts: RunOptions,
    shared: Arc<RunShared>,
    vars: Vars,
    actions: u64,
    /// When the last click, key or text of an Easy flow began and how long it holds on purpose, until the wait after it.
    began: Option<(u64, u64)>,
    iterations: u64,
    started_at: u64,
    call_depth: u32,
    scope: ScreenScope,
    steps: u64,
    deadlines: Vec<Deadline>,
    next_deadline: u64,
    humanize: Option<Humanize>,
    human_rng: Option<Mulberry32>,
    /// Where AutoFlow last put the pointer (Stage takeover detection).
    last_pointer: Option<(f64, f64)>,
    display_warned: HashSet<String>,
    display_answers: HashMap<String, bool>,
    windows_noted: std::cell::Cell<bool>,
}

impl FlowRun {
    /// Prepares a run. Nothing happens until [`FlowRun::start`] or [`FlowRun::spawn`].
    pub fn new(flow: Flow, backend: Box<dyn InputBackend>, mut opts: RunOptions) -> Self {
        let clock: Arc<dyn Clock> = opts.clock.take().unwrap_or_else(|| Arc::new(RealClock::default()));
        let sink = opts.on_event.clone();
        let shared = Arc::new(RunShared { id: new_run_id(), control: RunControl::new(), clock, sink });
        let humanize = flow.humanize.filter(|h| h.offset_px > 0 || h.delay_ms > 0);
        let human_rng = flow.humanize.and_then(|h| h.seed).map(Mulberry32::new);
        let scope = ScreenScope { stage: flow.stage.clone(), scenes: flow.scenes.clone(), on_missing: flow.on_missing_display };
        Self {
            scope,
            flow: Arc::new(flow),
            backend,
            opts,
            shared,
            vars: Vars::new(),
            actions: 0,
            began: None,
            iterations: 0,
            started_at: 0,
            call_depth: 0,
            steps: 0,
            deadlines: Vec::new(),
            next_deadline: 0,
            humanize,
            human_rng,
            last_pointer: None,
            display_warned: HashSet::new(),
            display_answers: HashMap::new(),
            windows_noted: std::cell::Cell::new(false),
        }
    }

    /// Run id.
    pub fn id(&self) -> &str {
        &self.shared.id
    }

    /// A handle for pause / resume / stop from other threads.
    pub fn handle(&self) -> RunHandle {
        RunHandle { shared: Arc::clone(&self.shared) }
    }

    /// Runs the flow to completion on a new thread.
    ///
    /// # Errors
    /// Fails only if the OS cannot create the thread.
    pub fn spawn(self) -> std::io::Result<(RunHandle, std::thread::JoinHandle<RunResult>)> {
        let handle = self.handle();
        let join = std::thread::Builder::new()
            .name(format!("autoflow-{}", self.shared.id))
            .stack_size(8 * 1024 * 1024)
            .spawn(move || self.start())?;
        Ok((handle, join))
    }

    /// Runs the flow to completion on the current thread.
    pub fn start(mut self) -> RunResult {
        let clock = Arc::clone(&self.shared.clock);
        self.started_at = clock.now();
        self.shared.set_state(RunState::Preflight);
        let flow = Arc::clone(&self.flow);
        let outcome = self.run_all(&flow);
        match outcome {
            Ok(()) => self.finish(RunStatus::Completed, None, None),
            Err(sig) => self.handle_terminal(sig),
        }
    }

    fn run_all(&mut self, flow: &Flow) -> Flowing {
        self.preflight_checks(flow)?;
        self.init_vars(flow, false)?;
        let countdown = flow.limits.countdown_ms;
        if !self.opts.skip_countdown && countdown > 0 {
            self.shared.set_state(RunState::Countdown);
            let mut remaining = countdown;
            while remaining > 0 {
                self.emit(RunEvent::Countdown { remaining_ms: remaining, at: self.now() });
                let slice = remaining.min(1000);
                self.clock_sleep(slice)?;
                remaining -= slice;
            }
        }
        self.started_at = self.now();
        self.shared.set_state(RunState::Running);
        self.run_top_level(&flow.steps, None)?;
        // Paused during the last step: over only when it goes on, not in front of a "paused" that nobody lifted.
        if self.shared.control.is_paused() {
            self.gate()?;
        }
        Ok(())
    }

    /* ------------------------------------------------------------ internals */

    fn now(&self) -> u64 {
        self.shared.clock.now()
    }

    fn active_now(&self) -> u64 {
        self.shared.active_now()
    }

    fn emit(&self, e: RunEvent) {
        self.shared.emit(e);
    }

    fn clock_sleep(&self, ms: u64) -> Flowing {
        // Sub-slices keep stop latency ≤ SLICE_MS for every clock implementation.
        let mut remaining = ms;
        while remaining > 0 {
            let slice = remaining.min(SLICE_MS);
            self.shared.clock.sleep(slice, &self.shared.control)?;
            remaining -= slice;
        }
        if self.shared.control.is_stopped() {
            return Err(Signal::Abort);
        }
        Ok(())
    }

    fn preflight_checks(&mut self, flow: &Flow) -> Flowing {
        let platform = self.backend.platform();
        // A called flow runs under the caller's approval, so its steps are part of the risk report.
        let pf = match self.opts.resolve_flow.clone() {
            Some(resolve) => preflight_with_calls(flow, platform, &*resolve),
            None => preflight(flow, platform),
        };
        if let Some(first) = pf.blocked.first() {
            let types: Vec<&str> = pf.blocked.iter().map(|b| b.step_type.as_str()).collect();
            return Err(Signal::Fail(RunError {
                step_id: Some(first.step_id.clone()),
                path: None,
                message: format!("{} step(s) are not supported on {}: {}", pf.blocked.len(), platform.as_str(), types.join(", ")),
                category: ErrorCategory::Unsupported,
            }));
        }
        if pf.risk.needs_confirm {
            let ok = self.opts.confirm_risk.as_mut().is_some_and(|f| f(&pf.risk));
            if !ok {
                return Err(Signal::Fail(RunError::new(
                    ErrorCategory::User,
                    "risky steps were not approved — run this flow once from the app and approve it, so scheduled or hotkey runs can start",
                )));
            }
        }
        if let Some(rec) = flow.screen {
            if let Some(live) = self.backend.screen() {
                let rec = ScreenInfo { width: rec.width, height: rec.height, scale: rec.scale };
                let changed = live.width != rec.width || live.height != rec.height || (live.scale - rec.scale).abs() > 0.01;
                if changed && uses_screen_coordinates(&flow.steps) {
                    let ok = self.opts.confirm_screen_change.as_mut().is_some_and(|f| f(&rec, &live));
                    if !ok {
                        return Err(Signal::Fail(RunError::new(
                            ErrorCategory::Environment,
                            format!(
                                "screen changed from {}x{}@{} to {}x{}@{}",
                                rec.width,
                                rec.height,
                                js_number_to_string(rec.scale),
                                live.width,
                                live.height,
                                js_number_to_string(live.scale)
                            ),
                        )));
                    }
                }
            }
        }
        // A missing stage fails (or falls back, or asks) before the countdown, not at the first click.
        if let Some(st) = &flow.stage {
            self.display(&st.display)?;
        }
        Ok(())
    }

    /* ---------------------------------------------------------- displays */

    fn display_list(&mut self) -> Vec<DisplayInfo> {
        sort_displays(&self.backend.displays())
    }

    /// Resolves a display reference, applying `onMissingDisplay` when it is not connected.
    fn display(&mut self, r: &DisplayRef) -> Flowing<DisplayInfo> {
        let list = self.display_list();
        if let Some(d) = find_display(&list, r) {
            return Ok(d.clone());
        }
        let key = display_ref_key(r);
        let label = display_ref_label(r);
        let Some(primary) = list.first().cloned() else {
            return Err(Signal::Fail(RunError::new(ErrorCategory::Display, format!("display {label} is not connected"))));
        };
        let use_primary = match self.scope.on_missing.unwrap_or_default() {
            OnMissingDisplay::Fail => false,
            OnMissingDisplay::Primary => true,
            OnMissingDisplay::Ask => {
                if let Some(ok) = self.display_answers.get(&key) {
                    *ok
                } else {
                    let ok = if let Some(f) = self.opts.confirm_missing_display.as_mut() {
                        f(&label)
                    } else {
                        let msg = format!("Display {label} is not connected. Use the primary display instead?");
                        self.backend_call(|backend, control| backend.confirm(&msg, control))?
                    };
                    self.display_answers.insert(key.clone(), ok);
                    ok
                }
            }
        };
        if !use_primary {
            return Err(Signal::Fail(RunError::new(ErrorCategory::Display, format!("display {label} is not connected"))));
        }
        if self.display_warned.insert(key) {
            self.emit(RunEvent::Log {
                level: LogLevel::Warn,
                message: format!("display {label} is not connected; using the primary display"),
                step_id: None,
                at: self.now(),
            });
        }
        Ok(primary)
    }

    fn window_is(&self, q: &str, active: bool) -> bool {
        let is = self.backend.window_is(q, active);
        if is.is_none() && !self.windows_noted.replace(true) {
            self.emit(RunEvent::Log {
                level: LogLevel::Warn,
                message: "there are no real windows here: windowActive() and windowOpen() are always true".into(),
                step_id: None,
                at: self.now(),
            });
        }
        is.unwrap_or(true)
    }

    /// A place beside a picture: looks for it like a click on it does, then goes on from its middle.
    fn beside(&mut self, image: &ImageTarget, dx: i64, dy: i64) -> Flowing<Target> {
        let region = match self.place(&Target::Image(image.clone()))? {
            Target::Image(img) => img.region,
            _ => None,
        };
        let look =
            InputAction::FindImage { reference: image.reference.clone(), confidence: image.confidence, timeout_ms: IMAGE_WAIT_MS, region };
        loop {
            let at = self.perform(&look)?;
            if !self.undisturbed()? {
                continue;
            }
            let Value::List(at) = &at else { return Err(not_found(image)) };
            let [Value::Num(x), Value::Num(y)] = at[..] else { return Err(not_found(image)) };
            #[allow(clippy::cast_precision_loss)]
            return Ok(Target::Point { x: x + dx as f64, y: y + dy as f64, space: Space::Screen, monitor: None, display: None });
        }
    }

    /// After looking for something, which can take seconds. Whoever paused or took the mouse meanwhile must not have it
    /// pulled away for the click; and when the run goes on, the screen may be another one: false, look again.
    fn undisturbed(&mut self) -> Flowing<bool> {
        if self.shared.control.is_paused() {
            self.gate()?;
            return Ok(false);
        }
        let placed_before = self.last_pointer.is_some();
        self.check_takeover()?;
        Ok(!placed_before || self.last_pointer.is_some())
    }

    /// Places display-relative point/region/image targets on absolute pixels, works out calculated places and finds the
    /// picture of a place beside one (`place` in engine.ts). Targets without a display reference outside Stage mode are
    /// returned unchanged.
    fn place(&mut self, t: &Target) -> Flowing<Target> {
        match t {
            Target::Near { image, dx, dy } => self.beside(image, *dx, *dy),
            Target::Calc { x, y, space, display } => {
                let (x, y) = self.with_env(|env| Ok::<_, ExprError>((eval_coord(x, "x", env)?, eval_coord(y, "y", env)?)))?;
                self.place(&Target::Point { x, y, space: *space, monitor: None, display: display.clone() })
            }
            Target::Image(img) => {
                let Some(r) = &img.display else { return Ok(t.clone()) };
                let d = self.display(r)?;
                let region = img.region.as_ref().map_or(d.bounds, |reg| place_rect(&d.bounds, reg, "display"));
                let mut out = img.clone();
                out.display = None;
                out.region = Some(region);
                Ok(Target::Image(out))
            }
            Target::Point { space, display, .. } | Target::Region { space, display, .. } if *space != Space::Window => {
                let stage = self.scope.stage.as_ref().map(|s| s.display.clone());
                let r = match display {
                    Some(r) => r.clone(),
                    None if *space == Space::Display || (*space == Space::Normalized && stage.is_some()) => {
                        stage.unwrap_or_else(|| DisplayRef::Name("primary".into()))
                    }
                    None => return Ok(t.clone()),
                };
                let d = self.display(&r)?;
                let b = d.bounds;
                match t {
                    Target::Point { x, y, .. } => {
                        let (px, py) = place_point(&b, *x, *y, space.as_str());
                        if !on_display(&b, px, py) {
                            return Err(Signal::Fail(RunError::new(
                                ErrorCategory::Display,
                                format!(
                                    "point ({}, {}) is outside display {}",
                                    js_number_to_string(px),
                                    js_number_to_string(py),
                                    display_ref_label(&r)
                                ),
                            )));
                        }
                        Ok(Target::Point { x: px, y: py, space: Space::Screen, monitor: None, display: None })
                    }
                    Target::Region { x, y, w, h, pick, .. } => {
                        let rr = place_rect(&b, &Rect { x: *x, y: *y, w: *w, h: *h }, space.as_str());
                        if !rect_on_display(&b, &rr) {
                            return Err(Signal::Fail(RunError::new(
                                ErrorCategory::Display,
                                format!(
                                    "region ({}, {}) {}x{} is outside display {}",
                                    js_number_to_string(rr.x),
                                    js_number_to_string(rr.y),
                                    js_number_to_string(rr.w),
                                    js_number_to_string(rr.h),
                                    display_ref_label(&r)
                                ),
                            )));
                        }
                        Ok(Target::Region { x: rr.x, y: rr.y, w: rr.w, h: rr.h, space: Space::Screen, pick: *pick, display: None })
                    }
                    _ => Ok(t.clone()),
                }
            }
            _ => Ok(t.clone()),
        }
    }

    /// Placement on displays, then humanization (in that order in every engine).
    fn target(&mut self, t: &Target) -> Flowing<Target> {
        let placed = self.place(t)?;
        self.humanized(placed)
    }

    /// The target of a click that knows what it looked like: found by the picture, else as recorded.
    fn seen_target(&mut self, t: &Target, look: &ClickLook, step_id: &str) -> Flowing<Target> {
        let placed = self.place(t)?;
        if !matches!(placed, Target::Point { .. }) {
            return self.humanized(placed);
        }
        let found = loop {
            let found = self.backend_call(|backend, control| backend.locate_look(&placed, look, control))?;
            if self.undisturbed()? {
                break found;
            }
        };
        if let Some(found) = found {
            return self.humanized(found);
        }
        if look.on_miss == LookMiss::Fail {
            return Err(Signal::Fail(RunError::new(ErrorCategory::Target, "what this click is looking for is not on the screen")));
        }
        self.emit(RunEvent::Log {
            level: LogLevel::Warn,
            message: "what this click is looking for is not on the screen; clicking the recorded place".into(),
            step_id: Some(step_id.to_owned()),
            at: self.now(),
        });
        self.humanized(placed)
    }

    fn humanized(&mut self, placed: Target) -> Flowing<Target> {
        let human = self.human_target(&placed);
        // The jitter never carries a point onto another monitor (or off every monitor).
        if let (Target::Point { x: fx, y: fy, space: Space::Screen, .. }, Target::Point { x, y, space, monitor, display }) =
            (&placed, &human)
        {
            if (fx, fy) != (x, y) {
                let (x, y) = keep_on_display(&self.display_list(), (*fx, *fy), (*x, *y));
                return Ok(Target::Point { x, y, space: *space, monitor: *monitor, display: display.clone() });
            }
        }
        Ok(human)
    }

    /// Remembers where an input action left the pointer (unknown for non-pixel targets).
    fn track(&mut self, t: Option<&Target>) {
        self.last_pointer = match t {
            Some(Target::Point { x, y, space: Space::Screen, .. }) => Some((*x, *y)),
            _ => None,
        };
    }

    /// Stage guard: once AutoFlow placed the pointer, a pointer that moved more than
    /// `takeoverPx` or left the stage display means the user took over — the run pauses.
    fn check_takeover(&mut self) -> Flowing {
        let Some(st) = self.scope.stage.clone() else { return Ok(()) };
        let Some((lx, ly)) = self.last_pointer else { return Ok(()) };
        if st.pause_on_takeover == Some(false) {
            return Ok(());
        }
        let Some((px, py)) = self.backend.pointer_position() else { return Ok(()) };
        let limit = f64::from(st.takeover_px.unwrap_or(TAKEOVER_PX));
        let (dx, dy) = (px - lx, py - ly);
        let stage = self.display(&st.display)?;
        let off = !on_display(&stage.bounds, px, py);
        if !off && dx * dx + dy * dy <= limit * limit {
            return Ok(());
        }
        self.last_pointer = None;
        let message = if off { "takeover: pointer left the stage display, run paused" } else { "takeover: pointer moved, run paused" };
        self.emit(RunEvent::Log { level: LogLevel::Warn, message: message.into(), step_id: None, at: self.now() });
        self.shared.pause();
        self.gate()
    }

    /// Absolute pixel of a probe position (pixel conditions and steps).
    fn probe_point(&mut self, at: &Target) -> Flowing<(f64, f64)> {
        let Target::Point { x, y, space, display, .. } = at else {
            return Err(Signal::Fail(RunError::new(ErrorCategory::Validation, "pixel positions must be points")));
        };
        if *space == Space::Window {
            return Err(Signal::Fail(RunError::new(ErrorCategory::Validation, "pixel positions cannot be window-relative")));
        }
        let r = match display {
            Some(r) => r.clone(),
            None if *space == Space::Screen => return Ok(place_point(&Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 }, *x, *y, "screen")),
            None => self.scope.stage.as_ref().map_or_else(|| DisplayRef::Name("primary".into()), |s| s.display.clone()),
        };
        let d = self.display(&r)?;
        let (px, py) = place_point(&d.bounds, *x, *y, space.as_str());
        if !on_display(&d.bounds, px, py) {
            return Err(Signal::Fail(RunError::new(
                ErrorCategory::Display,
                format!("point ({}, {}) is outside display {}", js_number_to_string(px), js_number_to_string(py), display_ref_label(&r)),
            )));
        }
        Ok((px, py))
    }

    fn read_pixel(&mut self, at: &Target) -> Flowing<[u8; 3]> {
        let (x, y) = self.probe_point(at)?;
        let v = self.perform(&InputAction::Pixel { x, y })?;
        match &v {
            Value::Str(s) => parse_color(s),
            _ => None,
        }
        .ok_or_else(|| Signal::Fail(RunError::new(ErrorCategory::Unsupported, "this device cannot read screen pixels")))
    }

    fn scene(&self, name: &str) -> Flowing<Scene> {
        self.scope
            .scenes
            .iter()
            .flatten()
            .find(|s| s.name == name)
            .cloned()
            .ok_or_else(|| Signal::Fail(RunError::new(ErrorCategory::Validation, format!("scene \"{name}\" is not defined in this flow"))))
    }

    /// Similarity (0..1) between the live display region of a scene and its remembered hash.
    fn scene_similarity(&mut self, s: &Scene) -> Flowing<f64> {
        let r = s
            .display
            .clone()
            .or_else(|| self.scope.stage.as_ref().map(|st| st.display.clone()))
            .unwrap_or(DisplayRef::Name("primary".into()));
        let b = self.display(&r)?.bounds;
        let mut rr = place_rect(&b, &s.region, "normalized");
        rr.w = rr.w.min(b.x + b.w - rr.x).max(1.0);
        rr.h = rr.h.min(b.y + b.h - rr.y).max(1.0);
        let v = self.perform(&InputAction::SceneHash { region: rr })?;
        match &v {
            Value::Str(h) if is_hash(h) => Ok(hash_similarity(&h.to_ascii_lowercase(), &s.hash)),
            _ => Err(Signal::Fail(RunError::new(ErrorCategory::Unsupported, "this device cannot capture the screen for scenes"))),
        }
    }

    /// Evaluates a condition: scene, then pixel, then expression (short-circuit AND).
    fn holds(&mut self, c: &Condition) -> Flowing<bool> {
        if let Some(sc) = &c.scene {
            let scene = self.scene(&sc.name)?;
            let showing = self.scene_similarity(&scene)? >= sc.min_similarity;
            if showing == (sc.not == Some(true)) {
                return Ok(false);
            }
        }
        if let Some(px) = &c.pixel {
            let want = parse_color(&px.color).unwrap_or([0, 0, 0]);
            let matched = color_distance(self.read_pixel(&px.at)?, want) <= px.tolerance;
            if matched == (px.not == Some(true)) {
                return Ok(false);
            }
        }
        Ok(self.eval(&c.expr)?.truthy())
    }

    /// Declares the flow's variables. At run start (`callee == false`) run `inputs` override the initial
    /// value. For a flow entered through `runFlow` (`callee == true`) only variables the run does not
    /// define yet are initialised — existing ones keep their value — and `inputs` do not apply.
    fn init_vars(&mut self, flow: &Flow, callee: bool) -> Flowing {
        for v in &flow.variables {
            if callee && self.vars.contains_key(&v.name) {
                continue;
            }
            let input = if callee { None } else { self.opts.inputs.get(&v.name).filter(|x| !matches!(x, Value::Null)) };
            let mut val = input.cloned().or_else(|| v.initial.clone()).unwrap_or_else(|| default_for(v.var_type));
            match v.var_type {
                VarType::Number => {
                    // "abc" would become NaN and surface much later as a misleading "number out of range" (engine.ts initVars).
                    let n = if matches!(val, Value::List(_)) { f64::NAN } else { val.to_js_number() };
                    if !n.is_finite() {
                        let shown = val.to_json_string();
                        return Err(Signal::Fail(RunError::new(
                            ErrorCategory::Expression,
                            format!("variable \"{}\": {shown} is not a number", v.name),
                        )));
                    }
                    val = Value::Num(n);
                }
                VarType::Boolean => val = Value::Bool(val == Value::Bool(true) || val == Value::Str("true".into())),
                VarType::String | VarType::List => {}
            }
            self.vars.insert(v.name.clone(), val);
        }
        Ok(())
    }

    /// The steps of a flow, with the jumps of "on error, go to". `under`: the path of the step that called it; such a
    /// jump stays in the called flow (engine.ts `runTopLevel`).
    fn run_top_level(&mut self, steps: &[Step], under: Option<&str>) -> Flowing {
        let mut i = 0;
        let mut gotos: u64 = 0;
        while i < steps.len() {
            let path = under.map_or_else(|| i.to_string(), |u| format!("{u}.{i}"));
            match self.run_step(&steps[i], &path) {
                Ok(()) => i += 1,
                Err(Signal::Break | Signal::Continue) if under.is_none() => i += 1,
                Err(Signal::Goto(target)) => {
                    let Some(idx) = steps.iter().position(|s| s.id == target) else {
                        return Err(Signal::Fail(RunError::new(
                            ErrorCategory::Validation,
                            format!("goto target \"{target}\" not found at top level"),
                        )));
                    };
                    gotos += 1;
                    if gotos > self.flow.limits.max_iterations {
                        return Err(Signal::Fail(RunError::new(ErrorCategory::Limit, "too many error jumps")));
                    }
                    i = idx;
                }
                Err(other) => return Err(other),
            }
        }
        Ok(())
    }

    fn run_list(&mut self, steps: &[Step], path: &str) -> Flowing {
        for (i, s) in steps.iter().enumerate() {
            self.run_step(s, &format!("{path}.{i}"))?;
        }
        Ok(())
    }

    fn gate(&mut self) -> Flowing {
        let control = &self.shared.control;
        if control.is_stopped() {
            return Err(Signal::Abort);
        }
        let max = self.flow.limits.max_duration_ms;
        if self.active_now().saturating_sub(self.started_at) > max {
            #[allow(clippy::cast_precision_loss)]
            let secs = crate::value::js_round(max as f64 / 1000.0);
            return Err(Signal::Fail(RunError::new(
                ErrorCategory::Limit,
                format!("maximum run time reached ({}s)", js_number_to_string(secs)),
            )));
        }
        self.check_deadlines()?;
        if !control.is_paused() {
            return Ok(());
        }
        // Keys held by earlier key-down steps must not stay down while the user has the keyboard:
        // the backend lets go of them for the pause and presses them again only when the run
        // really continues (never after a stop / Halt during the pause).
        self.backend.on_pause();
        control.wait_while_paused()?;
        if control.is_stopped() {
            return Err(Signal::Abort);
        }
        self.backend.on_resume();
        Ok(())
    }

    /// The outermost expired deadline wins, so an enclosing step's timeout is never swallowed.
    fn check_deadlines(&self) -> Flowing {
        let now = self.active_now();
        match self.deadlines.iter().find(|d| now > d.at) {
            Some(d) => Err(Signal::Timeout(d.id)),
            None => Ok(()),
        }
    }

    /// Time until the nearest deadline expires (exclusive), so sleeps end exactly when it does.
    fn until_deadline(&self) -> u64 {
        let now = self.active_now();
        self.deadlines.iter().map(|d| (d.at + 1).saturating_sub(now)).min().unwrap_or(u64::MAX).max(1)
    }

    fn sleep(&mut self, ms: u64) -> Flowing {
        if ms == 0 {
            return Ok(());
        }
        // Against one end: what each slice takes too long would add up in a long wait.
        let end = self.active_now().saturating_add(ms);
        loop {
            self.gate()?;
            let left = end.saturating_sub(self.active_now());
            if left == 0 {
                return Ok(());
            }
            self.shared.clock.sleep(left.min(SLICE_MS).min(self.until_deadline()), &self.shared.control)?;
        }
    }

    fn count_step(&mut self) -> Flowing {
        self.steps += 1;
        if let Some(max) = self.flow.limits.max_steps {
            if self.steps > max {
                return Err(Signal::Fail(RunError::new(ErrorCategory::Limit, format!("maximum number of steps reached ({max})"))));
            }
        }
        Ok(())
    }

    /// One attempt of a step, with its optional deadline.
    fn attempt(&mut self, step: &Step, path: &str) -> Result<(), (Signal, Option<Deadline>)> {
        self.count_step().map_err(|e| (e, None))?;
        let Some(timeout_ms) = step.step_timeout_ms else {
            return self.exec(step, path).map_err(|e| (e, None));
        };
        self.next_deadline += 1;
        let d = Deadline { id: self.next_deadline, timeout_ms, at: self.active_now().saturating_add(timeout_ms) };
        self.deadlines.push(d.clone());
        let r = self.exec(step, path);
        self.deadlines.retain(|x| x.id != d.id);
        match r {
            // Work that ended after the deadline (an action that could not be interrupted) still timed out.
            Ok(()) if self.active_now() > d.at => Err((Signal::Timeout(d.id), Some(d))),
            Ok(()) => Ok(()),
            Err(e) => Err((e, Some(d))),
        }
    }

    fn human_random(&mut self) -> f64 {
        match self.human_rng.as_mut() {
            Some(r) => r.next_f64(),
            None => self.random(),
        }
    }

    /// Humanization: optional bounded random delay before an input action.
    fn human_delay(&mut self) -> Flowing {
        if let Some(h) = self.humanize {
            if h.delay_ms > 0 {
                #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let d = (self.human_random() * (h.delay_ms as f64 + 1.0)).floor() as u64;
                self.sleep(d.min(h.delay_ms))?;
            }
        }
        Ok(())
    }

    fn human_target(&mut self, t: &Target) -> Target {
        match self.humanize {
            Some(h) if h.offset_px > 0 => {
                let mut draws = Vec::with_capacity(2);
                if matches!(t, Target::Point { space, .. } if *space != Space::Normalized) {
                    draws.push(self.human_random());
                    draws.push(self.human_random());
                }
                let mut it = draws.into_iter();
                humanize_target(t, h.offset_px, &mut || it.next().unwrap_or(0.0))
            }
            _ => t.clone(),
        }
    }

    fn run_step(&mut self, step: &Step, path: &str) -> Flowing {
        if step.is_disabled() {
            return Ok(());
        }
        self.gate()?;
        if self.opts.debug {
            let once = self.shared.take_step_once();
            if step.breakpoint == Some(true) || once {
                self.emit(RunEvent::Breakpoint { step_id: step.id.clone(), at: self.now() });
                self.shared.pause();
                self.gate()?;
            }
        }
        let t0 = self.now();
        self.emit(RunEvent::StepStart { step_id: step.id.clone(), step_type: step.type_name().to_owned(), path: path.to_owned(), at: t0 });
        let policy = step.on_error.clone();
        let mut attempt: u32 = 0;
        loop {
            let err = match self.attempt(step, path) {
                Ok(()) => {
                    let at = self.now();
                    let attempts = (attempt > 0).then_some(attempt + 1);
                    self.emit(RunEvent::StepEnd {
                        step_id: step.id.clone(),
                        ok: true,
                        duration_ms: at.saturating_sub(t0),
                        at,
                        attempts,
                        error: None,
                    });
                    return Ok(());
                }
                Err((Signal::Timeout(id), Some(d))) if id == d.id && !self.shared.control.is_stopped() => {
                    self.emit(RunEvent::Timeout { step_id: step.id.clone(), timeout_ms: d.timeout_ms, at: self.now() });
                    RunError {
                        step_id: Some(step.id.clone()),
                        path: Some(path.to_owned()),
                        message: format!("step timed out after {} ms", d.timeout_ms),
                        category: ErrorCategory::Timeout,
                    }
                }
                Err((Signal::Fail(e), _)) if !self.shared.control.is_stopped() => to_run_error(e, &step.id, path),
                Err((Signal::Fail(_) | Signal::Timeout(_), _)) if self.shared.control.is_stopped() => return Err(Signal::Abort),
                Err((other, _)) => return Err(other),
            };
            if err.category == ErrorCategory::Limit {
                return Err(Signal::Fail(err));
            }
            if let Some(p) = &policy {
                if p.strategy == ErrorStrategy::Retry && attempt < p.retries {
                    attempt += 1;
                    let mut rnd = || self.random();
                    let delay_ms = retry_delay_ms(p, attempt, &mut rnd);
                    self.emit(RunEvent::Retry {
                        step_id: step.id.clone(),
                        attempt,
                        at: self.now(),
                        delay_ms: Some(delay_ms),
                        error: Some(err.message.clone()),
                    });
                    self.sleep(delay_ms)?;
                    continue;
                }
            }
            let at = self.now();
            self.emit(RunEvent::StepEnd {
                step_id: step.id.clone(),
                ok: false,
                duration_ms: at.saturating_sub(t0),
                at,
                attempts: Some(attempt + 1),
                error: Some(err.clone()),
            });
            match &policy {
                Some(p) if p.strategy == ErrorStrategy::Continue => {
                    self.emit(RunEvent::Log {
                        level: LogLevel::Warn,
                        message: format!("step failed and was skipped: {}", err.message),
                        step_id: Some(step.id.clone()),
                        at: self.now(),
                    });
                    return Ok(());
                }
                Some(p) if p.strategy == ErrorStrategy::Goto && p.goto_step_id.is_some() => {
                    let target = p.goto_step_id.clone().unwrap_or_default();
                    self.emit(RunEvent::Log {
                        level: LogLevel::Warn,
                        message: format!("step failed, jumping to {target}: {}", err.message),
                        step_id: Some(step.id.clone()),
                        at: self.now(),
                    });
                    return Err(Signal::Goto(target));
                }
                _ => return Err(Signal::Fail(err)),
            }
        }
    }

    fn count_action(&mut self) -> Flowing {
        self.actions += 1;
        if self.actions > self.flow.limits.max_actions {
            return Err(Signal::Fail(RunError::new(
                ErrorCategory::Limit,
                format!("maximum number of actions reached ({})", self.flow.limits.max_actions),
            )));
        }
        Ok(())
    }

    fn count_iteration(&mut self) -> Flowing {
        self.iterations += 1;
        if self.iterations > self.flow.limits.max_iterations {
            return Err(Signal::Fail(RunError::new(
                ErrorCategory::Limit,
                format!("maximum number of loop iterations reached ({})", self.flow.limits.max_iterations),
            )));
        }
        Ok(())
    }

    fn random(&self) -> f64 {
        self.opts.random.as_ref().map_or_else(default_random, |r| r())
    }

    fn with_env<T>(&self, f: impl FnOnce(&ExprEnv<'_>) -> T) -> T {
        let clock = &self.shared.clock;
        #[allow(clippy::cast_precision_loss)]
        let now = || clock.now() as f64;
        let random = || self.random();
        let window = |q: &str, active: bool| self.window_is(q, active);
        f(&ExprEnv { vars: &self.vars, now: &now, random: &random, window: Some(&window) })
    }

    fn eval(&self, src: &str) -> Flowing<Value> {
        Ok(self.with_env(|env| crate::expr::eval_expr(src, env))?)
    }

    fn text(&self, s: &str) -> Flowing<String> {
        self.text_with(s, false)
    }

    /// `mask_secrets`: secrets must exist but render as the mask (log lines end up in the ledger).
    fn text_with(&self, s: &str, mask_secrets: bool) -> Flowing<String> {
        let resolver: crate::expr::SecretLookup<'_> = match self.opts.secret.as_deref() {
            Some(f) => Some(f),
            None => None,
        };
        Ok(self.with_env(|env| interpolate_with(s, env, resolver, mask_secrets))?)
    }

    fn set_var(&mut self, name: &str, value: Value) {
        self.vars.insert(name.to_owned(), value.clone());
        self.emit(RunEvent::Var { name: name.to_owned(), value, at: self.now() });
    }

    /// Runs one backend call with the nearest step deadline armed on the run's control block, so
    /// a blocking action (window wait, image search, HTTP, OCR, question box) is pre-empted when
    /// the deadline passes instead of running to its end.
    ///
    /// Any error from a pre-empted action is the timeout of the deadline's owner, exactly as in
    /// engine.ts where the action rejects with the abort reason of the timed-out scope. An action
    /// that still succeeds late is caught by the after-the-fact check in [`FlowRun::attempt`].
    fn backend_call<T>(&mut self, call: impl FnOnce(&mut dyn InputBackend, &RunControl) -> Result<T, BackendError>) -> Flowing<T> {
        // Nearest deadline; on a tie the outermost (first pushed) one, like `check_deadlines`.
        let nearest = self.deadlines.iter().min_by_key(|d| d.at).map(|d| (d.id, d.at));
        let control = &self.shared.control;
        // Virtual clocks give no instant: nothing is armed and only the checks in `gate` apply.
        let paused_ms = self.now().saturating_sub(self.active_now());
        let armed = nearest.and_then(|(id, at)| self.shared.clock.instant_after(at.saturating_add(paused_ms)).map(|instant| (id, instant)));
        control.arm_deadline(armed.map(|(_, instant)| instant));
        let result = call(self.backend.as_mut(), control);
        // Read before disarming: afterwards the control block no longer knows about the deadline.
        let fired = control.timed_out();
        control.arm_deadline(None);
        match (result, armed) {
            (Ok(v), _) => Ok(v),
            (Err(_), Some((id, _))) if fired => Err(Signal::Timeout(id)),
            (Err(e), _) if e.aborted => Err(Signal::Abort),
            (Err(e), _) => Err(Signal::Fail(RunError::new(e.category.unwrap_or(ErrorCategory::Action), e.message))),
        }
    }

    fn perform(&mut self, action: &InputAction) -> Flowing<Value> {
        self.backend_call(|backend, control| backend.perform(action, control))
    }

    #[allow(clippy::too_many_lines)]
    fn exec(&mut self, s: &Step, path: &str) -> Flowing {
        if !matches!(s.kind, StepKind::Wait { .. }) {
            self.began = None;
        }
        if matches!(
            s.kind,
            StepKind::Click { .. }
                | StepKind::Move { .. }
                | StepKind::Drag { .. }
                | StepKind::Scroll { .. }
                | StepKind::Key { .. }
                | StepKind::Type { .. }
        ) {
            self.count_action()?;
            self.check_takeover()?;
            if !matches!(s.kind, StepKind::Key { .. }) {
                self.human_delay()?;
            }
            if self.flow.mode == FlowMode::Easy && self.humanize.is_none() {
                self.began = match &s.kind {
                    StepKind::Click { hold_ms, clicks, .. } => Some(hold_ms.saturating_mul(u64::from(*clicks))),
                    StepKind::Type { .. } | StepKind::Key { .. } => Some(0),
                    _ => None,
                }
                .map(|held| (self.active_now(), held));
            }
        }
        match &s.kind {
            StepKind::Click { target, button, clicks, hold_ms, modifiers, look } => {
                let target = match look {
                    Some(look) => self.seen_target(target, look, &s.id)?,
                    None => self.target(target)?,
                };
                self.perform(&InputAction::Click {
                    target: target.clone(),
                    button: *button,
                    clicks: *clicks,
                    hold_ms: *hold_ms,
                    modifiers: modifiers.clone(),
                })?;
                self.track(Some(&target));
            }
            StepKind::Move { target, duration_ms } => {
                let target = self.target(target)?;
                self.perform(&InputAction::Move { target: target.clone(), duration_ms: *duration_ms })?;
                self.track(Some(&target));
            }
            StepKind::Drag { from, to, duration_ms, button } => {
                let from = self.target(from)?;
                let to = self.target(to)?;
                self.perform(&InputAction::Drag { from, to: to.clone(), duration_ms: *duration_ms, button: *button })?;
                self.track(Some(&to));
            }
            StepKind::Scroll { dx, dy, target } => {
                let target = match target {
                    Some(t) => Some(self.place(t)?),
                    None => None,
                };
                self.perform(&InputAction::Scroll { dx: *dx, dy: *dy, target: target.clone() })?;
                if target.is_some() {
                    self.track(target.as_ref());
                }
            }
            StepKind::Key { key, modifiers, action, repeat } => {
                for i in 0..*repeat {
                    if i > 0 {
                        self.gate()?;
                        self.count_action()?;
                    }
                    self.human_delay()?;
                    self.perform(&InputAction::Key { key: key.clone(), modifiers: modifiers.clone(), action: *action })?;
                }
            }
            StepKind::Type { text, per_char_delay_ms } => {
                let text = self.text(text)?;
                if let Some((_, held)) = &mut self.began {
                    *held = per_char_delay_ms.saturating_mul(text.encode_utf16().count() as u64);
                }
                self.perform(&InputAction::Type { text, per_char_delay_ms: *per_char_delay_ms })?;
            }
            StepKind::Wait { ms, jitter_ms } => {
                let jitter = if *jitter_ms > 0 {
                    #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                    let j = (self.random() * (*jitter_ms as f64 + 1.0)).floor() as u64;
                    j
                } else {
                    0
                };
                // "Every 250 ms" in an Easy flow is from click to click (`waitAfterInput` in engine.ts).
                let took = self.began.take().map_or(0, |(at, held)| self.active_now().saturating_sub(at).saturating_sub(held));
                self.sleep(ms.saturating_sub(took) + jitter)?;
            }
            StepKind::WaitFor { condition, poll_ms, timeout_ms } => {
                let deadline = self.active_now() + timeout_ms;
                loop {
                    if self.holds(condition)? {
                        return Ok(());
                    }
                    let left = deadline.saturating_sub(self.active_now());
                    if left == 0 {
                        return Err(Signal::Fail(RunError {
                            step_id: Some(s.id.clone()),
                            path: Some(path.to_owned()),
                            message: format!("condition not met within {timeout_ms} ms"),
                            category: ErrorCategory::Target,
                        }));
                    }
                    // Never sleep past the deadline: timeout 1 s with pollMs 60 s fails after 1 s.
                    self.sleep((*poll_ms).min(left))?;
                }
            }
            StepKind::SetVar { name, value } => {
                let v = self.eval(value)?;
                self.set_var(name, v);
            }
            StepKind::Log { message, level } => {
                let message = self.text_with(message, true)?;
                self.emit(RunEvent::Log { level: *level, message, step_id: Some(s.id.clone()), at: self.now() });
            }
            StepKind::Notify { title, body } => {
                let (title, body) = (self.text(title)?, self.text(body)?);
                self.perform(&InputAction::Notify { title, body })?;
            }
            StepKind::Confirm { message, result_var } => {
                let message = self.text(message)?;
                let ok = self.backend_call(|backend, control| backend.confirm(&message, control))?;
                if let Some(var) = result_var {
                    self.set_var(var, Value::Bool(ok));
                } else if !ok {
                    return Err(Signal::Stop("declined".into()));
                }
            }
            StepKind::Clipboard { op, value, var } => {
                if *op == crate::schema::ClipboardOp::Set {
                    let value = self.text(value.as_deref().unwrap_or(""))?;
                    self.perform(&InputAction::ClipboardSet { value })?;
                } else {
                    let v = self.perform(&InputAction::ClipboardGet)?;
                    if let Some(var) = var {
                        let v = if v == Value::Null { Value::Str(String::new()) } else { v };
                        self.set_var(var, v);
                    }
                }
            }
            StepKind::LaunchApp { app, args } => {
                let args = args.iter().map(|a| self.text(a)).collect::<Result<Vec<_>, _>>()?;
                self.perform(&InputAction::LaunchApp { app: app.clone(), args })?;
            }
            StepKind::OpenUrl { url } => {
                let url = self.text(url)?;
                self.perform(&InputAction::OpenUrl { url })?;
            }
            StepKind::Window { op, match_, rect } => {
                let mut match_ = match_.clone();
                if let Some(title) = &match_.title {
                    match_.title = Some(self.text(title)?);
                }
                self.perform(&InputAction::Window { op: *op, match_, rect: *rect })?;
            }
            StepKind::AndroidGlobal { action } => {
                self.perform(&InputAction::AndroidGlobal { action: *action })?;
            }
            StepKind::Http { method, url, headers, body, result_var } => {
                let mut h = IndexMap::new();
                for (k, v) in headers {
                    h.insert(k.clone(), self.text(v)?);
                }
                let url = self.text(url)?;
                let body = match body {
                    Some(b) => Some(self.text(b)?),
                    None => None,
                };
                let res = self.perform(&InputAction::Http { method: *method, url, headers: h, body })?;
                if let Some(var) = result_var {
                    self.set_var(var, res);
                }
            }
            StepKind::File { op, path: file_path, dest, content, result_var } => {
                let file_path = self.text(file_path)?;
                let dest = match dest.as_deref() {
                    Some(d) if !d.is_empty() => Some(self.text(d)?),
                    Some(d) => Some(d.to_owned()),
                    None => None,
                };
                let content = match content {
                    Some(c) => Some(self.text(c)?),
                    None => None,
                };
                let res = self.perform(&InputAction::File { op: *op, path: file_path, dest, content })?;
                if let Some(var) = result_var {
                    self.set_var(var, res);
                }
            }
            StepKind::Ocr { region, result_var, display } => {
                let region = match display {
                    Some(r) => place_rect(&self.display(r)?.bounds, region, "display"),
                    None => *region,
                };
                let res = self.perform(&InputAction::Ocr { region })?;
                self.set_var(result_var, Value::Str(res.to_js_string()));
            }
            StepKind::FindImage { target, result_var, timeout_ms } => {
                let (reference, confidence, scoped) = match target {
                    Target::Image(img) => (img.reference.clone(), img.confidence, img.display.is_some()),
                    _ => (String::new(), 0.9, false),
                };
                // The search region is only passed for display-scoped steps (older flows keep searching the whole screen).
                let region = if scoped {
                    match self.place(target)? {
                        Target::Image(img) => img.region,
                        _ => None,
                    }
                } else {
                    None
                };
                let res = self.perform(&InputAction::FindImage { reference, confidence, timeout_ms: *timeout_ms, region })?;
                self.set_var(result_var, res);
            }
            StepKind::PixelCheck { at, color, tolerance, result_var } => {
                let c = self.read_pixel(at)?;
                let v = match color {
                    Some(want) => Value::Bool(color_distance(c, parse_color(want).unwrap_or([0, 0, 0])) <= *tolerance),
                    None => Value::Str(to_hex_color(c)),
                };
                self.set_var(result_var, v);
            }
            StepKind::WaitForPixel { at, color, tolerance, not, poll_ms, timeout_ms } => {
                let deadline = timeout_ms.map(|t| self.active_now() + t);
                let want = parse_color(color).unwrap_or([0, 0, 0]);
                loop {
                    let matched = color_distance(self.read_pixel(at)?, want) <= *tolerance;
                    if matched != (*not == Some(true)) {
                        return Ok(());
                    }
                    let left = deadline.map_or(*poll_ms, |d| d.saturating_sub(self.active_now()));
                    if left == 0 {
                        return Err(Signal::Fail(RunError {
                            step_id: Some(s.id.clone()),
                            path: Some(path.to_owned()),
                            message: format!("pixel condition not met within {} ms", timeout_ms.unwrap_or(0)),
                            category: ErrorCategory::Target,
                        }));
                    }
                    self.sleep((*poll_ms).min(left))?;
                }
            }
            StepKind::MatchScene { scenes, min_similarity, result_var, similarity_var } => {
                let names: Vec<String> = match scenes {
                    Some(list) => list.clone(),
                    None => self.scope.scenes.iter().flatten().map(|sc| sc.name.clone()).collect(),
                };
                let (mut best_name, mut best_sim) = (String::new(), -1.0_f64);
                for name in names {
                    let scene = self.scene(&name)?;
                    let sim = self.scene_similarity(&scene)?;
                    if sim > best_sim {
                        best_sim = sim;
                        best_name = name;
                    }
                }
                let result = if best_sim >= *min_similarity { best_name } else { String::new() };
                self.set_var(result_var, Value::Str(result));
                if let Some(var) = similarity_var {
                    self.set_var(var, Value::Num(best_sim.max(0.0)));
                }
            }
            StepKind::SwitchProfile { profile_id } => {
                self.perform(&InputAction::SwitchProfile { profile_id: profile_id.clone() })?;
            }
            StepKind::RunFlow { flow_id } => {
                let max = self.opts.max_call_depth.unwrap_or(8);
                let target = self.opts.resolve_flow.as_ref().and_then(|r| r(flow_id));
                let Some(target) = target else {
                    return Err(Signal::Fail(RunError {
                        step_id: Some(s.id.clone()),
                        path: Some(path.to_owned()),
                        message: format!("flow \"{flow_id}\" not found"),
                        category: ErrorCategory::Validation,
                    }));
                };
                if self.call_depth >= max {
                    return Err(Signal::Fail(RunError {
                        step_id: Some(s.id.clone()),
                        path: Some(path.to_owned()),
                        message: "runFlow nesting too deep".into(),
                        category: ErrorCategory::Limit,
                    }));
                }
                // The callee's own declared variables exist before its steps run (engine.ts "runFlow").
                if let Err(Signal::Fail(mut e)) = self.init_vars(&target, true) {
                    e.step_id = Some(s.id.clone());
                    e.path = Some(path.to_owned());
                    return Err(Signal::Fail(e));
                }
                self.call_depth += 1;
                // What the called flow was made with; without its own, it works on the caller's stage and scenes.
                let own = ScreenScope {
                    stage: target.stage.clone().or_else(|| self.scope.stage.clone()),
                    scenes: target.scenes.clone().filter(|s| !s.is_empty()).or_else(|| self.scope.scenes.clone()),
                    on_missing: target.on_missing_display.or(self.scope.on_missing),
                };
                let key = |s: &ScreenScope| s.stage.as_ref().map_or_else(|| "primary".to_owned(), |st| display_ref_key(&st.display));
                // Another stage: where the pointer was put on the old one says nothing about a takeover.
                let moved = key(&own) != key(&self.scope);
                let caller = std::mem::replace(&mut self.scope, own);
                if moved {
                    self.last_pointer = None;
                }
                let r = self.run_top_level(&target.steps, Some(&format!("{path}>{flow_id}")));
                self.call_depth -= 1;
                self.scope = caller;
                if moved {
                    self.last_pointer = None;
                }
                r?;
            }
            StepKind::Stop { reason } => return Err(Signal::Stop(reason.clone().unwrap_or_else(|| "stop step".into()))),
            StepKind::Break => return Err(Signal::Break),
            StepKind::Continue => return Err(Signal::Continue),
            StepKind::Group { body, .. } => self.run_list(body, path)?,
            StepKind::If { condition, then, else_ } => {
                if self.holds(condition)? {
                    self.run_list(then, &format!("{path}.then"))?;
                } else {
                    self.run_list(else_, &format!("{path}.else"))?;
                }
            }
            StepKind::Loop { mode, count, condition, index_var, cooldown_ms, body } => {
                let body_path = format!("{path}.body");
                let mut i: u64 = 0;
                let mut round_start: u64 = 0;
                loop {
                    if *mode == LoopMode::Count && i >= count.unwrap_or(0) {
                        return Ok(());
                    }
                    if let Some(cd) = cooldown_ms.filter(|c| *c > 0 && i > 0) {
                        let rest = (round_start + cd).saturating_sub(self.now());
                        if rest > 0 {
                            self.sleep(rest)?;
                        }
                    }
                    if *mode == LoopMode::While {
                        let holds = match condition {
                            Some(c) => self.holds(c)?,
                            None => false,
                        };
                        if !holds {
                            return Ok(());
                        }
                    }
                    self.count_iteration()?;
                    round_start = self.now();
                    if let Some(var) = index_var {
                        #[allow(clippy::cast_precision_loss)]
                        self.set_var(var, Value::Num(i as f64));
                    }
                    match self.run_list(body, &body_path) {
                        Ok(()) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => return Ok(()),
                        Err(other) => return Err(other),
                    }
                    i += 1;
                    // A loop whose body never waits would spin; always yield so stop/pause stay responsive.
                    self.gate()?;
                    if body.is_empty() {
                        self.sleep(SLICE_MS)?;
                    }
                }
            }
            StepKind::ForEach { list, item_var, body } => {
                let items = match self.eval(list)? {
                    Value::List(l) => l,
                    other => vec![other],
                };
                let body_path = format!("{path}.body");
                for item in items {
                    self.count_iteration()?;
                    self.set_var(item_var, item);
                    match self.run_list(body, &body_path) {
                        Ok(()) | Err(Signal::Continue) => {}
                        Err(Signal::Break) => return Ok(()),
                        Err(other) => return Err(other),
                    }
                    self.gate()?;
                }
            }
            StepKind::Try { body, catch, error_var } => match self.run_list(body, &format!("{path}.body")) {
                Ok(()) => {}
                Err(Signal::Fail(e)) if !self.shared.control.is_stopped() => {
                    let err = to_run_error(e.clone(), &s.id, path);
                    if err.category == ErrorCategory::Limit {
                        return Err(Signal::Fail(e));
                    }
                    if let Some(var) = error_var {
                        self.set_var(var, Value::Str(err.message));
                    }
                    self.run_list(catch, &format!("{path}.catch"))?;
                }
                Err(Signal::Fail(_)) => return Err(Signal::Abort),
                Err(other) => return Err(other),
            },
        }
        Ok(())
    }

    fn handle_terminal(&mut self, sig: Signal) -> RunResult {
        if self.shared.control.is_stopped() {
            let reason = self.shared.control.lock().stop_reason.clone().unwrap_or_else(|| "user".into());
            return self.finish(RunStatus::Stopped, Some(reason), None);
        }
        match sig {
            Signal::Stop(reason) => self.finish(RunStatus::Stopped, Some(reason), None),
            Signal::Abort => self.finish(RunStatus::Stopped, Some("user".into()), None),
            Signal::Break | Signal::Continue | Signal::Goto(_) => self.finish(RunStatus::Completed, None, None),
            Signal::Fail(err) => {
                self.emit(RunEvent::Error { error: err.clone(), at: self.now() });
                let msg = err.message.clone();
                self.finish(RunStatus::Failed, Some(msg), Some(err))
            }
            Signal::Timeout(_) => {
                let err = RunError::new(ErrorCategory::Timeout, "step timed out");
                self.emit(RunEvent::Error { error: err.clone(), at: self.now() });
                self.finish(RunStatus::Failed, Some(err.message.clone()), Some(err))
            }
        }
    }

    fn finish(&mut self, status: RunStatus, reason: Option<String>, error: Option<RunError>) -> RunResult {
        self.shared.set_state(match status {
            RunStatus::Completed => RunState::Completed,
            RunStatus::Stopped => RunState::Stopped,
            RunStatus::Failed => RunState::Failed,
        });
        let ended_at = self.now();
        RunResult {
            status,
            reason,
            error,
            actions: self.actions,
            iterations: self.iterations,
            steps: self.steps,
            duration_ms: ended_at.saturating_sub(self.started_at),
            vars: self.vars.clone(),
            started_at: self.started_at,
            ended_at,
        }
    }
}

fn default_for(t: VarType) -> Value {
    match t {
        VarType::Number => Value::Num(0.0),
        VarType::Boolean => Value::Bool(false),
        VarType::List => Value::List(Vec::new()),
        VarType::String => Value::Str(String::new()),
    }
}

/// True when any step targets points/regions in `screen` space (`usesScreenCoordinates`).
pub fn uses_screen_coordinates(steps: &[Step]) -> bool {
    let mut uses = false;
    let on_screen = |t: &Target| {
        matches!(
            t,
            Target::Point { space: Space::Screen, .. }
                | Target::Calc { space: Space::Screen, .. }
                | Target::Region { space: Space::Screen, .. }
        )
    };
    crate::schema::walk_steps(steps, &mut |s, _, _| {
        if s.targets().into_iter().any(on_screen) {
            uses = true;
        }
        // Probes read pixels at recorded positions too: a different screen geometry needs the same confirmation.
        match &s.kind {
            StepKind::PixelCheck { at, .. } | StepKind::WaitForPixel { at, .. } if on_screen(at) => uses = true,
            StepKind::Ocr { .. } => uses = true, // the region is always in screen pixels
            _ => {}
        }
        if s.condition().and_then(|c| c.pixel.as_ref()).is_some_and(|px| on_screen(&px.at)) {
            uses = true;
        }
    });
    uses
}

/// Convenience: run a flow to completion on the current thread.
pub fn run_flow(flow: Flow, backend: Box<dyn InputBackend>, opts: RunOptions) -> RunResult {
    FlowRun::new(flow, backend, opts).start()
}

#[cfg(test)]
mod tests {
    use super::{elevated_target_message, slept, Clock, RealClock, RunControl};
    use std::time::{Duration, Instant};

    #[test]
    fn time_asleep_is_told_from_the_tick_of_the_clock() {
        assert_eq!(slept(0, 60_000, 59_985), 0);
        assert_eq!(slept(0, 3_660_000, 60_000), 3_600_000);
        // Known already: a few ticks more or less change nothing, a second sleep does.
        assert_eq!(slept(3_600_000, 3_720_016, 120_000), 3_600_000);
        assert_eq!(slept(3_600_000, 3_720_000, 119_990), 3_600_000);
        assert_eq!(slept(3_600_000, 5_520_000, 120_000), 5_400_000);
    }

    #[test]
    fn waits_end_on_time_and_a_stop_is_seen_soon() {
        let (clock, c) = (RealClock::default(), RunControl::new());
        let t = Instant::now();
        for _ in 0..50 {
            clock.sleep(10, &c).expect("not stopped");
        }
        // A tick of 15.6 ms would make it 780 ms. Wide, for a busy machine.
        assert!((Duration::from_millis(500)..Duration::from_millis(720)).contains(&t.elapsed()), "{:?}", t.elapsed());
        let t = Instant::now();
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(30));
                c.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
                c.cv.notify_all();
            });
            assert!(clock.sleep(5000, &c).is_err());
        });
        assert!(t.elapsed() < Duration::from_millis(500), "{:?}", t.elapsed());
    }

    #[test]
    fn the_administrator_message_names_the_app_and_the_way_out() {
        let m = elevated_target_message(" Game.exe ");
        assert!(m.starts_with("\u{201c}Game.exe\u{201d} is running as administrator"), "{m}");
        assert!(m.contains("Run as administrator"), "{m}");
        assert!(elevated_target_message("").starts_with("That app is running as administrator"));
    }
}
