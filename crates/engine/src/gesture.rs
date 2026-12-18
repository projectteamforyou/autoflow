//! Mouse gesture recognition: the pointer path drawn while a button is held becomes a sequence of
//! strokes. Mirrors `packages/core/src/gesture.ts` (the editor records and previews with that copy);
//! the tests below repeat the cases of `packages/core/test/gesture.test.ts`.
//!
//! Distances are logical pixels times the display scale, so a gesture feels the same on a 100 %
//! and a 200 % monitor. Platform independent: the Windows hook (`windows::gestures`) feeds it.

use serde::{Deserialize, Serialize};

/// Movement before a press becomes a gesture; below it the button acts as an ordinary click.
pub const START_PX: f64 = 16.0;
/// Path length sampled per direction decision.
pub const SEGMENT_PX: f64 = 18.0;
/// Shorter strokes are wobble (a flick at release, a tremor) and are dropped.
pub const MIN_STROKE_PX: f64 = 36.0;
/// Longest recognisable sequence.
pub const MAX_STROKES: usize = 8;
/// Half-width (degrees) of the band around each axis that 4-direction mode accepts.
const CARDINAL_TOLERANCE: f64 = 30.0;
/// Positions kept for drawing the trail.
const MAX_PATH: usize = 4000;

/// A stroke direction (screen space: up is towards the top of the screen).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(missing_docs)]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
    UpLeft,
    UpRight,
    DownLeft,
    DownRight,
}

impl Direction {
    /// One of the four diagonals.
    pub fn is_diagonal(self) -> bool {
        matches!(self, Direction::UpLeft | Direction::UpRight | Direction::DownLeft | Direction::DownRight)
    }

    /// Arrow glyph (on-screen feedback).
    pub fn arrow(self) -> &'static str {
        match self {
            Direction::Up => "↑",
            Direction::Down => "↓",
            Direction::Left => "←",
            Direction::Right => "→",
            Direction::UpLeft => "↖",
            Direction::UpRight => "↗",
            Direction::DownLeft => "↙",
            Direction::DownRight => "↘",
        }
    }
}

/// Arrows of a sequence ("↓→").
pub fn arrows(dirs: &[Direction]) -> String {
    dirs.iter().map(|d| d.arrow()).collect()
}

const EIGHT: [Direction; 8] = [
    Direction::Right,
    Direction::UpRight,
    Direction::Up,
    Direction::UpLeft,
    Direction::Left,
    Direction::DownLeft,
    Direction::Down,
    Direction::DownRight,
];

