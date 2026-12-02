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

/// Tray menu and notice texts, in the app's language. Missing ones fall back to English.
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
        }
    }
}

/// Longest text accepted for one label (menu items and notices are short).
const MAX_LABEL: usize = 200;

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
    }

    /// The Halt item for `hotkey`; `&` is doubled because it would mark a menu mnemonic.
    pub fn halt_for(&self, hotkey: &str) -> String {
        let text = if self.halt.contains("{hotkey}") { self.halt.replace("{hotkey}", hotkey) } else { format!("{} ({hotkey})", self.halt) };
        text.replace('&', "&&")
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
    /// Tray texts in the current language.
    pub labels: Option<TrayLabels>,
}

impl WindowPrefs {
    /// The part the web app shows.
    pub fn public(&self) -> PublicPrefs {
        PublicPrefs { close_action: self.close_action, minimize_to_tray: self.minimize_to_tray, always_on_top: self.always_on_top }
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
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_vec_pretty(prefs).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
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
}
