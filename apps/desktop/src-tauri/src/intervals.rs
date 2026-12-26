//! When "every N minutes" schedules run next (`intervals.json`), so that one longer than the PC stays
//! on still comes round: it goes on where it was when AutoFlow was closed instead of starting over.
//!
//! Pure logic (no Tauri types).

use autoflow_engine::schedule::Schedule;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Shorter intervals just start over: nothing is lost, and the file is not written all the time.
const MIN_EVERY_MS: u64 = 10 * 60_000;
/// A run that came due while AutoFlow was closed waits this long after the start.
const CATCH_UP_MS: u64 = 60_000;
/// Entries of flows that are gone (deleted on another PC, a wiped library) are dropped after this.
const FORGET_MS: u64 = 60 * 24 * 3_600_000;

/// What is remembered of one flow's schedule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    /// The trigger as it was: an edited one starts over.
    trigger: String,
    next_ms: u64,
}

/// The remembered intervals and their file.
#[derive(Debug, Default)]
pub struct Intervals {
    path: PathBuf,
    entries: BTreeMap<String, Entry>,
}

impl Intervals {
    /// Reads the file; a missing or damaged one means every interval starts over.
    pub fn load(path: PathBuf) -> Self {
        let entries = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { path, entries }
    }

    /// Lets a schedule that was just set up go on from before the app was closed.
    pub fn restore(&self, flow: &str, trigger: &str, s: &mut Schedule, now_ms: u64) {
        if let Some(e) = self.entries.get(flow).filter(|e| e.trigger == trigger) {
            s.resume_at(e.next_ms, now_ms, CATCH_UP_MS);
        }
    }

    /// Remembers the current schedules. `gone`: flows whose schedule was switched off or removed just now;
    /// switched on again they start over.
    pub fn update<'a>(
        &mut self,
        schedules: impl Iterator<Item = (&'a String, &'a Schedule, Option<&'a String>)>,
        gone: &[String],
        now_ms: u64,
    ) {
        let mut next = self.entries.clone();
        for flow in gone {
            next.remove(flow);
        }
        for (flow, s, trigger) in schedules {
            match (s.next_ms(), trigger) {
                (Some(next_ms), Some(trigger)) if s.every_ms().is_some_and(|e| e >= MIN_EVERY_MS) => {
                    next.insert(flow.clone(), Entry { trigger: trigger.clone(), next_ms });
                }
                _ => {
                    next.remove(flow);
                }
            }
        }
        next.retain(|_, e| e.next_ms.saturating_add(FORGET_MS) > now_ms);
        if next == self.entries {
            return;
        }
        self.entries = next;
        if let Err(e) = self.save() {
            crate::crash::note(&format!("cannot save the schedule times: {e}"));
        }
    }

    fn save(&self) -> std::io::Result<()> {
        let json = serde_json::to_vec_pretty(&self.entries).map_err(std::io::Error::other)?;
        crate::files::replace(Path::new(&self.path), &self.path.with_extension("json.tmp"), &json)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use autoflow_engine::schema::Trigger;

    const H: u64 = 3_600_000;

    fn every(ms: u64, now: u64) -> Schedule {
        Schedule::from_trigger(&Trigger::Schedule { cron: None, every_ms: Some(ms), start_at: None, end_at: None }, now).expect("valid")
    }

    #[test]
    fn a_daily_interval_runs_although_the_pc_is_off_every_night() {
        let dir = std::env::temp_dir().join(format!("autoflow-intervals-{}", std::process::id()));
        let path = dir.join("intervals.json");
        let (flow, key) = ("f_a".to_owned(), "k".to_owned());
        let wall = chrono::NaiveDateTime::default();
        let mut runs = 0;
        for day in 0..30u64 {
            // 08:00 to 20:00, asked once a minute.
            let start = (day * 24 + 8) * H;
            let mut saved = Intervals::load(path.clone());
            let mut s = every(24 * H, start);
            saved.restore(&flow, &key, &mut s, start);
            saved.update([(&flow, &s, Some(&key))].into_iter(), &[], start);
            for minute in 0..720 {
                let now = start + minute * 60_000;
                if s.due(now, &wall) {
                    runs += 1;
                    saved.update([(&flow, &s, Some(&key))].into_iter(), &[], now);
                }
            }
        }
        assert!((28..=30).contains(&runs), "{runs} runs in 30 days");
        std::fs::remove_dir_all(&dir).expect("clean up");
    }

    #[test]
    fn edited_paused_and_short_intervals_start_over() {
        let (flow, key) = ("f_a".to_owned(), "k".to_owned());
        let mut saved = Intervals::load(std::env::temp_dir().join(format!("autoflow-intervals-b-{}", std::process::id())).join("i.json"));
        saved.update([(&flow, &every(24 * H, 0), Some(&key))].into_iter(), &[], 0);
        let restored = |saved: &Intervals, trigger: &str| {
            let mut s = every(24 * H, 30 * H);
            saved.restore(&flow, trigger, &mut s, 30 * H);
            s.next_ms()
        };
        assert_eq!(restored(&saved, "k"), Some(30 * H + CATCH_UP_MS));
        assert_eq!(restored(&saved, "edited"), Some(54 * H));
        saved.update(std::iter::empty(), &[], 0);
        assert_eq!(restored(&saved, "k"), Some(30 * H + CATCH_UP_MS), "an empty list at the start of the app loses nothing");
        saved.update(std::iter::empty(), std::slice::from_ref(&flow), 0);
        assert_eq!(restored(&saved, "k"), Some(54 * H));
        saved.update([(&flow, &every(60_000, 0), Some(&key))].into_iter(), &[], 0);
        assert!(saved.entries.is_empty());
        let _gone = std::fs::remove_dir_all(saved.path.parent().expect("folder"));
    }
}