/// Degrees, 0 = right, 90 = up (screen y grows downwards).
fn angle_of(dx: f64, dy: f64) -> f64 {
    let a = (-dy).atan2(dx).to_degrees();
    if a < 0.0 {
        a + 360.0
    } else {
        a
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn sector(a: f64, width: f64, count: usize) -> usize {
    ((a / width).round() as usize) % count
}

/// The nearest of the eight directions.
pub fn classify_eight(dx: f64, dy: f64) -> Direction {
    EIGHT[sector(angle_of(dx, dy), 45.0, 8)]
}

/// Up/down/left/right, or `None` when the segment runs too close to a diagonal to tell.
pub fn classify_four(dx: f64, dy: f64) -> Option<Direction> {
    let a = angle_of(dx, dy);
    let off = (a - (a / 90.0).round() * 90.0).abs();
    if off > CARDINAL_TOLERANCE {
        return None;
    }
    Some([Direction::Right, Direction::Up, Direction::Left, Direction::Down][sector(a, 90.0, 4)])
}

#[derive(Debug, Clone, Copy)]
struct Stroke {
    dir: Direction,
    len: f64,
}

fn add(list: &mut Vec<Stroke>, dir: Direction, len: f64) {
    match list.last_mut() {
        Some(last) if last.dir == dir => last.len += len,
        _ => list.push(Stroke { dir, len }),
    }
}

fn settle(list: &[Stroke], min_stroke: f64) -> Vec<Direction> {
    let mut kept: Vec<Stroke> = Vec::new();
    for s in list.iter().filter(|s| s.len >= min_stroke) {
        add(&mut kept, s.dir, s.len);
    }
    kept.into_iter().map(|s| s.dir).collect()
}

/// What a finished path was.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GestureResult {
    /// The movement went past the start threshold (a gesture, not a click).
    pub started: bool,
    /// Strokes with up/down/left/right only.
    pub four: Vec<Direction>,
    /// Strokes with the diagonals.
    pub eight: Vec<Direction>,
    /// Too many strokes to be a gesture.
    pub overflow: bool,
}

impl GestureResult {
    /// Whether this path is the gesture `directions` (4- or 8-direction mode).
    pub fn matches(&self, directions: &[Direction], diagonals: bool) -> bool {
        let seq = if diagonals { &self.eight } else { &self.four };
        self.started && !self.overflow && seq.as_slice() == directions
    }
}

/// Incremental recogniser: feed positions while the button is held, then [`Tracker::finish`].
#[derive(Debug, Clone)]
pub struct Tracker {
    start: f64,
    segment: f64,
    min_stroke: f64,
    origin: (f64, f64),
    anchor: (f64, f64),
    last: (f64, f64),
    started: bool,
    four: Vec<Stroke>,
    eight: Vec<Stroke>,
    path: Vec<(i32, i32)>,
}

impl Tracker {
    /// Starts at the press position; `scale` is the display scale (1.0 = 96 DPI).
    #[allow(clippy::cast_precision_loss)]
    pub fn new(x: i32, y: i32, scale: f64) -> Self {
        let k = if scale.is_finite() && scale > 0.0 { scale.clamp(0.5, 4.0) } else { 1.0 };
        let p = (f64::from(x), f64::from(y));
        Tracker {
            start: START_PX * k,
            segment: SEGMENT_PX * k,
            min_stroke: MIN_STROKE_PX * k,
            origin: p,
            anchor: p,
            last: p,
            started: false,
            four: Vec::new(),
            eight: Vec::new(),
            path: vec![(x, y)],
        }
    }

    /// The movement is a gesture.
    pub fn started(&self) -> bool {
        self.started
    }

    /// Visited positions (capped), for the trail.
    pub fn path(&self) -> &[(i32, i32)] {
        &self.path
    }

    /// Adds a position; returns whether the movement is (now) a gesture.
    pub fn push(&mut self, x: i32, y: i32) -> bool {
        let p = (f64::from(x), f64::from(y));
        self.last = p;
        if self.path.len() < MAX_PATH {
            self.path.push((x, y));
        }
        if !self.started && (p.0 - self.origin.0).hypot(p.1 - self.origin.1) >= self.start {
            self.started = true;
        }
        if !self.started {
            return false;
        }
        let (dx, dy) = (p.0 - self.anchor.0, p.1 - self.anchor.1);
        let d = dx.hypot(dy);
        if d < self.segment {
            return true;
        }
        add(&mut self.eight, classify_eight(dx, dy), d);
        if let Some(f) = classify_four(dx, dy) {
            add(&mut self.four, f, d);
        }
        self.anchor = p;
        true
    }

    /// The recognised strokes.
    pub fn finish(&self) -> GestureResult {
        let (dx, dy) = (self.last.0 - self.anchor.0, self.last.1 - self.anchor.1);
        let tail = dx.hypot(dy);
        let mut eight = self.eight.clone();
        let mut four = self.four.clone();
        if self.started && tail >= self.segment / 2.0 {
            add(&mut eight, classify_eight(dx, dy), tail);
            if let Some(f) = classify_four(dx, dy) {
                add(&mut four, f, tail);
            }
        }
        let mut r4 = settle(&four, self.min_stroke);
        let mut r8 = settle(&eight, self.min_stroke);
        let overflow = r4.len() > MAX_STROKES && r8.len() > MAX_STROKES;
        r4.truncate(MAX_STROKES + 1);
        r8.truncate(MAX_STROKES + 1);
        GestureResult { started: self.started, four: r4, eight: r8, overflow }
    }
}

/// Recognises a whole path (tests).
pub fn recognize(points: &[(i32, i32)], scale: f64) -> GestureResult {
    let Some(&(x, y)) = points.first() else {
        return GestureResult::default();
    };
    let mut t = Tracker::new(x, y, scale);
    for &(px, py) in &points[1..] {
        t.push(px, py);
    }
    t.finish()
}

/* ------------------------------------------------------------------ bindings and the press state machine */

use crate::schema::{Modifier, MouseButton};

/// How long a press may stay still before it is handed back to the app as an ordinary press
/// (right-drag, long press): the gesture never started.
pub const HOLD_MS: u64 = 700;
/// A gesture held longer than this is abandoned (nothing fires, nothing is replayed).
pub const MAX_GESTURE_MS: u64 = 5000;
/// The same "skipped" diagnostic is reported at most this often.
const SKIP_REPORT_MS: u64 = 30_000;

/// A flow's gesture trigger, ready to match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    /// Flow to start.
    pub flow_id: String,
    /// Button held while drawing.
    pub button: MouseButton,
    /// Modifiers held at the press (exactly these).
    pub modifiers: Vec<Modifier>,
    /// Strokes.
    pub directions: Vec<Direction>,
    /// 8-direction recognition.
    pub diagonals: bool,
    /// Only in this app (executable name); `None` = everywhere.
    pub app: Option<String>,
}

impl Binding {
    /// Normalises modifiers (sorted, deduplicated) and the app name.
    pub fn new(
        flow_id: impl Into<String>,
        button: MouseButton,
        modifiers: &[Modifier],
        directions: Vec<Direction>,
        diagonals: bool,
        app: Option<&str>,
    ) -> Self {
        Binding {
            flow_id: flow_id.into(),
            button,
            modifiers: norm_mods(modifiers),
            directions,
            diagonals,
            app: app.map(str::trim).filter(|a| !a.is_empty()).map(str::to_owned),
        }
    }

    /// Button + modifiers + strokes + app: two bindings with the same key are the same input.
    pub fn key(&self) -> String {
        let mods: Vec<&str> = self
            .modifiers
            .iter()
            .map(|m| match m {
                Modifier::Ctrl => "ctrl",
                Modifier::Alt => "alt",
                Modifier::Shift => "shift",
                Modifier::Meta => "meta",
            })
            .collect();
        format!(
            "{:?}|{}|{}@{}",
            self.button,
            mods.join("+"),
            arrows(&self.directions),
            self.app.as_deref().map_or_else(|| "*".to_owned(), app_key)
        )
    }
}

fn norm_mods(m: &[Modifier]) -> Vec<Modifier> {
    let mut v = m.to_vec();
    v.sort();
    v.dedup();
    v
}

/// Case-insensitive executable key: `msedge`, `msedge.exe` and `C:\…\MSEDGE.EXE` are the same app.
pub fn app_key(app: &str) -> String {
    let l = app.trim().to_lowercase();
    let l = l.rsplit(['\\', '/']).next().unwrap_or("").to_owned();
    l.strip_suffix(".exe").map_or(l.clone(), str::to_owned)
}

/// Settings → Mouse gestures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GestureSettings {
    /// Master switch: off removes the mouse hook.
    pub enabled: bool,
    /// Draw the path on screen.
    pub trail: bool,
    /// Never in full-screen apps (games, video, presentations).
    pub skip_fullscreen: bool,
    /// Executables where gestures never start.
    pub excluded_apps: Vec<String>,
    /// How far the pointer has to travel before a press becomes a gesture.
    pub sensitivity: Sensitivity,
}

