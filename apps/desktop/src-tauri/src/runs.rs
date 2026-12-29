//! Starting and controlling native runs.
//!
//! Runs execute on their own threads in the Rust engine, so they keep going while the window is
//! hidden. Every engine event is forwarded as `BridgeEvent::Run`, and the final result as
//! `BridgeEvent::RunEnded`.
//!
//! Runs started by a trigger (hotkey, Keyforge, schedule, app/device event) have nobody watching
//! the app, so a failure — or a start that did not happen — is also shown as a notification.
//! Risky steps approved once in the app are remembered ([`crate::approvals`]) so such runs can
//! start at all.

use crate::approvals;
use crate::platform;
use crate::run_keys;
use crate::run_window;
use crate::state::{labels, lock, notify_flow_problem, AppState, Hooks, RunEntry};
use crate::triggers::combo;
use crate::window_prefs::{fill, TrayLabels};
use autoflow_engine::bridge::{ActiveRun, ActiveRuns, BridgeEvent, HotkeyAction, TriggerSource};
use autoflow_engine::risk::RiskReport;
use autoflow_engine::schema::{Flow, Hotkey, Modifier, Platform, Trigger};
use autoflow_engine::{
    ErrorCategory, FlowRun, InputBackend, MockBackend, RunControl, RunError, RunEvent, RunHandle, RunOptions, RunResult, RunState,
    RunStatus, Value,
};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Manager};

/// Who started a run, which decides how approvals work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The web app, which already showed the pre-run sheet.
    Ui {
        /// Risky steps approved.
        approved_risk: bool,
        /// Screen change approved.
        approved_screen: bool,
        /// A temporary variant of a saved flow ("run from here", "run only this step"): it must
        /// not replace the copy triggers start, nor the approval stored for the full flow.
        transient: bool,
    },
    /// A person pressed a hotkey or a Keyforge mapping: approvals use a native dialog, unless
    /// exactly these steps were already approved in the app.
    Attended,
    /// Schedules and app/device events: nobody to ask, so risky steps only pass when exactly
    /// these steps were approved in the app before.
    Unattended,
}

/// The modifiers a hand is still on when `flow` starts: those of the hotkey or gesture that started it. The keys of a
/// Keyforge mapping are not known here; Shift is left out for it, games hold it for its own sake.
fn start_keys(flow: &Flow, source: Option<TriggerSource>) -> Vec<Modifier> {
    match (source, &flow.trigger) {
        (Some(TriggerSource::Keyforge), _) => vec![Modifier::Ctrl, Modifier::Alt, Modifier::Meta],
        (Some(TriggerSource::Gesture), Trigger::Gesture { modifiers, .. }) => modifiers.clone(),
        (Some(TriggerSource::Hotkey), trigger) => {
            let own = match trigger {
                Trigger::Hotkey { hotkey, .. } => Some(hotkey),
                _ => None,
            };
            own.into_iter().chain(&flow.hotkeys.start).flat_map(|h| h.modifiers.iter().copied()).collect()
        }
        _ => Vec::new(),
    }
}

/// Why a run did not start.
enum StartError {
    /// `preventOverlap` / `cooldownMs` skipped a trigger-initiated start (expected, not a fault).
    Skipped(String),
    /// The run could not be started.
    Failed(String),
}

/// Stores the approval of a flow's risky steps (memory and `approved.json`).
fn remember_approval(app: &AppHandle, flow_id: &str, steps_hash: &str) {
    let state = app.state::<AppState>();
    let mut approved = lock(&state.approved);
    if approvals::remember(&mut approved, flow_id, steps_hash) {
        if let Err(e) = approvals::save(&state.approved_path, &approved) {
            crate::crash::note(&format!("cannot save the approval: {e}"));
        }
    }
}

/// A screen as people read it: `1920×1080 @ 125%`.
fn screen_text(s: &autoflow_engine::ScreenInfo) -> String {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let percent = (s.scale * 100.0).round().clamp(0.0, 10_000.0) as u32;
    format!("{}×{} @ {percent}%", s.width, s.height)
}

