//! Native triggers synced from the web app (`triggers_sync`): global hotkeys, mouse gestures,
//! schedules and app/device events. The emergency stop (Halt) is always registered.
//!
//! Hotkey, gesture and Keyforge starts are attended (a person pressed a key), so risky flows ask for
//! approval in a native dialog. Schedules and app/device events are unattended: risky steps only
//! pass when exactly those steps were approved in the app before (`crate::approvals`); otherwise
//! the run fails visibly — a notification — with "risky steps were not approved — …".

use crate::crash::note;
use crate::platform;
use crate::run_keys;
use crate::runs::{self, Origin};
use crate::state::{emit, lock, AppState};
use crate::window_prefs::fill;
use autoflow_engine::bridge::{BridgeEvent, HotkeyAction, TriggerFailure, TriggerSource, TriggersSynced};
use autoflow_engine::gesture::{self, GestureSettings};
use autoflow_engine::keys::{canonical_key, is_modifier, is_printable};
use autoflow_engine::schedule::Schedule;
use autoflow_engine::schema::{
    default_stop_hotkey, parse_flow, AppEventKind, DeviceEventKind, Flow, Hotkey, HotkeyScope, Modifier, Trigger,
};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Hotkey id of the emergency stop.
pub const HALT_ID: i32 = 1;
/// Stands for the recording key among the flows of `TriggersSynced::failed`.
const RECORD: &str = "record";
/// First id of the emergency stop with extra modifiers (ids `2..=16`, below flow ids at 100).
const HALT_VARIANT_ID: i32 = 2;

/// What a registered hotkey does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Binding {
    /// Stop every run.
    Halt,
    /// Start a flow (optionally only while an app is focused).
    Start(String, Option<String>),
    /// Pause/resume a flow's runs.
    Pause(String),
    /// Stop a flow's runs.
    Stop(String),
    /// One key for start and stop (F6 / F6): stops the flow when it runs, else starts it.
    Toggle(String, Option<String>),
    /// Start or end a recording (the page does it).
    Record,
}

/// What a flow uses a key for. Stop and pause mean the flows that run: any number of flows may share such a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Role {
    Halt,
    Start,
    Pause,
    Stop,
    Record,
}

impl Binding {
    fn role(&self) -> Role {
        match self {
            Binding::Halt => Role::Halt,
            Binding::Start(..) | Binding::Toggle(..) => Role::Start,
            Binding::Pause(_) => Role::Pause,
            Binding::Stop(_) => Role::Stop,
            Binding::Record => Role::Record,
        }
    }
}

/// Who holds a key combination, and in which app only.
struct Owner {
    flow: String,
    /// As people know it.
    name: String,
    role: Role,
    id: i32,
    app: Option<String>,
}

/// Registered triggers and watcher memory.
#[derive(Default)]
pub struct TriggerTable {
    /// Hotkey id → action.
    pub bindings: HashMap<i32, Binding>,
    /// Hotkey id → its combination.
    combos: HashMap<i32, String>,
    /// Schedules per flow.
    pub schedules: Vec<(String, Schedule)>,
    /// Flow id → serialized schedule trigger, so a re-sync with the same trigger keeps the running
    /// schedule (interval anchor, last fired minute) instead of restarting it from "now".
    schedule_keys: HashMap<String, String>,
    /// App events per flow.
    pub app_events: Vec<(String, AppEventKind, String)>,
    /// Device events per flow.
    pub device_events: Vec<(String, DeviceEventKind)>,
    /// Mouse gesture bindings (applied to the gesture service).
    pub gestures: Vec<gesture::Binding>,
    /// App-scoped start hotkeys `(id, hotkey, app)`: registered only while their app is in the
    /// foreground, so the combination reaches every other app untouched.
    app_hotkeys: Vec<(i32, Hotkey, String)>,
    /// Ids of `app_hotkeys` registered right now.
    app_hotkeys_live: HashSet<i32>,
    /// The other hotkeys that rest while everything is suspended: all but the emergency stop.
    resting: Vec<(i32, Hotkey)>,
    /// Hotkeys, gestures, schedules, events and key mappings do nothing (see [`suspend`]). Not kept over a restart.
    suspended: bool,
    gesture_settings: GestureSettings,
    prev_processes: Option<HashSet<String>>,
    prev_foreground: Option<String>,
    prev_power: Option<(bool, Option<u8>)>,
}

impl TriggerTable {
    /// Combinations registered right now (hotkeys of an app only while it is in front).
    pub fn registered(&self) -> HashSet<String> {
        let asleep = |id: &i32| {
            (self.app_hotkeys.iter().any(|(a, _, _)| a == id) && !self.app_hotkeys_live.contains(id))
                || (self.suspended && self.bindings.get(id) != Some(&Binding::Halt))
        };
        self.combos.iter().filter(|(id, _)| self.bindings.contains_key(id) && !asleep(id)).map(|(_, c)| c.clone()).collect()
    }
}

/// A combination as text that is the same for every spelling of it.
pub fn combo(h: &Hotkey) -> String {
    let mut mods: Vec<&str> = h.modifiers.iter().map(|m| m.as_str()).collect();
    mods.sort_unstable();
    mods.dedup();
    format!("{}+{}", mods.join("+"), canonical_key(&h.key).unwrap_or_default())
}

fn now_ms() -> u64 {
    u64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())).unwrap_or(0)
}

/// Checks an emergency stop combination: a real, non-modifier key with at least one modifier,
/// and never a plain character with only Shift (that would swallow typing system-wide).
pub fn check_emergency(h: &Hotkey) -> Result<(), String> {
    let key = canonical_key(&h.key).filter(|k| !k.is_empty()).ok_or_else(|| format!("unknown key \"{}\"", h.key))?;
    if is_modifier(&key) {
        return Err("the emergency stop needs a key besides the modifiers".into());
    }
    if h.modifiers.is_empty() {
        return Err("the emergency stop needs at least one modifier (Ctrl, Alt, Shift or Win)".into());
    }
    if is_printable(&key) && h.modifiers.iter().all(|m| *m == Modifier::Shift) {
        return Err("Shift plus a character cannot be the emergency stop".into());
    }
    Ok(())
}