/// Settings → Mouse gestures → Sensitivity: scales every distance threshold.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensitivity {
    /// Longer strokes (fewer accidental gestures while right-dragging).
    Low,
    /// The defaults.
    #[default]
    Normal,
    /// Shorter strokes (small mouse pads, high pointer speed).
    High,
}

impl Sensitivity {
    /// Multiplier for the distance thresholds.
    pub fn factor(self) -> f64 {
        match self {
            Sensitivity::Low => 1.4,
            Sensitivity::Normal => 1.0,
            Sensitivity::High => 0.7,
        }
    }
}

/// Remote desktops and virtual machines: their own input must go through untouched.
pub const DEFAULT_EXCLUDED_APPS: [&str; 10] = [
    "mstsc.exe",
    "msrdc.exe",
    "vmconnect.exe",
    "VirtualBoxVM.exe",
    "vmware.exe",
    "vmware-vmx.exe",
    "vmplayer.exe",
    "parsecd.exe",
    "AnyDesk.exe",
    "TeamViewer.exe",
];

impl Default for GestureSettings {
    fn default() -> Self {
        GestureSettings {
            enabled: true,
            trail: true,
            skip_fullscreen: true,
            excluded_apps: DEFAULT_EXCLUDED_APPS.iter().map(|s| (*s).to_owned()).collect(),
            sensitivity: Sensitivity::Normal,
        }
    }
}

/// What is under the pointer at the press (filled in by the platform layer).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Target {
    /// Executable name, when it could be read.
    pub app: Option<String>,
    /// AutoFlow's own window (the editor's gesture pad lives there).
    pub own: bool,
    /// Covers its whole monitor.
    pub fullscreen: bool,
    /// Runs elevated (or is protected): Windows keeps AutoFlow's input away from it.
    pub elevated: bool,
}

/// Why a press was left alone although gestures exist for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    /// The app is in the excluded list.
    Excluded,
    /// A full-screen app.
    Fullscreen,
    /// An app running as administrator; AutoFlow never elevates.
    Elevated,
}

/// Outcome of a press, for diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// A flow started.
    Fired,
    /// A gesture was drawn but no flow uses it; the press went to the app.
    Unmatched,
    /// Esc during the gesture, or it took too long.
    Cancelled,
    /// Gestures exist for this press but were not tracked here.
    Skipped,
}

/// One recognition, reported to the UI (no raw path: only the strokes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// What happened.
    pub outcome: Outcome,
    /// The flow started.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow_id: Option<String>,
    /// Arrows of the drawn strokes ("↓→"); empty when nothing was drawn.
    pub gesture: String,
    /// App under the pointer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// Why it was skipped.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<SkipReason>,
}

/// Work for the platform layer, done off the hook thread (except the trail, which only posts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    /// Send the held button's press to the app (the press was held back).
    ReplayDown(MouseButton),
    /// Send the release that followed a replayed press.
    ReplayUp(MouseButton),
    /// Send a whole click (press + release) at the press point `(x, y)`, then put the pointer back
    /// where it is now: the press was not a gesture after all.
    ReplayClick {
        /// The held button.
        button: MouseButton,
        /// Where it was pressed (physical px).
        x: i32,
        /// Where it was pressed (physical px).
        y: i32,
    },
    /// Start a flow.
    Fire(String),
    /// Diagnostics.
    Report(Report),
    /// Show the trail from this point.
    TrailBegin(i32, i32),
    /// Extend the trail.
    TrailPoint(i32, i32),
    /// Hide the trail, showing `label` briefly (`ok` = a flow started).
    TrailEnd {
        /// Arrows, or empty.
        label: String,
        /// A flow started.
        ok: bool,
    },
}

#[derive(Debug, Clone)]
enum Phase {
    Idle,
    /// Button held, not yet a gesture (the press is held back).
    Tracking {
        button: MouseButton,
        /// Where the button went down (a click given back lands there).
        origin: (i32, i32),
        tracker: Box<Tracker>,
        candidates: Vec<usize>,
        app: Option<String>,
        since: u64,
    },
    /// Esc or timeout: swallow the release.
    Cancelled {
        button: MouseButton,
    },
    /// The press is being re-sent; a release that comes meanwhile waits for it.
    Replaying {
        button: MouseButton,
        up_pending: bool,
    },
    /// The press went to the app: its release goes too.
    PassThrough {
        button: MouseButton,
    },
}

/// The press state machine. The platform layer calls it from the hook (fast, no I/O) and carries
/// out the returned [`Effect`]s on another thread.
#[derive(Debug, Clone)]
pub struct Machine {
    bindings: Vec<Binding>,
    settings: GestureSettings,
    excluded: Vec<String>,
    phase: Phase,
    last_skip: Option<(SkipReason, Option<String>, u64)>,
}

impl Default for Machine {
    fn default() -> Self {
        Machine::new(Vec::new(), GestureSettings::default())
    }
}

/// Result of feeding an event: swallow it (`true`) and the work to do.
pub type Step = (bool, Vec<Effect>);

impl Machine {
    /// A machine for these bindings.
    pub fn new(bindings: Vec<Binding>, settings: GestureSettings) -> Self {
        let excluded = settings.excluded_apps.iter().map(|a| app_key(a)).filter(|a| !a.is_empty()).collect();
        Machine { bindings, settings, excluded, phase: Phase::Idle, last_skip: None }
    }

