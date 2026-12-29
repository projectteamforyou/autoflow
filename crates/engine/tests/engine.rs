//! Executor behaviour, mirroring `describe("engine")` in packages/core/test/core.test.ts.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use autoflow_engine::{
    BackendError, Clock, ErrorCategory, FlowRun, InputAction, InputBackend, MockBackend, Platform, RealClock, RunControl, RunEvent,
    RunOptions, RunState, RunStatus, Value, VirtualClock,
};
use common::{approve_risk, mk, mk_with, run, run_with, Ran};
use serde_json::json;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Polls until `cond` holds (or 2 s pass) instead of a fixed sleep: a busy CI runner can start the run
/// thread late, and `pause()` is a no-op before the run is `Running`.
fn wait_until(cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while !cond() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn click(id: &str) -> serde_json::Value {
    json!({ "id": id, "type": "click", "target": { "kind": "point", "x": 10, "y": 20, "space": "screen" }, "button": "left", "clicks": 1, "holdMs": 0, "modifiers": [] })
}

#[test]
fn runs_loops_variables_and_conditions_deterministically() {
    let flow = mk(json!([
        { "id": "v", "type": "setVar", "name": "n", "value": "0" },
        { "id": "l", "type": "loop", "mode": "count", "count": 5, "indexVar": "i", "body": [
            { "id": "inc", "type": "setVar", "name": "n", "value": "n + i" },
            { "id": "if", "type": "if", "condition": { "expr": "i == 3" }, "then": [{ "id": "b", "type": "break" }], "else": [] },
            click("c")
        ]}
    ]));
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(r.result.vars["n"], Value::Num(6.0));
    assert_eq!(r.mock.count("click"), 3);
}

#[test]
fn enforces_the_max_actions_limit() {
    let mut flow = mk(json!([{ "id": "l", "type": "loop", "mode": "forever", "body": [
        { "id": "k", "type": "key", "key": "a", "modifiers": [], "action": "press", "repeat": 1 },
        { "id": "w", "type": "wait", "ms": 1, "jitterMs": 0 }
    ]}]));
    flow.limits.max_actions = 50;
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Failed);
    assert_eq!(r.result.error.as_ref().map(|e| e.category), Some(ErrorCategory::Limit));
    assert_eq!(r.result.actions, 51);
}

#[test]
fn enforces_the_max_duration_limit_with_virtual_time() {
    let mut flow =
        mk(json!([{ "id": "l", "type": "loop", "mode": "forever", "body": [{ "id": "w", "type": "wait", "ms": 1000, "jitterMs": 0 }] }]));
    flow.limits.max_duration_ms = 10_000;
    let started = Instant::now();
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Failed);
    let err = r.result.error.as_ref().expect("error");
    assert_eq!(err.category, ErrorCategory::Limit);
    assert_eq!(err.message, "maximum run time reached (10s)");
    assert!(r.result.duration_ms >= 10_000 && r.result.duration_ms < 11_200, "{}", r.result.duration_ms);
    assert!(started.elapsed() < Duration::from_secs(2), "virtual time must not sleep for real");
}

#[test]
fn enforces_the_max_iterations_limit() {
    let mut flow =
        mk(json!([{ "id": "l", "type": "loop", "mode": "forever", "body": [{ "id": "w", "type": "wait", "ms": 1, "jitterMs": 0 }] }]));
    flow.limits.max_iterations = 20;
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Failed);
    assert_eq!(r.result.iterations, 21);
    assert_eq!(r.result.error.unwrap().message, "maximum number of loop iterations reached (20)");
}

#[test]
fn stops_promptly_on_request() {
    let flow =
        mk(json!([{ "id": "l", "type": "loop", "mode": "forever", "body": [{ "id": "w", "type": "wait", "ms": 50, "jitterMs": 0 }] }]));
    let run = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Web)), RunOptions { skip_countdown: true, ..RunOptions::default() });
    let (handle, join) = run.spawn().expect("thread");
    std::thread::sleep(Duration::from_millis(30));
    let t0 = Instant::now();
    handle.stop("test");
    let result = join.join().expect("run thread");
    assert!(t0.elapsed() < Duration::from_millis(500), "stop took {:?}", t0.elapsed());
    assert_eq!(result.status, RunStatus::Stopped);
    assert_eq!(result.reason.as_deref(), Some("test"));
}

#[test]
fn stop_interrupts_long_waits_and_countdowns_within_one_slice() {
    // A 60 s wait must end within one 100 ms slice (plus scheduling slack).
    let flow = mk(json!([{ "id": "w", "type": "wait", "ms": 60000, "jitterMs": 0 }]));
    let (handle, join) =
        FlowRun::new(flow, Box::new(MockBackend::new(Platform::Windows)), RunOptions { skip_countdown: true, ..RunOptions::default() })
            .spawn()
            .expect("thread");
    std::thread::sleep(Duration::from_millis(80));
    let t0 = Instant::now();
    handle.stop("halt");
    let r = join.join().expect("run thread");
    assert!(t0.elapsed() < Duration::from_millis(250), "stop latency {:?}", t0.elapsed());
    assert_eq!(r.status, RunStatus::Stopped);

    // During the countdown.
    let flow = mk(json!([click("c")]));
    let (handle, join) = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Windows)), RunOptions::default()).spawn().expect("thread");
    wait_until(|| handle.state() == RunState::Countdown);
    assert_eq!(handle.state(), RunState::Countdown);
    let t0 = Instant::now();
    handle.stop("user");
    let r = join.join().expect("run thread");
    assert!(t0.elapsed() < Duration::from_millis(250));
    assert_eq!(r.status, RunStatus::Stopped);
    assert_eq!(r.actions, 0);
}

#[test]
fn pauses_and_resumes() {
    let flow = mk(
        json!([{ "id": "l", "type": "loop", "mode": "count", "count": 3, "body": [{ "id": "w", "type": "wait", "ms": 20, "jitterMs": 0 }] }]),
    );
    let (handle, join) = FlowRun::new(
        flow,
        Box::new(MockBackend::new(Platform::Web)),
        RunOptions { skip_countdown: true, clock: Some(Arc::new(RealClock::default())), ..RunOptions::default() },
    )
    .spawn()
    .expect("thread");
    wait_until(|| handle.state() == RunState::Running);
    handle.pause();
    assert_eq!(handle.state(), RunState::Paused);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(handle.state(), RunState::Paused);
    handle.resume();
    assert_eq!(join.join().expect("run thread").status, RunStatus::Completed);
}