/// A flow hotkey (trigger / start / pause / stop) the desktop may register system-wide without
/// hijacking ordinary typing: a function key on its own, or any other non-modifier key with at least
/// one modifier — never Shift alone with a printable character. A shared flow with `{ key: "a" }`
/// would otherwise swallow every `a` typed anywhere in Windows. Mirrors `isSafeGlobalHotkey` in
/// packages/core/src/lint.ts.
pub fn check_flow_hotkey(h: &Hotkey) -> Result<(), String> {
    let key = canonical_key(&h.key).filter(|k| !k.is_empty()).ok_or_else(|| format!("unknown key \"{}\"", h.key))?;
    if is_modifier(&key) {
        return Err("a hotkey needs a key besides the modifiers".into());
    }
    let function_key = key.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()).is_some_and(|n| (1..=24).contains(&n));
    if h.modifiers.is_empty() && !function_key {
        return Err("a hotkey needs at least one modifier (Ctrl, Alt, Shift or Win) unless it is a function key".into());
    }
    if is_printable(&key) && !h.modifiers.is_empty() && h.modifiers.iter().all(|m| *m == Modifier::Shift) {
        return Err("Shift plus a character would swallow that letter in every app".into());
    }
    Ok(())
}

/// The emergency stop plus every combination with extra modifiers held, so Halt still fires
/// while a flow holds Shift/Win/… down (`RegisterHotKey` matches modifiers exactly). Variants
/// another app already uses are skipped silently.
fn halt_hotkeys(emergency: &Hotkey) -> Vec<(i32, Hotkey)> {
    std::iter::once((HALT_ID, emergency.clone())).chain((HALT_VARIANT_ID..).zip(with_extra_modifiers(emergency))).collect()
}

/// `h` with every combination of the modifiers it does not have.
pub fn with_extra_modifiers(h: &Hotkey) -> Vec<Hotkey> {
    let extra: Vec<Modifier> =
        [Modifier::Ctrl, Modifier::Alt, Modifier::Shift, Modifier::Meta].into_iter().filter(|m| !h.modifiers.contains(m)).collect();
    let with = |mask: u32| {
        let mut v = h.clone();
        v.modifiers.extend(extra.iter().enumerate().filter(|(i, _)| mask & (1 << i) != 0).map(|(_, m)| *m));
        v
    };
    (1u32..(1 << extra.len())).map(with).collect()
}

fn is_halt_variant(id: i32) -> bool {
    (HALT_VARIANT_ID..100).contains(&id)
}

/// Emergency stops to try, in order: `wanted` (when valid), the one registered before, then the
/// default Ctrl+Alt+Esc — so a bad or taken combination never leaves the app without Halt.
fn emergency_candidates(wanted: Option<Hotkey>, previous: Hotkey) -> Vec<Hotkey> {
    let mut out: Vec<Hotkey> = Vec::new();
    for h in wanted.into_iter().chain([previous, default_stop_hotkey()]) {
        if check_emergency(&h).is_ok() && !out.iter().any(|o| combo(o) == combo(&h)) {
            out.push(h);
        }
    }
    out
}

/// Registers only the emergency stop (at startup, before the web app syncs).
pub fn register_halt(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let emergency = lock(&state.emergency).clone();
    let hk = lock(&state.hotkeys);
    let hk = hk.as_ref().ok_or("global hotkeys are unavailable")?;
    let mut first_err = None;
    for candidate in emergency_candidates(None, emergency) {
        let halts = halt_hotkeys(&candidate);
        {
            let mut t = lock(&state.triggers);
            for (id, h) in &halts {
                t.bindings.insert(*id, Binding::Halt);
                t.combos.insert(*id, combo(h));
            }
        }
        match hk.set(halts).into_iter().find(|(id, _)| *id == HALT_ID) {
            Some((_, Ok(()))) => {
                *lock(&state.emergency) = candidate;
                return Ok(());
            }
            Some((_, Err(e))) => {
                first_err.get_or_insert(e);
            }
            None => {
                first_err.get_or_insert_with(|| "hotkey registration failed".into());
            }
        }
    }
    Err(first_err.unwrap_or_else(|| "hotkey registration failed".into()))
}

fn fail(failed: &mut Vec<TriggerFailure>, flow: &str, reason: String) {
    failed.push(TriggerFailure { flow_id: flow.to_owned(), reason });
}

/// Who stands in the way of one more flow with the same key.
fn clash<'a>(holders: &'a [Owner], role: Role, app: Option<&str>) -> Option<&'a Owner> {
    holders.iter().find(|o| {
        // The same key in two different apps never meets: only one of them is in front.
        let other_app = matches!((&o.app, app), (Some(a), Some(b)) if !platform::same_app(a, b));
        let shared = o.role == role && matches!(role, Role::Stop | Role::Pause);
        !other_app && !shared
    })
}

