//! Schedule triggers: 5-field cron (device local time) or a fixed interval, with an optional
//! `startAt` / `endAt` window. Native shells poll [`Schedule::due`] about once per second.

use crate::schema::Trigger;
use chrono::{DateTime, Datelike, NaiveDateTime, Timelike, Utc};

/// A parsed 5-field cron expression (`minute hour day-of-month month day-of-week`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cron {
    minutes: Vec<bool>,
    hours: Vec<bool>,
    days: Vec<bool>,
    months: Vec<bool>,
    weekdays: Vec<bool>,
    dom_restricted: bool,
    dow_restricted: bool,
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

fn parse_value(s: &str, names: &[&str], name_base: u32) -> Option<u32> {
    if let Ok(n) = s.parse::<u32>() {
        return Some(n);
    }
    let lower = s.to_ascii_lowercase();
    names.iter().position(|n| *n == lower).and_then(|i| u32::try_from(i).ok()).map(|i| i + name_base)
}

fn parse_field(field: &str, min: u32, max: u32, names: &[&str], name_base: u32) -> Result<(Vec<bool>, bool), String> {
    let mut set = vec![false; usize::try_from(max + 1).unwrap_or(0)];
    let restricted = field != "*" && field != "?";
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => (r, s.parse::<u32>().map_err(|_| format!("invalid step \"{s}\""))?),
            None => (part, 1),
        };
        if step == 0 {
            return Err("step must be greater than 0".into());
        }
        let (lo, hi) = if range == "*" || range == "?" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let a = parse_value(a, names, name_base).ok_or_else(|| format!("invalid value \"{a}\""))?;
            let b = parse_value(b, names, name_base).ok_or_else(|| format!("invalid value \"{b}\""))?;
            (a, b)
        } else {
            let v = parse_value(range, names, name_base).ok_or_else(|| format!("invalid value \"{range}\""))?;
            (v, if part.contains('/') { max } else { v })
        };
        if lo < min || hi > max || lo > hi {
            return Err(format!("value out of range {min}-{max} in \"{part}\""));
        }
        let mut v = lo;
        while v <= hi {
            if let Some(slot) = set.get_mut(usize::try_from(v).unwrap_or(usize::MAX)) {
                *slot = true;
            }
            // A huge step ("1-5/4294967295") must end the range, not wrap around to 0.
            let Some(next) = v.checked_add(step) else { break };
            v = next;
        }
    }
    Ok((set, restricted))
}

/// Shortcuts and the 5-field expression each one stands for (same set as Cron.kt on Android).
const MACROS: [(&str, &str); 7] = [
    ("@hourly", "0 * * * *"),
    ("@daily", "0 0 * * *"),
    ("@midnight", "0 0 * * *"),
    ("@weekly", "0 0 * * 0"),
    ("@monthly", "0 0 1 * *"),
    ("@yearly", "0 0 1 1 *"),
    ("@annually", "0 0 1 1 *"),
];