#[test]
fn a_pause_during_the_last_step_holds_the_end_of_the_run() {
    let own: Arc<std::sync::OnceLock<autoflow_engine::RunHandle>> = Arc::default();
    let seen = Arc::clone(&own);
    let on_event = move |e: &RunEvent| {
        if let (RunEvent::StepStart { .. }, Some(h)) = (e, seen.get()) {
            h.pause();
        }
    };
    let run = FlowRun::new(
        mk(json!([{ "id": "v", "type": "setVar", "name": "n", "value": "1" }])),
        Box::new(MockBackend::new(Platform::Web)),
        RunOptions { skip_countdown: true, on_event: Some(Arc::new(on_event)), ..RunOptions::default() },
    );
    let _set = own.set(run.handle());
    let (handle, join) = run.spawn().expect("thread");
    wait_until(|| handle.state() == RunState::Paused);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(handle.state(), RunState::Paused);
    handle.resume();
    assert_eq!(join.join().expect("run thread").status, RunStatus::Completed);
}

#[test]
fn stop_while_paused_ends_the_run() {
    let flow = mk(json!([{ "id": "w", "type": "wait", "ms": 5000, "jitterMs": 0 }]));
    let (handle, join) =
        FlowRun::new(flow, Box::new(MockBackend::new(Platform::Web)), RunOptions { skip_countdown: true, ..RunOptions::default() })
            .spawn()
            .expect("thread");
    wait_until(|| handle.state() == RunState::Running);
    handle.pause();
    assert_eq!(handle.state(), RunState::Paused);
    std::thread::sleep(Duration::from_millis(20));
    handle.stop("user");
    let r = join.join().expect("run thread");
    assert_eq!(r.status, RunStatus::Stopped);
}

#[test]
fn retries_continues_and_catches_errors() {
    let failures = Arc::new(AtomicI32::new(2));
    let f = Arc::clone(&failures);
    let backend = MockBackend::new(Platform::Web).with_hook(move |a| {
        if matches!(a, InputAction::Click { .. }) && f.fetch_sub(1, Ordering::SeqCst) > 0 {
            return Some(Err(BackendError::action("target missing")));
        }
        None
    });
    let flow = mk(json!([
        { "id": "c", "type": "click", "target": { "kind": "current" }, "button": "left", "clicks": 1, "holdMs": 0, "modifiers": [], "onError": { "strategy": "retry", "retries": 3, "backoffMs": 10 } },
        { "id": "t", "type": "try", "errorVar": "e", "body": [{ "id": "bad", "type": "setVar", "name": "x", "value": "1/0" }], "catch": [{ "id": "ok", "type": "setVar", "name": "caught", "value": "e" }] },
        { "id": "skip", "type": "setVar", "name": "y", "value": "unknownVar", "onError": { "strategy": "continue", "retries": 0, "backoffMs": 0 } },
        { "id": "end", "type": "setVar", "name": "done", "value": "true" }
    ]));
    let r = run_with(flow, backend, RunOptions::default());
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(r.events.iter().filter(|e| matches!(e, RunEvent::Retry { .. })).count(), 2);
    assert!(r.result.vars["caught"].to_js_string().contains("division by zero"));
    assert_eq!(r.result.vars["done"], Value::Bool(true));
    let warn = r.events.iter().find_map(|e| match e {
        RunEvent::Log { message, .. } => Some(message.clone()),
        _ => None,
    });
    assert_eq!(warn.as_deref(), Some("step failed and was skipped: unknown variable \"unknownVar\""));
}