    /// Replaces bindings and settings; a press in progress finishes under the old rules. Returns
    /// the work to do for a press that was being tracked.
    pub fn configure(&mut self, bindings: Vec<Binding>, settings: GestureSettings) -> Vec<Effect> {
        let phase = std::mem::replace(&mut self.phase, Phase::Idle);
        let trail = self.settings.trail;
        *self = Machine::new(bindings, settings);
        // Indices into the old bindings are meaningless now: a tracked press is handed back. A press
        // that is not a gesture yet becomes an ordinary press (its release follows it); a gesture
        // being drawn ends and the app gets its click (the release is then swallowed).
        let (phase, out) = match phase {
            Phase::Tracking { button, tracker, .. } if !tracker.started() => {
                (Phase::Replaying { button, up_pending: false }, vec![Effect::ReplayDown(button)])
            }
            Phase::Tracking { button, origin: (x, y), .. } => {
                let mut out = vec![Effect::ReplayClick { button, x, y }];
                if trail {
                    out.push(Effect::TrailEnd { label: String::new(), ok: false });
                }
                (Phase::Cancelled { button }, out)
            }
            other => (other, Vec::new()),
        };
        self.phase = phase;
        out
    }

    /// Current bindings.
    pub fn bindings(&self) -> &[Binding] {
        &self.bindings
    }

    /// Current settings.
    pub fn settings(&self) -> &GestureSettings {
        &self.settings
    }

    /// Whether any binding uses this press (cheap: decides whether the platform layer looks up the app).
    pub fn wants(&self, button: MouseButton, modifiers: &[Modifier]) -> bool {
        if !self.settings.enabled || button == MouseButton::Left {
            return false;
        }
        let mods = norm_mods(modifiers);
        self.bindings.iter().any(|b| b.button == button && b.modifiers == mods)
    }

    /// A press or a gesture is being tracked (the platform layer wants pointer moves).
    pub fn tracking(&self) -> bool {
        matches!(self.phase, Phase::Tracking { .. })
    }

    /// Something is in progress (the platform layer ticks the machine).
    pub fn busy(&self) -> bool {
        !matches!(self.phase, Phase::Idle)
    }

    fn skip(&mut self, reason: SkipReason, app: Option<String>, now: u64) -> Vec<Effect> {
        let repeat = self.last_skip.as_ref().is_some_and(|(r, a, t)| *r == reason && *a == app && now.saturating_sub(*t) < SKIP_REPORT_MS);
        if repeat {
            return Vec::new();
        }
        self.last_skip = Some((reason, app.clone(), now));
        vec![Effect::Report(Report { outcome: Outcome::Skipped, flow_id: None, gesture: String::new(), app, reason: Some(reason) })]
    }

    /// A button went down at `(x, y)`; `scale` is the display scale there.
    #[allow(clippy::too_many_arguments)]
    pub fn down(&mut self, button: MouseButton, modifiers: &[Modifier], x: i32, y: i32, scale: f64, target: &Target, now: u64) -> Step {
        if let Phase::Tracking { button: held, .. }
        | Phase::Cancelled { button: held }
        | Phase::Replaying { button: held, .. }
        | Phase::PassThrough { button: held } = &self.phase
        {
            if *held != button {
                // Another button during a press (a left click while the right is held): not ours.
                return (false, Vec::new());
            }
            // The same button again: its release was lost. Start over.
            self.phase = Phase::Idle;
        }
        if !self.wants(button, modifiers) || target.own {
            return (false, Vec::new());
        }
        let key = target.app.as_deref().map(app_key);
        if key.as_ref().is_some_and(|k| self.excluded.contains(k)) {
            return (false, self.skip(SkipReason::Excluded, target.app.clone(), now));
        }
        if target.elevated {
            return (false, self.skip(SkipReason::Elevated, target.app.clone(), now));
        }
        if target.fullscreen && self.settings.skip_fullscreen {
            return (false, self.skip(SkipReason::Fullscreen, target.app.clone(), now));
        }
        let mods = norm_mods(modifiers);
        let candidates: Vec<usize> = self
            .bindings
            .iter()
            .enumerate()
            .filter(|(_, b)| {
                b.button == button
                    && b.modifiers == mods
                    && match &b.app {
                        None => true,
                        Some(a) => key.as_deref() == Some(app_key(a).as_str()),
                    }
            })
            .map(|(i, _)| i)
            .collect();
        if candidates.is_empty() {
            return (false, Vec::new());
        }
        let tracker = Box::new(Tracker::new(x, y, scale * self.settings.sensitivity.factor()));
        self.phase = Phase::Tracking { button, origin: (x, y), tracker, candidates, app: target.app.clone(), since: now };
        (true, Vec::new())
    }

    /// The pointer moved.
    pub fn moved(&mut self, x: i32, y: i32) -> Vec<Effect> {
        let Phase::Tracking { tracker, .. } = &mut self.phase else { return Vec::new() };
        let was = tracker.started();
        let now = tracker.push(x, y);
        if !self.settings.trail || !now {
            return Vec::new();
        }
        if was {
            vec![Effect::TrailPoint(x, y)]
        } else {
            let mut out = Vec::with_capacity(tracker.path().len());
            let (ox, oy) = tracker.path().first().copied().unwrap_or((x, y));
            out.push(Effect::TrailBegin(ox, oy));
            out.extend(tracker.path().iter().skip(1).map(|&(px, py)| Effect::TrailPoint(px, py)));
            out
        }
    }

    /// Esc while a gesture is drawn cancels it (and the key is swallowed).
    pub fn escape(&mut self) -> Step {
        let Phase::Tracking { button, tracker, app, .. } = &self.phase else { return (false, Vec::new()) };
        if !tracker.started() {
            return (false, Vec::new());
        }
        let (button, app) = (*button, app.clone());
        self.phase = Phase::Cancelled { button };
        (true, self.cancelled(app))
    }