impl Cron {
    /// Parses `m h dom mon dow`. Supports `*`, lists, ranges, steps and month/day names;
    /// day-of-week accepts 0–7 (0 and 7 = Sunday). The shortcuts `@hourly`, `@daily` /
    /// `@midnight`, `@weekly`, `@monthly` and `@yearly` / `@annually` (any case) stand for their
    /// usual 5-field expressions.
    pub fn parse(expr: &str) -> Result<Self, String> {
        let trimmed = expr.trim();
        let expr = MACROS.iter().find(|(name, _)| name.eq_ignore_ascii_case(trimmed)).map_or(trimmed, |(_, full)| *full);
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err("cron needs 5 fields: minute hour day-of-month month day-of-week".into());
        }
        let (minutes, _) = parse_field(fields[0], 0, 59, &[], 0)?;
        let (hours, _) = parse_field(fields[1], 0, 23, &[], 0)?;
        let (days, dom_restricted) = parse_field(fields[2], 1, 31, &[], 0)?;
        let (months, _) = parse_field(fields[3], 1, 12, &MONTHS, 1)?;
        let (mut weekdays, dow_restricted) = parse_field(fields[4], 0, 7, &DAYS, 0)?;
        if weekdays[7] {
            weekdays[0] = true;
        }
        Ok(Self { minutes, hours, days, months, weekdays, dom_restricted, dow_restricted })
    }

    fn every_hour(&self) -> bool {
        self.hours.iter().all(|h| *h)
    }

    /// The clocks went forward between two looks and this schedule had a time in the hour that does not exist that
    /// day (02:30 in spring): it is due now instead of not at all. `elapsed_ms` is the real time between the looks.
    fn matches_in_gap(&self, elapsed_ms: i64, before: &NaiveDateTime, now: &NaiveDateTime) -> bool {
        if !(0..=GAP_WATCH_MS).contains(&elapsed_ms) {
            return false;
        }
        let expected = *before + chrono::Duration::milliseconds(elapsed_ms);
        let jump = (*now - expected).num_minutes();
        (10..=MAX_GAP_MIN).contains(&jump) && (1..=jump).any(|m| self.matches(&(*now - chrono::Duration::minutes(m))))
    }

    /// The PC slept over a time of this schedule and woke up shortly after it: it is due now instead of not at all, as
    /// for intervals.
    /// `ran`: the last occurrence that ran, in real minutes and on the wall. A clock that was corrected, or a journey to
    /// another time zone, does not make it one that was missed.
    fn missed(&self, before_ms: i64, now_ms: i64, now: &NaiveDateTime, ran: (Option<i64>, Option<NaiveDateTime>)) -> bool {
        // Whole minutes nobody looked at, the latest ones: how long the PC slept does not matter, only how late it is.
        let minute = now_ms.div_euclid(60_000);
        let looked = before_ms.div_euclid(60_000).max(ran.0.unwrap_or(i64::MIN));
        (1..=(minute - looked - 1).min(CATCH_UP_MIN)).any(|m| {
            let at = *now - chrono::Duration::minutes(m);
            let done = !self.every_hour() && ran.1.is_some_and(|last| at.date() == last.date() && at < last + chrono::Duration::minutes(1));
            !done && self.matches(&at)
        })
    }

    /// True when the local wall-clock minute matches (Vixie semantics: when both day fields are
    /// restricted, either may match).
    pub fn matches(&self, t: &NaiveDateTime) -> bool {
        let idx = |v: u32| usize::try_from(v).unwrap_or(usize::MAX);
        let at = |set: &[bool], v: u32| set.get(idx(v)).copied().unwrap_or(false);
        if !at(&self.minutes, t.minute()) || !at(&self.hours, t.hour()) || !at(&self.months, t.month()) {
            return false;
        }
        let dom = at(&self.days, t.day());
        let dow = at(&self.weekdays, t.weekday().num_days_from_sunday());
        match (self.dom_restricted, self.dow_restricted) {
            (true, true) => dom || dow,
            (true, false) => dom,
            (false, true) => dow,
            (false, false) => true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Kind {
    Cron(Box<Cron>),
    Every { every_ms: u64, next_ms: u64 },
}

/// Runtime state of one schedule trigger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    kind: Kind,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    last_minute: Option<i64>,
    /// Wall-clock minute of the last cron fire: when the clocks go back (end of daylight saving
    /// time) the same local minute comes round again an hour later and must not fire twice.
    last_local: Option<NaiveDateTime>,
    /// Epoch ms and wall clock of the last look (cron), to notice the clocks going forward.
    seen: Option<(i64, NaiveDateTime)>,
}

/// A look this long after the last one says nothing about where the wall clock jumped (the PC slept).
const GAP_WATCH_MS: i64 = 5 * 60_000;
/// A time missed by at most this many minutes (sleep, hibernation) is made up for.
const CATCH_UP_MIN: i64 = 30;
/// Longest jump that is a clock change rather than a trip to another time zone.
const MAX_GAP_MIN: i64 = 120;

fn iso_ms(s: &str) -> Result<i64, String> {
    DateTime::parse_from_rfc3339(s).map(|d| d.with_timezone(&Utc).timestamp_millis()).map_err(|e| format!("invalid date \"{s}\": {e}"))
}

impl Schedule {
    /// Builds the schedule of a `schedule` trigger. `now_ms` anchors interval schedules.
    pub fn from_trigger(t: &Trigger, now_ms: u64) -> Result<Self, String> {
        let Trigger::Schedule { cron, every_ms, start_at, end_at } = t else {
            return Err("not a schedule trigger".into());
        };
        let start_ms = start_at.as_deref().map(iso_ms).transpose()?;
        let end_ms = end_at.as_deref().map(iso_ms).transpose()?;
        let kind = match (cron, every_ms) {
            (Some(c), _) if !c.trim().is_empty() => Kind::Cron(Box::new(Cron::parse(c)?)),
            (_, Some(0)) => return Err("everyMs must be greater than 0".into()),
            (_, Some(e)) => {
                // From the start date on, in steps of the interval: "every 24 hours from 09:00" stays at 09:00 after the
                // app was closed. Counted from the app's start, an interval longer than the PC is on never came round.
                let anchor = match start_ms.and_then(|s| u64::try_from(s).ok()) {
                    Some(s) if s > now_ms => s,
                    Some(s) => s.saturating_add(((now_ms - s) / *e + 1).saturating_mul(*e)),
                    None => now_ms.saturating_add(*e),
                };
                Kind::Every { every_ms: *e, next_ms: anchor }
            }
            _ => return Err("schedule needs cron or everyMs".into()),
        };
        Ok(Self { kind, start_ms, end_ms, last_minute: None, last_local: None, seen: None })
    }

    /// When an interval runs next, for the app to remember while it is closed.
    pub fn next_ms(&self) -> Option<u64> {
        match self.kind {
            Kind::Every { next_ms, .. } => Some(next_ms),
            Kind::Cron(_) => None,
        }
    }

    /// Length of an interval schedule.
    pub fn every_ms(&self) -> Option<u64> {
        match self.kind {
            Kind::Every { every_ms, .. } => Some(every_ms),
            Kind::Cron(_) => None,
        }
    }

    /// Continues an interval from before the app was closed. One that came due meanwhile runs `delay_ms` from now.
    pub fn resume_at(&mut self, saved_ms: u64, now_ms: u64, delay_ms: u64) {
        if let Kind::Every { next_ms, .. } = &mut self.kind {
            *next_ms = saved_ms.max(now_ms.saturating_add(delay_ms)).min(*next_ms);
        }
    }

    /// True once per due occurrence. `now_ms` is epoch ms, `local` the device wall clock.
    pub fn due(&mut self, now_ms: u64, local: &NaiveDateTime) -> bool {
        let now_i = i64::try_from(now_ms).unwrap_or(i64::MAX);
        if self.start_ms.is_some_and(|s| now_i < s) || self.end_ms.is_some_and(|e| now_i > e) {
            return false;
        }
        match &mut self.kind {
            Kind::Cron(c) => {
                let minute = now_i.div_euclid(60_000);
                let local_minute = local.with_second(0).and_then(|t| t.with_nanosecond(0));
                let before = self.seen.replace((now_i, *local));
                let skipped = before.is_some_and(|(at, wall)| {
                    c.matches_in_gap(now_i - at, &wall, local) || c.missed(at, now_i, local, (self.last_minute, self.last_local))
                });
                // A schedule for every hour goes on through the repeated hour; one for a time of day runs once.
                let again = !c.every_hour()
                    && local_minute.is_some_and(|l| self.last_local.is_some_and(|last| l <= last))
                    && self.last_minute.is_some_and(|last| (0..=MAX_GAP_MIN).contains(&(minute - last)));
                if self.last_minute == Some(minute) || !(skipped || (c.matches(local) && !again)) {
                    return false;
                }
                self.last_minute = Some(minute);
                self.last_local = local_minute;
                true
            }
            Kind::Every { every_ms, next_ms } => {
                // The clock was set back (by hand or a time sync): count from now instead of
                // staying silent until the wall clock reaches the old occurrence again.
                if *next_ms > now_ms.saturating_add(*every_ms) {
                    *next_ms = now_ms.saturating_add(*every_ms);
                }
                if now_ms < *next_ms {
                    return false;
                }
                // Skip missed occurrences (sleep / hibernate) instead of firing a burst.
                let missed = (now_ms - *next_ms) / *every_ms;
                *next_ms = next_ms.saturating_add(missed.saturating_add(1).saturating_mul(*every_ms));
                // A run made up for after the app was closed does not move the times that follow.
                if let Some(s) = self.start_ms.and_then(|s| u64::try_from(s).ok()).filter(|s| *s <= now_ms) {
                    *next_ms = s.saturating_add(((now_ms - s) / *every_ms + 1).saturating_mul(*every_ms));
                }
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at(d: u32, h: u32, m: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 10, d).and_then(|x| x.and_hms_opt(h, m, 0)).expect("valid date")
    }

    #[test]
    fn cron_fields() {
        let c = Cron::parse("*/15 9-17 * * mon-fri").expect("valid");
        assert!(c.matches(&at(19, 9, 30))); // Monday
        assert!(!c.matches(&at(19, 9, 31)));
        assert!(!c.matches(&at(18, 9, 30))); // Sunday
        let both = Cron::parse("0 0 1 * 0").expect("valid");
        assert!(both.matches(&at(1, 0, 0)));
        assert!(both.matches(&at(18, 0, 0)));
        assert!(Cron::parse("61 * * * *").is_err());
        assert!(Cron::parse("* * *").is_err());
    }

    #[test]
    fn cron_shortcuts_match_android() {
        let same = |short: &str, full: &str| assert_eq!(Cron::parse(short), Cron::parse(full), "{short}");
        same("@hourly", "0 * * * *");
        same("@daily", "0 0 * * *");
        same("@midnight", "0 0 * * *");
        same("@weekly", "0 0 * * 0");
        same("@monthly", "0 0 1 * *");
        same("@yearly", "0 0 1 1 *");
        same("@annually", "0 0 1 1 *");
        same("  @Daily ", "0 0 * * *");
        let weekly = Cron::parse("@weekly").expect("valid");
        assert!(weekly.matches(&at(18, 0, 0))); // Sunday 2026-10-18
        assert!(!weekly.matches(&at(19, 0, 0)));
        assert!(Cron::parse("@reboot").is_err());
        assert!(Cron::parse("@daily 5").is_err());
        let t = Trigger::Schedule { cron: Some("@hourly".into()), every_ms: None, start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        assert!(s.due(0, &at(19, 7, 0)));
        assert!(!s.due(60_000, &at(19, 7, 1)));
    }

    #[test]
    fn intervals_survive_the_app_being_closed() {
        const H: u64 = 3_600_000;
        let day =
            |start: Option<&str>| Trigger::Schedule { cron: None, every_ms: Some(24 * H), start_at: start.map(Into::into), end_at: None };
        let wall = at(19, 0, 0); // not looked at by intervals
                                 // Every day from 09:00, the PC is on from 08:00 to 20:00: once a day.
        let t0 = u64::try_from(iso_ms("2026-03-01T00:00:00Z").expect("date")).expect("positive");
        let mut runs = Vec::new();
        for d in 0..5 {
            let mut s = Schedule::from_trigger(&day(Some("2026-02-20T09:00:00Z")), t0 + d * 24 * H + 8 * H).expect("valid");
            for m in (8 * 60)..(20 * 60) {
                if s.due(t0 + d * 24 * H + m * 60_000, &wall) {
                    runs.push(m);
                }
            }
        }
        assert_eq!(runs, [540; 5]);
        // Without a start date the next time is remembered.
        let mut s = Schedule::from_trigger(&day(None), t0).expect("valid");
        assert_eq!(s.next_ms(), Some(t0 + 24 * H));
        s = Schedule::from_trigger(&day(None), t0 + 10 * H).expect("valid");
        s.resume_at(t0 + 24 * H, t0 + 10 * H, 60_000);
        assert_eq!(s.next_ms(), Some(t0 + 24 * H));
        // It came due while the app was closed: shortly after the start, then at the usual distance.
        s = Schedule::from_trigger(&day(None), t0 + 30 * H).expect("valid");
        s.resume_at(t0 + 24 * H, t0 + 30 * H, 60_000);
        assert!(!s.due(t0 + 30 * H, &wall));
        assert!(s.due(t0 + 30 * H + 60_000, &wall));
        assert_eq!(s.next_ms(), Some(t0 + 54 * H + 60_000));
        // With a start date in the small hours it is made up for as well, and the times after it stay.
        s = Schedule::from_trigger(&day(Some("2026-02-20T03:00:00Z")), t0 + 8 * H).expect("valid");
        s.resume_at(t0 + 3 * H, t0 + 8 * H, 60_000);
        assert!(s.due(t0 + 8 * H + 60_000, &wall));
        assert_eq!(s.next_ms(), Some(t0 + 27 * H));
        // Nonsense in the file never postpones it.
        s = Schedule::from_trigger(&day(None), t0).expect("valid");
        s.resume_at(u64::MAX, t0, 60_000);
        assert_eq!(s.next_ms(), Some(t0 + 24 * H));
    }

    #[test]
    fn a_time_slept_over_is_made_up_for_when_it_is_recent() {
        let t = Trigger::Schedule { cron: Some("0 9 * * *".into()), every_ms: None, start_at: None, end_at: None };
        let day = |h: u32, m: u32| (u64::from(h * 60 + m) * 60_000, at(19, h, m));
        let run = |asleep: (u32, u32), awake: (u32, u32)| {
            let mut s = Schedule::from_trigger(&t, 0).expect("valid");
            let ((a, wa), (b, wb)) = (day(asleep.0, asleep.1), day(awake.0, awake.1));
            assert!(!s.due(a, &wa));
            (s.due(b, &wb), s.due(b + 1000, &wb), s.due(b + 60_000, &(wb + chrono::Duration::minutes(1))))
        };
        assert_eq!(run((8, 59), (9, 12)), (true, false, false));
        assert_eq!(run((1, 0), (9, 5)), (true, false, false), "a night's sleep");
        assert_eq!(run((8, 58), (9, 0)), (true, false, false), "in time");
        assert_eq!(run((8, 59), (11, 0)), (false, false, false));
        assert_eq!(run((9, 1), (9, 20)), (false, false, false));
    }

    #[test]
    fn a_time_that_has_run_is_not_made_up_for() {
        let t = Trigger::Schedule { cron: Some("0 9 * * *".into()), every_ms: None, start_at: None, end_at: None };
        let ms = |h: u32, m: u32| u64::from(h * 60 + m) * 60_000;
        // It ran at 9:00; the clock was ten minutes fast and is put right, then wrong and right again.
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        assert!(!s.due(ms(8, 59), &at(19, 8, 59)) && s.due(ms(9, 0), &at(19, 9, 0)));
        assert!(!s.due(ms(8, 50), &at(19, 8, 50)));
        assert!(!s.due(ms(9, 7), &at(19, 9, 7)));
        // The PC slept on a flight one zone west: 9:10 there, an hour and ten minutes after the run.
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        assert!(!s.due(ms(8, 59), &at(19, 8, 59)) && s.due(ms(9, 0), &at(19, 9, 0)));
        assert!(!s.due(ms(10, 10), &at(19, 9, 10)));
        // The next day it is.
        assert!(s.due(ms(34, 5), &at(20, 9, 5)));
    }

    #[test]
    fn clock_changes_neither_drop_nor_double_a_run() {
        let runs = |expr: &str, minutes: &mut dyn Iterator<Item = (i64, NaiveDateTime)>| {
            let t = Trigger::Schedule { cron: Some(expr.into()), every_ms: None, start_at: None, end_at: None };
            let mut s = Schedule::from_trigger(&t, 0).expect("valid");
            minutes.filter(|(m, w)| s.due(u64::try_from(m * 60_000).expect("positive"), w)).map(|(m, _)| m).collect::<Vec<_>>()
        };
        let min = chrono::Duration::minutes;
        // Forward: 01:59 is followed by 03:00 (two hours before and after are looked at).
        let forward = || (0..240).map(|m: i64| (m, at(19, 0, 0) + min(if m < 120 { m } else { m + 60 })));
        assert_eq!(runs("30 2 * * *", &mut forward()), [120]);
        assert_eq!(runs("0 * * * *", &mut forward()), [0, 60, 120, 180]);
        assert_eq!(runs("30 3 * * *", &mut forward()), [150]);
        // Back: 01:59 is followed by 01:00.
        let back = || (0..240).map(|m: i64| (m, at(19, 0, 0) + min(if m < 120 { m } else { m - 60 })));
        assert_eq!(runs("30 1 * * *", &mut back()), [90]);
        assert_eq!(runs("0 * * * *", &mut back()), [0, 60, 120, 180]);
        assert_eq!(runs("0,30 1 * * *", &mut back()), [60, 90]);
        assert_eq!(runs("*/15 1 * * *", &mut back()), [60, 75, 90, 105]);
        assert_eq!(runs("0,30 1,2 * * *", &mut back()), [60, 90, 180, 210]);
        // The PC slept through it, or flew to another time zone: nothing is made up.
        let trip = (0..240).map(|m: i64| (m, at(19, 0, 0) + min(if m < 120 { m } else { m + 300 })));
        assert!(runs("30 4 * * *", &mut trip.into_iter()).is_empty());
    }

    #[test]
    fn extreme_steps_and_intervals_never_panic_or_wrap() {
        let c = Cron::parse("1-5/4294967295 * * * *").expect("valid");
        assert!(c.matches(&at(19, 0, 1)));
        assert!(!c.matches(&at(19, 0, 0)), "a huge step must not wrap around to minute 0");
        assert!(Cron::parse("*/99999999999 * * * *").is_err());
        let zero = Trigger::Schedule { cron: None, every_ms: Some(0), start_at: None, end_at: None };
        assert!(Schedule::from_trigger(&zero, 0).is_err());
        let huge = Trigger::Schedule { cron: None, every_ms: Some(u64::MAX), start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&huge, 1_000).expect("valid");
        assert!(!s.due(2_000, &at(19, 0, 0)));
        assert!(!s.due(u64::MAX - 1, &at(19, 0, 0)));
        let mut s =
            Schedule::from_trigger(&Trigger::Schedule { cron: None, every_ms: Some(u64::MAX / 2), start_at: None, end_at: None }, 0)
                .expect("valid");
        assert!(s.due(u64::MAX, &at(19, 0, 0)));
        // The next occurrence saturates at the end of time instead of wrapping to the past.
        assert!(!s.due(u64::MAX - 1, &at(19, 0, 0)));
    }

    #[test]
    fn the_repeated_hour_at_the_end_of_daylight_saving_fires_once() {
        let t = Trigger::Schedule { cron: Some("30 1 * * *".into()), every_ms: None, start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        // 01:30 local happens twice, one hour (3 600 000 ms) apart.
        assert!(s.due(1_000_000_000, &at(25, 1, 30)));
        assert!(!s.due(1_003_600_000, &at(25, 1, 30)));
        // The next day fires again.
        assert!(s.due(1_090_000_000, &at(26, 1, 30)));
        // Every-minute schedules keep running through the repeated hour.
        let t = Trigger::Schedule { cron: Some("* * * * *".into()), every_ms: None, start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        assert!(s.due(1_000_000_000, &at(25, 1, 59)));
        assert!(s.due(1_000_060_000, &at(25, 1, 0)));
        assert!(s.due(1_000_120_000, &at(25, 1, 1)));
    }

    #[test]
    fn interval_recovers_when_the_clock_is_set_back() {
        let t = Trigger::Schedule { cron: None, every_ms: Some(60_000), start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 10_000_000).expect("valid");
        let local = at(19, 0, 0);
        assert!(s.due(10_060_000, &local));
        // The clock jumps back an hour: the next run comes one period later, not an hour later.
        assert!(!s.due(6_460_000, &local));
        assert!(s.due(6_520_000, &local));
        assert!(!s.due(6_530_000, &local));
    }

    #[test]
    fn interval_fires_once_per_period() {
        let t = Trigger::Schedule { cron: None, every_ms: Some(60_000), start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        let local = at(19, 0, 0);
        assert!(!s.due(30_000, &local));
        assert!(s.due(60_000, &local));
        assert!(!s.due(61_000, &local));
        assert!(s.due(400_000, &local));
        assert!(!s.due(410_000, &local));
    }

    #[test]
    fn cron_fires_once_per_minute() {
        let t = Trigger::Schedule { cron: Some("* * * * *".into()), every_ms: None, start_at: None, end_at: None };
        let mut s = Schedule::from_trigger(&t, 0).expect("valid");
        assert!(s.due(60_000, &at(19, 0, 1)));
        assert!(!s.due(60_500, &at(19, 0, 1)));
        assert!(s.due(120_000, &at(19, 0, 2)));
    }
}