#[test]
fn paused_time_counts_against_no_limit() {
    let flow = mk_with(
        json!([
            { "id": "w", "type": "wait", "ms": 5000, "jitterMs": 0, "stepTimeoutMs": 8000 },
            { "id": "f", "type": "waitFor", "condition": { "expr": "false" }, "pollMs": 100, "timeoutMs": 3000, "onError": { "strategy": "continue" } }
        ]),
        json!({ "limits": { "maxDurationMs": 10_000, "countdownMs": 0 } }),
    );
    let clock = Arc::new(autoflow_engine::engine::VirtualClock::new(0));
    let handle: Arc<std::sync::OnceLock<autoflow_engine::RunHandle>> = Arc::default();
    // Every step is paused as it begins …
    let pauser = Arc::clone(&handle);
    let on_event = Arc::new(move |e: &RunEvent| {
        if matches!(e, RunEvent::StepStart { .. }) {
            pauser.get().expect("set before the start").pause();
        }
    });
    let opts = RunOptions { clock: Some(clock.clone()), skip_countdown: true, on_event: Some(on_event), ..RunOptions::default() };
    let run = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Web)), opts);
    let _set = handle.set(run.handle());
    let handle = run.handle();
    // … and goes on eleven minutes later.
    let driver = std::thread::spawn(move || {
        let mut pauses = 0;
        while !matches!(handle.state(), RunState::Completed | RunState::Failed | RunState::Stopped) {
            if handle.state() == RunState::Paused {
                pauses += 1;
                clock.advance(11 * 60_000);
                handle.resume();
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        pauses
    });
    let r = run.start();
    assert_eq!(driver.join().expect("driver"), 2);
    assert_eq!(r.status, RunStatus::Completed, "{:?}", r.error);
    assert!(r.duration_ms >= 22 * 60_000);
}

#[test]
fn a_click_follows_what_it_looked_like() {
    let steps = |on_miss: &str| {
        json!([{ "id": "c", "type": "click", "target": { "kind": "point", "x": 10, "y": 20, "space": "screen" },
                 "look": { "png": "AAAA", "dx": 3, "dy": 4, "onMiss": on_miss } }])
    };
    let clicked = |r: &Ran| r.mock.lock().effects.iter().map(|e| e.points[0]).collect::<Vec<_>>();
    // Moved: the click goes where it is now.
    let backend = MockBackend::new(Platform::Windows).with_look_at(Some((110.0, 220.0)));
    let r = run_with(mk(steps("point")), backend, RunOptions::default());
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(clicked(&r), [(110, 220)]);
    assert_eq!(r.mock.lock().looks, ["AAAA"]);
    // Not there: the recorded place, and the log says so …
    let r = run_with(mk(steps("point")), MockBackend::new(Platform::Windows).with_look_at(None), RunOptions::default());
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(clicked(&r), [(10, 20)]);
    assert!(r.events.iter().any(|e| matches!(e, RunEvent::Log { message, .. } if message.contains("clicking the recorded place"))));
    // … or no click at all.
    let r = run_with(mk(steps("fail")), MockBackend::new(Platform::Windows).with_look_at(None), RunOptions::default());
    assert_eq!(r.result.status, RunStatus::Failed);
    assert_eq!(r.result.error.as_ref().map(|e| e.category), Some(ErrorCategory::Target));
    assert!(clicked(&r).is_empty());
    // A backend that sees no screen clicks the place.
    let r = run_with(mk(steps("fail")), MockBackend::new(Platform::Web), RunOptions::default());
    assert_eq!(clicked(&r), [(10, 20)]);
}

#[test]
fn a_pause_while_looking_holds_the_click() {
    /// Takes a second to look; notes whether the run was paused when it was asked to click.
    struct Slow(Arc<std::sync::Mutex<Vec<String>>>);
    impl InputBackend for Slow {
        fn platform(&self) -> Platform {
            Platform::Windows
        }
        fn perform(&mut self, a: &InputAction, control: &RunControl) -> Result<Value, BackendError> {
            self.0.lock().unwrap().push(format!("{} paused={}", a.type_name(), control.is_paused()));
            Ok(Value::Null)
        }
        fn confirm(&mut self, _: &str, _: &RunControl) -> Result<bool, BackendError> {
            Ok(true)
        }
        fn locate_look(
            &mut self,
            target: &autoflow_engine::schema::Target,
            _: &autoflow_engine::schema::ClickLook,
            _: &RunControl,
        ) -> Result<Option<autoflow_engine::schema::Target>, BackendError> {
            self.0.lock().unwrap().push("look".into());
            std::thread::sleep(Duration::from_millis(200));
            Ok(Some(target.clone()))
        }
    }
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let flow = mk(
        json!([{ "id": "c", "type": "click", "target": { "kind": "point", "x": 1, "y": 2, "space": "screen" }, "look": { "png": "AAAA", "dx": 0, "dy": 0 } }]),
    );
    let (handle, join) =
        FlowRun::new(flow, Box::new(Slow(Arc::clone(&seen))), RunOptions { skip_countdown: true, ..RunOptions::default() })
            .spawn()
            .expect("thread");
    wait_until(|| !seen.lock().unwrap().is_empty());
    handle.pause();
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(*seen.lock().unwrap(), ["look"], "no click while paused");
    handle.resume();
    assert_eq!(join.join().expect("run").status, RunStatus::Completed);
    assert_eq!(*seen.lock().unwrap(), ["look", "look", "click paused=false"]);
}

#[test]
fn a_pause_while_a_picture_is_looked_for_holds_the_click_beside_it() {
    /// Takes a moment to look, and finds the picture somewhere else each time.
    struct Slow(Arc<std::sync::Mutex<Vec<String>>>);
    impl InputBackend for Slow {
        fn platform(&self) -> Platform {
            Platform::Windows
        }
        fn perform(&mut self, a: &InputAction, _: &RunControl) -> Result<Value, BackendError> {
            let mut seen = self.0.lock().unwrap();
            if let InputAction::Click { target, .. } = a {
                seen.push(serde_json::to_value(target).unwrap().to_string());
                return Ok(Value::Null);
            }
            seen.push(a.type_name().into());
            let n = seen.len() as f64;
            drop(seen);
            std::thread::sleep(Duration::from_millis(200));
            Ok(Value::List(vec![Value::Num(n * 100.0), Value::Num(5.0)]))
        }
        fn confirm(&mut self, _: &str, _: &RunControl) -> Result<bool, BackendError> {
            Ok(true)
        }
    }
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let flow = mk(json!([{ "id": "c", "type": "click", "target": { "kind": "near", "ref": "a", "dx": 7, "dy": -1 } }]));
    let (handle, join) =
        FlowRun::new(flow, Box::new(Slow(Arc::clone(&seen))), RunOptions { skip_countdown: true, ..RunOptions::default() })
            .spawn()
            .expect("thread");
    wait_until(|| !seen.lock().unwrap().is_empty());
    handle.pause();
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(*seen.lock().unwrap(), ["findImage"], "no click while paused");
    handle.resume();
    assert_eq!(join.join().expect("run").status, RunStatus::Completed);
    assert_eq!(*seen.lock().unwrap(), ["findImage", "findImage", r#"{"kind":"point","space":"screen","x":207.0,"y":4.0}"#]);
}

#[test]
fn new_targets_are_checked_like_in_zod() {
    let doc = |target: serde_json::Value| {
        json!({ "schemaVersion": "1.0", "id": "f", "name": "t", "createdAt": "2026-10-19T00:00:00.000Z", "updatedAt": "2026-10-19T00:00:00.000Z",
                "steps": [{ "id": "c", "type": "click", "target": target }] })
    };
    let issues = |t: serde_json::Value| -> Vec<String> {
        autoflow_engine::parse_flow(&doc(t)).err().unwrap_or_default().into_iter().map(|i| i.path).collect()
    };
    assert!(issues(json!({ "kind": "calc", "x": "a", "y": "b" })).is_empty());
    assert!(issues(json!({ "kind": "near", "ref": "a", "dx": -5000, "dy": 5000 })).is_empty());
    assert_eq!(issues(json!({ "kind": "calc", "x": "a", "y": "b", "space": "window" })), ["steps.0.target.space"]);
    assert_eq!(issues(json!({ "kind": "calc", "x": "a".repeat(2001), "y": "b" })), ["steps.0.target.x"]);
    assert_eq!(issues(json!({ "kind": "near", "ref": "a", "dx": -5001, "dy": 5001 })), ["steps.0.target.dx", "steps.0.target.dy"]);
    assert_eq!(issues(json!({ "kind": "near", "ref": "a", "dx": 1, "dy": 1, "confidence": 0.1 })), ["steps.0.target.confidence"]);
    for bad in [
        json!({ "kind": "calc", "x": 1, "y": "b" }),
        json!({ "kind": "calc", "x": "1" }),
        json!({ "kind": "near", "ref": "a" }),
        json!({ "kind": "near", "ref": "a", "dx": 1.5, "dy": 0 }),
        json!({ "kind": "near", "dx": 1, "dy": 0 }),
    ] {
        assert!(!issues(bad.clone()).is_empty(), "{bad}");
    }
    // Pixels of a screen of another size: asked about like those of a point.
    let on_screen = |t| autoflow_engine::engine::uses_screen_coordinates(&autoflow_engine::parse_flow(&doc(t)).unwrap().steps);
    assert!(on_screen(json!({ "kind": "calc", "x": "1", "y": "1" })));
    assert!(!on_screen(json!({ "kind": "calc", "x": "1", "y": "1", "space": "normalized" })));
    assert!(!on_screen(json!({ "kind": "near", "ref": "a", "dx": 1, "dy": 1 })));
    // Written back as it came.
    let t = json!({ "kind": "near", "ref": "a", "confidence": 0.8, "display": { "index": 1 }, "dx": 1, "dy": -2 });
    let flow = autoflow_engine::parse_flow(&doc(t.clone())).unwrap();
    assert_eq!(serde_json::to_value(flow.steps[0].targets()[0]).unwrap(), t);
}

#[test]
fn window_functions_are_refused_where_nothing_can_answer() {
    use autoflow_engine::capabilities::compatibility;
    let note = |steps: serde_json::Value, platform| -> Vec<(String, Option<String>)> {
        compatibility(&mk(steps).steps, platform).into_iter().map(|i| (i.step_id, i.note_key)).collect()
    };
    let steps = json!([
        { "id": "a", "type": "if", "condition": { "expr": "windowOpen(\"x\")" }, "then": [{ "id": "b", "type": "log", "message": "{{ 1 + len(str(windowOpen(\"y\"))) }}" }] },
        { "id": "c", "type": "setVar", "name": "v", "value": "windowActive(\"x\")" },
        { "id": "d", "type": "log", "message": "windowOpen(\"x\") {{ \"windowOpen(1)\" }}" },
        { "id": "e", "type": "drag", "from": { "kind": "point", "x": 1, "y": 1 }, "to": { "kind": "calc", "x": "1", "y": "windowOpen(\"x\") ? 1 : 2" } },
    ]);
    let key = |s: &str| Some(s.to_owned());
    assert_eq!(note(steps.clone(), Platform::Android), ["a", "b", "e"].map(|id| (id.to_owned(), key("cap.windowOpen.android"))));
    assert_eq!(note(steps.clone(), Platform::Web), ["a", "b", "c", "e"].map(|id| (id.to_owned(), key("cap.sandbox"))));
    assert!(note(steps, Platform::Windows).is_empty());
    let near =
        json!([{ "id": "n", "type": "drag", "from": { "kind": "near", "ref": "a", "dx": 0, "dy": 0 }, "to": { "kind": "current" } }]);
    assert_eq!(note(near, Platform::Web), [("n".to_owned(), key("cap.native"))]);
}

#[test]
fn blocks_unsupported_steps_before_running() {
    let flow = mk(json!([{ "id": "w", "type": "window", "op": "close", "match": { "title": "x" } }]));
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Failed);
    let err = r.result.error.unwrap();
    assert_eq!(err.category, ErrorCategory::Unsupported);
    assert_eq!(err.message, "1 step(s) are not supported on web: window");
    assert!(r.mock.lock().effects.is_empty());

    let flow = mk(json!([{ "id": "g", "type": "androidGlobal", "action": "back" }, click("c")]));
    let r = run_with(flow, MockBackend::new(Platform::Windows), RunOptions::default());
    assert_eq!(r.result.error.unwrap().message, "1 step(s) are not supported on windows: androidGlobal");
    assert_eq!(r.mock.count("click"), 0);
}

#[test]
fn requires_approval_for_risky_steps() {
    let flow = mk(json!([{ "id": "h", "type": "http", "method": "POST", "url": "https://example.com/api", "headers": {} }]));
    let r = run(flow.clone());
    assert_eq!(r.result.error.unwrap().category, ErrorCategory::User);
    let r = run_with(flow, MockBackend::new(Platform::Web), approve_risk());
    assert_eq!(r.result.status, RunStatus::Completed);
}

#[test]
fn asks_before_running_when_the_screen_changed() {
    let steps = json!([{ "id": "c", "type": "click", "target": { "kind": "point", "x": 1, "y": 1, "space": "screen" }, "button": "left", "clicks": 1, "holdMs": 0, "modifiers": [] }]);
    let flow = mk_with(steps, json!({ "screen": { "width": 1920, "height": 1080, "scale": 1 } }));
    let r = run(flow.clone());
    let err = r.result.error.unwrap();
    assert_eq!(err.category, ErrorCategory::Environment);
    assert_eq!(err.message, "screen changed from 1920x1080@1 to 1280x800@1");
    let opts = RunOptions { confirm_screen_change: Some(Box::new(|_, _| true)), ..RunOptions::default() };
    assert_eq!(run_with(flow, MockBackend::new(Platform::Web), opts).result.status, RunStatus::Completed);
}

#[test]
fn stops_via_declined_confirm_and_stop_step() {
    let flow =
        mk(json!([{ "id": "q", "type": "confirm", "message": "ok?" }, { "id": "x", "type": "setVar", "name": "after", "value": "1" }]));
    let r = run_with(flow, MockBackend::new(Platform::Web).with_confirm(|_| false), RunOptions::default());
    assert_eq!(r.result.status, RunStatus::Stopped);
    assert_eq!(r.result.reason.as_deref(), Some("declined"));
    assert!(!r.result.vars.contains_key("after"));

    let r = run(mk(json!([{ "id": "s", "type": "stop", "reason": "done" }])));
    assert_eq!(r.result.status, RunStatus::Stopped);
    assert_eq!(r.result.reason.as_deref(), Some("done"));
}

#[test]
fn debug_breakpoints_pause_the_run() {
    let flow = mk(json!([
        { "id": "a", "type": "setVar", "name": "x", "value": "1" },
        { "id": "b", "type": "setVar", "name": "x", "value": "2", "breakpoint": true }
    ]));
    let (handle, join) = FlowRun::new(
        flow,
        Box::new(MockBackend::new(Platform::Web)),
        RunOptions { skip_countdown: true, debug: true, ..RunOptions::default() },
    )
    .spawn()
    .expect("thread");
    let deadline = Instant::now() + Duration::from_secs(2);
    while handle.state() != RunState::Paused && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(handle.state(), RunState::Paused);
    handle.resume();
    assert_eq!(join.join().expect("run thread").vars["x"], Value::Num(2.0));
}

#[test]
fn breakpoints_are_ignored_without_debug() {
    let flow = mk(json!([{ "id": "b", "type": "setVar", "name": "x", "value": "2", "breakpoint": true }]));
    assert_eq!(run(flow).result.status, RunStatus::Completed);
}

#[test]
fn runs_nested_flows_and_goto_error_recovery() {
    let child = mk_with(json!([{ "id": "cc", "type": "setVar", "name": "fromChild", "value": "'yes'" }]), json!({ "id": "child" }));
    let flow = mk_with(
        json!([
            { "id": "start", "type": "setVar", "name": "tries", "value": "tries + 1" },
            { "id": "call", "type": "runFlow", "flowId": "child" },
            { "id": "fail", "type": "setVar", "name": "z", "value": "tries < 3 ? 1/0 : 1", "onError": { "strategy": "goto", "gotoStepId": "start", "retries": 0, "backoffMs": 0 } }
        ]),
        json!({ "variables": [{ "name": "tries", "type": "number", "initial": 0 }] }),
    );
    let opts = RunOptions { resolve_flow: Some(Arc::new(move |id: &str| (id == "child").then(|| child.clone()))), ..RunOptions::default() };
    let r = run_with(flow, MockBackend::new(Platform::Web), opts);
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(r.result.vars["tries"], Value::Num(3.0));
    assert_eq!(r.result.vars["fromChild"], Value::Str("yes".into()));
}

#[test]
fn run_flow_reports_missing_and_recursive_flows() {
    let flow = mk(json!([{ "id": "call", "type": "runFlow", "flowId": "nope" }]));
    let r = run(flow);
    let err = r.result.error.unwrap();
    assert_eq!(err.message, "flow \"nope\" not found");
    assert_eq!(err.category, ErrorCategory::Validation);

    let me = mk_with(json!([{ "id": "self", "type": "runFlow", "flowId": "f_test" }]), json!({}));
    let resolver = me.clone();
    let opts = RunOptions { resolve_flow: Some(Arc::new(move |_| Some(resolver.clone()))), ..RunOptions::default() };
    let r = run_with(me, MockBackend::new(Platform::Web), opts);
    let err = r.result.error.unwrap();
    assert_eq!(err.category, ErrorCategory::Limit);
    assert_eq!(err.message, "runFlow nesting too deep");
}

#[test]
fn for_each_wait_for_and_interpolation() {
    let flow = mk_with(
        json!([
            { "id": "each", "type": "forEach", "list": "split(csv, ',')", "itemVar": "it", "body": [
                { "id": "t", "type": "type", "text": "<{{ upper(it) }}>", "perCharDelayMs": 0 },
                { "id": "c", "type": "if", "condition": { "expr": "it == 'b'" }, "then": [{ "id": "k", "type": "continue" }], "else": [] },
                { "id": "log", "type": "log", "message": "item {{it}}", "level": "info" }
            ]},
            { "id": "wf", "type": "waitFor", "condition": { "expr": "false" }, "pollMs": 250, "timeoutMs": 1000, "onError": { "strategy": "continue", "retries": 0, "backoffMs": 0 } },
            { "id": "pw", "type": "type", "text": "pw={{secret:main}}", "perCharDelayMs": 0 }
        ]),
        json!({ "variables": [{ "name": "csv", "type": "string", "initial": "a,b,c" }] }),
    );
    let opts = RunOptions { secret: Some(Arc::new(|n: &str| (n == "main").then(|| "s3cret".to_owned()))), ..RunOptions::default() };
    let r = run_with(flow, MockBackend::new(Platform::Windows), opts);
    assert_eq!(r.result.status, RunStatus::Completed, "{:?}", r.result.error);
    assert_eq!(r.mock.lock().typed, vec!["<A>", "<B>", "<C>", "pw=s3cret"]);
    let logs: Vec<String> = r
        .events
        .iter()
        .filter_map(|e| match e {
            RunEvent::Log { message, .. } => Some(message.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(logs, vec!["item a", "item c", "step failed and was skipped: condition not met within 1000 ms"]);
    // Secrets never appear in events.
    assert!(!serde_json::to_string(&r.events).unwrap().contains("s3cret"));
}

#[test]
fn missing_secret_fails_with_expression_error() {
    let r = run(mk(json!([{ "id": "pw", "type": "type", "text": "{{secret:none}}", "perCharDelayMs": 0 }])));
    let err = r.result.error.unwrap();
    assert_eq!(err.category, ErrorCategory::Expression);
    assert_eq!(err.message, "secret \"none\" is not available on this device");
    assert_eq!(err.step_id.as_deref(), Some("pw"));
    assert_eq!(err.path.as_deref(), Some("0"));
}

#[test]
fn countdown_emits_events_then_runs() {
    let flow = mk(json!([click("c")]));
    let clock = Arc::new(autoflow_engine::VirtualClock::new(0));
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let opts = RunOptions {
        clock: Some(clock),
        on_event: Some(Arc::new(move |e: &RunEvent| sink.lock().unwrap().push(e.clone()))),
        ..RunOptions::default()
    };
    let r = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Windows)), opts).start();
    assert_eq!(r.status, RunStatus::Completed);
    assert_eq!(r.started_at, 3000);
    let events = events.lock().unwrap();
    let countdown: Vec<u64> = events
        .iter()
        .filter_map(|e| match e {
            RunEvent::Countdown { remaining_ms, .. } => Some(*remaining_ms),
            _ => None,
        })
        .collect();
    assert_eq!(countdown, vec![3000, 2000, 1000]);
    let states: Vec<RunState> = events
        .iter()
        .filter_map(|e| match e {
            RunEvent::State { state, .. } => Some(*state),
            _ => None,
        })
        .collect();
    assert_eq!(states, vec![RunState::Preflight, RunState::Countdown, RunState::Running, RunState::Completed]);
}

#[test]
fn events_and_results_serialize_like_typescript() {
    let flow = mk(json!([{ "id": "v", "type": "setVar", "name": "n", "value": "1 + 1" }]));
    let r = run(flow);
    let v = serde_json::to_value(&r.events).unwrap();
    assert_eq!(v[0], json!({ "type": "state", "state": "preflight", "at": 1_000_000 }));
    assert_eq!(v[2], json!({ "type": "stepStart", "stepId": "v", "stepType": "setVar", "path": "0", "at": 1_000_000 }));
    assert_eq!(v[3], json!({ "type": "var", "name": "n", "value": 2, "at": 1_000_000 }));
    assert_eq!(v[4], json!({ "type": "stepEnd", "stepId": "v", "ok": true, "durationMs": 0, "at": 1_000_000 }));
    let res = serde_json::to_value(&r.result).unwrap();
    assert_eq!(
        res,
        json!({ "status": "completed", "actions": 0, "iterations": 0, "steps": 1, "durationMs": 0, "vars": { "n": 2 }, "startedAt": 1_000_000, "endedAt": 1_000_000 })
    );

    let failed = run(mk(json!([{ "id": "x", "type": "setVar", "name": "n", "value": "1/0" }])));
    let res = serde_json::to_value(&failed.result).unwrap();
    assert_eq!(res["error"], json!({ "stepId": "x", "path": "0", "message": "division by zero", "category": "expression" }));
    assert_eq!(res["reason"], json!("division by zero"));
    let last_error = failed.events.iter().rev().find(|e| matches!(e, RunEvent::Error { .. })).unwrap();
    assert_eq!(serde_json::to_value(last_error).unwrap()["type"], json!("error"));
}

#[test]
fn disabled_steps_are_skipped_and_not_preflighted() {
    let flow = mk(json!([
        { "id": "w", "type": "window", "op": "close", "match": { "title": "x" }, "disabled": true },
        { "id": "s", "type": "setVar", "name": "ok", "value": "true" }
    ]));
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Completed);
    assert_eq!(r.result.vars["ok"], Value::Bool(true));
}

#[test]
fn limit_errors_are_not_caught_by_try() {
    let mut flow = mk(json!([{ "id": "t", "type": "try", "body": [
        { "id": "l", "type": "loop", "mode": "forever", "body": [click("c")] }
    ], "catch": [{ "id": "never", "type": "setVar", "name": "caught", "value": "true" }] }]));
    flow.limits.max_actions = 5;
    let r = run(flow);
    assert_eq!(r.result.status, RunStatus::Failed);
    assert_eq!(r.result.error.unwrap().category, ErrorCategory::Limit);
    assert!(!r.result.vars.contains_key("caught"));
}

#[test]
fn key_repeat_counts_every_press() {
    let flow = mk(json!([{ "id": "k", "type": "key", "key": "Tab", "modifiers": ["shift"], "action": "press", "repeat": 4 }]));
    let r = run(flow);
    assert_eq!(r.result.actions, 4);
    assert_eq!(r.mock.count("key"), 4);
}

#[test]
fn variable_initialisation_follows_types_and_inputs() {
    let flow = mk_with(
        json!([]),
        json!({ "variables": [
            { "name": "a", "type": "number", "initial": "42" },
            { "name": "b", "type": "boolean", "initial": "true" },
            { "name": "c", "type": "list" },
            { "name": "d", "type": "string", "prompt": "Name?" }
        ] }),
    );
    let mut inputs = indexmap::IndexMap::new();
    inputs.insert("d".to_owned(), Value::Str("Kim".into()));
    let r = run_with(flow, MockBackend::new(Platform::Web), RunOptions { inputs, ..RunOptions::default() });
    let v = &r.result.vars;
    assert_eq!(v["a"], Value::Num(42.0));
    assert_eq!(v["b"], Value::Bool(true));
    assert_eq!(v["c"], Value::List(vec![]));
    assert_eq!(v["d"], Value::Str("Kim".into()));
}

/// A backend whose every action blocks until the run is interrupted (stop or step deadline),
/// like a window wait or an HTTP call that never answers.
struct BlockingBackend;

impl InputBackend for BlockingBackend {
    fn platform(&self) -> Platform {
        Platform::Windows
    }
    fn perform(&mut self, _action: &InputAction, control: &RunControl) -> Result<Value, BackendError> {
        while !control.wait_for_interrupt(Duration::from_millis(10)) {}
        Err(BackendError::aborted())
    }
    fn confirm(&mut self, _message: &str, control: &RunControl) -> Result<bool, BackendError> {
        while !control.wait_for_interrupt(Duration::from_millis(10)) {}
        Err(BackendError::aborted())
    }
}

fn blocking_run(steps: serde_json::Value) -> (FlowRun, Arc<std::sync::Mutex<Vec<RunEvent>>>) {
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    let opts = RunOptions {
        skip_countdown: true,
        clock: Some(Arc::new(RealClock::default())),
        on_event: Some(Arc::new(move |e: &RunEvent| sink.lock().unwrap().push(e.clone()))),
        ..RunOptions::default()
    };
    (FlowRun::new(mk(steps), Box::new(BlockingBackend), opts), events)
}

fn notify(id: &str, extra: serde_json::Value) -> serde_json::Value {
    let mut step = json!({ "id": id, "type": "notify", "title": "t", "body": "b" });
    step.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    step
}

#[test]
fn step_timeout_preempts_a_blocking_backend_action() {
    let (run, events) = blocking_run(json!([notify("n", json!({ "stepTimeoutMs": 50 }))]));
    let t0 = Instant::now();
    let r = run.start();
    assert!(t0.elapsed() < Duration::from_secs(1), "pre-emption took {:?}", t0.elapsed());
    assert_eq!(r.status, RunStatus::Failed);
    let err = r.error.expect("error");
    assert_eq!(err.category, ErrorCategory::Timeout);
    assert_eq!(err.message, "step timed out after 50 ms");
    assert_eq!(err.step_id.as_deref(), Some("n"));
    let events = events.lock().unwrap();
    assert!(events.iter().any(|e| matches!(e, RunEvent::Timeout { step_id, timeout_ms: 50, .. } if step_id == "n")));
}

#[test]
fn a_preempted_step_follows_its_error_policy() {
    let (run, _events) = blocking_run(json!([
        notify("n", json!({ "stepTimeoutMs": 50, "onError": { "strategy": "continue" } })),
        { "id": "v", "type": "setVar", "name": "after", "value": "1" }
    ]));
    let t0 = Instant::now();
    let r = run.start();
    assert!(t0.elapsed() < Duration::from_secs(1), "pre-emption took {:?}", t0.elapsed());
    assert_eq!(r.status, RunStatus::Completed);
    assert_eq!(r.vars["after"], Value::Num(1.0));

    // The confirm step goes through the same wrapper.
    let (run, _events) = blocking_run(json!([{ "id": "q", "type": "confirm", "message": "ok?", "stepTimeoutMs": 50 }]));
    let r = run.start();
    assert_eq!(r.status, RunStatus::Failed);
    assert_eq!(r.error.expect("error").message, "step timed out after 50 ms");
}

#[test]
fn stop_during_a_blocking_action_is_a_stop_not_a_timeout() {
    let (run, events) = blocking_run(json!([notify("n", json!({ "stepTimeoutMs": 5000 }))]));
    let (handle, join) = run.spawn().expect("thread");
    std::thread::sleep(Duration::from_millis(50));
    let t0 = Instant::now();
    handle.stop("halt");
    let r = join.join().expect("run thread");
    assert!(t0.elapsed() < Duration::from_millis(500), "stop took {:?}", t0.elapsed());
    assert_eq!(r.status, RunStatus::Stopped);
    assert_eq!(r.reason.as_deref(), Some("halt"));
    assert!(r.error.is_none());
    assert!(!events.lock().unwrap().iter().any(|e| matches!(e, RunEvent::Timeout { .. })));
}

#[test]
fn an_enclosing_steps_shorter_deadline_preempts_the_action() {
    let (run, events) = blocking_run(json!([
        { "id": "g", "type": "group", "name": "outer", "stepTimeoutMs": 50, "body": [notify("n", json!({ "stepTimeoutMs": 5000 }))] }
    ]));
    let t0 = Instant::now();
    let r = run.start();
    assert!(t0.elapsed() < Duration::from_secs(1), "pre-emption took {:?}", t0.elapsed());
    assert_eq!(r.status, RunStatus::Failed);
    let err = r.error.expect("error");
    assert_eq!(err.category, ErrorCategory::Timeout);
    assert_eq!(err.message, "step timed out after 50 ms");
    assert_eq!(err.step_id.as_deref(), Some("g"));
    let events = events.lock().unwrap();
    let timeouts: Vec<&str> =
        events.iter().filter_map(|e| if let RunEvent::Timeout { step_id, .. } = e { Some(step_id.as_str()) } else { None }).collect();
    assert_eq!(timeouts, ["g"]);
}

/* ------------------------------------------------------------ runFlow: risk and variables */

/// A resolver over a fixed set of flows.
fn library(flows: Vec<autoflow_engine::Flow>) -> autoflow_engine::engine::FlowResolver {
    Arc::new(move |id: &str| flows.iter().find(|f| f.id == id).cloned())
}

fn risky_callee() -> autoflow_engine::Flow {
    mk_with(
        json!([
            { "id": "h", "type": "http", "method": "POST", "url": "https://example.com/x", "body": "{{secret:k}}" },
            { "id": "w", "type": "file", "op": "write", "path": "C:\\x.txt", "content": "x" }
        ]),
        json!({ "id": "f_b" }),
    )
}

#[test]
fn run_flow_targets_are_part_of_the_risk_approval() {
    let caller = mk_with(json!([{ "id": "r", "type": "runFlow", "flowId": "f_b" }]), json!({ "id": "f_a" }));
    assert!(!autoflow_engine::risk::analyze_risk(&caller).needs_confirm, "the caller alone looks harmless");

    // No approval given: the run fails before any callee step, exactly like a risky flow run directly.
    let opts = RunOptions { resolve_flow: Some(library(vec![risky_callee()])), ..RunOptions::default() };
    let r = run_with(caller.clone(), MockBackend::new(Platform::Windows), opts);
    assert_eq!(r.result.status, RunStatus::Failed);
    assert_eq!(r.result.error.unwrap().category, ErrorCategory::User);
    assert_eq!(r.mock.count("http") + r.mock.count("file"), 0);

    // Declined: asked once, with the callee's findings in the report.
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&asked);
    let opts = RunOptions {
        resolve_flow: Some(library(vec![risky_callee()])),
        confirm_risk: Some(Box::new(move |report| {
            seen.lock().unwrap().push(report.findings.iter().map(|f| f.key.clone()).collect::<Vec<_>>());
            false
        })),
        ..RunOptions::default()
    };
    let r = run_with(caller.clone(), MockBackend::new(Platform::Windows), opts);
    assert_eq!(r.result.error.unwrap().category, ErrorCategory::User);
    assert_eq!(r.mock.count("http") + r.mock.count("file"), 0);
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].iter().any(|k| k == "risk.secretExposed"), "{:?}", asked[0]);

    // Approved: the callee runs.
    let opts =
        RunOptions { resolve_flow: Some(library(vec![risky_callee()])), secret: Some(Arc::new(|_| Some("s".into()))), ..approve_risk() };
    let r = run_with(caller, MockBackend::new(Platform::Windows), opts);
    assert_eq!(r.result.status, RunStatus::Completed, "{:?}", r.result.error);
    assert_eq!(r.mock.count("http"), 1);
}