fn risk_question(labels: &TrayLabels, name: &str, report: &RiskReport) -> String {
    let what: Vec<&str> = report.permissions.iter().map(|p| labels.permissions.get(p).unwrap_or(p).as_str()).collect();
    fill(&labels.approve_risk, &[("name", name), ("score", &report.score.to_string()), ("what", &what.join(", "))])
}

/// Countdown of flows nobody chose one for (schema.ts `Limits`).
const DEFAULT_COUNTDOWN_MS: u64 = 3000;

/// The countdown is there to go to the other app after a click on Run. Who presses a hotkey or draws a gesture is there
/// already; one that was chosen stays.
fn skips_countdown(source: Option<TriggerSource>, countdown_ms: u64) -> bool {
    matches!(source, Some(TriggerSource::Hotkey | TriggerSource::Gesture)) && countdown_ms == DEFAULT_COUNTDOWN_MS
}

/// Starts a run. Every run honours `preventOverlap`; trigger-initiated ones also `cooldownMs`.
pub fn start(app: &AppHandle, flow: Flow, inputs: IndexMap<String, Value>, origin: Origin, dry_run: bool) -> Result<String, String> {
    try_start(app, flow, inputs, origin, None, dry_run).map_err(|e| match e {
        StartError::Skipped(reason) | StartError::Failed(reason) => reason,
    })
}

