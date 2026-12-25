//! Raw recorded input events — mirrors `RecordedEvent` in `packages/core/src/record.ts`.
//!
//! Native recorders (Windows low-level hooks) stream these to the web app, which turns them
//! into editable steps with `eventsToSteps`. Keys typed into sensitive fields carry
//! `sensitive: true` and a placeholder key, so the real characters never leave the device.

use crate::schema::{ClickLook, Modifier, MouseButton};
use serde::{Deserialize, Serialize};

/// Placeholder printable key used for masked sensitive keystrokes.
pub const MASKED_KEY: &str = "*";

/// One raw input event. `t` is milliseconds since recording started.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[allow(missing_docs)]
pub enum RecordedEvent {
    MouseDown {
        t: u64,
        x: i32,
        y: i32,
        button: MouseButton,
        /// Monitor the event happened on (recorders fill it in so steps become display-relative).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_id: Option<String>,
        /// What was under the pointer, when the recording keeps pictures.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        look: Option<ClickLook>,
        /// Name of the button, menu entry or tab that was clicked.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    MouseUp {
        t: u64,
        x: i32,
        y: i32,
        button: MouseButton,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_id: Option<String>,
    },
    Wheel {
        t: u64,
        dx: i32,
        dy: i32,
        x: i32,
        y: i32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_id: Option<String>,
    },
    KeyDown {
        t: u64,
        key: String,
        modifiers: Vec<Modifier>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sensitive: Option<bool>,
        /// An input method took the key: "hangul" (Korean, `key` is the letter on the key cap) or "other".
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ime: Option<String>,
        /// A dead key: an accent that goes on the next letter.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dead: Option<bool>,
        /// Name of the number pad key, which types the same as one of the top row.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pad: Option<String>,
        /// The window has a Korean, Japanese or Chinese keyboard: a letter key may type another script later.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cjk: Option<bool>,
    },
    KeyUp {
        t: u64,
        key: String,
        modifiers: Vec<Modifier>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sensitive: Option<bool>,
    },
}

impl RecordedEvent {
    /// Timestamp.
    pub fn t(&self) -> u64 {
        match self {
            RecordedEvent::MouseDown { t, .. }
            | RecordedEvent::MouseUp { t, .. }
            | RecordedEvent::Wheel { t, .. }
            | RecordedEvent::KeyDown { t, .. }
            | RecordedEvent::KeyUp { t, .. } => *t,
        }
    }

    /// Replaces the key of a sensitive key event by [`MASKED_KEY`] (printable keys only, so the
    /// web app still sees "typing happened here" and stores a `{{secret:…}}` placeholder).
    #[must_use]
    pub fn masked(self) -> Self {
        match self {
            RecordedEvent::KeyDown { t, key, modifiers, sensitive: Some(true), .. } => RecordedEvent::KeyDown {
                t,
                key: mask_key(key),
                modifiers,
                sensitive: Some(true),
                ime: None,
                dead: None,
                pad: None,
                cjk: None,
            },
            RecordedEvent::KeyUp { t, key, modifiers, sensitive: Some(true) } => {
                RecordedEvent::KeyUp { t, key: mask_key(key), modifiers, sensitive: Some(true) }
            }
            other => other,
        }
    }
}

fn mask_key(key: String) -> String {
    if key.chars().count() == 1 {
        MASKED_KEY.to_owned()
    } else {
        key
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_shape_matches_typescript() {
        let e = RecordedEvent::KeyDown {
            t: 5,
            key: "a".into(),
            modifiers: vec![Modifier::Shift],
            sensitive: Some(true),
            ime: None,
            dead: None,
            pad: None,
            cjk: None,
        }
        .masked();
        assert_eq!(
            serde_json::to_value(&e).expect("serializes"),
            serde_json::json!({"kind":"keyDown","t":5,"key":"*","modifiers":["shift"],"sensitive":true})
        );
        let m = RecordedEvent::MouseUp { t: 1, x: 2, y: 3, button: MouseButton::X1, display_id: None };
        assert_eq!(serde_json::to_value(&m).expect("serializes"), serde_json::json!({"kind":"mouseUp","t":1,"x":2,"y":3,"button":"x1"}));
    }
}
