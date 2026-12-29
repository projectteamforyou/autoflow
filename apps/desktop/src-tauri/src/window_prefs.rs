//! Window behaviour the user chooses in Settings → Window: what the close button does, whether
//! minimizing hides to the tray, and "always on top". Stored by the app in
//! `<app data>/window.json` so it applies from the first frame (before the web app has loaded), and
//! the tray menu texts in the user's language so the tray reads right from start-up.

use serde::{Deserialize, Serialize};
use std::path::Path;

/// What the window's close button (X) does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum CloseAction {
    /// Hide the window; AutoFlow, its hotkeys and schedules keep running in the tray.
    #[default]
    Tray,
    /// Quit AutoFlow (running flows are stopped first).
    Quit,
}

/// Texts of the tray menu, dialogs and notices, in the app's language. Missing ones fall back to English.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrayLabels {
    /// "Show AutoFlow".
    pub show: String,
    /// "Hide AutoFlow".
    pub hide: String,
    /// "Always on top".
    pub always_on_top: String,
    /// "Halt all runs ({hotkey})" — `{hotkey}` is replaced by the emergency stop.
    pub halt: String,
    /// "Quit AutoFlow".
    pub quit: String,
    /// Title of the one-time notice after the first close to the tray.
    pub still_running: String,
    /// Body of that notice.
    pub still_running_body: String,
    /// Name of the emergency stop in "already used by …".
    pub halt_name: String,
    /// Question before a flow started by a key runs risky steps: `{name}`, `{score}` (of 100), `{what}`.
    pub approve_risk: String,
    /// Question when the screen is not the recorded one: `{name}`, `{recorded}`, `{current}`.
    pub approve_screen: String,
    /// Question when a monitor is missing: `{display}`.
    pub approve_display: String,
    /// Title of the notice about a failed run: `{name}`.
    pub failed: String,
    /// Title of the notice about a run that did not start: `{name}`.
    pub not_started: String,
    /// The same when the flow is not known.
    pub some_not_started: String,
    /// The app does not have the flow that a key should start.
    pub unknown_flow: String,
    /// Why a schedule does not start.
    pub still_paused: String,
    /// Why a schedule with risky steps fails.
    pub not_approved: String,
    /// A hotkey Windows refused: `{hotkey}`.
    pub key_taken: String,
    /// A hotkey another flow has: `{hotkey}`, `{name}`.
    pub key_used_by: String,
    /// The same key to pause and to stop: `{hotkey}`.
    pub key_used_twice: String,
    /// Title of the notice when a recording has reached its limit.
    pub recording_full: String,
    /// Body of that notice.
    pub recording_full_body: String,
    /// The submenu with the favourite flows.
    pub run: String,
    /// Check item that suspends hotkeys, gestures, schedules and key mappings.
    pub suspend: String,
    /// What risky steps use, by permission key (`perm.input`).
    pub permissions: std::collections::BTreeMap<String, String>,
}

impl Default for TrayLabels {
    fn default() -> Self {
        Self {
            show: "Show AutoFlow".into(),
            hide: "Hide AutoFlow".into(),
            always_on_top: "Always on top".into(),
            halt: "Halt all runs ({hotkey})".into(),
            quit: "Quit AutoFlow".into(),
            still_running: "AutoFlow is still running".into(),
            still_running_body: "Hotkeys and schedules keep working. Open it again from the tray icon, or choose what the close button does in Settings → Window.".into(),
            halt_name: "Emergency stop".into(),
            approve_risk: "“{name}” includes steps that need your approval (risk score {score}/100).\n\nIt uses: {what}.\n\nRun it now?".into(),
            approve_screen: "“{name}” was recorded on a {recorded} screen but this screen is {current}. Clicks may land in the wrong place.\n\nRun anyway?".into(),
            approve_display: "Display {display} is not connected. Use the primary display instead?".into(),
            failed: "“{name}” failed".into(),
            not_started: "“{name}” could not start".into(),
            some_not_started: "A flow could not start".into(),
            unknown_flow: "The flow was not found. Open AutoFlow so it can update its flows.".into(),
            still_paused: "Its previous run is still paused. Resume or stop it in AutoFlow.".into(),
            not_approved: "Its steps need your approval. Run it once in AutoFlow and approve it.".into(),
            key_taken: "{hotkey} is already used by Windows or another app".into(),
            key_used_by: "{hotkey} is already used by “{name}”".into(),
            key_used_twice: "{hotkey} stops this flow, so it cannot pause it as well".into(),
            recording_full: "Recording ended".into(),
            recording_full_body: "The longest possible recording is reached. Everything up to now is kept.".into(),
            run: "Run".into(),
            suspend: "Suspend hotkeys and schedules".into(),
            permissions: [
                ("perm.input", "Mouse & keyboard"),
                ("perm.clipboard", "Clipboard"),
                ("perm.apps", "Open apps"),
                ("perm.browser", "Open links"),
                ("perm.windows", "Windows"),
                ("perm.network", "Internet"),
                ("perm.files", "Files"),
                ("perm.screen", "Screen reading"),
                ("perm.notifications", "Notifications"),
            ]
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .into(),
        }
    }
}