#[test]
fn risk_with_calls_handles_cycles_unknown_ids_and_plain_flows() {
    use autoflow_engine::risk::{analyze_risk, analyze_risk_with_calls};
    // a → b → a (cycle) and b → risky; a also calls an unknown flow.
    let a = mk_with(
        json!([{ "id": "r1", "type": "runFlow", "flowId": "f_mid" }, { "id": "r2", "type": "runFlow", "flowId": "nope" }]),
        json!({ "id": "f_a" }),
    );
    let mid = mk_with(
        json!([{ "id": "back", "type": "runFlow", "flowId": "f_a" }, { "id": "r", "type": "runFlow", "flowId": "f_b" }]),
        json!({ "id": "f_mid" }),
    );
    let resolve = library(vec![a.clone(), mid, risky_callee()]);
    let report = analyze_risk_with_calls(&a, &*resolve);
    assert!(report.needs_confirm);
    assert_eq!(report.findings.iter().filter(|f| f.key == "risk.secretExposed").count(), 1, "each flow is counted once");

    // A flow that calls itself terminates.
    let me = mk_with(json!([{ "id": "self", "type": "runFlow", "flowId": "f_a" }]), json!({ "id": "f_a" }));
    let own = me.clone();
    assert_eq!(analyze_risk_with_calls(&me, &move |_: &str| Some(own.clone())), analyze_risk(&me));

    // A disabled call does not count; a flow without runFlow is unchanged.
    let off = mk_with(json!([{ "id": "r", "type": "runFlow", "flowId": "f_b", "disabled": true }]), json!({ "id": "f_a" }));
    assert!(!analyze_risk_with_calls(&off, &*resolve).needs_confirm);
    let plain = mk(json!([{ "id": "s", "type": "setVar", "name": "a", "value": "1" }, { "id": "w", "type": "wait", "ms": 5 }]));
    assert_eq!(analyze_risk_with_calls(&plain, &*resolve), analyze_risk(&plain));
    let r = run_with(plain, MockBackend::new(Platform::Windows), RunOptions { resolve_flow: Some(resolve), ..RunOptions::default() });
    assert_eq!(r.result.status, RunStatus::Completed);
}

