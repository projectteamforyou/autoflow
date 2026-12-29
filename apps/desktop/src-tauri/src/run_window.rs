//! Keeps AutoFlow's own window out of the way of a run started from it.
//!
//! A run started with the app's Run button begins with AutoFlow in front — usually right where a
//! first clicker points (the middle of the screen). Its clicks then landed on AutoFlow itself and
//! its screen checks (pixel, image, OCR, scene) read AutoFlow's pixels; keys and text went into it, too
//! (a recording does not contain the Alt+Tab away from AutoFlow). For such a run the main
//! window is minimized when the run really starts (after the countdown, which the window shows) and
//! restored when the last such run ends — on success, failure, stop or an engine panic.
//!
//! Only real runs from the app whose steps use the pointer or the keyboard or read the screen do this: other
//! flows, dry runs and trigger-started runs (where AutoFlow is usually not in front) are unchanged.
//! A window that was already minimized or hidden is left as it is, and one the person brought back
//! during the run is not touched again. A recording does the same: it is made in other apps.

use crate::tray;
use autoflow_engine::keys::{copies, pastes};
use autoflow_engine::schema::{Condition, Flow, Modifier, Step, StepKind, Target};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Longest wait for the main thread to minimize the window before the first step runs anyway.
const MINIMIZE_WAIT: Duration = Duration::from_millis(500);

/// Whether an enabled step of the flow, or of a flow it calls, is one of these.
fn any_step(flow: &Flow, library: &HashMap<String, Flow>, is: &dyn Fn(&Step) -> bool) -> bool {
    fn look(list: &[Step], library: &HashMap<String, Flow>, seen: &mut HashSet<String>, is: &dyn Fn(&Step) -> bool) -> bool {
        list.iter().filter(|s| !s.is_disabled()).any(|s| {
            let called = match &s.kind {
                StepKind::RunFlow { flow_id } if seen.insert(flow_id.clone()) => library.get(flow_id),
                _ => None,
            };
            is(s)
                || s.child_lists().into_iter().any(|l| look(l, library, seen, is))
                || called.is_some_and(|f| look(&f.steps, library, seen, is))
        })
    }
    look(&flow.steps, library, &mut HashSet::from([flow.id.clone()]), is)
}

fn reads_screen(s: &Step) -> bool {
    let looks = matches!(&s.kind, StepKind::Click { look: Some(_), .. });
    let probes = matches!(
        &s.kind,
        StepKind::Ocr { .. }
            | StepKind::FindImage { .. }
            | StepKind::PixelCheck { .. }
            | StepKind::WaitForPixel { .. }
            | StepKind::MatchScene { .. }
    );
    looks
        || probes
        || s.condition().is_some_and(Condition::probes_screen)
        || s.targets().iter().any(|t| matches!(t, Target::Image(_) | Target::Near { .. }))
}

/// True when an enabled step (or a flow it calls) moves or clicks the pointer, presses keys or reads the screen.
pub fn uses_screen(flow: &Flow, library: &HashMap<String, Flow>) -> bool {
    any_step(flow, library, &|s| {
        reads_screen(s)
            // Asked which window is in front, right after "Run" the answer would be AutoFlow.
            || s.condition().is_some_and(|c| c.expr.contains("windowActive("))
            || matches!(
                &s.kind,
                StepKind::Click { .. }
                    | StepKind::Move { .. }
                    | StepKind::Drag { .. }
                    | StepKind::Scroll { .. }
                    // Keys go to the window in front, which is AutoFlow itself right after "Run".
                    | StepKind::Key { .. }
                    | StepKind::Type { .. }
            )
    })
}

/// True when the flow uses the clipboard on its way: a clipboard step, or keys that copy and keys that paste. One that only
/// presses Ctrl+C may be there to leave the copy to the user.
pub fn uses_clipboard(flow: &Flow, library: &HashMap<String, Flow>) -> bool {
    let presses = |is: &dyn Fn(&str, &[Modifier]) -> bool| {
        any_step(flow, library, &|s| matches!(&s.kind, StepKind::Key { key, modifiers, .. } if is(key, modifiers)))
    };
    any_step(flow, library, &|s| matches!(&s.kind, StepKind::Clipboard { .. })) || (presses(&copies) && presses(&pastes))
}

