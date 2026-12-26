//! The stop and pause keys of flows while they run.
//!
//! `triggers_sync` registers the keys of flows that start by themselves. A flow that is only ever started with Run has
//! none there, and its stop key did nothing. So a run brings its keys along: they are registered when it starts, unless
//! they are already, and given back when the last run with them ends. They also work while Shift, Ctrl, Alt or Win is
//! down (a flow that holds Shift+W, a hand on Ctrl): Windows wants the modifiers of a hotkey to match exactly.

use crate::platform::Hotkeys;
use crate::state::{lock, RunEntry};
use crate::triggers::{check_flow_hotkey, combo, with_extra_modifiers, TriggerTable};
use autoflow_engine::keys::canonical_key;
use autoflow_engine::schema::{walk_steps, Flow, Hotkey, Modifier, StepKind};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

/// Hotkey ids of this module; flows with triggers count up from 100.
const FIRST_ID: i32 = 20_000;
const LAST_ID: i32 = 45_000;

/// Keys registered for the runs under way.
#[derive(Debug, Default)]
pub struct RunKeys {
    /// Id → what is pressed, and the flow's key it stands for.
    live: HashMap<i32, (String, String)>,
    used: i32,
}

impl RunKeys {
    /// The flow key that a hotkey id stands for.
    pub fn key(&self, id: i32) -> Option<String> {
        self.live.get(&id).map(|(_, key)| key.clone())
    }
    /// This combination is taken by a run.
    pub fn holds(&self, combo: &str) -> bool {
        self.live.values().any(|(pressed, _)| pressed == combo)
    }
    /// Everything was unregistered (a sync replaces all hotkeys).
    pub fn forget(&mut self) {
        self.live.clear();
    }
    fn next_id(&mut self) -> i32 {
        loop {
            let id = FIRST_ID + self.used;
            self.used = (self.used + 1) % (LAST_ID - FIRST_ID);
            if !self.live.contains_key(&id) {
                return id;
            }
        }
    }
}

/// One combination to register.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Wanted {
    hotkey: Hotkey,
    pressed: String,
    key: String,
}

/// Combinations with a meaning of their own that no run may take: closing a window, the Task Manager.
fn belongs_to_windows(h: &Hotkey) -> bool {
    let has = |m: Modifier| h.modifiers.contains(&m);
    match canonical_key(&h.key).as_deref() {
        Some("F4") => has(Modifier::Alt) && h.modifiers.len() == 1,
        Some("Escape") => has(Modifier::Ctrl) && has(Modifier::Shift) && h.modifiers.len() == 2,
        _ => false,
    }
}

/// The combinations that `flow`, or a flow it calls, presses: Windows takes those for the hotkey, too.
pub fn presses(flow: &Flow, library: &HashMap<String, Flow>) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut seen = HashSet::from([flow.id.as_str()]);
    let mut todo = vec![flow];
    while let Some(f) = todo.pop() {
        walk_steps(&f.steps, &mut |s, _, _| match &s.kind {
            StepKind::Key { key, modifiers, .. } => {
                out.insert(combo(&Hotkey { key: key.clone(), modifiers: modifiers.clone() }));
            }
            StepKind::RunFlow { flow_id } => todo.extend(library.get(flow_id).filter(|f| seen.insert(f.id.as_str()))),
            _ => {}
        });
    }
    out
}

/// What to register for these keys: first each key itself, then with every further modifier. `taken`: registered
/// already. `own`: what the flows press themselves, which must not stop them; a key that is one of their own does.
fn plan(keys: &[Hotkey], taken: &HashSet<String>, own: &HashSet<String>) -> Vec<Wanted> {
    let keys: Vec<&Hotkey> = keys.iter().filter(|h| check_flow_hotkey(h).is_ok()).collect();
    let mut seen = taken.clone();
    let mut out = Vec::new();
    let exact = keys.iter().map(|h| ((*h).clone(), combo(h)));
    let more = keys
        .iter()
        .flat_map(|h| with_extra_modifiers(h).into_iter().map(|v| (v, combo(h))))
        .filter(|(v, _)| !belongs_to_windows(v) && !own.contains(&combo(v)));
    for (hotkey, key) in exact.chain(more) {
        let pressed = combo(&hotkey);
        if seen.insert(pressed.clone()) {
            out.push(Wanted { hotkey, pressed, key });
        }
    }
    out
}

