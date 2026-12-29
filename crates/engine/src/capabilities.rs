//! Platform capability matrix — mirrors `packages/core/src/capabilities.ts`.
//!
//! Unsupported steps are blocked before a run starts, never silently skipped.

use crate::schema::{walk_steps, ClipboardOp, Platform, Step, StepKind, Target};
use serde::{Deserialize, Serialize};

/// Support level of a step on a platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Support {
    /// Fully supported.
    Supported,
    /// Works with caveats.
    Limited,
    /// Cannot run.
    Unsupported,
}

/// Support level plus the i18n key that explains it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CapabilityNote {
    /// Level.
    pub support: Support,
    /// i18n key.
    pub note_key: Option<&'static str>,
}

const S: CapabilityNote = CapabilityNote { support: Support::Supported, note_key: None };
const fn l(k: &'static str) -> CapabilityNote {
    CapabilityNote { support: Support::Limited, note_key: Some(k) }
}
const fn u(k: &'static str) -> CapabilityNote {
    CapabilityNote { support: Support::Unsupported, note_key: Some(k) }
}

/// `STEP_CAPABILITIES[type][platform]`.
pub fn step_capability(step_type: &str, platform: Platform) -> CapabilityNote {
    let row: [CapabilityNote; 3] = match step_type {
        "click" => [S, l("cap.click.android"), l("cap.sandbox")],
        "move" => [S, u("cap.move.android"), l("cap.sandbox")],
        "drag" => [S, S, l("cap.sandbox")],
        "scroll" => [S, l("cap.scroll.android"), l("cap.sandbox")],
        "key" => [S, l("cap.key.android"), l("cap.sandbox")],
        "type" => [S, l("cap.type.android"), l("cap.sandbox")],
        "clipboard" => [S, l("cap.clipboard.android"), l("cap.clipboard.web")],
        "launchApp" => [S, S, u("cap.launchApp.web")],
        "window" => [S, u("cap.window.android"), u("cap.native")],
        "androidGlobal" => [u("cap.androidOnly"), l("cap.androidGlobal"), l("cap.sandbox")],
        "http" => [S, S, l("cap.http.web")],
        "file" => [S, l("cap.file.android"), u("cap.native")],
        "ocr" => [S, l("cap.ocr.android"), u("cap.native")],
        "findImage" => [S, l("cap.findImage.android"), u("cap.native")],
        "pixelCheck" | "waitForPixel" | "matchScene" => [S, l("cap.screenProbe.android"), l("cap.sandbox")],
        "switchProfile" => [S, l("cap.switchProfile.android"), u("cap.native")],
        _ => [S, S, S],
    };
    match platform {
        Platform::Windows => row[0],
        Platform::Android => row[1],
        Platform::Web => row[2],
    }
}

/// `TRIGGER_CAPABILITIES[type][platform]`.
pub fn trigger_capability(trigger_type: &str, platform: Platform) -> CapabilityNote {
    let row: [CapabilityNote; 3] = match trigger_type {
        "hotkey" => [S, l("cap.hotkey.android"), u("cap.native")],
        "schedule" => [S, l("cap.schedule.android"), u("cap.native")],
        "appEvent" => [S, l("cap.appEvent.android"), u("cap.native")],
        "deviceEvent" => [l("cap.deviceEvent.windows"), l("cap.deviceEvent.android"), u("cap.native")],
        "location" => [u("cap.location.windows"), l("cap.location.android"), u("cap.native")],
        "notification" => [u("cap.notification.windows"), l("cap.notification.android"), u("cap.native")],
        "gesture" => [S, u("cap.gesture"), u("cap.gesture")],
        _ => [S, S, S],
    };
    match platform {
        Platform::Windows => row[0],
        Platform::Android => row[1],
        Platform::Web => row[2],
    }
}

/// `CONDITION_PROBE_CAPABILITY`: scene / pixel conditions read the screen, which Android cannot.
pub fn condition_probe_capability(platform: Platform) -> CapabilityNote {
    match platform {
        Platform::Windows => S,
        Platform::Android => l("cap.screenProbe.android"),
        Platform::Web => l("cap.sandbox"),
    }
}