#[test]
fn run_flow_initialises_the_callees_declared_variables() {
    let callee = mk_with(
        json!([
            { "id": "t", "type": "setVar", "name": "out", "value": "greeting + '!'" },
            { "id": "n", "type": "setVar", "name": "sum", "value": "count + 1" }
        ]),
        json!({ "id": "child", "variables": [
            { "name": "greeting", "type": "string", "initial": "hi" },
            { "name": "count", "type": "number", "initial": "5" }
        ] }),
    );
    let call = json!([{ "id": "call", "type": "runFlow", "flowId": "child" }]);

    // Declared callee variables exist when its steps run; run inputs do not apply to them.
    let mut opts = RunOptions { resolve_flow: Some(library(vec![callee.clone()])), ..RunOptions::default() };
    opts.inputs.insert("greeting".into(), Value::Str("from input".into()));
    let r = run_with(mk(call.clone()), MockBackend::new(Platform::Web), opts);
    assert_eq!(r.result.status, RunStatus::Completed, "{:?}", r.result.error);
    assert_eq!(r.result.vars["out"], Value::Str("hi!".into()));
    assert_eq!(r.result.vars["sum"], Value::Num(6.0));

    // A caller variable of the same name keeps its value.
    let caller = mk_with(call.clone(), json!({ "variables": [{ "name": "greeting", "type": "string", "initial": "caller" }] }));
    let opts = RunOptions { resolve_flow: Some(library(vec![callee])), ..RunOptions::default() };
    let r = run_with(caller, MockBackend::new(Platform::Web), opts);
    assert_eq!(r.result.vars["out"], Value::Str("caller!".into()));
    assert_eq!(r.result.vars["greeting"], Value::Str("caller".into()));

    // The same conversion failure as at run start.
    let bad = mk_with(json!([]), json!({ "id": "child", "variables": [{ "name": "n", "type": "number", "initial": "abc" }] }));
    let opts = RunOptions { resolve_flow: Some(library(vec![bad])), ..RunOptions::default() };
    let r = run_with(mk(call), MockBackend::new(Platform::Web), opts);
    let err = r.result.error.unwrap();
    assert_eq!(err.message, "variable \"n\": \"abc\" is not a number");
    assert_eq!(err.category, ErrorCategory::Expression);
}