/// True when the flow looks at the screen, which has to stay on for that.
pub fn watches_screen(flow: &Flow, library: &HashMap<String, Flow>) -> bool {
    any_step(flow, library, &reads_screen)
}

/// Runs that currently keep the window minimized, and whether this module minimized it.
struct Shared {
    holders: usize,
    minimized_by_us: bool,
}

static SHARED: Mutex<Shared> = Mutex::new(Shared { holders: 0, minimized_by_us: false });

fn shared() -> std::sync::MutexGuard<'static, Shared> {
    SHARED.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One run's (or recording's) hold on the minimized window. [`RunWindow::engage`] when the run starts its steps;
/// dropping it (when the run thread ends, or with a run that never started) lets go.
pub struct RunWindow {
    app: AppHandle,
    engaged: AtomicBool,
}

impl RunWindow {
    /// A hold that has not minimized anything yet.
    pub fn new(app: &AppHandle) -> Arc<Self> {
        Arc::new(Self { app: app.clone(), engaged: AtomicBool::new(false) })
    }

    /// Minimizes the main window (first run only) and waits briefly until it is out of the way.
    /// Called from the run thread when the run enters `running`; later calls do nothing.
    pub fn engage(&self) {
        if self.engaged.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut g = shared();
            g.holders += 1;
            if g.holders > 1 {
                return;
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let app = self.app.clone();
        // The window belongs to the main thread: minimize there and wait, so the first click comes
        // after it. `SHARED` is not held while waiting; the closure takes it so that a minimize that
        // comes late (main thread busy) never happens after the last run already let go.
        let posted = self.app.run_on_main_thread(move || {
            {
                let mut g = shared();
                if g.holders > 0 && !g.minimized_by_us {
                    if let Some(w) = app.get_webview_window("main") {
                        if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true) {
                            g.minimized_by_us = w.minimize().is_ok();
                        }
                    }
                }
            }
            tray::refresh(&app);
            let _sent = tx.send(());
        });
        if posted.is_ok() {
            // Not answered in time: the run goes on rather than hang.
            let _answered = rx.recv_timeout(MINIMIZE_WAIT);
        }
    }

    /// Lets go of the window (restoring it when this was the last run holding it). Idempotent;
    /// also done on drop.
    pub fn release(&self) {
        if !self.engaged.swap(false, Ordering::SeqCst) {
            return;
        }
        let mut g = shared();
        g.holders = g.holders.saturating_sub(1);
        if g.holders > 0 || !std::mem::take(&mut g.minimized_by_us) {
            return;
        }
        drop(g);
        let app = self.app.clone();
        // Fire and forget: the run thread must not wait on the main thread (it may be quitting).
        let _posted = self.app.run_on_main_thread(move || {
            if let Some(w) = app.get_webview_window("main") {
                // Still minimized (possibly hidden in the tray by "minimize to tray"): bring it back.
                // Restored or closed to the tray by the person meanwhile: leave it.
                if w.is_minimized().unwrap_or(false) {
                    let _shown = w.show();
                    let _restored = w.unminimize();
                }
            }
            tray::refresh(&app);
        });
    }
}

impl Drop for RunWindow {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use autoflow_engine::schema::parse_flow;
    use serde_json::json;

    fn flow(id: &str, steps: serde_json::Value) -> Flow {
        parse_flow(&json!({
            "schemaVersion": "1.0", "id": id, "name": id, "steps": steps,
            "createdAt": "2026-12-21T00:00:00.000Z", "updatedAt": "2026-12-21T00:00:00.000Z"
        }))
        .unwrap_or_else(|e| panic!("{e:?}"))
    }

    #[test]
    fn keys_must_not_go_to_our_own_window() {
        assert!(uses_screen(&flow("k", json!([{ "id": "a", "type": "key", "key": "Enter" }])), &HashMap::new()));
        assert!(uses_screen(&flow("t", json!([{ "id": "b", "type": "type", "text": "hi" }])), &HashMap::new()));
        assert!(!uses_screen(&flow("w", json!([{ "id": "c", "type": "wait", "ms": 10 }])), &HashMap::new()));
    }