/// `targetSupport()`.
pub fn target_support(t: &Target, platform: Platform) -> CapabilityNote {
    match (t, platform) {
        (Target::Element { .. }, Platform::Web) => u("cap.element.web"),
        (Target::Image(_) | Target::Near { .. }, Platform::Web) => u("cap.native"),
        (Target::Current, Platform::Android) => u("cap.current.android"),
        _ => S,
    }
}

/// The step's own expressions: conditions, values, calculated places and what is written in `{{ }}` (`stepExpressions`).
pub fn step_expressions(s: &Step) -> Vec<&str> {
    let mut out: Vec<&str> = s.condition().map(|c| c.expr.as_str()).into_iter().collect();
    for t in s.targets() {
        if let Target::Calc { x, y, .. } = t {
            out.extend([x.as_str(), y.as_str()]);
        }
    }
    let texts: Vec<&str> = match &s.kind {
        StepKind::SetVar { value: e, .. } | StepKind::ForEach { list: e, .. } => {
            out.push(e);
            Vec::new()
        }
        StepKind::Type { text: t, .. } | StepKind::Log { message: t, .. } | StepKind::Confirm { message: t, .. } => vec![t],
        StepKind::OpenUrl { url } => vec![url],
        StepKind::Notify { title, body } => vec![title, body],
        StepKind::Clipboard { op: ClipboardOp::Set, value: Some(v), .. } => vec![v],
        StepKind::LaunchApp { args, .. } => args.iter().map(String::as_str).collect(),
        StepKind::Window { match_, .. } => match_.title.as_deref().into_iter().collect(),
        StepKind::Http { url, headers, body, .. } => {
            std::iter::once(url.as_str()).chain(body.as_deref()).chain(headers.values().map(String::as_str)).collect()
        }
        StepKind::File { path, dest, content, .. } => {
            std::iter::once(path.as_str()).chain(dest.as_deref()).chain(content.as_deref()).collect()
        }
        _ => Vec::new(),
    };
    out.extend(texts.into_iter().flat_map(crate::expr::placeholders));
    out
}

/// `windowActive()` and `windowOpen()` in a step's expressions (`windowSupport`): Android only tells which app is in
/// front, the browser neither.
fn window_support(s: &Step, platform: Platform) -> CapabilityNote {
    let calls = |name: &str| step_expressions(s).iter().any(|e| crate::expr::calls_function(e, name));
    match platform {
        Platform::Android if calls("windowOpen") => u("cap.windowOpen.android"),
        Platform::Web if calls("windowOpen") || calls("windowActive") => l("cap.sandbox"),
        _ => S,
    }
}

/// An enabled step that is not fully supported on a platform.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatIssue {
    /// Step id.
    pub step_id: String,
    /// Step type.
    pub step_type: String,
    /// Level.
    pub support: Support,
    /// i18n key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_key: Option<String>,
}

/// Lists every enabled step that is not fully supported on the platform.
pub fn compatibility(steps: &[Step], platform: Platform) -> Vec<CompatIssue> {
    let mut out = Vec::new();
    walk_steps(steps, &mut |s, _, _| {
        if s.is_disabled() {
            return;
        }
        let mut worst = step_capability(s.type_name(), platform);
        for t in s.targets() {
            let tc = target_support(t, platform);
            if tc.support > worst.support {
                worst = tc;
            }
        }
        if s.condition().is_some_and(crate::schema::Condition::probes_screen) {
            let pc = condition_probe_capability(platform);
            if pc.support > worst.support {
                worst = pc;
            }
        }
        let w = window_support(s, platform);
        if w.support > worst.support {
            worst = w;
        }
        if worst.support != Support::Supported {
            out.push(CompatIssue {
                step_id: s.id.clone(),
                step_type: s.type_name().to_owned(),
                support: worst.support,
                note_key: worst.note_key.map(str::to_owned),
            });
        }
    });
    out
}

/// True when no enabled step is unsupported.
pub fn is_runnable_on(steps: &[Step], platform: Platform) -> bool {
    !compatibility(steps, platform).iter().any(|i| i.support == Support::Unsupported)
}