/// Replaces every trigger with those of `flows`.
#[allow(clippy::too_many_lines)]
pub fn sync(
    app: &AppHandle,
    flows: &[serde_json::Value],
    emergency: Hotkey,
    gestures: GestureSettings,
    record_key: Option<Hotkey>,
) -> TriggersSynced {
    let state = app.state::<AppState>();
    let labels = lock(&state.window_prefs).labels.clone();
    let mut failed: Vec<TriggerFailure> = Vec::new();
    let mut ok_flows: Vec<Flow> = Vec::new();
    for raw in flows {
        let id = raw.get("id").and_then(serde_json::Value::as_str).unwrap_or("?").to_owned();
        match parse_flow(raw) {
            Ok(f) => ok_flows.push(f),
            Err(issues) => failed.push(TriggerFailure {
                flow_id: id,
                reason: format!("invalid flow: {}", issues.first().map_or_else(String::new, ToString::to_string)),
            }),
        }
    }
    {
        let mut lib = lock(&state.library);
        for f in &ok_flows {
            lib.insert(f.id.clone(), f.clone());
        }
    }
    let previous = lock(&state.emergency).clone();
    let wanted = match check_emergency(&emergency) {
        Ok(()) => Some(emergency.clone()),
        Err(reason) => {
            fail(&mut failed, "emergency", format!("{}: {reason}", emergency.to_display_string()));
            None
        }
    };
    let candidates = emergency_candidates(wanted, previous);
    let emergency = candidates.first().cloned().unwrap_or_else(default_stop_hotkey);

    let mut table = TriggerTable::default();
    let mut hotkeys: Vec<(i32, Hotkey)> = Vec::new();
    let mut owner: HashMap<String, Vec<Owner>> = HashMap::new();
    owner.insert(
        combo(&emergency),
        vec![Owner { flow: "emergency stop".into(), name: labels.halt_name.clone(), role: Role::Halt, id: HALT_ID, app: None }],
    );
    // App-scoped hotkeys whose combination another app's flow registers first: (id, the id that stands for it).
    let mut shared: Vec<(i32, i32)> = Vec::new();
    table.bindings.insert(HALT_ID, Binding::Halt);
    let mut next_id = 100;
    let mut flow_hotkeys = Vec::new();
    let mut app_hotkeys: Vec<(i32, Hotkey, String)> = Vec::new();
    let mut watched: HashSet<String> = HashSet::new();

    for f in &ok_flows {
        let mut bind = |h: &Hotkey, b: Binding, failed: &mut Vec<TriggerFailure>, table: &mut TriggerTable| {
            if let Err(reason) = check_flow_hotkey(h) {
                fail(failed, &f.id, format!("{}: {reason}", h.to_display_string()));
                return;
            }
            let holders = owner.entry(combo(h)).or_default();
            if let Some(mine) = holders.iter().find(|o| o.flow == f.id) {
                if mine.role == Role::Pause && b.role() == Role::Stop {
                    fail(failed, &f.id, fill(&labels.key_used_twice, &[("hotkey", &h.to_display_string())]));
                }
                // The same key to stop as to start: it was registered for the start only, and the stop never came.
                // (The same key to pause needs nothing: a key that a running flow uses means that, `runs::press`.)
                if let (Binding::Stop(_), Some(b)) = (&b, table.bindings.get_mut(&mine.id)) {
                    if let Binding::Start(flow, app) = b {
                        *b = Binding::Toggle(std::mem::take(flow), app.take());
                    }
                }
                return;
            }
            let app = if let Binding::Start(_, app) = &b { app.clone() } else { None };
            let role = b.role();
            if let Some(o) = clash(holders, role, app.as_deref()) {
                fail(failed, &f.id, fill(&labels.key_used_by, &[("hotkey", &h.to_display_string()), ("name", &o.name)]));
                return;
            }
            if let Some(first) = holders.first() {
                shared.push((next_id, first.id));
            } else {
                hotkeys.push((next_id, h.clone()));
            }
            holders.push(Owner { flow: f.id.clone(), name: f.name.clone(), role, id: next_id, app });
            table.combos.insert(next_id, combo(h));
            if let Binding::Start(_, Some(app)) = &b {
                app_hotkeys.push((next_id, h.clone(), app.clone()));
            }
            table.bindings.insert(next_id, b);
            flow_hotkeys.push((f.id.clone(), h.clone()));
            next_id += 1;
        };
        match &f.trigger {
            Trigger::Manual => {}
            Trigger::Hotkey { hotkey, scope, app } => {
                let only = if *scope == HotkeyScope::App { app.as_deref().map(str::trim).filter(|a| !a.is_empty()) } else { None };
                if *scope == HotkeyScope::App && only.is_none() {
                    fail(&mut failed, &f.id, "choose the app this hotkey works in".into());
                } else {
                    bind(hotkey, Binding::Start(f.id.clone(), only.map(str::to_owned)), &mut failed, &mut table);
                    watched.insert(f.id.clone());
                }
            }
            Trigger::Schedule { .. } => match Schedule::from_trigger(&f.trigger, now_ms()) {
                Ok(s) => {
                    table.schedules.push((f.id.clone(), s));
                    table.schedule_keys.insert(f.id.clone(), serde_json::to_string(&f.trigger).unwrap_or_default());
                    watched.insert(f.id.clone());
                }
                Err(e) => fail(&mut failed, &f.id, format!("invalid schedule: {e}")),
            },
            Trigger::AppEvent { event, app } => {
                table.app_events.push((f.id.clone(), *event, app.clone()));
                watched.insert(f.id.clone());
            }
            Trigger::DeviceEvent { event } => match event {
                DeviceEventKind::Charging | DeviceEventKind::BatteryLow => {
                    table.device_events.push((f.id.clone(), *event));
                    watched.insert(f.id.clone());
                }
                other => fail(&mut failed, &f.id, format!("device event {other:?} is not available on Windows")),
            },
            Trigger::Gesture { button, modifiers, directions, diagonals, scope, app } => {
                let only = if *scope == HotkeyScope::App { app.as_deref().map(str::trim).filter(|a| !a.is_empty()) } else { None };
                if *scope == HotkeyScope::App && only.is_none() {
                    fail(&mut failed, &f.id, "choose the app this gesture works in".into());
                } else {
                    table.gestures.push(gesture::Binding::new(f.id.clone(), *button, modifiers, directions.clone(), *diagonals, only));
                    watched.insert(f.id.clone());
                }
            }
            Trigger::Location { .. } | Trigger::Notification { .. } => {
                fail(&mut failed, &f.id, format!("{} triggers are not available on Windows", f.trigger.type_name()));
            }
        }
        if let Some(h) = &f.hotkeys.start {
            if !matches!(&f.trigger, Trigger::Hotkey { hotkey, .. } if combo(hotkey) == combo(h)) {
                bind(h, Binding::Start(f.id.clone(), None), &mut failed, &mut table);
                watched.insert(f.id.clone());
            }
        }
        if let Some(h) = &f.hotkeys.pause {
            bind(h, Binding::Pause(f.id.clone()), &mut failed, &mut table);
        }
        if combo(&f.hotkeys.stop) == combo(&emergency) {
            // Halt already covers it.
        } else if combo(&f.hotkeys.stop) == combo(&default_stop_hotkey()) {
            // Every flow carries the default Ctrl+Alt+Esc stop hotkey. Once the user moves the emergency stop
            // elsewhere, binding it per flow would hand it to the first flow and report every other flow as
            // failed; keep it as one extra Halt instead (what it did before the emergency stop changed).
            if let std::collections::hash_map::Entry::Vacant(e) = owner.entry(combo(&f.hotkeys.stop)) {
                e.insert(vec![Owner {
                    flow: "emergency stop (default)".into(),
                    name: labels.halt_name.clone(),
                    role: Role::Halt,
                    id: next_id,
                    app: None,
                }]);
                table.combos.insert(next_id, combo(&f.hotkeys.stop));
                hotkeys.push((next_id, f.hotkeys.stop.clone()));
                table.bindings.insert(next_id, Binding::Halt);
                next_id += 1;
            }
        } else {
            bind(&f.hotkeys.stop, Binding::Stop(f.id.clone()), &mut failed, &mut table);
        }
    }

    // After the flows: a key that one of them has keeps its meaning.
    if let Some(h) = record_key {
        if let Err(reason) = check_flow_hotkey(&h) {
            fail(&mut failed, RECORD, format!("{}: {reason}", h.to_display_string()));
        } else if let Some(o) = owner.get(&combo(&h)).and_then(|o| o.first()) {
            fail(&mut failed, RECORD, fill(&labels.key_used_by, &[("hotkey", &h.to_display_string()), ("name", &o.name)]));
        } else {
            let own = Owner { flow: RECORD.into(), name: RECORD.into(), role: Role::Record, id: next_id, app: None };
            owner.insert(combo(&h), vec![own]);
            table.combos.insert(next_id, combo(&h));
            table.bindings.insert(next_id, Binding::Record);
            hotkeys.push((next_id, h));
        }
    }

    table.gesture_settings = gestures.clone();
    let gestures_active = apply_gestures(app, &mut table.gestures, gestures, &mut failed);

    // Try the requested emergency stop first; if Windows refuses it, fall back to the previous
    // one (then the default) so Halt is never lost. The hotkey service stays locked until the new
    // table is in place: app-scoped hotkeys are (un)registered under the same lock
    // (`refresh_app_hotkeys`), never against a table that is being replaced.
    let hk_guard = lock(&state.hotkeys);
    // `set` below unregisters those as well; they come back at the end.
    lock(&state.run_keys).forget();
    let mut results = Vec::new();
    let mut not_live: HashSet<i32> = HashSet::new();
    let mut effective = emergency.clone();
    let mut halt_error: Option<String> = None;
    for (n, candidate) in candidates.iter().enumerate() {
        let halts: Vec<(i32, Hotkey)> = halt_hotkeys(candidate)
            .into_iter()
            .filter(|(id, h)| *id == HALT_ID || !owner.get(&combo(h)).is_some_and(|o| o.iter().any(|o| o.id != HALT_ID)))
            .collect();
        for (id, h) in &halts {
            table.bindings.insert(*id, Binding::Halt);
            table.combos.insert(*id, combo(h));
        }
        let all: Vec<(i32, Hotkey)> = halts.into_iter().chain(hotkeys.iter().cloned()).collect();
        results = match hk_guard.as_ref() {
            Some(hk) => hk.set(all),
            None => all.iter().map(|(id, _)| (*id, Err("global hotkeys are unavailable".to_owned()))).collect(),
        };
        effective = candidate.clone();
        match results.iter().find(|(id, _)| *id == HALT_ID) {
            Some((_, Err(reason))) if n + 1 < candidates.len() && hk_guard.is_some() => {
                halt_error.get_or_insert_with(|| format!("{}: {reason}", candidate.to_display_string()));
                table.bindings.retain(|id, _| !is_halt_variant(*id));
            }
            _ => break,
        }
    }
    if let Some(reason) = halt_error {
        let kept = results.iter().any(|(id, r)| *id == HALT_ID && r.is_ok());
        let note = if kept { format!("; {} stays the emergency stop", effective.to_display_string()) } else { String::new() };
        fail(&mut failed, "emergency", format!("{reason}{note}"));
    }
    *lock(&state.emergency) = effective.clone();
    for (id, first) in shared {
        if let Some((_, r)) = results.iter().find(|(i, _)| *i == first).cloned() {
            results.push((id, r));
        }
        not_live.insert(id);
    }
    for (id, r) in results {
        if is_halt_variant(id) {
            // Extra-modifier variants are best effort.
            if r.is_err() {
                table.bindings.remove(&id);
            }
            continue;
        }
        if let Err(reason) = r {
            let flow = match table.bindings.get(&id) {
                Some(Binding::Start(f, _) | Binding::Toggle(f, _) | Binding::Pause(f) | Binding::Stop(f)) => f.clone(),
                Some(Binding::Record) => RECORD.into(),
                _ => "emergency".into(),
            };
            table.bindings.remove(&id);
            if id == HALT_ID {
                // Keep Halt mapped even if registration failed so the tray button still works.
                table.bindings.insert(HALT_ID, Binding::Halt);
            }
            // The engine's words for it, in the language of the app.
            let reason = match reason.strip_suffix(" is already used by Windows or another app") {
                Some(key) => fill(&labels.key_taken, &[("hotkey", key)]),
                None => reason,
            };
            failed.push(TriggerFailure { flow_id: flow, reason });
        }
    }
    // App-scoped hotkeys were registered with the rest (so a taken combination is reported now);
    // `refresh_app_hotkeys` below keeps only those whose app is in the foreground.
    table.app_hotkeys = app_hotkeys.into_iter().filter(|(id, _, _)| table.bindings.contains_key(id)).collect();
    table.app_hotkeys_live = table.app_hotkeys.iter().map(|(id, _, _)| *id).filter(|id| !not_live.contains(id)).collect();
    table.resting = hotkeys
        .into_iter()
        .filter(|(id, _)| table.bindings.get(id).is_some_and(|b| *b != Binding::Halt) && !table.app_hotkeys.iter().any(|(a, _, _)| a == id))
        .collect();
    {
        let mut t = lock(&state.triggers);
        table.suspended = t.suspended;
        // Snapshots of triggers that no longer exist would make the first observation after one is
        // added look like an event (an app "launched" that was running all along).
        let (keep_app, keep_power) = (!table.app_events.is_empty(), !table.device_events.is_empty());
        table.prev_processes = t.prev_processes.take().filter(|_| keep_app);
        table.prev_foreground = t.prev_foreground.take().filter(|_| keep_app);
        table.prev_power = t.prev_power.take().filter(|_| keep_power);
        // The web app re-syncs after every edit; a flow whose schedule trigger is byte-identical
        // carries its live schedule over (an `everyMs` schedule must not restart on every sync).
        for (flow, s) in &mut table.schedules {
            let same = table.schedule_keys.get(flow).is_some_and(|k| t.schedule_keys.get(flow) == Some(k));
            if let Some((_, prev)) = t.schedules.iter().find(|(id, _)| same && id == flow) {
                *s = prev.clone();
            } else if let Some(key) = table.schedule_keys.get(flow) {
                lock(&state.intervals).restore(flow, key, s, now_ms());
            }
        }
        let gone: Vec<String> = t.schedules.iter().map(|(id, _)| id).filter(|id| !table.schedule_keys.contains_key(*id)).cloned().collect();
        *t = table;
        remember_intervals(&state, &t, &gone);
    }
    if let Some(hk) = hk_guard.as_ref() {
        // Registered a moment ago to find out which are taken: an edited flow must not switch anything on again.
        if lock(&state.triggers).suspended {
            let resting = lock(&state.triggers).resting.iter().map(|(id, _)| *id).collect();
            hk.update(Vec::new(), resting);
        }
        refresh_app_hotkeys(state.for_run_keys(), hk, platform::foreground().map(|(fg, _)| fg).as_deref());
        run_keys::refresh(state.for_run_keys(), hk);
    }
    drop(hk_guard);
    // Keyforge must never remap the emergency stop that is actually registered now.
    if let Some(kf) = lock(&state.keyforge).as_ref() {
        kf.set_emergency(effective);
    }
    *lock(&state.flow_hotkeys) = flow_hotkeys;
    crate::tray::refresh_halt_label(app);
    let failed_ids: HashSet<&str> = failed.iter().map(|f| f.flow_id.as_str()).collect();
    let mut registered: Vec<String> = watched.into_iter().filter(|id| !failed_ids.contains(id.as_str())).collect();
    registered.sort();
    TriggersSynced { registered, failed, gestures_active }
}