/// A poll interval longer than the timeout must not overshoot it (timeout 1 s, pollMs 60 s → fails at 1 s).
#[test]
fn polling_waits_never_overshoot_their_timeout() {
    let r = run(mk(json!([{ "id": "wf", "type": "waitFor", "condition": { "expr": "false" }, "pollMs": 60000, "timeoutMs": 1000 }])));
    assert_eq!(r.result.error.as_ref().map(|e| e.message.as_str()), Some("condition not met within 1000 ms"));
    assert_eq!(r.result.duration_ms, 1000);
    let r = run(mk(
        json!([{ "id": "p", "type": "waitForPixel", "at": { "kind": "point", "x": 1, "y": 1 }, "color": "#123456", "tolerance": 0, "pollMs": 60000, "timeoutMs": 1000 }]),
    ));
    assert_eq!(r.result.error.as_ref().map(|e| e.message.as_str()), Some("pixel condition not met within 1000 ms"));
    assert_eq!(r.result.duration_ms, 1000);
}

/// Records the order of actions and pause / resume notifications, like the Windows backend that
/// lets go of held keys for a pause and presses them again on resume.
struct RecordingBackend(Arc<std::sync::Mutex<Vec<String>>>);

impl InputBackend for RecordingBackend {
    fn platform(&self) -> Platform {
        Platform::Windows
    }
    fn perform(&mut self, action: &InputAction, _control: &RunControl) -> Result<Value, BackendError> {
        let name = match action {
            InputAction::Key { key, action, .. } => format!("{key}:{action:?}"),
            other => format!("{other:?}"),
        };
        self.0.lock().unwrap().push(name);
        Ok(Value::Null)
    }
    fn confirm(&mut self, _message: &str, _control: &RunControl) -> Result<bool, BackendError> {
        Ok(true)
    }
    fn on_pause(&mut self) {
        self.0.lock().unwrap().push("pause".into());
    }
    fn on_resume(&mut self) {
        self.0.lock().unwrap().push("resume".into());
    }
}

