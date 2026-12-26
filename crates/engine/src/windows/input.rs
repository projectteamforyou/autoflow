//! `SendInput` primitives. Every injected event is stamped with [`INJECTED_MARKER`].
//!
//! Anything pressed is released by a guard even when a stop request interrupts a hold or drag,
//! so an aborted run never leaves a mouse button or modifier stuck down.

use super::keymap::{modifier_vk, KeySpec};
use super::{from_wide, screen, INJECTED_MARKER};
use crate::engine::{BackendError, ErrorCategory, RunControl};
use crate::schema::{Modifier, MouseButton};
use ::windows::Win32::Foundation::{HANDLE, POINT};
use ::windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME,
};
use ::windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY,
};
use ::windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetSystemMetrics, SM_SWAPBUTTON};
use std::time::{Duration, Instant};

/// Refuses to inject while the secure desktop (UAC consent, lock screen, Ctrl+Alt+Del) or any
/// other non-default desktop has input focus.
pub fn ensure_default_desktop() -> Result<(), BackendError> {
    let refuse = || {
        BackendError::new(
            ErrorCategory::Permission,
            "the secure desktop (UAC prompt, lock screen or sign-in) is active — AutoFlow never automates it",
        )
    };
    // SAFETY: the desktop handle is closed before returning; buffers are valid for the calls.
    unsafe {
        let desk = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS).map_err(|_| refuse())?;
        let mut buf = [0u16; 64];
        let size = u32::try_from(std::mem::size_of_val(&buf)).unwrap_or(128);
        let named = GetUserObjectInformationW(HANDLE(desk.0), UOI_NAME, Some(buf.as_mut_ptr().cast()), size, None);
        let _closed = CloseDesktop(desk);
        named.map_err(|_| refuse())?;
        if !from_wide(&buf).eq_ignore_ascii_case("Default") {
            return Err(refuse());
        }
    }
    Ok(())
}

fn mouse(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: u32::from_ne_bytes(data.to_ne_bytes()),
                dwFlags: flags,
                time: 0,
                dwExtraInfo: INJECTED_MARKER,
            },
        },
    }
}

fn keybd(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: INJECTED_MARKER } },
    }
}

/// Sends a batch of inputs atomically.
pub fn send(inputs: &[INPUT]) -> Result<(), BackendError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let size = i32::try_from(std::mem::size_of::<INPUT>()).unwrap_or(40);
    // SAFETY: `inputs` is a valid slice of initialised INPUT structures.
    let sent = unsafe { SendInput(inputs, size) };
    if usize::try_from(sent).unwrap_or(0) != inputs.len() {
        return Err(BackendError::new(
            ErrorCategory::Permission,
            "Windows blocked the input (the target app may be running as administrator, or a secure desktop is active)",
        ));
    }
    Ok(())
}

fn key_event(spec: KeySpec, up: bool) -> INPUT {
    // SAFETY: MapVirtualKeyW has no preconditions.
    let scan = unsafe { MapVirtualKeyW(u32::from(spec.vk), MAPVK_VK_TO_VSC) };
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if spec.extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    keybd(spec.vk, u16::try_from(scan).unwrap_or(0), flags)
}

fn implied_modifiers(spec: KeySpec) -> Vec<Modifier> {
    let mut out = Vec::new();
    if spec.implied[0] {
        out.push(Modifier::Shift);
    }
    if spec.implied[1] {
        out.push(Modifier::Ctrl);
    }
    if spec.implied[2] {
        out.push(Modifier::Alt);
    }
    out
}

/// The step's modifiers plus those the layout needs to produce `spec`.
pub fn all_modifiers(spec: KeySpec, modifiers: &[Modifier]) -> Vec<Modifier> {
    let mut mods = modifiers.to_vec();
    for m in implied_modifiers(spec) {
        if !mods.contains(&m) {
            mods.push(m);
        }
    }
    mods
}

/// Presses (down + up) a key with modifiers.
pub fn key_press(spec: KeySpec, modifiers: &[Modifier]) -> Result<(), BackendError> {
    let mods = all_modifiers(spec, modifiers);
    let mut batch: Vec<INPUT> = mods.iter().map(|m| key_event(modifier_vk(*m), false)).collect();
    batch.push(key_event(spec, false));
    batch.push(key_event(spec, true));
    batch.extend(mods.iter().rev().map(|m| key_event(modifier_vk(*m), true)));
    send(&batch)
}

/// Sends only the down (or only the up) transition, modifiers included.
pub fn key_transition(spec: KeySpec, modifiers: &[Modifier], up: bool) -> Result<(), BackendError> {
    let mods = all_modifiers(spec, modifiers);
    let batch: Vec<INPUT> = if up {
        std::iter::once(key_event(spec, true)).chain(mods.iter().rev().map(|m| key_event(modifier_vk(*m), true))).collect()
    } else {
        mods.iter().map(|m| key_event(modifier_vk(*m), false)).chain(std::iter::once(key_event(spec, false))).collect()
    };
    send(&batch)
}