/// Drops duplicate gestures (the first flow keeps one), applies the rest to the gesture service
/// and reports flows whose gesture cannot work. Returns whether gestures are being watched.
fn apply_gestures(
    app: &AppHandle,
    bindings: &mut Vec<gesture::Binding>,
    settings: GestureSettings,
    failed: &mut Vec<TriggerFailure>,
) -> bool {
    for (kept, dropped) in gesture::conflicts(bindings) {
        let arrows = bindings.iter().find(|b| b.flow_id == dropped).map(|b| gesture::arrows(&b.directions)).unwrap_or_default();
        fail(failed, &dropped, format!("the gesture {arrows} is already used by {kept}"));
        bindings.retain(|b| b.flow_id != dropped);
    }
    if !settings.enabled {
        for b in bindings.iter() {
            fail(failed, &b.flow_id, "mouse gestures are turned off in Settings".into());
        }
        bindings.clear();
    }
    let state = app.state::<AppState>();
    let service = lock(&state.gestures);
    let result = match service.as_ref() {
        // Suspended: none for now. `suspend` brings them back.
        Some(g) => g.configure(if is_suspended(app) { Vec::new() } else { bindings.clone() }, settings),
        None if bindings.is_empty() => Ok(()),
        None => Err("mouse gestures are unavailable".to_owned()),
    };
    match result {
        Ok(()) => !bindings.is_empty(),
        Err(reason) => {
            for b in bindings.iter() {
                fail(failed, &b.flow_id, reason.clone());
            }
            bindings.clear();
            false
        }
    }
}