fn held_key_flow(breakpoint: bool) -> serde_json::Value {
    json!([
        { "id": "d", "type": "key", "key": "Shift", "action": "down", "modifiers": [] },
        { "id": "w", "type": "wait", "ms": 300, "jitterMs": 0 },
        { "id": "u", "type": "key", "key": "Shift", "action": "up", "modifiers": [], "breakpoint": breakpoint }
    ])
}

fn recorded_run(
    steps: serde_json::Value,
    debug: bool,
) -> (autoflow_engine::RunHandle, std::thread::JoinHandle<autoflow_engine::RunResult>, Arc<std::sync::Mutex<Vec<String>>>) {
    let log = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (handle, join) = FlowRun::new(
        mk(steps),
        Box::new(RecordingBackend(Arc::clone(&log))),
        RunOptions { skip_countdown: true, debug, clock: Some(Arc::new(RealClock::default())), ..RunOptions::default() },
    )
    .spawn()
    .expect("thread");
    (handle, join, log)
}

#[test]
fn a_pause_tells_the_backend_before_waiting_and_after_resuming() {
    let (handle, join, log) = recorded_run(held_key_flow(false), false);
    wait_until(|| log.lock().unwrap().len() == 1);
    handle.pause();
    wait_until(|| log.lock().unwrap().iter().any(|e| e == "pause"));
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(*log.lock().unwrap(), ["Shift:Down", "pause"], "nothing is pressed again while paused");
    handle.resume();
    assert_eq!(join.join().expect("run thread").status, RunStatus::Completed);
    assert_eq!(*log.lock().unwrap(), ["Shift:Down", "pause", "resume", "Shift:Up"]);
}