#[allow(clippy::too_many_lines)]
fn try_start(
    app: &AppHandle,
    flow: Flow,
    inputs: IndexMap<String, Value>,
    origin: Origin,
    source: Option<TriggerSource>,
    dry_run: bool,
) -> Result<String, StartError> {
    let state = app.state::<AppState>();
    // Also for a run started in the app: a double click on Run made two of them, clicking at once.
    if flow.limits.prevent_overlap && !dry_run && lock(&state.runs).values().any(|r| r.flow_id == flow.id) {
        // A run somebody paused and forgot would keep a schedule from starting for good: say so, once per run.
        let paused =
            lock(&state.runs).iter().find(|(_, r)| r.flow_id == flow.id && r.handle.state() == RunState::Paused).map(|(id, _)| id.clone());
        if let Some(id) = paused.filter(|_| !matches!(origin, Origin::Ui { .. })) {
            static NOTICED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
            if lock(&NOTICED).insert(id) {
                return Err(StartError::Failed(labels(app).still_paused));
            }
        }
        return Err(StartError::Skipped(format!("\u{201c}{}\u{201d} is already running", flow.name)));
    }
    if !matches!(origin, Origin::Ui { .. }) {
        let mut last = lock(&state.last_trigger);
        if let Some(t) = last.get(&flow.id) {
            if t.elapsed().as_millis() < u128::from(flow.limits.cooldown_ms) {
                return Err(StartError::Skipped(format!("\u{201c}{}\u{201d} is cooling down", flow.name)));
            }
        }
        last.insert(flow.id.clone(), Instant::now());
    }
    let transient = matches!(origin, Origin::Ui { transient: true, .. });
    let library: HashMap<String, Flow> = {
        let mut known = lock(&state.library);
        if transient {
            // Visible to this run only (a flow may call itself through runFlow).
            let mut local = known.clone();
            local.insert(flow.id.clone(), flow.clone());
            local
        } else {
            known.insert(flow.id.clone(), flow.clone());
            known.clone()
        }
    };

    let run_id: Arc<OnceLock<String>> = Arc::new(OnceLock::new());
    // The run's own control, so Halt / Stop also dismisses an approval dialog that is still open.
    let run_handle: Arc<OnceLock<RunHandle>> = Arc::new(OnceLock::new());
    let (sink_id, sink_app) = (Arc::clone(&run_id), app.clone());
    let name = flow.name.clone();
    // The approval covers exactly these steps and those of the flows they call (the same snapshot
    // of the library this run resolves `runFlow` against): any edit changes the hash and asks again.
    let presses = run_keys::presses(&flow, &library);
    let steps_hash = approvals::steps_hash(&flow, &library);
    let remembered = steps_hash.as_deref().is_some_and(|h| approvals::is_approved(&lock(&state.approved), &flow.id, h));
    let (confirm_risk, confirm_screen): (autoflow_engine::engine::RiskApproval, autoflow_engine::engine::ScreenApproval) = match origin {
        Origin::Ui { approved_risk, approved_screen, transient } => {
            let (approval_app, approval_flow) = (app.clone(), flow.id.clone());
            (
                Box::new(move |_| {
                    // The engine only asks when the flow has steps that need approval. A real run
                    // approved in the pre-run sheet is remembered for trigger-started runs; a dry
                    // run performs nothing, so its approval does not count.
                    if approved_risk && !dry_run && !transient {
                        if let Some(hash) = &steps_hash {
                            remember_approval(&approval_app, &approval_flow, hash);
                        }
                    }
                    approved_risk
                }),
                Box::new(move |_, _| approved_screen),
            )
        }
        Origin::Attended => {
            let n2 = name.clone();
            let (l1, l2) = (labels(app), labels(app));
            let (h1, h2) = (Arc::clone(&run_handle), Arc::clone(&run_handle));
            let ask = |q: &str, h: &OnceLock<RunHandle>| match h.get() {
                Some(h) => platform::ask(q, h.control()),
                None => platform::ask(q, &RunControl::new()),
            };
            (
                Box::new(move |r| remembered || ask(&risk_question(&l1, &name, r), &h1)),
                Box::new(move |rec, live| {
                    let q = fill(&l2.approve_screen, &[("name", &n2), ("recorded", &screen_text(rec)), ("current", &screen_text(live))]);
                    ask(&q, &h2)
                }),
            )
        }
        Origin::Unattended => (Box::new(move |_| remembered), Box::new(|_, _| false)),
    };
    // A real run from the app that clicks or reads the screen: AutoFlow's own window must not be
    // under its pointer (see `run_window`). Minimized once the steps start, restored when it ends.
    let run_window = (matches!(origin, Origin::Ui { .. }) && !dry_run && run_window::uses_screen(&flow, &library))
        .then(|| run_window::RunWindow::new(app));
    let sink_window = run_window.clone();
    // Dropped with the run's event sink, when the run is over.
    let awake = if dry_run { None } else { platform::keep_awake(run_window::watches_screen(&flow, &library)) };
    let keep_clipboard = !dry_run && lock(&state.window_prefs).restore_clipboard && run_window::uses_clipboard(&flow, &library);
    let opts = RunOptions {
        on_event: Some(Arc::new(move |e: &RunEvent| {
            if let (Some(k), RunEvent::State { state, .. }) = (&awake, e) {
                k.set(matches!(state, RunState::Running | RunState::Countdown));
            }
            if let (Some(w), RunEvent::State { state: RunState::Running, .. }) = (&sink_window, e) {
                w.engage();
            }
            if let Some(id) = sink_id.get() {
                sink_app.state::<AppState>().outbox.send(BridgeEvent::Run { run_id: id.clone(), event: e.clone(), dropped: 0 });
            }
        })),
        inputs,
        secret: Some(Arc::new(platform::secret_get)),
        resolve_flow: Some(Arc::new(move |id: &str| library.get(id).cloned())),
        confirm_risk: Some(confirm_risk),
        confirm_screen_change: Some(confirm_screen),
        // onMissingDisplay "ask": a topmost dialog asks people; with nobody there the answer is no.
        confirm_missing_display: Some(Box::new({
            let (ask_handle, text) = (Arc::clone(&run_handle), labels(app).approve_display);
            move |display: &str| {
                origin != Origin::Unattended
                    && ask_handle.get().is_some_and(|h| platform::ask(&fill(&text, &[("display", display)]), h.control()))
            }
        })),
        skip_countdown: skips_countdown(source, flow.limits.countdown_ms),
        ..RunOptions::default()
    };
    let backend: Box<dyn InputBackend> = if dry_run {
        let mock = MockBackend::new(Platform::Windows).with_screen(platform::screen_info());
        let displays = platform::displays();
        Box::new(if displays.is_empty() { mock } else { mock.with_displays(displays) })
    } else {
        platform::real_backend(Arc::new(Hooks { app: app.clone() }), start_keys(&flow, source), keep_clipboard)
            .map_err(StartError::Failed)?
    };
    let (flow_id, flow_name, prevent_overlap) = (flow.id.clone(), flow.name.clone(), flow.limits.prevent_overlap);
    let (stop, pause) = (flow.hotkeys.stop.clone(), flow.hotkeys.pause.clone());
    let run = FlowRun::new(flow, backend, opts);
    let id = run.id().to_owned();
    let _set = run_id.set(id.clone());
    let _set_handle = run_handle.set(run.handle());
    {
        // Checked again under the same lock as the insert: two triggers firing at once both passed
        // the early check above, and only one of them may start.
        let mut runs = lock(&state.runs);
        if prevent_overlap && !dry_run && runs.values().any(|r| r.flow_id == flow_id) {
            return Err(StartError::Skipped(format!("\u{201c}{flow_name}\u{201d} is already running")));
        }
        runs.insert(id.clone(), RunEntry { handle: run.handle(), flow_id: flow_id.clone(), started_at: unix_ms(), presses, stop, pause });
    }
    let (app2, id2) = (app.clone(), id.clone());
    let spawned = std::thread::Builder::new().name(format!("autoflow-{id}")).stack_size(8 * 1024 * 1024).spawn(move || {
        // Not before: the hotkey thread, which may have started this run, has to answer.
        refresh_keys(&app2, Some((&flow_id, &flow_name)));
        // A panic inside the engine must not leave a zombie entry in the run map: the web app would
        // keep showing the run as active with no RunEnded ever arriving.
        let result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run.start())) {
            Ok(result) => result,
            Err(payload) => panicked(payload.as_ref()),
        };
        if let Some(w) = &run_window {
            w.release();
        }
        lock(&app2.state::<AppState>().runs).remove(&id2);
        // Nobody may be looking at the app when a trigger started the run: say that it failed.
        // Not for an answer the person at the keyboard just gave ("No" in the approval dialog), and not
        // again for the same failure of the same flow on every firing.
        let declined = origin == Origin::Attended && result.error.as_ref().is_some_and(|e| e.category == ErrorCategory::User);
        if !matches!(origin, Origin::Ui { .. }) && result.status == RunStatus::Failed && !declined {
            let message = result.error.as_ref().map_or_else(|| result.reason.clone().unwrap_or_default(), |e| e.message.clone());
            let texts = labels(&app2);
            let message = if message.starts_with("risky steps were not approved") { texts.not_approved.clone() } else { message };
            notify_flow_problem(&app2, &flow_id, &fill(&texts.failed, &[("name", &flow_name)]), &message);
        }
        app2.state::<AppState>().outbox.send(BridgeEvent::RunEnded { run_id: id2, result });
        refresh_keys(&app2, None);
    });
    if let Err(e) = spawned {
        lock(&state.runs).remove(&id);
        return Err(StartError::Failed(format!("cannot start the run: {e}")));
    }
    Ok(id)
}