/// Handles a global hotkey press (hotkey thread).
pub fn on_hotkey(app: &AppHandle, id: i32) {
    let state = app.state::<AppState>();
    let (binding, key) = {
        let t = lock(&state.triggers);
        (t.bindings.get(&id).cloned(), t.combos.get(&id).cloned())
    };
    // While a flow runs, its own stop and pause keys mean that, whatever else they start.
    if binding != Some(Binding::Halt) {
        if let Some(key) = key.or_else(|| lock(&state.run_keys).key(id)) {
            let pressed = runs::press(app, &key);
            if !pressed.is_empty() {
                for (action, flow_id) in pressed {
                    emit(app, &BridgeEvent::Hotkey { action, flow_id: Some(flow_id) });
                }
                return;
            }
        }
    }
    // Unregistered while suspended; this press was on its way then.
    let binding = binding.filter(|b| *b == Binding::Halt || !is_suspended(app));
    match binding {
        Some(Binding::Halt) => {
            runs::halt_all(app, "halt");
            emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Halt, flow_id: None });
        }
        Some(Binding::Toggle(flow_id, _)) if runs::is_running(app, &flow_id) => {
            runs::stop_flow(app, &flow_id);
            emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Stop, flow_id: Some(flow_id) });
        }
        Some(Binding::Start(flow_id, only_app) | Binding::Toggle(flow_id, only_app)) => {
            if let Some(a) = only_app {
                if !platform::foreground().is_some_and(|(fg, _)| platform::same_app(&fg, &a)) {
                    return;
                }
            }
            runs::start_triggered(app, &flow_id, Origin::Attended, TriggerSource::Hotkey);
            emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Start, flow_id: Some(flow_id) });
        }
        Some(Binding::Pause(flow_id)) => {
            runs::toggle_pause_flow(app, &flow_id);
            emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Pause, flow_id: Some(flow_id) });
        }
        Some(Binding::Stop(flow_id)) => {
            runs::stop_flow(app, &flow_id);
            emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Stop, flow_id: Some(flow_id) });
        }
        Some(Binding::Record) => emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Record, flow_id: None }),
        None => {}
    }
}