#[test]
fn a_stop_during_the_pause_never_resumes_the_backend() {
    let (handle, join, log) = recorded_run(held_key_flow(false), false);
    wait_until(|| log.lock().unwrap().len() == 1);
    handle.pause();
    wait_until(|| log.lock().unwrap().iter().any(|e| e == "pause"));
    handle.stop("halt");
    handle.resume(); // a late resume after the stop changes nothing
    assert_eq!(join.join().expect("run thread").status, RunStatus::Stopped);
    assert_eq!(*log.lock().unwrap(), ["Shift:Down", "pause"]);
}

#[test]
fn a_breakpoint_pause_tells_the_backend_like_a_pause() {
    let (handle, join, log) = recorded_run(held_key_flow(true), true);
    wait_until(|| handle.state() == RunState::Paused);
    assert_eq!(handle.state(), RunState::Paused);
    wait_until(|| log.lock().unwrap().iter().any(|e| e == "pause"));
    assert_eq!(*log.lock().unwrap(), ["Shift:Down", "pause"]);
    handle.resume();
    assert_eq!(join.join().expect("run thread").status, RunStatus::Completed);
    assert_eq!(*log.lock().unwrap(), ["Shift:Down", "pause", "resume", "Shift:Up"]);
}

/// "Every 250 ms" in an Easy flow is from click to click: what the click took comes off the wait after it.
#[test]
fn the_interval_of_an_easy_flow_is_from_click_to_click() {
    struct Clicks(Arc<VirtualClock>, Arc<std::sync::Mutex<Vec<u64>>>);
    impl InputBackend for Clicks {
        fn platform(&self) -> Platform {
            Platform::Windows
        }
        fn perform(&mut self, a: &InputAction, _: &RunControl) -> Result<Value, BackendError> {
            let held = if let InputAction::Click { hold_ms, .. } = a { *hold_ms } else { 0 };
            self.1.lock().unwrap().push(self.0.now());
            self.0.advance(70 + held);
            Ok(Value::Null)
        }
        fn confirm(&mut self, _: &str, _: &RunControl) -> Result<bool, BackendError> {
            Ok(true)
        }
    }
    let went_with = |mode: &str, hold_ms: u64, more: serde_json::Value| {
        let mut c = click("c");
        c["holdMs"] = json!(hold_ms);
        let flow = mk_with(
            json!([{ "id": "l", "type": "loop", "mode": "count", "count": 3, "body": [c, { "id": "w", "type": "wait", "ms": 250, "jitterMs": 0 }] }]),
            {
                let mut x = more;
                x["mode"] = json!(mode);
                x
            },
        );
        let (clock, at) = (Arc::new(VirtualClock::new(0)), Arc::new(std::sync::Mutex::new(Vec::new())));
        let opts = RunOptions { clock: Some(clock.clone()), skip_countdown: true, ..RunOptions::default() };
        let r = FlowRun::new(flow, Box::new(Clicks(clock, at.clone())), opts).start();
        assert_eq!(r.status, RunStatus::Completed);
        let at = at.lock().unwrap().clone();
        at
    };
    let went = |mode: &str, hold_ms: u64| went_with(mode, hold_ms, json!({}));
    // Variation switched on with nothing in it changes nothing.
    assert_eq!(went_with("easy", 0, json!({ "humanize": { "offsetPx": 0, "delayMs": 0 } })), [0, 250, 500]);
    assert_eq!(went("easy", 0), [0, 250, 500]);
    assert_eq!(went("easy", 1000), [0, 1250, 2500]);
    assert_eq!(went("pro", 0), [0, 320, 640]);
}