/// What of the app decides about the keys. Not the whole `AppState`: with its menu items a test program needs the
/// manifest that only the app has, and does not start on Windows.
#[derive(Clone, Copy)]
pub struct Shared<'a> {
    pub runs: &'a Mutex<HashMap<String, RunEntry>>,
    pub triggers: &'a Mutex<TriggerTable>,
    pub run_keys: &'a Mutex<RunKeys>,
}

/// Brings the registered keys in line with the runs under way. Called with the hotkey service locked, never on its own
/// thread. Returns the keys (as [`combo`]) that another app holds.
pub fn refresh(state: Shared<'_>, hk: &Hotkeys) -> HashSet<String> {
    let keys: Vec<Hotkey> = lock(state.runs).values().flat_map(|r| std::iter::once(&r.stop).chain(&r.pause)).cloned().collect();
    let taken = lock(state.triggers).registered();
    let own = lock(state.runs).values().flat_map(|r| r.presses.iter().cloned()).collect();
    let wanted = plan(&keys, &taken, &own);
    let (register, unregister) = {
        let mut held = lock(state.run_keys);
        let gone: Vec<i32> = held.live.iter().filter(|(_, (p, _))| !wanted.iter().any(|w| w.pressed == *p)).map(|(id, _)| *id).collect();
        for id in &gone {
            held.live.remove(id);
        }
        let mut new = Vec::new();
        for w in wanted {
            // The same combination may stand for another key now.
            if let Some(entry) = held.live.values_mut().find(|(p, _)| *p == w.pressed) {
                entry.1 = w.key;
                continue;
            }
            let id = held.next_id();
            held.live.insert(id, (w.pressed, w.key));
            new.push((id, w.hotkey));
        }
        (new, gone)
    };
    if register.is_empty() && unregister.is_empty() {
        return HashSet::new();
    }
    let results = hk.update(register, unregister);
    let mut held = lock(state.run_keys);
    let mut refused = HashSet::new();
    for (id, r) in results {
        if r.is_err() {
            if let Some((pressed, key)) = held.live.remove(&id).filter(|(pressed, key)| pressed == key) {
                crate::crash::note(&format!("the key {pressed} of a running flow is taken by another app"));
                refused.insert(key);
            }
        }
    }
    refused
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hk(key: &str, modifiers: &[Modifier]) -> Hotkey {
        Hotkey { key: key.into(), modifiers: modifiers.to_vec() }
    }
    fn pressed(keys: &[Hotkey], taken: &[&Hotkey]) -> Vec<String> {
        plan(keys, &taken.iter().map(|h| combo(h)).collect(), &HashSet::new()).into_iter().map(|w| w.pressed).collect()
    }

    #[test]
    fn a_key_works_with_and_without_modifiers_held() {
        let f7 = hk("F7", &[]);
        let all = plan(std::slice::from_ref(&f7), &HashSet::new(), &HashSet::new());
        assert_eq!(all.len(), 16);
        assert_eq!(all[0].pressed, combo(&f7));
        assert!(all.iter().all(|w| w.key == combo(&f7)));
        assert!(all.iter().any(|w| w.hotkey.modifiers == [Modifier::Shift]));
    }

    #[test]
    fn nothing_is_registered_twice_and_nothing_of_windows() {
        let (f7, shift_f7) = (hk("F7", &[]), hk("F7", &[Modifier::Shift]));
        // Shift+F7 is a key of its own there: it keeps its meaning.
        assert_eq!(
            plan(&[f7.clone(), shift_f7.clone()], &HashSet::new(), &HashSet::new())
                .iter()
                .find(|w| w.pressed == combo(&shift_f7))
                .map(|w| w.key.clone()),
            Some(combo(&shift_f7))
        );
        assert_eq!(pressed(&[f7.clone(), f7.clone()], &[]).len(), 16);
        let rest = pressed(std::slice::from_ref(&f7), &[&f7, &shift_f7]);
        assert!(rest.len() == 14 && !rest.contains(&combo(&f7)) && !rest.contains(&combo(&shift_f7)));
        assert!(!pressed(&[hk("F4", &[])], &[]).contains(&combo(&hk("F4", &[Modifier::Alt]))));
        // A plain letter would swallow typing.
        assert!(pressed(&[hk("a", &[]), hk("a", &[Modifier::Shift])], &[]).is_empty());
    }

    #[test]
    fn a_flow_does_not_stop_itself_with_what_it_presses() {
        let flow = |id: &str, steps: serde_json::Value| {
            autoflow_engine::schema::parse_flow(&serde_json::json!({
                "schemaVersion": "1.0", "id": id, "name": id, "steps": steps,
                "createdAt": "2026-12-21T00:00:00.000Z", "updatedAt": "2026-12-21T00:00:00.000Z"
            }))
            .expect("flow")
        };
        let menu = serde_json::json!({ "id": "k", "type": "key", "key": "F10", "modifiers": ["shift"] });
        let called = flow(
            "b",
            serde_json::json!([{ "id": "g", "type": "group", "name": "g", "body": [menu] }, { "id": "r", "type": "runFlow", "flowId": "a" }]),
        );
        let caller = flow("a", serde_json::json!([{ "id": "r", "type": "runFlow", "flowId": "b" }]));
        let own = presses(&caller, &HashMap::from([("b".to_owned(), called), ("a".to_owned(), caller.clone())]));
        let (f10, shift_f10) = (hk("F10", &[]), combo(&hk("F10", &[Modifier::Shift])));
        assert_eq!(own, HashSet::from([shift_f10.clone()]));
        let all = plan(std::slice::from_ref(&f10), &HashSet::new(), &own);
        assert!(all.len() == 15 && all[0].pressed == combo(&f10) && all.iter().all(|w| w.pressed != shift_f10));
    }

    #[test]
    fn ids_go_round_without_meeting() {
        let mut k = RunKeys { live: HashMap::from([(FIRST_ID, (String::new(), String::new()))]), used: LAST_ID - FIRST_ID - 1 };
        assert_eq!((k.next_id(), k.next_id()), (LAST_ID - 1, FIRST_ID + 1));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "registers global hotkeys and presses keys; run explicitly with --ignored"]
    fn a_running_flow_brings_its_keys_and_gives_them_back() {
        use autoflow_engine::{schema::parse_flow, FlowRun, MockBackend, Platform, RunOptions};
        use std::sync::{mpsc, Arc};
        use std::time::Duration;
        #[link(name = "user32")]
        extern "system" {
            fn keybd_event(vk: u8, scan: u8, flags: u32, extra: usize);
        }
        let (runs, triggers, run_keys) = (Mutex::default(), Mutex::default(), Mutex::default());
        let state = Shared { runs: &runs, triggers: &triggers, run_keys: &run_keys };
        let (tx, rx) = mpsc::channel();
        let service = Hotkeys::start(Arc::new(move |id| _ = tx.send(id))).expect("hotkeys");
        // SAFETY: plain key events.
        let key = |vk: u8, up: bool| unsafe { keybd_event(vk, 0, if up { 2 } else { 0 }, 0) };
        let press = |with: Option<u8>| {
            with.into_iter().for_each(|m| key(m, false));
            key(0x76, false);
            key(0x76, true);
            with.into_iter().for_each(|m| key(m, true));
            rx.recv_timeout(Duration::from_millis(500)).ok().and_then(|id| lock(state.run_keys).key(id))
        };
        assert_eq!(press(None), None);
        let flow = parse_flow(&serde_json::json!({
            "schemaVersion": "1.0", "id": "f", "name": "f", "steps": [],
            "createdAt": "2026-12-21T00:00:00.000Z", "updatedAt": "2026-12-21T00:00:00.000Z"
        }))
        .expect("flow");
        let run = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Windows)), RunOptions::default());
        let entry = RunEntry {
            handle: run.handle(),
            flow_id: "f".into(),
            started_at: 0,
            presses: HashSet::new(),
            stop: hk("F7", &[]),
            pause: None,
        };
        lock(state.runs).insert("r".into(), entry);
        assert!(refresh(state, &service).is_empty());
        for with in [None, Some(0x10), Some(0x11), Some(0x12)] {
            assert_eq!(press(with), Some(combo(&hk("F7", &[]))), "{with:?}");
        }
        lock(state.runs).clear();
        refresh(state, &service);
        assert_eq!(press(None), None);
    }
}
