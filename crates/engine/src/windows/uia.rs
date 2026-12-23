//! UI Automation: password-field detection (recording) and element targets.
//!
//! COM is initialised lazily per thread (MTA). Never call these from a low-level hook callback;
//! UIA calls can block on other processes.

use super::window;
use crate::actions::run_interruptible;
use crate::engine::{BackendError, ErrorCategory, RunControl};
use crate::schema::{ElementSelector, WindowMatch};
use ::windows::core::Interface;
use ::windows::Win32::Foundation::{POINT, RECT};
use ::windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use ::windows::Win32::System::Variant::VARIANT;
use ::windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomation2, IUIAutomationCondition, IUIAutomationElement, PropertyConditionFlags_IgnoreCase,
    PropertyConditionFlags_None, TreeScope_Descendants, UIA_AutomationIdPropertyId, UIA_ControlTypePropertyId, UIA_NamePropertyId,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    GetClassNameW, GetForegroundWindow, GetGUIThreadInfo, GetWindowLongW, GetWindowThreadProcessId, GUITHREADINFO, GWL_STYLE,
};
use std::cell::RefCell;
use std::time::{Duration, Instant};

thread_local! {
    static AUTOMATION: RefCell<Option<IUIAutomation>> = const { RefCell::new(None) };
}

fn automation() -> Result<IUIAutomation, BackendError> {
    AUTOMATION.with(|cell| {
        if let Some(a) = cell.borrow().as_ref() {
            return Ok(a.clone());
        }
        // SAFETY: COM initialisation for this thread; RPC_E_CHANGED_MODE (already STA) is fine.
        let _hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        // SAFETY: creates the in-process UI Automation client object.
        let a: IUIAutomation = unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| BackendError::new(ErrorCategory::Environment, format!("UI Automation is unavailable: {e}")))?;
        *cell.borrow_mut() = Some(a.clone());
        Ok(a)
    })
}

/// How long the password check waits for an app (by default an answer may take up to 20 s).
const FOCUS_TIMEOUT_MS: u32 = 1000;

fn limit_waiting(a: &IUIAutomation) {
    if let Ok(timeouts) = a.cast::<IUIAutomation2>() {
        // SAFETY: COM property writes on a valid interface pointer.
        unsafe {
            let _ignored = timeouts.SetConnectionTimeout(FOCUS_TIMEOUT_MS);
            let _ignored = timeouts.SetTransactionTimeout(FOCUS_TIMEOUT_MS);
        }
    }
}

/// Whether the focused control is a password field (`None` when UIA cannot tell).
///
/// The recorder asks this while it works through the events, so an app that is not responding must not
/// hold it (and "stop recording") up. No answer in time counts as a password field: a key masked for
/// nothing is harmless, a password stored in clear text is not.
pub fn focused_is_password() -> Option<bool> {
    if focused_is_password_box() {
        return Some(true);
    }
    let a = automation().ok()?;
    limit_waiting(&a);
    let asked = Instant::now();
    // SAFETY: COM calls on valid interface pointers.
    let answer = unsafe { a.GetFocusedElement().and_then(|el| el.CurrentIsPassword()) };
    password_answer(answer.ok().map(|b| b.as_bool()), asked.elapsed())
}

/// A classic edit control says it itself, also where UI Automation is not available or wrong.
fn focused_is_password_box() -> bool {
    const ES_PASSWORD: i32 = 0x20;
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    // SAFETY: plain queries with a local buffer.
    unsafe {
        if GetGUIThreadInfo(GetWindowThreadProcessId(GetForegroundWindow(), None), &mut info).is_err() || info.hwndFocus.is_invalid() {
            return false;
        }
        let mut class = [0u16; 64];
        let n = GetClassNameW(info.hwndFocus, &mut class).max(0) as usize;
        // "Edit", "WindowsForms10.EDIT…", "TEdit", "RICHEDIT50W": for other classes the bit means something else.
        String::from_utf16_lossy(&class[..n.min(class.len())]).to_lowercase().contains("edit")
            && GetWindowLongW(info.hwndFocus, GWL_STYLE) & ES_PASSWORD != 0
    }
}

/// A failure after the time limit is an app that did not answer; an immediate one (no focus, a protected window)
/// says nothing about the field.
fn password_answer(answer: Option<bool>, took: Duration) -> Option<bool> {
    answer.or((took >= Duration::from_millis(u64::from(FOCUS_TIMEOUT_MS) * 9 / 10)).then_some(true))
}

/// Controls whose name says what a click on them does. Not list entries, links or text: their names are often the
/// user's own data (a mail subject, a contact), which does not belong into a step's title. Nor tabs: a browser's carry
/// the titles of the pages.
const NAMED_CONTROLS: [i32; 6] = [50000, 50002, 50003, 50011, 50013, 50031];

/// The app took too long to answer: do not ask it again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoAnswer;