/// The failed result emitted when the engine thread panics (category `internal`).
fn panicked(payload: &(dyn std::any::Any + Send)) -> RunResult {
    let what = payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_owned());
    let message = format!("internal error: {what}");
    let now = u64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())).unwrap_or(0);
    RunResult {
        status: RunStatus::Failed,
        reason: Some(message.clone()),
        error: Some(RunError { step_id: None, path: None, message, category: ErrorCategory::Internal }),
        actions: 0,
        iterations: 0,
        steps: 0,
        duration_ms: 0,
        vars: IndexMap::new(),
        started_at: now,
        ended_at: now,
    }
}

/// Starts a flow from the library by id (hotkeys, schedules, Keyforge).
///
/// Overlap / cooldown skips are expected and stay silent (a schedule firing while its flow still
/// runs must not raise a notification every time). A run that could not start has no run events
/// to report it, so it is shown as a notification.
fn start_known(app: &AppHandle, flow_id: &str, origin: Origin, source: TriggerSource) -> Option<String> {
    let known = lock(&app.state::<AppState>().library).get(flow_id).cloned();
    let Some(flow) = known else {
        // E.g. a Keyforge mapping that starts a manual flow the app never handed over.
        let texts = labels(app);
        notify_flow_problem(app, flow_id, &texts.some_not_started, &texts.unknown_flow);
        return None;
    };
    let name = flow.name.clone();
    match try_start(app, flow, IndexMap::new(), origin, Some(source), false) {
        Ok(run_id) => Some(run_id),
        Err(StartError::Skipped(_)) => None,
        Err(StartError::Failed(reason)) => {
            notify_flow_problem(app, flow_id, &fill(&labels(app).not_started, &[("name", &name)]), &reason);
            None
        }
    }
}