/// Sends a key-up for each of `keys`, in order (releasing keys a run left held down).
pub fn keys_up(keys: &[KeySpec]) -> Result<(), BackendError> {
    send(&keys.iter().map(|k| key_event(*k, true)).collect::<Vec<_>>())
}

/// Sends a key-down for each of `keys`, in order (pressing again what a pause let go of).
pub fn keys_down(keys: &[KeySpec]) -> Result<(), BackendError> {
    send(&keys.iter().map(|k| key_event(*k, false)).collect::<Vec<_>>())
}

/// How long a run waits for the keys of its hotkey to be let go.
const HOTKEY_RELEASE: Duration = Duration::from_millis(5000);
/// Waits until none of `keys`, the modifiers of the hotkey that started the run, is held. The run is faster than the
/// hand that pressed Ctrl+Alt+S: its text arrived as shortcuts, Enter as Ctrl+Enter and clicks as Ctrl+click.
///
/// They are not let go of for the user: Windows would then not see Ctrl+Alt+Esc, the emergency stop, from a hand
/// that still rests on Ctrl+Alt. Keys held for longer than this are held on purpose, and the run goes on.
pub fn wait_for_hotkey_release(keys: &[Modifier], control: &RunControl) -> Result<(), BackendError> {
    let until = Instant::now() + HOTKEY_RELEASE;
    let held = |m: &Modifier| {
        let vks: &[i32] = match m {
            Modifier::Ctrl => &[0x11],
            Modifier::Alt => &[0x12],
            Modifier::Shift => &[0x10],
            Modifier::Meta => &[0x5B, 0x5C],
        };
        // SAFETY: plain query; the sign bit is the key's state now.
        vks.iter().any(|vk| unsafe { GetAsyncKeyState(*vk) } < 0)
    };
    while keys.iter().any(held) && Instant::now() < until {
        pause(10, control)?;
    }
    Ok(())
}

/// Releases (`up = true`) or re-presses physically held modifiers around a remapped key.
pub fn modifiers_transition(modifiers: &[Modifier], up: bool) -> Result<(), BackendError> {
    send(&modifiers.iter().map(|m| key_event(modifier_vk(*m), up)).collect::<Vec<_>>())
}

/// Types text with `KEYEVENTF_UNICODE` (layout independent). `\n` and `\t` become Enter / Tab.
pub fn type_text(text: &str, per_char_delay_ms: u64, control: &RunControl) -> Result<(), BackendError> {
    type_text_pausable(text, per_char_delay_ms, control, &mut || Ok(()))
}