/// Registers the app-scoped hotkeys whose app is in the foreground and unregisters the others.
/// Called with the hotkey service locked (`hk`), which serializes it with `sync`. Returns whether anything changed.
fn refresh_app_hotkeys(state: run_keys::Shared<'_>, hk: &platform::Hotkeys, foreground: Option<&str>) -> bool {
    let (register, unregister) = {
        let t = lock(state.triggers);
        let run_keys = lock(state.run_keys);
        let mut register = Vec::new();
        let mut unregister = Vec::new();
        for (id, h, app) in &t.app_hotkeys {
            let wanted = !t.suspended && foreground.is_some_and(|fg| platform::same_app(fg, app));
            let live = t.app_hotkeys_live.contains(id);
            if wanted && !live && !run_keys.holds(&combo(h)) {
                register.push((*id, h.clone()));
            } else if !wanted && live {
                unregister.push(*id);
            }
        }
        (register, unregister)
    };
    if register.is_empty() && unregister.is_empty() {
        return false;
    }
    // Outside the table lock: the hotkey thread takes it in `on_hotkey`.
    let results = hk.update(register, unregister.clone());
    let mut t = lock(state.triggers);
    for id in unregister {
        t.app_hotkeys_live.remove(&id);
    }
    for (id, r) in results {
        match r {
            Ok(()) => {
                t.app_hotkeys_live.insert(id);
            }
            // A timed-out command is still queued and may register the key later: count it as live so the next tick
            // unregisters it once the app is no longer in front (unregistering an unknown id is harmless).
            Err(e) if e.contains("timed out") => {
                t.app_hotkeys_live.insert(id);
                note(&format!("app hotkey update timed out: {e}"));
            }
            Err(e) => note(&format!("app hotkey unavailable: {e}")),
        }
    }
    true
}

/// Hotkeys, gestures, schedules, events and key mappings are suspended.
pub fn is_suspended(app: &AppHandle) -> bool {
    lock(&app.state::<AppState>().triggers).suspended
}

/// Suspends everything that starts by itself or changes keys, or resumes it. The emergency stop goes on working, and so do
/// the stop and pause keys of flows that run ([`run_keys`]). What came due meanwhile is not made up for: the watcher goes on
/// looking and only starts nothing ([`due_flows`]).
pub fn suspend(app: &AppHandle, on: bool) {
    let state = app.state::<AppState>();
    let refused = {
        // Before the table is touched: a sync holds this for as long as it takes.
        let hk = lock(&state.hotkeys);
        if lock(&state.triggers).suspended == on {
            return;
        }
        let foreground = platform::foreground().map(|(fg, _)| fg);
        rest(state.for_run_keys(), hk.as_ref(), on, foreground.as_deref())
    };
    // Outside the lock of the table: these wait for their own threads.
    let (bindings, settings) = {
        let t = lock(&state.triggers);
        (if on { Vec::new() } else { t.gestures.clone() }, t.gesture_settings.clone())
    };
    if let Some(Err(e)) = lock(&state.gestures).as_ref().map(|g| g.configure(bindings, settings)) {
        note(&format!("mouse gestures: {e}"));
    }
    if let Some(kf) = lock(&state.keyforge).as_ref() {
        kf.suspend(on);
    }
    // Another app took a key in the meantime.
    let labels = lock(&state.window_prefs).labels.clone();
    for (flow, hotkey) in refused {
        let name = lock(&state.library).get(&flow).map_or_else(|| "AutoFlow".to_owned(), |f| f.name.clone());
        crate::state::notify_flow_problem(app, &flow, &name, &fill(&labels.key_taken, &[("hotkey", &hotkey.to_display_string())]));
    }
    crate::tray::refresh(app);
    emit(app, &BridgeEvent::Suspended { on });
}

/// The hotkeys' part of [`suspend`]. Returns the flows whose key is not to be had any more.
fn rest(state: run_keys::Shared<'_>, hk: Option<&platform::Hotkeys>, on: bool, foreground: Option<&str>) -> Vec<(String, Hotkey)> {
    let resting = {
        let mut t = lock(state.triggers);
        t.suspended = on;
        t.resting.clone()
    };
    let Some(hk) = hk else { return Vec::new() };
    if on {
        hk.update(Vec::new(), resting.iter().map(|(id, _)| *id).collect());
        refresh_app_hotkeys(state, hk, foreground);
        // Keys of running flows that the table had until now.
        run_keys::refresh(state, hk);
        return Vec::new();
    }
    // The other way round: a key is only free once the runs have given it back.
    run_keys::refresh(state, hk);
    let results = hk.update(resting.clone(), Vec::new());
    refresh_app_hotkeys(state, hk, foreground);
    let mut t = lock(state.triggers);
    let refused: Vec<i32> = results.into_iter().filter(|(_, r)| r.is_err()).map(|(id, _)| id).collect();
    refused
        .into_iter()
        .filter_map(|id| {
            let flow = match t.bindings.remove(&id)? {
                Binding::Start(f, _) | Binding::Toggle(f, _) | Binding::Pause(f) | Binding::Stop(f) => f,
                Binding::Halt | Binding::Record => RECORD.to_owned(),
            };
            Some((flow, resting.iter().find(|(r, _)| *r == id)?.1.clone()))
        })
        .collect()
}

/// Notes when interval schedules run next, for the next start of the app.
fn remember_intervals(state: &AppState, t: &TriggerTable, gone: &[String]) {
    let schedules = t.schedules.iter().map(|(id, s)| (id, s, t.schedule_keys.get(id)));
    lock(&state.intervals).update(schedules, gone, now_ms());
}

/// What the watcher looked up outside the table lock (`None`: not needed this tick).
struct Observed {
    processes: Option<HashSet<String>>,
    foreground: Option<Option<String>>,
    power: Option<Option<(bool, Option<u8>)>>,
}

/// Collects flows whose schedule / app / device trigger fired since the last tick.
fn due_flows(table: &mut TriggerTable, observed: Observed) -> Vec<(String, TriggerSource)> {
    let mut due = Vec::new();
    let now = now_ms();
    let local = chrono::Local::now().naive_local();
    for (flow, s) in &mut table.schedules {
        if s.due(now, &local) {
            due.push((flow.clone(), TriggerSource::Schedule));
        }
    }
    if table.app_events.is_empty() {
        // The next app trigger starts from a fresh baseline.
        table.prev_processes = None;
        table.prev_foreground = None;
    } else if let (Some(procs), Some(fg)) = (observed.processes, observed.foreground) {
        let fg = fg.map(|a| a.to_lowercase());
        if let Some(prev) = &table.prev_processes {
            for (flow, ev, app) in &table.app_events {
                let has = |set: &HashSet<String>| set.iter().any(|p| platform::same_app(p, app));
                let fired = match ev {
                    AppEventKind::Launched => has(&procs) && !has(prev),
                    AppEventKind::Closed => !has(&procs) && has(prev),
                    AppEventKind::Focused => {
                        fg.as_deref().is_some_and(|f| platform::same_app(f, app))
                            && !table.prev_foreground.as_deref().is_some_and(|p| platform::same_app(p, app))
                    }
                };
                if fired {
                    due.push((flow.clone(), TriggerSource::AppEvent));
                }
            }
        }
        table.prev_processes = Some(procs);
        table.prev_foreground = fg;
    }
    if table.device_events.is_empty() {
        table.prev_power = None;
    } else if let Some(power) = observed.power {
        if let (Some((ac, pct)), Some((prev_ac, prev_pct))) = (power, table.prev_power) {
            for (flow, ev) in &table.device_events {
                let fired = match ev {
                    DeviceEventKind::Charging => ac && !prev_ac,
                    DeviceEventKind::BatteryLow => !ac && pct.is_some_and(|p| p <= 20) && prev_pct.map_or(true, |p| p > 20),
                    _ => false,
                };
                if fired {
                    due.push((flow.clone(), TriggerSource::DeviceEvent));
                }
            }
        }
        table.prev_power = power;
    }
    // Looked at all the same: what came due while suspended is over then, and nothing of it starts afterwards.
    if table.suspended {
        due.clear();
    }
    due
}