    fn cancelled(&self, app: Option<String>) -> Vec<Effect> {
        let mut out =
            vec![Effect::Report(Report { outcome: Outcome::Cancelled, flow_id: None, gesture: String::new(), app, reason: None })];
        if self.settings.trail {
            out.push(Effect::TrailEnd { label: String::new(), ok: false });
        }
        out
    }

    /// A button went up.
    pub fn up(&mut self, button: MouseButton) -> Step {
        match std::mem::replace(&mut self.phase, Phase::Idle) {
            Phase::Idle => (false, Vec::new()),
            Phase::Tracking { button: held, origin: (x, y), tracker, candidates, app, .. } if held == button => {
                if !tracker.started() {
                    return (true, vec![Effect::ReplayClick { button, x, y }]);
                }
                let r = tracker.finish();
                let hit = candidates
                    .iter()
                    .map(|&i| &self.bindings[i])
                    .filter(|b| r.matches(&b.directions, b.diagonals))
                    .min_by_key(|b| u8::from(b.app.is_none()));
                let drawn = if hit.is_some_and(|b| b.diagonals) || (hit.is_none() && r.four.is_empty()) { &r.eight } else { &r.four };
                let label = if r.overflow { String::new() } else { arrows(drawn) };
                let mut out = Vec::new();
                match hit {
                    Some(b) => {
                        out.push(Effect::Fire(b.flow_id.clone()));
                        out.push(Effect::Report(Report {
                            outcome: Outcome::Fired,
                            flow_id: Some(b.flow_id.clone()),
                            gesture: label.clone(),
                            app,
                            reason: None,
                        }));
                        if self.settings.trail {
                            out.push(Effect::TrailEnd { label, ok: true });
                        }
                    }
                    None => {
                        // Nothing uses this path: the app gets its click (e.g. the context menu) after all,
                        // where the button was pressed.
                        out.push(Effect::ReplayClick { button, x, y });
                        out.push(Effect::Report(Report {
                            outcome: Outcome::Unmatched,
                            flow_id: None,
                            gesture: label.clone(),
                            app,
                            reason: None,
                        }));
                        if self.settings.trail {
                            out.push(Effect::TrailEnd { label, ok: false });
                        }
                    }
                }
                (true, out)
            }
            Phase::Cancelled { button: held } if held == button => (true, Vec::new()),
            Phase::Replaying { button: held, .. } if held == button => {
                self.phase = Phase::Replaying { button, up_pending: true };
                (true, Vec::new())
            }
            Phase::PassThrough { button: held } if held == button => (false, Vec::new()),
            other => {
                self.phase = other;
                (false, Vec::new())
            }
        }
    }

