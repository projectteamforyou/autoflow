package com.projectteamforyou.autoflow.keyforge

import android.util.Log
import android.view.KeyEvent
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.Hotkey
import com.projectteamforyou.autoflow.engine.Keyforge
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import java.util.concurrent.ConcurrentHashMap

/**
 * Hardware-keyboard hotkeys (Android "limited" hotkey support): the emergency stop (Halt), flow hotkey triggers and
 * Keyforge mappings. Only keys that match are consumed; every other key passes through untouched and nothing is
 * recorded or logged.
 */
object HotkeyRouter {
    @Volatile private var emergency: String? = Keyforge.comboKey("Escape", listOf("ctrl", "alt"))
    private val consumedDown = ConcurrentHashMap.newKeySet<Int>()

    fun setEmergencyStop(h: Hotkey?) {
        emergency = h?.let { Keyforge.comboKey(it.key, it.modifiers) }
    }

    /**
     * Hotkey triggers / start hotkeys and Keyforge mappings always; while a run is active also for the emergency stop
     * (Halt) and the running flows' own stop and pause hotkeys (every flow has a stop hotkey).
     */
    fun needsKeyEvents(): Boolean =
        TriggerEngine.hasHotkeyTriggers() || ProfileManager.hasMappings() || RunManager.hasActiveRuns() ||
            // A key whose press we consumed must also have its release consumed, or the app below sees it held.
            consumedDown.isNotEmpty()

    /** Key filtering went off: releases can no longer reach us, so nothing may stay marked as consumed. */
    fun clearConsumed() = consumedDown.clear()

    /** W3C KeyboardEvent.key-style name for an Android key code. */
    fun keyName(e: KeyEvent): String? = when (e.keyCode) {
        KeyEvent.KEYCODE_ESCAPE -> "Escape"
        KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
        KeyEvent.KEYCODE_TAB -> "Tab"
        KeyEvent.KEYCODE_SPACE -> "Space"
        KeyEvent.KEYCODE_DEL -> "Backspace"
        KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
        KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
        KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
        KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
        KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
        KeyEvent.KEYCODE_MOVE_HOME -> "Home"
        KeyEvent.KEYCODE_MOVE_END -> "End"
        KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
        KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
        KeyEvent.KEYCODE_INSERT -> "Insert"
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> "MediaPlayPause"
        KeyEvent.KEYCODE_MEDIA_NEXT -> "MediaTrackNext"
        KeyEvent.KEYCODE_MEDIA_PREVIOUS -> "MediaTrackPrevious"
        KeyEvent.KEYCODE_MEDIA_STOP -> "MediaStop"
        KeyEvent.KEYCODE_VOLUME_UP -> "AudioVolumeUp"
        KeyEvent.KEYCODE_VOLUME_DOWN -> "AudioVolumeDown"
        KeyEvent.KEYCODE_VOLUME_MUTE -> "AudioVolumeMute"
        in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> "F${e.keyCode - KeyEvent.KEYCODE_F1 + 1}"
        in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> ('a' + (e.keyCode - KeyEvent.KEYCODE_A)).toString()
        in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> ('0' + (e.keyCode - KeyEvent.KEYCODE_0)).toString()
        // With Ctrl held a key types nothing (Ctrl+-, Ctrl+/): then the character it types without Ctrl, Alt and Meta.
        else -> (e.unicodeChar.takeIf { it > 0 } ?: e.getUnicodeChar(e.metaState and KeyEvent.META_SHIFT_MASK).takeIf { it > 0 })
            ?.let { String(Character.toChars(it)) }
    }

    private fun numpadName(code: Int): String? = when (code) {
        in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> "Numpad${code - KeyEvent.KEYCODE_NUMPAD_0}"
        KeyEvent.KEYCODE_NUMPAD_ADD -> "NumpadAdd"
        KeyEvent.KEYCODE_NUMPAD_SUBTRACT -> "NumpadSubtract"
        KeyEvent.KEYCODE_NUMPAD_MULTIPLY -> "NumpadMultiply"
        KeyEvent.KEYCODE_NUMPAD_DIVIDE -> "NumpadDivide"
        KeyEvent.KEYCODE_NUMPAD_DOT -> "NumpadDecimal"
        else -> null
    }

    private fun modifiers(e: KeyEvent) = buildList {
        if (e.isCtrlPressed) add("ctrl")
        if (e.isAltPressed) add("alt")
        if (e.isShiftPressed) add("shift")
        if (e.isMetaPressed) add("meta")
    }

    /** Never throws: an exception here would reach the system's key dispatch and kill the process. */
    fun onKeyEvent(service: AutoFlowAccessibilityService, e: KeyEvent): Boolean = try {
        handleKey(service, e)
    } catch (ex: Exception) {
        Log.w("AutoFlowHotkeys", "key not handled: ${ex.javaClass.simpleName}: ${ex.message}")
        false
    }

    private fun handleKey(service: AutoFlowAccessibilityService, e: KeyEvent): Boolean {
        if (e.action == KeyEvent.ACTION_UP) {
            val consumed = consumedDown.remove(e.keyCode)
            // The last held key came up: filtering may only have stayed on for this release.
            if (consumed && consumedDown.isEmpty()) service.updateKeyFiltering()
            return consumed
        }
        if (e.action != KeyEvent.ACTION_DOWN) return false
        val name = keyName(e) ?: return false
        // A key of the number pad is stored as "Numpad1" (before 1.5.1 as "1").
        val combo = Keyforge.comboKey(name, modifiers(e))
        val pad = numpadName(e.keyCode)?.let { Keyforge.comboKey(it, modifiers(e)) }
        val handled = when {
            // Auto-repeat of a key whose press was ours is ours too (a mapping may act on it while held): a held hotkey
            // must not type its letter into the app below. Repeats of keys we let through stay untouched.
            e.repeatCount > 0 -> consumedDown.contains(e.keyCode).also { ours -> if (ours) ProfileManager.onRepeat(service, pad?.takeIf(ProfileManager::hasMapping) ?: combo) }
            combo == emergency || (pad != null && pad == emergency) -> {
                RunManager.haltAll("emergency stop")
                BridgeEvents.hotkey("halt")
                true
            }
            pad != null && (TriggerEngine.onHotkey(service, pad) || ProfileManager.onKey(service, pad)) -> true
            TriggerEngine.onHotkey(service, combo) -> true
            else -> ProfileManager.onKey(service, combo)
        }
        if (handled) consumedDown.add(e.keyCode)
        return handled
    }
}
