//! Run events on their way to the window. A loop without a wait makes hundreds of thousands a second, and the window
//! takes them one by one: sent as they came, they froze it (the Stop button too) and filled the memory. They go out in
//! small batches, in order, and when more come than the window can take, the oldest step events are left out. How a run
//! stands and how it ended is never left out.

use crate::state::{emit, lock};
use autoflow_engine::bridge::BridgeEvent;
use autoflow_engine::RunEvent;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::AppHandle;

/// Events for one turn of the window, and the pause between two turns.
const BATCH: usize = 100;
const PAUSE: Duration = Duration::from_millis(50);
/// More waiting than this is a flood; so many of the newest step events stay.
const FLOOD: usize = 1000;
const KEEP: usize = 300;
/// Room above what is left after thinning: what has to stay is not looked through again for every event.
const ROOM: usize = 500;

#[derive(Default)]
struct Queue {
    events: Mutex<VecDeque<BridgeEvent>>,
    /// Events that were left the last time (guarded by `events`).
    left: std::sync::atomic::AtomicUsize,
    more: Condvar,
}

/// Sends run events to the window without flooding it.
#[derive(Clone, Default)]
pub struct Outbox(Arc<Queue>);

impl Outbox {
    /// Starts the thread that sends.
    pub fn start(&self, app: &AppHandle) {
        let (queue, app) = (Arc::clone(&self.0), app.clone());
        let started = std::thread::Builder::new().name("autoflow-events".into()).spawn(move || loop {
            for e in next_batch(&queue) {
                emit(&app, &e);
            }
            std::thread::sleep(PAUSE);
        });
        if let Err(e) = started {
            crate::crash::note(&format!("run events cannot be sent: {e}"));
        }
    }

    /// Adds an event.
    pub fn send(&self, event: BridgeEvent) {
        let mut events = lock(&self.0.events);
        events.push_back(event);
        if events.len() > FLOOD.max(self.0.left.load(Relaxed) + ROOM) {
            thin(&mut events);
            self.0.left.store(events.len(), Relaxed);
        }
        drop(events);
        self.0.more.notify_one();
    }
}

fn next_batch(queue: &Queue) -> Vec<BridgeEvent> {
    let mut events = lock(&queue.events);
    while events.is_empty() {
        events = queue.more.wait(events).unwrap_or_else(std::sync::PoisonError::into_inner);
    }
    let n = events.len().min(BATCH);
    events.drain(..n).collect()
}

/// What a run did step by step: of a flood of these only the end is worth showing.
fn is_step_event(e: &BridgeEvent) -> bool {
    matches!(
        e,
        BridgeEvent::Run {
            event: RunEvent::StepStart { .. }
                | RunEvent::StepEnd { .. }
                | RunEvent::Log { .. }
                | RunEvent::Var { .. }
                | RunEvent::Retry { .. }
                | RunEvent::Timeout { .. },
            ..
        }
    )
}

/// Leaves out the oldest step events, but no variable's latest value, and notes how many on the run's next event.
fn thin(events: &mut VecDeque<BridgeEvent>) {
    let mut left = events.iter().filter(|e| is_step_event(e)).count().saturating_sub(KEEP);
    // From the end: the first time a variable is seen is its latest value.
    let mut seen = HashSet::new();
    let latest: Vec<bool> = events
        .iter()
        .rev()
        .map(|e| match e {
            BridgeEvent::Run { run_id, event: RunEvent::Var { name, .. }, .. } => seen.insert((run_id.clone(), name.clone())),
            _ => false,
        })
        .collect();
    let mut missing: HashMap<String, u64> = HashMap::new();
    let mut latest = latest.into_iter().rev();
    *events = std::mem::take(events)
        .into_iter()
        .filter_map(|mut e| {
            let keep = latest.next().unwrap_or(false);
            let drop_it = left > 0 && is_step_event(&e);
            if drop_it {
                left -= 1;
            }
            if let BridgeEvent::Run { run_id, dropped, .. } = &mut e {
                let count = missing.entry(run_id.clone()).or_default();
                if drop_it && !keep {
                    *count += *dropped + 1;
                    return None;
                }
                *dropped += std::mem::take(count);
            }
            Some(e)
        })
        .collect();
}

#[cfg(test)]
mod tests {
    use super::*;
    use autoflow_engine::{RunState, Value};

    fn run(event: RunEvent) -> BridgeEvent {
        BridgeEvent::Run { run_id: "r".into(), event, dropped: 0 }
    }
    fn step(at: u64) -> BridgeEvent {
        run(RunEvent::StepStart { step_id: "s".into(), step_type: "setVar".into(), path: "0".into(), at })
    }

    #[test]
    fn a_flood_keeps_states_latest_values_and_the_newest_steps() {
        let out = Outbox::default();
        out.send(run(RunEvent::State { state: RunState::Running, at: 1 }));
        out.send(run(RunEvent::Var { name: "once".into(), value: Value::Num(7.0), at: 2 }));
        for at in 0..100_000 {
            out.send(step(at));
        }
        out.send(run(RunEvent::State { state: RunState::Completed, at: 3 }));
        let mut got = Vec::new();
        while !lock(&out.0.events).is_empty() {
            got.extend(next_batch(&out.0));
        }
        assert!(got.len() <= FLOOD + 2, "{}", got.len());
        assert!(matches!(&got[0], BridgeEvent::Run { event: RunEvent::State { state: RunState::Running, .. }, .. }));
        assert!(matches!(&got[1], BridgeEvent::Run { event: RunEvent::Var { name, .. }, .. } if name == "once"));
        assert!(matches!(got.last(), Some(BridgeEvent::Run { event: RunEvent::State { state: RunState::Completed, .. }, .. })));
        assert!(matches!(&got[got.len() - 2], BridgeEvent::Run { event: RunEvent::StepStart { at: 99_999, .. }, .. }));
        let dropped: u64 = got.iter().map(|e| if let BridgeEvent::Run { dropped, .. } = e { *dropped } else { 0 }).sum();
        assert_eq!(dropped + got.len() as u64, 100_003, "every event is there or counted");
    }

    #[test]
    fn a_quiet_run_loses_nothing() {
        let out = Outbox::default();
        for at in 0..900 {
            out.send(step(at));
        }
        assert_eq!(lock(&out.0.events).len(), 900);
        assert_eq!(next_batch(&out.0).len(), BATCH);
    }
}