    /// The replayed press was sent: a release that arrived meanwhile follows it now.
    pub fn down_replayed(&mut self) -> Vec<Effect> {
        match self.phase {
            Phase::Replaying { button, up_pending: true } => {
                self.phase = Phase::Idle;
                vec![Effect::ReplayUp(button)]
            }
            Phase::Replaying { button, up_pending: false } => {
                self.phase = Phase::PassThrough { button };
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    /// Timers: a still press becomes an ordinary press; an endless gesture is abandoned.
    pub fn tick(&mut self, now: u64) -> Vec<Effect> {
        let Phase::Tracking { button, tracker, since, app, .. } = &self.phase else { return Vec::new() };
        let elapsed = now.saturating_sub(*since);
        if !tracker.started() && elapsed >= HOLD_MS {
            let button = *button;
            self.phase = Phase::Replaying { button, up_pending: false };
            return vec![Effect::ReplayDown(button)];
        }
        if tracker.started() && elapsed >= MAX_GESTURE_MS {
            let (button, app) = (*button, app.clone());
            self.phase = Phase::Cancelled { button };
            return self.cancelled(app);
        }
        Vec::new()
    }

    /// Drops whatever is in progress (gestures turned off, app exiting). Returns the work to
    /// leave the app consistent: a held-back press is released as a click.
    pub fn reset(&mut self) -> Vec<Effect> {
        let mut out = Vec::new();
        match &self.phase {
            Phase::Tracking { button, origin: (x, y), tracker, .. } => {
                // The release will not be tracked any more: give the whole click back now.
                out.push(Effect::ReplayClick { button: *button, x: *x, y: *y });
                if tracker.started() && self.settings.trail {
                    out.push(Effect::TrailEnd { label: String::new(), ok: false });
                }
            }
            // The physical release was swallowed while the press was being re-sent; `down_replayed`
            // would have sent it, but finds nothing to do once the machine is idle. Without this the
            // button would stay down in the app. The worker runs effects in order, so the release
            // always follows the re-sent press.
            Phase::Replaying { button, up_pending: true } => out.push(Effect::ReplayUp(*button)),
            _ => {}
        }
        self.phase = Phase::Idle;
        out
    }
}

/// Bindings that are the same input as an earlier one (same button, modifiers, strokes and app):
/// `(kept flow, dropped flow)`. A gesture for one app and the same gesture everywhere do not
/// conflict: in that app the app's binding wins.
pub fn conflicts(bindings: &[Binding]) -> Vec<(String, String)> {
    let mut seen: std::collections::HashMap<String, &str> = std::collections::HashMap::new();
    let mut out = Vec::new();
    for b in bindings {
        match seen.get(&b.key()) {
            Some(first) => out.push(((*first).to_owned(), b.flow_id.clone())),
            None => {
                seen.insert(b.key(), &b.flow_id);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::Direction::{Down, DownRight, Left, Right, Up, UpLeft, UpRight};
    use super::*;

    /// Points every 3 px along straight legs (same as the TypeScript test helper).
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss)]
    fn path(start: (f64, f64), legs: &[(f64, f64)]) -> Vec<(i32, i32)> {
        let mut out = vec![(start.0.round() as i32, start.1.round() as i32)];
        let (mut x, mut y) = start;
        for &(dx, dy) in legs {
            let n = ((dx.hypot(dy) / 3.0).ceil() as usize).max(1);
            for i in 1..=n {
                let t = i as f64 / n as f64;
                out.push(((x + dx * t).round() as i32, (y + dy * t).round() as i32));
            }
            x += dx;
            y += dy;
        }
        out
    }

    #[test]
    fn a_small_wobble_is_a_click() {
        let r = recognize(&path((500.0, 500.0), &[(6.0, 3.0), (-4.0, 5.0)]), 1.0);
        assert!(!r.started);
        assert!(r.four.is_empty());
    }

    #[test]
    fn single_and_multi_stroke_gestures() {
        assert_eq!(recognize(&path((0.0, 0.0), &[(120.0, 0.0)]), 1.0).four, vec![Right]);
        assert_eq!(recognize(&path((0.0, 0.0), &[(0.0, -120.0)]), 1.0).four, vec![Up]);
        assert_eq!(recognize(&path((0.0, 0.0), &[(0.0, 100.0), (100.0, 0.0)]), 1.0).four, vec![Down, Right]);
        assert_eq!(recognize(&path((0.0, 0.0), &[(-90.0, 0.0), (0.0, 90.0), (90.0, 0.0)]), 1.0).four, vec![Left, Down, Right]);
    }

    #[test]
    fn slanted_strokes_and_a_flick_at_release() {
        assert_eq!(recognize(&path((0.0, 0.0), &[(120.0, 30.0)]), 1.0).four, vec![Right]);
        assert_eq!(recognize(&path((0.0, 0.0), &[(0.0, -100.0), (100.0, 0.0), (-10.0, 4.0)]), 1.0).four, vec![Up, Right]);
    }

    #[test]
    fn diagonals_only_in_eight_direction_mode() {
        let r = recognize(&path((0.0, 0.0), &[(90.0, 90.0)]), 1.0);
        assert_eq!(r.eight, vec![DownRight]);
        assert!(r.four.is_empty());
        assert!(r.matches(&[DownRight], true));
        assert!(!r.matches(&[Down], false));
        assert_eq!(recognize(&path((0.0, 0.0), &[(-80.0, -80.0), (80.0, -80.0)]), 1.0).eight, vec![UpLeft, UpRight]);
    }

    #[test]
    fn scribbles_are_not_gestures() {
        let mut legs = vec![(0.0, 60.0)];
        for i in 0..12 {
            legs.push(if i % 2 == 1 { (-60.0, 0.0) } else { (60.0, 0.0) });
        }
        let r = recognize(&path((0.0, 0.0), &legs), 1.0);
        assert!(r.overflow);
        assert!(!r.matches(&[Down, Right], false));
    }

    #[test]
    fn thresholds_scale_with_the_display() {
        assert!(recognize(&path((0.0, 0.0), &[(24.0, 0.0)]), 1.0).started);
        assert!(!recognize(&path((0.0, 0.0), &[(24.0, 0.0)]), 2.0).started);
        assert_eq!(recognize(&path((0.0, 0.0), &[(240.0, 0.0)]), 2.0).four, vec![Right]);
    }

    #[test]
    fn sensitivity_scales_the_thresholds() {
        assert_eq!(
            serde_json::from_str::<GestureSettings>("{\"sensitivity\":\"high\"}").map(|g| g.sensitivity).ok(),
            Some(Sensitivity::High)
        );
        assert_eq!(serde_json::from_str::<GestureSettings>("{}").map(|g| g.sensitivity).ok(), Some(Sensitivity::Normal));
        // 14 px: below the normal start distance (16), above the high-sensitivity one (11.2).
        let started = |sensitivity: Sensitivity| {
            let mut m = Machine::new(vec![bind("a", &[Right], None)], GestureSettings { sensitivity, ..GestureSettings::default() });
            let _ = m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0);
            !m.moved(14, 0).is_empty()
        };
        assert!(!started(Sensitivity::Normal));
        assert!(started(Sensitivity::High));
        assert!(!started(Sensitivity::Low));
    }

    #[test]
    fn matches_exactly() {
        let r = recognize(&path((0.0, 0.0), &[(0.0, 100.0), (100.0, 0.0)]), 1.0);
        assert!(r.matches(&[Down, Right], false));
        assert!(!r.matches(&[Down], false));
        assert_eq!(arrows(&r.four), "↓→");
    }

    #[test]
    fn directions_use_the_web_names() {
        assert_eq!(serde_json::to_string(&UpLeft).ok().as_deref(), Some("\"upLeft\""));
        assert_eq!(serde_json::from_str::<Direction>("\"downRight\"").ok(), Some(DownRight));
    }

    fn bind(id: &str, dirs: &[Direction], app: Option<&str>) -> Binding {
        Binding::new(id, MouseButton::Right, &[], dirs.to_vec(), dirs.iter().any(|d| d.is_diagonal()), app)
    }

    fn feed(m: &mut Machine, pts: &[(i32, i32)]) {
        for &(x, y) in &pts[1..] {
            let _ = m.moved(x, y);
        }
    }

    fn target(app: &str) -> Target {
        Target { app: Some(app.to_owned()), ..Target::default() }
    }

    #[test]
    fn a_click_is_replayed_and_a_gesture_fires() {
        let mut m = Machine::new(vec![bind("down-right", &[Down, Right], None)], GestureSettings::default());
        assert_eq!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("notepad.exe"), 0), (true, vec![]));
        assert_eq!(m.up(MouseButton::Right), (true, vec![Effect::ReplayClick { button: MouseButton::Right, x: 0, y: 0 }]));

        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("notepad.exe"), 10).0);
        feed(&mut m, &path((0.0, 0.0), &[(0.0, 100.0), (100.0, 0.0)]));
        let (swallow, fx) = m.up(MouseButton::Right);
        assert!(swallow);
        assert_eq!(fx[0], Effect::Fire("down-right".into()));
        assert!(matches!(&fx[1], Effect::Report(r) if r.outcome == Outcome::Fired && r.gesture == "↓→"));
        assert!(matches!(&fx[2], Effect::TrailEnd { ok: true, .. }));
        assert!(!m.busy());
    }

    #[test]
    fn presses_nobody_uses_pass_through() {
        let mut m = Machine::new(vec![bind("a", &[Right], Some("chrome"))], GestureSettings::default());
        // Wrong button, extra modifier, other app, the left button.
        assert!(!m.down(MouseButton::Middle, &[], 0, 0, 1.0, &target("chrome.exe"), 0).0);
        assert!(!m.down(MouseButton::Right, &[Modifier::Ctrl], 0, 0, 1.0, &target("chrome.exe"), 0).0);
        assert!(!m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("notepad.exe"), 0).0);
        assert!(!m.down(MouseButton::Left, &[], 0, 0, 1.0, &target("chrome.exe"), 0).0);
        assert!(!m.up(MouseButton::Right).0);
        // App names compare like Windows does.
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target(r"C:\Program Files\Google\CHROME.EXE"), 0).0);
    }

    #[test]
    fn modifiers_must_match_exactly_in_any_order() {
        let b = Binding::new("m", MouseButton::Right, &[Modifier::Shift, Modifier::Ctrl], vec![Up], false, None);
        let mut m = Machine::new(vec![b], GestureSettings::default());
        assert!(!m.down(MouseButton::Right, &[Modifier::Ctrl], 0, 0, 1.0, &Target::default(), 0).0);
        assert!(m.down(MouseButton::Right, &[Modifier::Ctrl, Modifier::Shift, Modifier::Ctrl], 0, 0, 1.0, &Target::default(), 0).0);
    }

    #[test]
    fn unmatched_gestures_give_the_click_back() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 20, 30, 1.0, &Target::default(), 0).0);
        feed(&mut m, &path((20.0, 30.0), &[(100.0, 0.0)]));
        let (swallow, fx) = m.up(MouseButton::Right);
        assert!(swallow);
        // At the press point, not where the stroke ended.
        assert_eq!(fx[0], Effect::ReplayClick { button: MouseButton::Right, x: 20, y: 30 });
        assert!(matches!(&fx[1], Effect::Report(r) if r.outcome == Outcome::Unmatched && r.gesture == "→"));
    }

    #[test]
    fn the_app_binding_wins_over_the_global_one() {
        let mut m = Machine::new(vec![bind("global", &[Left], None), bind("app", &[Left], Some("Code.exe"))], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("code.exe"), 0).0);
        feed(&mut m, &path((0.0, 0.0), &[(-100.0, 0.0)]));
        assert_eq!(m.up(MouseButton::Right).1[0], Effect::Fire("app".into()));
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("notepad.exe"), 0).0);
        feed(&mut m, &path((0.0, 0.0), &[(-100.0, 0.0)]));
        assert_eq!(m.up(MouseButton::Right).1[0], Effect::Fire("global".into()));
    }

    #[test]
    fn excluded_fullscreen_elevated_and_own_windows_are_left_alone() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        let (swallow, fx) = m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("mstsc.exe"), 0);
        assert!(!swallow);
        assert!(matches!(&fx[0], Effect::Report(r) if r.reason == Some(SkipReason::Excluded)));
        // The same skip is reported once, not on every click.
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &target("mstsc.exe"), 1000).1.is_empty());
        let fs = Target { fullscreen: true, ..target("game.exe") };
        assert!(!m.down(MouseButton::Right, &[], 0, 0, 1.0, &fs, 0).0);
        let el = Target { elevated: true, ..target("regedit.exe") };
        assert!(
            matches!(&m.down(MouseButton::Right, &[], 0, 0, 1.0, &el, 0).1[0], Effect::Report(r) if r.reason == Some(SkipReason::Elevated))
        );
        let own = Target { own: true, ..target("AutoFlow.exe") };
        assert_eq!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &own, 0), (false, vec![]));
        // Full-screen apps are fine when the setting is off.
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings { skip_fullscreen: false, ..GestureSettings::default() });
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &fs, 0).0);
        // And nothing at all when gestures are off.
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings { enabled: false, ..GestureSettings::default() });
        assert!(!m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
    }

    #[test]
    fn a_still_press_becomes_an_ordinary_press() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 100).0);
        assert!(m.tick(100 + HOLD_MS - 1).is_empty());
        assert_eq!(m.tick(100 + HOLD_MS), vec![Effect::ReplayDown(MouseButton::Right)]);
        // The press is sent, then the user lets go: the release goes straight to the app.
        assert!(m.down_replayed().is_empty());
        assert_eq!(m.up(MouseButton::Right), (false, vec![]));
        assert!(!m.busy());
        // Released while the press was still being sent: the release waits and follows it.
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
        let _ = m.tick(HOLD_MS);
        assert_eq!(m.up(MouseButton::Right), (true, vec![]));
        assert_eq!(m.down_replayed(), vec![Effect::ReplayUp(MouseButton::Right)]);
        assert!(!m.busy());
    }

    #[test]
    fn escape_and_timeouts_cancel_without_a_click() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
        assert!(!m.escape().0, "Esc before the gesture started is the app's");
        feed(&mut m, &path((0.0, 0.0), &[(0.0, -100.0)]));
        assert!(m.escape().0);
        assert_eq!(m.up(MouseButton::Right), (true, vec![]));

        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
        feed(&mut m, &path((0.0, 0.0), &[(0.0, -100.0)]));
        assert!(matches!(&m.tick(MAX_GESTURE_MS)[0], Effect::Report(r) if r.outcome == Outcome::Cancelled));
        assert_eq!(m.up(MouseButton::Right), (true, vec![]));
    }

    #[test]
    fn other_buttons_and_lost_releases() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
        assert!(!m.down(MouseButton::Left, &[], 0, 0, 1.0, &Target::default(), 0).0);
        assert!(!m.up(MouseButton::Left).0);
        assert!(m.busy());
        // The right release was lost (e.g. a secure desktop took it): the next press starts afresh.
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 9000).0);
        assert_eq!(m.up(MouseButton::Right), (true, vec![Effect::ReplayClick { button: MouseButton::Right, x: 0, y: 0 }]));
    }

    #[test]
    fn the_trail_follows_only_a_started_gesture() {
        let mut m = Machine::new(vec![bind("a", &[Right], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 10, 10, 1.0, &Target::default(), 0).0);
        assert!(m.moved(15, 10).is_empty());
        let fx = m.moved(40, 10);
        assert_eq!(fx[0], Effect::TrailBegin(10, 10));
        assert_eq!(fx.last(), Some(&Effect::TrailPoint(40, 10)));
        assert_eq!(m.moved(50, 10), vec![Effect::TrailPoint(50, 10)]);
        let mut quiet = Machine::new(vec![bind("a", &[Right], None)], GestureSettings { trail: false, ..GestureSettings::default() });
        assert!(quiet.down(MouseButton::Right, &[], 10, 10, 1.0, &Target::default(), 0).0);
        assert!(quiet.moved(60, 10).is_empty());
    }

    #[test]
    fn reconfiguring_mid_press_never_fires_a_stale_binding() {
        // A press that is not a gesture yet becomes an ordinary press; its release follows it.
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 0, 0, 1.0, &Target::default(), 0).0);
        assert_eq!(m.configure(vec![], GestureSettings::default()), vec![Effect::ReplayDown(MouseButton::Right)]);
        assert!(m.down_replayed().is_empty());
        assert_eq!(m.up(MouseButton::Right), (false, vec![]));
        assert!(!m.busy());

        // A gesture being drawn ends: the click goes back at the press point, the release is swallowed.
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 5, 300, 1.0, &Target::default(), 0).0);
        feed(&mut m, &path((5.0, 300.0), &[(0.0, -100.0)]));
        let fx = m.configure(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert_eq!(fx[0], Effect::ReplayClick { button: MouseButton::Right, x: 5, y: 300 });
        assert!(matches!(&fx[1], Effect::TrailEnd { ok: false, .. }));
        assert_eq!(m.up(MouseButton::Right), (true, vec![]));
        assert!(!m.busy());
    }

    #[test]
    fn reset_gives_a_held_back_press_back_as_a_click() {
        let mut m = Machine::new(vec![bind("a", &[Up], None)], GestureSettings::default());
        assert!(m.down(MouseButton::Right, &[], 7, 8, 1.0, &Target::default(), 0).0);
        assert_eq!(m.reset(), vec![Effect::ReplayClick { button: MouseButton::Right, x: 7, y: 8 }]);
        assert!(!m.busy());

        assert!(m.down(MouseButton::Right, &[], 7, 8, 1.0, &Target::default(), 0).0);
        feed(&mut m, &path((7.0, 8.0), &[(0.0, 100.0)]));
        let fx = m.reset();
        assert_eq!(fx[0], Effect::ReplayClick { button: MouseButton::Right, x: 7, y: 8 });
        assert!(matches!(&fx[1], Effect::TrailEnd { ok: false, .. }));
        assert!(!m.busy());
        assert!(m.reset().is_empty());

        // Released while a still press was being re-sent, then reset (gestures turned off): the
        // swallowed release must still reach the app, or the button stays down.
        assert!(m.down(MouseButton::Right, &[], 7, 8, 1.0, &Target::default(), 0).0);
        assert_eq!(m.tick(HOLD_MS), vec![Effect::ReplayDown(MouseButton::Right)]);
        assert_eq!(m.up(MouseButton::Right), (true, vec![]));
        assert_eq!(m.reset(), vec![Effect::ReplayUp(MouseButton::Right)]);
        assert!(m.down_replayed().is_empty());
        assert!(!m.busy());
        // Still held when reset: its own release passes through later, nothing to send now.
        assert!(m.down(MouseButton::Right, &[], 7, 8, 1.0, &Target::default(), 0).0);
        let _ = m.tick(HOLD_MS);
        assert!(m.reset().is_empty());
    }

    #[test]
    fn duplicate_bindings_are_conflicts() {
        let list = vec![
            bind("a", &[Down, Right], None),
            bind("b", &[Down, Right], None),
            bind("c", &[Down, Right], Some("code.exe")),
            bind("d", &[Down, Right], Some("Code")),
            Binding::new("e", MouseButton::Middle, &[], vec![Down, Right], false, None),
        ];
        assert_eq!(conflicts(&list), vec![("a".to_owned(), "b".to_owned()), ("c".to_owned(), "d".to_owned())]);
        let s: GestureSettings = serde_json::from_str(r#"{"enabled":false}"#).unwrap_or_default();
        assert!(!s.enabled && s.trail && s.excluded_apps.len() == DEFAULT_EXCLUDED_APPS.len());
    }
}