/// Name of the button, box or menu entry at a point.
pub fn control_name_at(x: i32, y: i32) -> Result<Option<String>, NoAnswer> {
    let Ok(a) = automation() else { return Ok(None) };
    limit_waiting(&a);
    let asked = Instant::now();
    // SAFETY: COM calls on valid interface pointers.
    let name = unsafe {
        a.ElementFromPoint(POINT { x, y }).ok().and_then(|mut el| {
            // The picture or word on a button is an element of its own: look at what it is on.
            let walker = a.ControlViewWalker().ok()?;
            for _ in 0..3 {
                if el.CurrentControlType().is_ok_and(|t| NAMED_CONTROLS.contains(&t.0)) {
                    return el.CurrentName().ok().map(|n| n.to_string());
                }
                if asked.elapsed() > Duration::from_millis(300) {
                    return None;
                }
                el = walker.GetParentElement(&el).ok()?;
            }
            None
        })
    };
    if asked.elapsed() > Duration::from_millis(700) {
        return Err(NoAnswer);
    }
    Ok(name.and_then(|n| short_name(&n)))
}

/// One line of at most 60 characters. Not the keys of a number pad or an on-screen keyboard ("7", "a"): one after the
/// other they are the PIN or password that was entered.
fn short_name(name: &str) -> Option<String> {
    let one_line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().any(char::is_control) {
        return None;
    }
    let short: String = one_line.chars().take(60).collect();
    let short = short.trim();
    let word = short.chars().any(char::is_alphabetic) && (short.chars().count() > 1 || !short.is_ascii());
    word.then(|| short.to_owned())
}

fn control_type_id(role: &str) -> Option<i32> {
    let r = role.trim().to_ascii_lowercase().replace(['_', '-', ' '], "");
    Some(match r.as_str() {
        "button" => 50000,
        "calendar" => 50001,
        "checkbox" => 50002,
        "combobox" => 50003,
        "edit" | "textbox" | "input" | "textfield" => 50004,
        "hyperlink" | "link" => 50005,
        "image" => 50006,
        "listitem" => 50007,
        "list" => 50008,
        "menu" => 50009,
        "menubar" => 50010,
        "menuitem" => 50011,
        "progressbar" => 50012,
        "radiobutton" | "radio" => 50013,
        "scrollbar" => 50014,
        "slider" => 50015,
        "spinner" => 50016,
        "statusbar" => 50017,
        "tab" => 50018,
        "tabitem" => 50019,
        "text" | "label" => 50020,
        "toolbar" => 50021,
        "tooltip" => 50022,
        "tree" => 50023,
        "treeitem" => 50024,
        "custom" => 50025,
        "group" => 50026,
        "thumb" => 50027,
        "datagrid" | "grid" => 50028,
        "dataitem" | "row" => 50029,
        "document" => 50030,
        "splitbutton" => 50031,
        "window" => 50032,
        "pane" => 50033,
        "header" => 50034,
        "headeritem" => 50035,
        "table" => 50036,
        "titlebar" => 50037,
        "separator" => 50038,
        _ => return None,
    })
}

fn matches(el: &IUIAutomationElement, sel: &ElementSelector, role: Option<i32>) -> bool {
    // SAFETY: COM property reads on a valid element.
    unsafe {
        if let Some(name) = &sel.name {
            match el.CurrentName() {
                Ok(n) if n.to_string().eq_ignore_ascii_case(name) => {}
                _ => return false,
            }
        }
        if let Some(text) = &sel.text {
            match el.CurrentName() {
                Ok(n) if n.to_string().to_lowercase().contains(&text.to_lowercase()) => {}
                _ => return false,
            }
        }
        if let Some(id) = &sel.automation_id {
            match el.CurrentAutomationId() {
                Ok(a) if a == id.as_str() => {}
                _ => return false,
            }
        }
        if let Some(role) = role {
            match el.CurrentControlType() {
                Ok(t) if t.0 == role => {}
                _ => return false,
            }
        }
    }
    true
}

/// The UIA condition that pre-selects the candidates of `sel` on the provider side.
///
/// * `automationId` and the control type are exact comparisons both here and in [`matches`], so the
///   condition selects exactly the elements `matches` accepts on those properties.
/// * `name` is case-insensitive (ASCII) in [`matches`]; UIA's `IgnoreCase` comparison accepts every
///   such pair (and possibly more), so it is only a pre-filter — `matches` re-checks each candidate.
/// * `text` (case-insensitive substring) has no exact UIA equivalent (`MatchSubstring` needs Windows
///   10 1809 and has its own case rules), so it is left to `matches` alone.
///
/// FindAll keeps document order for a filtered search too, so `index` counts the same elements.
/// Without any of the three properties this is the true condition (the full walk).
unsafe fn server_condition(a: &IUIAutomation, sel: &ElementSelector, role: Option<i32>) -> ::windows::core::Result<IUIAutomationCondition> {
    let mut parts: Vec<IUIAutomationCondition> = Vec::new();
    // SAFETY: COM calls on a valid automation object; the VARIANTs outlive each call.
    unsafe {
        if let Some(id) = &sel.automation_id {
            parts.push(a.CreatePropertyConditionEx(
                UIA_AutomationIdPropertyId,
                &VARIANT::from(id.as_str()),
                PropertyConditionFlags_None,
            )?);
        }
        if let Some(role) = role {
            parts.push(a.CreatePropertyConditionEx(UIA_ControlTypePropertyId, &VARIANT::from(role), PropertyConditionFlags_None)?);
        }
        if let Some(name) = &sel.name {
            parts.push(a.CreatePropertyConditionEx(
                UIA_NamePropertyId,
                &VARIANT::from(name.as_str()),
                PropertyConditionFlags_IgnoreCase,
            )?);
        }
        let mut conds = parts.into_iter();
        let Some(first) = conds.next() else { return a.CreateTrueCondition() };
        conds.try_fold(first, |acc, c| a.CreateAndCondition(&acc, &c))
    }
}