/// Longest text accepted for one label.
const MAX_LABEL: usize = 400;

/// Fills the `{placeholders}` of a text. What is filled in is not looked through again: a flow may be called "{name}".
pub fn fill(text: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let known = values.iter().find_map(|(k, v)| rest[1..].strip_prefix(k)?.strip_prefix('}').map(|after| (*v, after)));
        if let Some((value, after)) = known {
            out.push_str(value);
            rest = after;
        } else {
            out.push('{');
            rest = &rest[1..];
        }
    }
    out + rest
}

/// A text for a menu item: `&` is doubled because it would mark a menu mnemonic.
pub fn menu_text(text: &str) -> String {
    text.replace('&', "&&")
}

impl TrayLabels {
    /// Replaces each non-empty label of `next`, trimmed and capped; empty ones keep the current text.
    pub fn merge(&mut self, next: &TrayLabels) {
        let pick = |cur: &mut String, new: &str| {
            let t = new.trim();
            if !t.is_empty() {
                *cur = t.chars().take(MAX_LABEL).collect();
            }
        };
        pick(&mut self.show, &next.show);
        pick(&mut self.hide, &next.hide);
        pick(&mut self.always_on_top, &next.always_on_top);
        pick(&mut self.halt, &next.halt);
        pick(&mut self.quit, &next.quit);
        pick(&mut self.still_running, &next.still_running);
        pick(&mut self.still_running_body, &next.still_running_body);
        pick(&mut self.halt_name, &next.halt_name);
        pick(&mut self.approve_risk, &next.approve_risk);
        pick(&mut self.approve_screen, &next.approve_screen);
        pick(&mut self.approve_display, &next.approve_display);
        pick(&mut self.failed, &next.failed);
        pick(&mut self.not_started, &next.not_started);
        pick(&mut self.some_not_started, &next.some_not_started);
        pick(&mut self.unknown_flow, &next.unknown_flow);
        pick(&mut self.still_paused, &next.still_paused);
        pick(&mut self.not_approved, &next.not_approved);
        pick(&mut self.key_taken, &next.key_taken);
        pick(&mut self.key_used_by, &next.key_used_by);
        pick(&mut self.key_used_twice, &next.key_used_twice);
        pick(&mut self.recording_full, &next.recording_full);
        pick(&mut self.recording_full_body, &next.recording_full_body);
        pick(&mut self.run, &next.run);
        pick(&mut self.suspend, &next.suspend);
        for (key, text) in &mut self.permissions {
            pick(text, next.permissions.get(key).map_or("", String::as_str));
        }
    }

    /// The Halt item for `hotkey`.
    pub fn halt_for(&self, hotkey: &str) -> String {
        let text = if self.halt.contains("{hotkey}") { self.halt.replace("{hotkey}", hotkey) } else { format!("{} ({hotkey})", self.halt) };
        menu_text(&text)
    }
}

/// The stored window preferences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowPrefs {
    /// Close button behaviour.
    pub close_action: CloseAction,
    /// Minimizing hides the window to the tray instead of the taskbar.
    pub minimize_to_tray: bool,
    /// The window stays above other windows.
    pub always_on_top: bool,
    /// What the user had copied is put back when a run that used the clipboard ends.
    pub restore_clipboard: bool,
    /// The "still running in the tray" notice was shown once already.
    pub tray_hint_shown: bool,
    /// Tray texts.
    pub labels: TrayLabels,
}

impl Default for WindowPrefs {
    fn default() -> Self {
        Self {
            close_action: CloseAction::Tray,
            minimize_to_tray: false,
            always_on_top: false,
            restore_clipboard: false,
            tray_hint_shown: false,
            labels: TrayLabels::default(),
        }
    }
}

/// What the web app sees and changes (`window_prefs_get` / `window_prefs_set`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicPrefs {
    /// Close button behaviour.
    pub close_action: CloseAction,
    /// Minimize hides to the tray.
    pub minimize_to_tray: bool,
    /// Always on top.
    pub always_on_top: bool,
    /// The clipboard is put back after a run.
    pub restore_clipboard: bool,
}

/// A partial update from `window_prefs_set`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsPatch {
    /// New close behaviour.
    pub close_action: Option<CloseAction>,
    /// New minimize behaviour.
    pub minimize_to_tray: Option<bool>,
    /// New always-on-top state.
    pub always_on_top: Option<bool>,
    /// Put the clipboard back after a run.
    pub restore_clipboard: Option<bool>,
    /// Tray texts in the current language.
    pub labels: Option<TrayLabels>,
}

impl WindowPrefs {
    /// The part the web app shows.
    pub fn public(&self) -> PublicPrefs {
        PublicPrefs {
            close_action: self.close_action,
            minimize_to_tray: self.minimize_to_tray,
            always_on_top: self.always_on_top,
            restore_clipboard: self.restore_clipboard,
        }
    }