/// Starts a flow for a trigger and tells the UI, which follows and records the run like its own.
pub fn start_triggered(app: &AppHandle, flow_id: &str, origin: Origin, source: TriggerSource) -> Option<String> {
    // One that was on its way when everything was suspended.
    if crate::triggers::is_suspended(app) {
        return None;
    }
    let run_id = start_known(app, flow_id, origin, source)?;
    app.state::<AppState>().outbox.send(BridgeEvent::TriggerRun { run_id: run_id.clone(), flow_id: flow_id.to_owned(), source });
    Some(run_id)
}

/// Stops every run and every Keyforge auto-repeat (Halt).
pub fn halt_all(app: &AppHandle, reason: &str) {
    let state = app.state::<AppState>();
    for r in lock(&state.runs).values() {
        r.handle.stop(reason);
    }
    if let Some(kf) = lock(&state.keyforge).as_ref() {
        kf.stop_repeats();
    };
}

/// Waits until no run is active any more, at most `limit`; returns whether all of them ended.
///
/// A run leaves the table when its thread is done with the engine — after the run's backend was
/// dropped, which is what releases keys and mouse buttons it still held.
pub fn wait_idle(app: &AppHandle, limit: std::time::Duration) -> bool {
    let state = app.state::<AppState>();
    let until = Instant::now() + limit;
    loop {
        if lock(&state.runs).is_empty() {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// Runs that are under way, for a page that was loaded after they started.
pub fn active(app: &AppHandle) -> ActiveRuns {
    let mut runs: Vec<ActiveRun> = lock(&app.state::<AppState>().runs)
        .iter()
        .map(|(id, r)| ActiveRun {
            run_id: id.clone(),
            flow_id: r.flow_id.clone(),
            started_at: r.started_at,
            paused: r.handle.control().is_paused(),
        })
        .collect();
    runs.sort_by_key(|r| r.started_at);
    ActiveRuns { runs }
}

/// Registers the stop and pause keys of the flows that run now, and gives back the others. `begun`: id and name of a
/// flow that has just started; its user is told when a key of it does not work.
fn refresh_keys(app: &AppHandle, begun: Option<(&str, &str)>) {
    let state = app.state::<AppState>();
    let refused = match lock(&state.hotkeys).as_ref() {
        Some(hk) => run_keys::refresh(state.for_run_keys(), hk),
        None => return,
    };
    let Some((flow_id, name)) = begun.filter(|_| !refused.is_empty()) else { return };
    let own: Vec<_> = lock(&state.runs)
        .values()
        .filter(|r| r.flow_id == flow_id)
        .flat_map(|r| std::iter::once(&r.stop).chain(&r.pause))
        .cloned()
        .collect();
    if let Some(key) = own.iter().find(|h| refused.contains(&combo(h))) {
        notify_flow_problem(app, flow_id, name, &fill(&labels(app).key_taken, &[("hotkey", &key.to_display_string())]));
    }
}

/// A key was pressed: stops the running flows it stops, else pauses or resumes those it pauses. Says what was done.
pub fn press(app: &AppHandle, key: &str) -> Vec<(HotkeyAction, String)> {
    let state = app.state::<AppState>();
    let runs = lock(&state.runs);
    let runs: Vec<&RunEntry> = runs.values().collect();
    let keys: Vec<_> = runs.iter().map(|r| (&r.stop, r.pause.as_ref())).collect();
    let (action, meant) = meaning(&keys, key);
    for i in &meant {
        match action {
            HotkeyAction::Stop => runs[*i].handle.stop("hotkey"),
            _ => toggle_pause(&runs[*i].handle),
        }
    }
    meant.into_iter().map(|i| (action, runs[i].flow_id.clone())).collect()
}

/// Stop and pause key of a run.
type Keys<'a> = (&'a Hotkey, Option<&'a Hotkey>);

/// What `key` does to runs with these stop and pause keys, and to which: stopping goes before pausing.
fn meaning(runs: &[Keys<'_>], key: &str) -> (HotkeyAction, Vec<usize>) {
    let of = |is: &dyn Fn(&Keys<'_>) -> bool| -> Vec<usize> { (0..runs.len()).filter(|i| is(&runs[*i])).collect() };
    let stops = of(&|(stop, _)| combo(stop) == key);
    if stops.is_empty() {
        (HotkeyAction::Pause, of(&|(_, pause)| pause.is_some_and(|p| combo(p) == key)))
    } else {
        (HotkeyAction::Stop, stops)
    }
}

fn toggle_pause(handle: &RunHandle) {
    if handle.state() == RunState::Paused {
        handle.resume();
    } else {
        handle.pause();
    }
}

/// Stops the runs of one flow.
pub fn stop_flow(app: &AppHandle, flow_id: &str) {
    for r in lock(&app.state::<AppState>().runs).values().filter(|r| r.flow_id == flow_id) {
        r.handle.stop("hotkey");
    }
}

/// A run of this flow is active (also paused or counting down).
pub fn is_running(app: &AppHandle, flow_id: &str) -> bool {
    lock(&app.state::<AppState>().runs).values().any(|r| r.flow_id == flow_id)
}

/// Pauses running / resumes paused runs of one flow.
pub fn toggle_pause_flow(app: &AppHandle, flow_id: &str) {
    for r in lock(&app.state::<AppState>().runs).values().filter(|r| r.flow_id == flow_id) {
        toggle_pause(&r.handle);
    }
}

/// Looks up a run handle.
pub fn handle(app: &AppHandle, run_id: &str) -> Result<autoflow_engine::RunHandle, String> {
    lock(&app.state::<AppState>().runs).get(run_id).map(|r| r.handle.clone()).ok_or_else(|| format!("run \"{run_id}\" is not active"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_countdown_nobody_chose_is_left_out() {
        assert!(skips_countdown(Some(TriggerSource::Hotkey), 3000));
        assert!(skips_countdown(Some(TriggerSource::Gesture), 3000));
        assert!(!skips_countdown(Some(TriggerSource::Hotkey), 5000));
        assert!(!skips_countdown(Some(TriggerSource::Schedule), 3000));
        assert!(!skips_countdown(None, 3000), "the Run button keeps it");
    }

    #[test]
    fn a_key_means_every_running_flow_that_has_it() {
        let hk = |key: &str| Hotkey { key: key.into(), modifiers: Vec::new() };
        let (f6, f7, f8) = (hk("F6"), hk("F7"), hk("F8"));
        let runs = [(&f7, Some(&f8)), (&f7, None), (&f6, Some(&f7)), (&f6, Some(&f6))];
        assert_eq!(meaning(&runs, &combo(&f7)), (HotkeyAction::Stop, vec![0, 1]), "stopping goes before pausing");
        assert_eq!(meaning(&runs, &combo(&f8)), (HotkeyAction::Pause, vec![0]));
        assert_eq!(meaning(&runs, &combo(&f6)), (HotkeyAction::Stop, vec![2, 3]));
        assert!(meaning(&runs, &combo(&hk("F9"))).1.is_empty());
    }

    #[test]
    fn the_question_about_risky_steps_is_asked_in_the_language_of_the_app() {
        let mut texts = TrayLabels::default();
        texts.permissions.insert("perm.input".into(), "마우스와 키보드".into());
        let report = RiskReport {
            score: 40,
            level: autoflow_engine::risk::RiskLevel::Medium,
            findings: Vec::new(),
            needs_confirm: true,
            permissions: vec!["perm.input".into(), "perm.new".into()],
        };
        let q = risk_question(&texts, "Mail {score}", &report);
        assert!(q.starts_with("“Mail {score}” includes steps") && q.contains("40/100") && q.contains("마우스와 키보드, perm.new"), "{q}");
    }
}