/// [`type_text`] that stops typing while the run is paused: what is already queued is sent,
/// then `hold` waits out the pause (it returns an error when the run is stopped meanwhile).
pub fn type_text_pausable(
    text: &str,
    per_char_delay_ms: u64,
    control: &RunControl,
    hold: &mut dyn FnMut() -> Result<(), BackendError>,
) -> Result<(), BackendError> {
    let mut batch = Vec::new();
    let flush = |batch: &mut Vec<INPUT>| -> Result<(), BackendError> {
        let r = send(batch);
        batch.clear();
        r
    };
    let mut prev_cr = false;
    for c in text.chars() {
        if control.is_paused() {
            flush(&mut batch)?;
            hold()?;
        }
        if control.interrupted() {
            return Err(BackendError::aborted());
        }
        match c {
            '\r' => {
                prev_cr = true;
                batch.push(key_event(KeySpec { vk: 0x0D, extended: false, implied: [false; 3] }, false));
                batch.push(key_event(KeySpec { vk: 0x0D, extended: false, implied: [false; 3] }, true));
            }
            '\n' if prev_cr => prev_cr = false,
            '\n' | '\t' => {
                prev_cr = false;
                let spec = KeySpec { vk: if c == '\n' { 0x0D } else { 0x09 }, extended: false, implied: [false; 3] };
                batch.push(key_event(spec, false));
                batch.push(key_event(spec, true));
            }
            _ => {
                prev_cr = false;
                let mut units = [0u16; 2];
                for u in c.encode_utf16(&mut units) {
                    batch.push(keybd(0, *u, KEYEVENTF_UNICODE));
                    batch.push(keybd(0, *u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
            }
        }
        if per_char_delay_ms > 0 {
            flush(&mut batch)?;
            pause(per_char_delay_ms, control)?;
        } else if batch.len() >= 64 {
            flush(&mut batch)?;
        }
    }
    flush(&mut batch)
}

/// Moves the pointer to a physical virtual-desktop point.
pub fn move_to(x: i32, y: i32) -> Result<(), BackendError> {
    let (ax, ay) = screen::to_absolute(x, y);
    send(&[mouse(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)])
}

/// What to do about a pause in the middle of an action: waits it out, or fails when the run is stopped meanwhile.
pub type Hold<'a> = &'a mut dyn FnMut() -> Result<(), BackendError>;

/// Moves smoothly over `duration_ms` (≈ 100 Hz), honouring stop requests and standing still during a pause. Where the
/// pointer is follows from the time that passed: pauses between the moves that take a little longer do not add up.
pub fn glide_to(from: (i32, i32), to: (i32, i32), duration_ms: u64, control: &RunControl, hold: Hold<'_>) -> Result<(), BackendError> {
    let whole = Duration::from_millis(duration_ms);
    let mut start = Instant::now();
    loop {
        if control.is_paused() {
            let since = Instant::now();
            hold()?;
            start += since.elapsed();
        }
        if control.interrupted() {
            return Err(BackendError::aborted());
        }
        let passed = start.elapsed();
        if passed >= whole {
            return move_to(to.0, to.1);
        }
        let f = passed.as_secs_f64() / whole.as_secs_f64();
        #[allow(clippy::cast_possible_truncation)]
        let p = |a: i32, b: i32| (f64::from(a) + (f64::from(b) - f64::from(a)) * f).round() as i32;
        move_to(p(from.0, to.0), p(from.1, to.1))?;
        pause_for((whole - passed).min(Duration::from_millis(10)), control)?;
    }
}

/// The user (or a Keyforge profile) swapped the left and right mouse buttons.
pub(crate) fn buttons_swapped() -> bool {
    // SAFETY: plain query without preconditions.
    unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 }
}

/// The physical button that produces the logical `button`. `SendInput` takes physical buttons and
/// Windows swaps them on the way to the target, exactly like a real mouse: with the buttons swapped
/// (left-handed setting) a left click has to be sent as the right button.
fn physical(button: MouseButton, swapped: bool) -> MouseButton {
    match button {
        MouseButton::Left if swapped => MouseButton::Right,
        MouseButton::Right if swapped => MouseButton::Left,
        other => other,
    }
}

fn button_flags(button: MouseButton, up: bool) -> (MOUSE_EVENT_FLAGS, i32) {
    match (physical(button, buttons_swapped()), up) {
        (MouseButton::Left, false) => (MOUSEEVENTF_LEFTDOWN, 0),
        (MouseButton::Left, true) => (MOUSEEVENTF_LEFTUP, 0),
        (MouseButton::Right, false) => (MOUSEEVENTF_RIGHTDOWN, 0),
        (MouseButton::Right, true) => (MOUSEEVENTF_RIGHTUP, 0),
        (MouseButton::Middle, false) => (MOUSEEVENTF_MIDDLEDOWN, 0),
        (MouseButton::Middle, true) => (MOUSEEVENTF_MIDDLEUP, 0),
        (MouseButton::X1, false) => (MOUSEEVENTF_XDOWN, 1),
        (MouseButton::X1, true) => (MOUSEEVENTF_XUP, 1),
        (MouseButton::X2, false) => (MOUSEEVENTF_XDOWN, 2),
        (MouseButton::X2, true) => (MOUSEEVENTF_XUP, 2),
    }
}

/// Presses or releases a mouse button at the current position.
pub fn button(button: MouseButton, up: bool) -> Result<(), BackendError> {
    let (flags, data) = button_flags(button, up);
    send(&[mouse(0, 0, data, flags)])
}

/// Clicks `button` at the physical point `(x, y)` and puts the pointer back where it is now, in one
/// `SendInput` batch (nothing physical can slip in between).
pub fn click_at(button: MouseButton, x: i32, y: i32) -> Result<(), BackendError> {
    let mut here = POINT::default();
    // SAFETY: `here` is a valid out-param.
    let back = unsafe { GetCursorPos(&mut here) }.is_ok();
    let flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let (ax, ay) = screen::to_absolute(x, y);
    let (down, down_data) = button_flags(button, false);
    let (up, up_data) = button_flags(button, true);
    let mut batch = vec![mouse(ax, ay, 0, flags), mouse(0, 0, down_data, down), mouse(0, 0, up_data, up)];
    if back && (here.x, here.y) != (x, y) {
        let (bx, by) = screen::to_absolute(here.x, here.y);
        batch.push(mouse(bx, by, 0, flags));
    }
    send(&batch)
}

/// Releases a button (and modifiers) when dropped unless disarmed.
pub struct HeldGuard {
    button: Option<MouseButton>,
    modifiers: Vec<Modifier>,
}

impl HeldGuard {
    /// Arms the guard.
    pub fn new(button: Option<MouseButton>, modifiers: &[Modifier]) -> Self {
        Self { button, modifiers: modifiers.to_vec() }
    }
    /// Releases now and disarms.
    pub fn release(mut self) -> Result<(), BackendError> {
        self.release_inner()
    }
    fn release_inner(&mut self) -> Result<(), BackendError> {
        let mut r = Ok(());
        if let Some(b) = self.button.take() {
            r = button(b, true);
        }
        let mods = std::mem::take(&mut self.modifiers);
        if !mods.is_empty() {
            let m = modifiers_transition(&mods.into_iter().rev().collect::<Vec<_>>(), true);
            r = r.and(m);
        }
        r
    }
}

impl Drop for HeldGuard {
    fn drop(&mut self) {
        let _ignored = self.release_inner();
    }
}

/// With less than this left of a button being held, a pause waits for its end: let go of and pressed again, a short
/// press would be two clicks.
const SHORT_HOLD: Duration = Duration::from_millis(1000);

/// Clicks `clicks` times (optionally holding for `hold_ms`) with modifiers held. A pause during a long hold lets go of
/// everything; afterwards the button is pressed again (at `at`, when the click has a place) for the rest of the time.
pub fn click(
    btn: MouseButton,
    clicks: u32,
    hold_ms: u64,
    modifiers: &[Modifier],
    at: Option<(i32, i32)>,
    control: &RunControl,
    hold: Hold<'_>,
) -> Result<(), BackendError> {
    modifiers_transition(modifiers, false)?;
    let mut mod_guard = HeldGuard::new(None, modifiers);
    for i in 0..clicks.max(1) {
        if control.interrupted() {
            return Err(BackendError::aborted());
        }
        button(btn, false)?;
        let mut guard = HeldGuard::new(Some(btn), &[]);
        let mut left = Duration::from_millis(hold_ms);
        while !left.is_zero() {
            if left > SHORT_HOLD && control.is_paused() {
                guard.release()?;
                mod_guard.release()?;
                hold()?;
                if let Some((x, y)) = at {
                    move_to(x, y)?;
                }
                modifiers_transition(modifiers, false)?;
                mod_guard = HeldGuard::new(None, modifiers);
                button(btn, false)?;
                guard = HeldGuard::new(Some(btn), &[]);
            }
            let since = Instant::now();
            pause_for(left.min(Duration::from_millis(crate::engine::SLICE_MS)), control)?;
            left = left.saturating_sub(since.elapsed());
        }
        guard.release()?;
        if i + 1 < clicks {
            pause(30, control)?;
        }
    }
    mod_guard.release()
}

/// Wheel scroll. `dy > 0` scrolls down and `dx > 0` scrolls right (web convention); values are
/// wheel delta units (120 = one notch).
pub fn wheel(dx: i64, dy: i64) -> Result<(), BackendError> {
    let mut batch = Vec::new();
    let clamp = |v: i64| i32::try_from(v.clamp(-1_000_000, 1_000_000)).unwrap_or(0);
    let mut turn = |v: i32, flag| {
        // Notch by notch, as a wheel does: games and zoom count the messages, not the distance in them.
        let notches = if v.abs() <= 120 * 100 { v / 120 } else { 0 };
        batch.extend((0..notches.abs()).map(|_| mouse(0, 0, 120 * notches.signum(), flag)));
        let rest = v - notches * 120;
        if rest != 0 {
            batch.push(mouse(0, 0, rest, flag));
        }
    };
    if dy != 0 {
        turn(-clamp(dy), MOUSEEVENTF_WHEEL);
    }
    if dx != 0 {
        turn(clamp(dx), MOUSEEVENTF_HWHEEL);
    }
    send(&batch)
}

/// Waits `ms`, returning [`BackendError::aborted`] as soon as the run is stopped or the step's
/// deadline passes.
pub fn pause(ms: u64, control: &RunControl) -> Result<(), BackendError> {
    pause_for(Duration::from_millis(ms), control)
}

fn pause_for(time: Duration, control: &RunControl) -> Result<(), BackendError> {
    let deadline = Instant::now() + time;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Ok(());
        }
        if control.wait_for_interrupt((deadline - now).min(Duration::from_millis(crate::engine::SLICE_MS))) {
            return Err(BackendError::aborted());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{physical, MouseButton};

    #[test]
    fn a_left_click_stays_a_left_click_with_swapped_buttons() {
        assert_eq!(physical(MouseButton::Left, false), MouseButton::Left);
        assert_eq!(physical(MouseButton::Right, false), MouseButton::Right);
        assert_eq!(physical(MouseButton::Left, true), MouseButton::Right);
        assert_eq!(physical(MouseButton::Right, true), MouseButton::Left);
        for b in [MouseButton::Middle, MouseButton::X1, MouseButton::X2] {
            assert_eq!(physical(b, true), b);
        }
    }
}