/// Finds an element and returns its bounding rectangle (physical pixels).
///
/// The search runs on a helper thread raced against the run's stop signal and the step deadline
/// (like OCR and HTTP): `FindAll` and the per-element property reads are cross-process calls that
/// can take seconds in a large window and cannot be cancelled, so a step timeout or Stop would
/// otherwise wait for the whole tree walk.
pub fn find_element(sel: &ElementSelector, control: &RunControl) -> Result<RECT, BackendError> {
    let sel = sel.clone();
    run_interruptible(control, move || find_element_blocking(&sel))
}

fn find_element_blocking(sel: &ElementSelector) -> Result<RECT, BackendError> {
    let a = automation()?;
    let named = sel.role.as_deref().map(str::trim).filter(|r| !r.is_empty());
    let role = named.and_then(control_type_id);
    // An unknown type beside a name or text is passed over, as ever; on its own the first thing in the window was clicked.
    if let (Some(r), None) = (named, role) {
        if sel.name.is_none() && sel.text.is_none() && sel.automation_id.is_none() {
            return Err(BackendError::new(ErrorCategory::Validation, format!("unknown element type \"{r}\" (button, edit, checkbox…)")));
        }
    }
    let has_window = sel.window.is_some() || sel.app.is_some();
    // SAFETY: COM calls on valid interface pointers; handles come from EnumWindows / the shell.
    unsafe {
        let root = if has_window {
            let w = window::find(&WindowMatch { title: sel.window.clone(), app: sel.app.clone() })
                .ok_or_else(|| BackendError::new(ErrorCategory::Target, "the element's window was not found"))?;
            a.ElementFromHandle(w.hwnd)
        } else {
            a.ElementFromHandle(GetForegroundWindow())
        }
        .map_err(|e| BackendError::new(ErrorCategory::Target, format!("cannot inspect the window: {e}")))?;
        // Server-side filter first: the provider returns only candidates instead of every descendant,
        // which turns a multi-second walk of a large window into one short call. Each element is still
        // checked with `matches` below, so the result is the same as the unfiltered walk. A provider
        // that rejects the condition gets the full walk.
        let all = match server_condition(&a, sel, role).and_then(|cond| root.FindAll(TreeScope_Descendants, &cond)) {
            Ok(found) => found,
            Err(_) => {
                let cond = a.CreateTrueCondition().map_err(|e| BackendError::new(ErrorCategory::Environment, e.to_string()))?;
                root.FindAll(TreeScope_Descendants, &cond)
                    .map_err(|e| BackendError::new(ErrorCategory::Target, format!("cannot list elements: {e}")))?
            }
        };
        let n = all.Length().unwrap_or(0).min(20_000);
        let want = usize::try_from(sel.index.unwrap_or(0)).unwrap_or(0);
        let mut seen = 0usize;
        for i in 0..n {
            let Ok(el) = all.GetElement(i) else { continue };
            if !matches(&el, sel, role) {
                continue;
            }
            if seen == want {
                let r = el.CurrentBoundingRectangle().map_err(|e| BackendError::new(ErrorCategory::Target, e.to_string()))?;
                if r.right <= r.left || r.bottom <= r.top {
                    return Err(BackendError::new(ErrorCategory::Target, "the element is not visible"));
                }
                return Ok(r);
            }
            seen += 1;
        }
    }
    Err(BackendError::new(ErrorCategory::Target, "element not found"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_short_single_lines() {
        assert_eq!(short_name("  Save\r\n  as… "), Some("Save as…".into()));
        assert_eq!(short_name(" \n "), None);
        assert_eq!(short_name(&"가".repeat(80)).map(|n| n.chars().count()), Some(60));
    }

    #[test]
    fn an_app_that_does_not_answer_counts_as_a_password_field() {
        let ms = Duration::from_millis;
        assert_eq!(password_answer(None, ms(1000)), Some(true));
        assert_eq!(password_answer(None, ms(3)), None);
        assert_eq!(password_answer(Some(false), ms(990)), Some(false));
        assert_eq!(password_answer(Some(true), ms(2)), Some(true));
    }
}
