//! System tray: show or hide the window, keep it on top, Halt every run, quit. The texts follow the
//! app's language (`window_prefs_set` labels, remembered in `window.json`).

use crate::runs;
use crate::state::{emit, lock, AppState};
use autoflow_engine::bridge::{BridgeEvent, HotkeyAction};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

/// Label of the Halt item, naming the emergency stop that is actually registered (the user can
/// change it, and a taken combination falls back to another one).
fn halt_label(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    let hotkey = lock(&state.emergency).to_display_string();
    let labels = lock(&state.window_prefs).labels.clone();
    labels.halt_for(&hotkey)
}

/// Whether the main window is on screen (shown and not minimized).
fn main_visible(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
}

/// Updates the Halt item after the emergency stop changed (`triggers_sync`).
pub fn refresh_halt_label(app: &AppHandle) {
    let label = halt_label(app);
    // Cloned out of the lock first: `set_text` runs on the main thread, which must never be made
    // to wait for a lock this thread still holds.
    let item = lock(&app.state::<AppState>().halt_item).clone();
    if let Some(item) = item {
        let _updated = item.set_text(label);
    }
}

/// Brings every tray text and the check mark in line with the preferences and the window.
pub fn refresh(app: &AppHandle) {
    let state = app.state::<AppState>();
    let prefs = lock(&state.window_prefs).clone();
    let visible = main_visible(app);
    let show = lock(&state.show_item).clone();
    let pin = lock(&state.pin_item).clone();
    let quit = lock(&state.quit_item).clone();
    if let Some(item) = show {
        let _updated = item.set_text(if visible { &prefs.labels.hide } else { &prefs.labels.show });
    }
    if let Some(item) = pin {
        let _text = item.set_text(&prefs.labels.always_on_top);
        let _checked = item.set_checked(prefs.always_on_top);
    }
    if let Some(item) = quit {
        let _updated = item.set_text(&prefs.labels.quit);
    }
    refresh_halt_label(app);
}

/// Shows the window when it is hidden or minimized, otherwise hides it (the menu's Show/Hide).
fn toggle_main(app: &AppHandle) {
    if main_visible(app) {
        if let Some(w) = app.get_webview_window("main") {
            let _hidden = w.hide();
        }
    } else {
        crate::show_main(app);
    }
    refresh(app);
}

/// Creates the tray icon and its menu.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let prefs = lock(&app.state::<AppState>().window_prefs).clone();
    let show = MenuItem::with_id(app, "show", &prefs.labels.show, true, None::<&str>)?;
    let pin = CheckMenuItem::with_id(app, "pin", &prefs.labels.always_on_top, true, prefs.always_on_top, None::<&str>)?;
    let halt = MenuItem::with_id(app, "halt", halt_label(app), true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", &prefs.labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &pin, &sep, &halt, &sep2, &quit])?;
    {
        let state = app.state::<AppState>();
        *lock(&state.halt_item) = Some(halt);
        *lock(&state.show_item) = Some(show);
        *lock(&state.pin_item) = Some(pin);
        *lock(&state.quit_item) = Some(quit);
    }
    let mut builder = TrayIconBuilder::with_id("autoflow")
        .tooltip("AutoFlow")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => toggle_main(app),
            "pin" => {
                // The check item flips its own mark; the stored state decides, so both always agree.
                let on = !lock(&app.state::<AppState>().window_prefs).always_on_top;
                crate::commands::set_always_on_top(app, on);
            }
            "halt" => {
                runs::halt_all(app, "halt");
                emit(app, &BridgeEvent::Hotkey { action: HotkeyAction::Halt, flow_id: None });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            // Left click only ever brings the window up (restored, shown, focused): a double click
            // sends two clicks, and toggling would show the window and hide it again. Hiding stays
            // in the menu and on the close button.
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                crate::show_main(tray.app_handle())
            }
            // The menu is about to open: make Show/Hide match the window right now.
            TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Down, .. } => refresh(tray.app_handle()),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