/// Starts the 1 Hz watcher for schedules and app/device events.
pub fn spawn_watcher(app: AppHandle) {
    let spawned = std::thread::Builder::new().name("autoflow-triggers".into()).spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let state = app.state::<AppState>();
        // Process snapshots and window queries can take a while: they run without the table lock,
        // which `on_hotkey` (the emergency stop included) needs.
        let (apps, hotkeys, devices) = {
            let t = lock(&state.triggers);
            (!t.app_events.is_empty(), !t.app_hotkeys.is_empty(), !t.device_events.is_empty())
        };
        let foreground = (apps || hotkeys).then(|| platform::foreground().map(|(a, _)| a));
        if hotkeys {
            let hk = lock(&state.hotkeys);
            if let Some(hk) = hk.as_ref() {
                if refresh_app_hotkeys(state.for_run_keys(), hk, foreground.as_ref().and_then(|f| f.as_deref())) {
                    run_keys::refresh(state.for_run_keys(), hk);
                }
            }
        }
        let observed = Observed {
            processes: apps.then(platform::running_processes),
            foreground: foreground.filter(|_| apps),
            power: devices.then(platform::power_status),
        };
        let due = {
            let mut t = lock(&state.triggers);
            let due = due_flows(&mut t, observed);
            if due.iter().any(|(_, source)| *source == TriggerSource::Schedule) {
                remember_intervals(&state, &t, &[]);
            }
            due
        };
        for (flow, source) in due {
            runs::start_triggered(&app, &flow, Origin::Unattended, source);
        }
    });
    if let Err(e) = spawned {
        note(&format!("trigger watcher unavailable: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hk(key: &str, modifiers: &[Modifier]) -> Hotkey {
        Hotkey { key: key.into(), modifiers: modifiers.to_vec() }
    }

    #[test]
    fn emergency_stop_must_be_a_real_combination() {
        assert!(check_emergency(&default_stop_hotkey()).is_ok());
        assert!(check_emergency(&hk("F12", &[Modifier::Ctrl])).is_ok());
        assert!(check_emergency(&hk("Escape", &[])).is_err());
        assert!(check_emergency(&hk("", &[Modifier::Ctrl])).is_err());
        assert!(check_emergency(&hk("Shift", &[Modifier::Ctrl])).is_err());
        assert!(check_emergency(&hk("a", &[Modifier::Shift])).is_err());
    }

    #[test]
    fn invalid_or_taken_stops_fall_back_to_the_previous_then_the_default() {
        let prev = hk("F12", &[Modifier::Ctrl, Modifier::Alt]);
        let c = emergency_candidates(Some(hk("Escape", &[Modifier::Ctrl, Modifier::Shift])), prev.clone());
        assert_eq!(c.len(), 3);
        assert_eq!(c[1], prev);
        assert_eq!(c[2], default_stop_hotkey());
        let c = emergency_candidates(None, default_stop_hotkey());
        assert_eq!(c, vec![default_stop_hotkey()]);
    }

    #[test]
    fn flows_share_a_key_to_stop_or_pause_but_not_to_start() {
        let held =
            |role, app: Option<&str>| vec![Owner { flow: "a".into(), name: "Clicker A".into(), role, id: 100, app: app.map(Into::into) }];
        assert!(clash(&held(Role::Stop, None), Role::Stop, None).is_none());
        assert!(clash(&held(Role::Pause, None), Role::Pause, None).is_none());
        assert!(clash(&held(Role::Stop, None), Role::Pause, None).is_some());
        assert_eq!(clash(&held(Role::Start, None), Role::Start, None).map(|o| o.name.as_str()), Some("Clicker A"));
        assert!(clash(&held(Role::Halt, None), Role::Stop, None).is_some());
        assert!(clash(&held(Role::Start, Some("a.exe")), Role::Start, Some("b.exe")).is_none());
        assert!(clash(&held(Role::Start, Some("a.exe")), Role::Start, None).is_some());
    }

    #[test]
    fn halt_also_fires_with_extra_modifiers_held() {
        let all = halt_hotkeys(&default_stop_hotkey());
        assert_eq!(all[0], (HALT_ID, default_stop_hotkey()));
        // Ctrl+Alt+Esc plus Shift, Win, or both.
        assert_eq!(all.len(), 4);
        assert!(all[1..].iter().all(|(id, h)| is_halt_variant(*id) && h.key == "Escape" && h.modifiers.len() > 2));
        assert!(all.iter().any(|(_, h)| h.modifiers.contains(&Modifier::Shift) && h.modifiers.contains(&Modifier::Meta)));
        // A one-modifier stop gets 7 variants, still below the flow ids.
        let all = halt_hotkeys(&hk("F12", &[Modifier::Ctrl]));
        assert_eq!(all.len(), 8);
        assert!(all.iter().all(|(id, _)| *id < 100));
    }

    #[test]
    fn what_comes_due_while_suspended_does_not_start_afterwards() {
        let every = |ms| Trigger::Schedule { cron: None, every_ms: Some(ms), start_at: None, end_at: None };
        let cron = Trigger::Schedule { cron: Some("* * * * *".into()), every_ms: None, start_at: None, end_at: None };
        let hour = 3_600_000;
        let schedules = || {
            // Due many times over: its first time was hours ago.
            let late = Schedule::from_trigger(&every(hour), now_ms() - 5 * hour).expect("valid");
            vec![("late".to_owned(), late), ("cron".to_owned(), Schedule::from_trigger(&cron, 0).expect("valid"))]
        };
        let look = |t: &mut TriggerTable, procs: &[&str]| {
            let processes = Some(procs.iter().map(|p| (*p).to_owned()).collect());
            let due = due_flows(t, Observed { processes, foreground: Some(None), power: Some(Some((procs.is_empty(), Some(50)))) });
            due.into_iter().map(|(f, _)| f).collect::<Vec<_>>()
        };
        let table = |suspended| {
            let mut t = TriggerTable { schedules: schedules(), suspended, ..Default::default() };
            t.app_events.push(("game".into(), AppEventKind::Launched, "game.exe".into()));
            t.device_events.push(("plug".into(), DeviceEventKind::Charging));
            t
        };
        let mut t = table(false);
        assert_eq!(look(&mut t, &["game.exe"]), ["late", "cron"]);
        let mut t = table(true);
        assert!(look(&mut t, &["other.exe"]).is_empty());
        assert!(look(&mut t, &["game.exe"]).is_empty());
        assert!(look(&mut t, &[]).is_empty());
        t.suspended = false;
        t.schedules.retain(|(f, _)| f == "late"); // a new minute may just have begun for the other
        assert!(look(&mut t, &[]).is_empty(), "no burst");
        assert_eq!(look(&mut t, &["game.exe"]), ["game"], "what happens from now on counts");
    }

    #[test]
    fn suspended_keys_are_free_for_running_flows_and_the_emergency_stop_is_not() {
        let mut t = TriggerTable::default();
        for (id, b, key) in [(HALT_ID, Binding::Halt, "a"), (100, Binding::Stop("f".into()), "b"), (101, Binding::Record, "c")] {
            t.bindings.insert(id, b);
            t.combos.insert(id, key.into());
        }
        assert_eq!(t.registered().len(), 3);
        t.suspended = true;
        assert_eq!(t.registered(), HashSet::from(["a".to_owned()]));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "registers global hotkeys and presses keys; run explicitly with --ignored"]
    fn suspended_hotkeys_rest_and_come_back() {
        use crate::state::RunEntry;
        use autoflow_engine::{FlowRun, MockBackend, Platform, RunOptions};
        use std::sync::{mpsc, Arc, Mutex};
        #[link(name = "user32")]
        extern "system" {
            fn keybd_event(vk: u8, scan: u8, flags: u32, extra: usize);
        }
        let (runs, triggers, run_keys) = (Mutex::default(), Mutex::new(TriggerTable::default()), Mutex::default());
        let state = run_keys::Shared { runs: &runs, triggers: &triggers, run_keys: &run_keys };
        let (tx, rx) = mpsc::channel();
        let service = platform::Hotkeys::start(Arc::new(move |id| _ = tx.send(id))).expect("hotkeys");
        let press = |vk: u8| {
            // SAFETY: plain key events.
            unsafe {
                keybd_event(vk, 0, 0, 0);
                keybd_event(vk, 0, 2, 0);
            }
            rx.recv_timeout(Duration::from_millis(500)).ok()
        };
        let (halt, start, stop, scoped) = (hk("F12", &[]), hk("F9", &[]), hk("F8", &[]), hk("F10", &[]));
        {
            let mut t = lock(state.triggers);
            for (id, b, h) in [
                (HALT_ID, Binding::Halt, &halt),
                (100, Binding::Start("f".into(), None), &start),
                (101, Binding::Stop("f".into()), &stop),
                (102, Binding::Start("g".into(), Some("game.exe".into())), &scoped),
            ] {
                t.bindings.insert(id, b);
                t.combos.insert(id, combo(h));
            }
            t.resting = vec![(100, start.clone()), (101, stop.clone())];
            t.app_hotkeys = vec![(102, scoped.clone(), "game.exe".into())];
            t.app_hotkeys_live = HashSet::from([102]);
        }
        let all = vec![(HALT_ID, halt), (100, start), (101, stop.clone()), (102, scoped)];
        assert!(service.set(all).iter().all(|(_, r)| r.is_ok()));
        let (f8, f9, f10, f12) = (0x77, 0x78, 0x79, 0x7B);
        assert_eq!((press(f9), press(f8), press(f10), press(f12)), (Some(100), Some(101), Some(102), Some(HALT_ID)));

        assert!(rest(state, Some(&service), true, Some("game.exe")).is_empty());
        assert_eq!((press(f9), press(f8), press(f10), press(f12)), (None, None, None, Some(HALT_ID)));
        // A flow that runs keeps its stop key.
        let flow = parse_flow(&serde_json::json!({
            "schemaVersion": "1.0", "id": "f", "name": "f", "steps": [],
            "createdAt": "2026-12-21T00:00:00.000Z", "updatedAt": "2026-12-21T00:00:00.000Z"
        }))
        .expect("flow");
        let run = FlowRun::new(flow, Box::new(MockBackend::new(Platform::Windows)), RunOptions::default());
        let entry =
            RunEntry { handle: run.handle(), flow_id: "f".into(), started_at: 0, presses: HashSet::new(), stop: stop.clone(), pause: None };
        lock(state.runs).insert("r".into(), entry);
        run_keys::refresh(state, &service);
        assert_eq!(press(f8).and_then(|id| lock(state.run_keys).key(id)), Some(combo(&stop)));
        assert!(!refresh_app_hotkeys(state, &service, Some("game.exe")), "the watcher switches nothing on");

        // Resumed while it still runs.
        assert!(rest(state, Some(&service), false, Some("game.exe")).is_empty());
        assert_eq!((press(f9), press(f8), press(f10), press(f12)), (Some(100), Some(101), Some(102), Some(HALT_ID)));
        // Another app takes a key while everything rests.
        rest(state, Some(&service), true, None);
        let other = platform::Hotkeys::start(Arc::new(|_| {})).expect("hotkeys");
        assert!(other.set(vec![(1, hk("F9", &[]))])[0].1.is_ok());
        let refused = rest(state, Some(&service), false, None);
        assert_eq!(refused, [("f".to_owned(), hk("F9", &[]))]);
    }
}