    /// Applies `patch`; returns whether anything changed.
    pub fn apply(&mut self, patch: &PrefsPatch) -> bool {
        let before = self.clone();
        if let Some(c) = patch.close_action {
            self.close_action = c;
        }
        if let Some(m) = patch.minimize_to_tray {
            self.minimize_to_tray = m;
        }
        if let Some(a) = patch.always_on_top {
            self.always_on_top = a;
        }
        if let Some(r) = patch.restore_clipboard {
            self.restore_clipboard = r;
        }
        if let Some(l) = &patch.labels {
            self.labels.merge(l);
        }
        *self != before
    }
}

/// Reads the stored preferences; a missing or unreadable file means the defaults.
pub fn load(path: &Path) -> WindowPrefs {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Writes the preferences (temp file + rename, so a crash never leaves half a file).
pub fn save(path: &Path, prefs: &WindowPrefs) -> std::io::Result<()> {
    let json = serde_json::to_vec_pretty(prefs).map_err(std::io::Error::other)?;
    crate::files::replace(path, &path.with_extension("json.tmp"), &json)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn defaults_keep_running_in_the_tray() {
        let p = WindowPrefs::default();
        assert_eq!(p.close_action, CloseAction::Tray);
        assert!(!p.always_on_top && !p.minimize_to_tray && !p.tray_hint_shown);
    }

    #[test]
    fn unknown_or_partial_files_fall_back_field_by_field() {
        let p: WindowPrefs = serde_json::from_str(r#"{"closeAction":"quit","labels":{"show":"보이기"}}"#).unwrap();
        assert_eq!(p.close_action, CloseAction::Quit);
        assert_eq!(p.labels.show, "보이기");
        assert_eq!(p.labels.quit, "Quit AutoFlow");
        assert!(serde_json::from_str::<WindowPrefs>(r#"{"closeAction":"explode"}"#).is_err());
        // A file of 1.5.8: the clipboard is left alone until someone asks for it.
        assert!(!p.restore_clipboard && p.labels.run == "Run");
        let patch: PrefsPatch = serde_json::from_str(r#"{"restoreClipboard":true}"#).unwrap();
        let mut p = p;
        assert!(p.apply(&patch) && !p.apply(&patch) && !p.apply(&PrefsPatch::default()));
        assert_eq!(serde_json::to_value(p.public()).unwrap()["restoreClipboard"], true);
    }

    #[test]
    fn patch_reports_changes_and_ignores_empty_labels() {
        let mut p = WindowPrefs::default();
        assert!(!p.apply(&PrefsPatch::default()));
        assert!(p.apply(&PrefsPatch { always_on_top: Some(true), ..Default::default() }));
        assert!(!p.apply(&PrefsPatch { always_on_top: Some(true), ..Default::default() }));
        let labels = TrayLabels { show: "  ".into(), quit: "종료".into(), ..TrayLabels::default() };
        assert!(p.apply(&PrefsPatch { labels: Some(labels), ..Default::default() }));
        assert_eq!(p.labels.show, "Show AutoFlow");
        assert_eq!(p.labels.quit, "종료");
    }

    #[test]
    fn halt_label_names_the_hotkey_and_escapes_mnemonics() {
        let l = TrayLabels::default();
        assert_eq!(l.halt_for("Ctrl+Alt+Esc"), "Halt all runs (Ctrl+Alt+Esc)");
        let ko = TrayLabels { halt: "모두 중지 & 정지".into(), ..TrayLabels::default() };
        assert_eq!(ko.halt_for("F12"), "모두 중지 && 정지 (F12)");
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = std::env::temp_dir().join(format!("af-winprefs-{}", std::process::id()));
        let path = dir.join("window.json");
        let mut p = WindowPrefs::default();
        p.apply(&PrefsPatch { close_action: Some(CloseAction::Quit), always_on_top: Some(true), ..Default::default() });
        save(&path, &p).unwrap();
        assert_eq!(load(&path), p);
        let _cleaned = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn texts_are_filled_in_once() {
        assert_eq!(fill("{hotkey} is used by “{name}”", &[("hotkey", "F7"), ("name", "{hotkey}")]), "F7 is used by “{hotkey}”");
        assert_eq!(fill("{ {x} {name", &[("name", "a")]), "{ {x} {name");
    }

    #[test]
    fn a_page_of_an_older_version_keeps_the_english_dialogs() {
        let mut l = TrayLabels::default();
        let next: TrayLabels = serde_json::from_str(r#"{"show":"보이기","permissions":{"perm.input":"마우스와 키보드","x":"y"}}"#).unwrap();
        l.merge(&next);
        assert_eq!((l.show.as_str(), l.failed.as_str()), ("보이기", "“{name}” failed"));
        assert_eq!(l.permissions["perm.input"], "마우스와 키보드");
        assert_eq!((l.permissions["perm.files"].as_str(), l.permissions.len()), ("Files", 9));
    }
}