    #[test]
    fn pointer_and_screen_steps_are_found_when_nested_or_called() {
        let click = json!({ "id": "c", "type": "click", "target": { "kind": "point", "x": 960, "y": 540 } });
        assert!(uses_screen(&flow("a", json!([click.clone()])), &HashMap::new()));
        let nested = flow(
            "b",
            json!([{ "id": "l", "type": "loop", "mode": "count", "count": 3, "body": [{ "id": "g", "type": "group", "name": "x", "body": [click.clone()] }] }]),
        );
        assert!(uses_screen(&nested, &HashMap::new()));
        let pixel_if = flow(
            "p",
            json!([{ "id": "i", "type": "if", "condition": { "expr": "true", "pixel": { "at": { "kind": "point", "x": 1, "y": 1 }, "color": "#ffffff" } } }]),
        );
        assert!(uses_screen(&pixel_if, &HashMap::new()));

        let callee = flow("callee", json!([click]));
        let caller = flow("caller", json!([{ "id": "r", "type": "runFlow", "flowId": "callee" }]));
        assert!(!uses_screen(&caller, &HashMap::new()));
        let library = HashMap::from([("callee".to_owned(), callee)]);
        assert!(uses_screen(&caller, &library));
    }

    #[test]
    fn disabled_steps_and_call_cycles_do_not_count() {
        let off = flow("o", json!([{ "id": "c", "type": "click", "disabled": true, "target": { "kind": "point", "x": 1, "y": 1 } }]));
        assert!(!uses_screen(&off, &HashMap::new()));
        let a = flow("a", json!([{ "id": "r", "type": "runFlow", "flowId": "b" }]));
        let b = flow("b", json!([{ "id": "r", "type": "runFlow", "flowId": "a" }]));
        let library = HashMap::from([("a".to_owned(), a.clone()), ("b".to_owned(), b)]);
        assert!(!uses_screen(&a, &library));
    }

    #[test]
    fn flows_that_copy_and_paste_use_the_clipboard() {
        let none = HashMap::new();
        let key = |id: &str, key: &str, m: &str| json!({ "id": id, "type": "key", "key": key, "modifiers": [m] });
        let (copy, paste) = (key("c", "C", "ctrl"), key("v", "v", "ctrl"));
        assert!(uses_clipboard(&flow("a", json!([copy.clone(), paste.clone()])), &none));
        assert!(uses_clipboard(&flow("b", json!([key("c", "Insert", "ctrl"), key("v", "Insert", "shift")])), &none));
        assert!(!uses_clipboard(&flow("c", json!([copy.clone()])), &none), "the copy is what it is for");
        assert!(!uses_clipboard(&flow("d", json!([paste, key("x", "c", "alt")])), &none));
        let set = json!({ "id": "s", "type": "clipboard", "op": "set", "value": "x" });
        let library = HashMap::from([("callee".to_owned(), flow("callee", json!([set])))]);
        assert!(uses_clipboard(&flow("e", json!([{ "id": "r", "type": "runFlow", "flowId": "callee" }])), &library));
    }

    #[test]
    fn only_flows_that_look_at_the_screen_keep_it_on() {
        let none = HashMap::new();
        let click = json!({ "id": "c", "type": "click", "target": { "kind": "point", "x": 1, "y": 1 } });
        assert!(!watches_screen(&flow("a", json!([click, { "id": "k", "type": "key", "key": "a" }])), &none));
        let image = json!({ "id": "i", "type": "click", "target": { "kind": "image", "ref": "ok" } });
        let pixel = json!({ "id": "p", "type": "waitForPixel", "at": { "kind": "point", "x": 1, "y": 1 }, "color": "#ffffff" });
        for step in [image, pixel.clone()] {
            assert!(watches_screen(&flow("b", json!([{ "id": "l", "type": "loop", "mode": "forever", "body": [step] }])), &none));
        }
        let library = HashMap::from([("callee".to_owned(), flow("callee", json!([pixel])))]);
        assert!(watches_screen(&flow("c", json!([{ "id": "r", "type": "runFlow", "flowId": "callee" }])), &library));
    }
}
