package com.projectteamforyou.autoflow.run

import android.content.Context
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.RunEvent
import com.projectteamforyou.autoflow.engine.RunResult

/*
 * What the engine says in English, in the phone's language: the end of a run stands in a notification, in a notice over
 * another app and in the history. Only what users meet often; anything else keeps its own words.
 */

/** [message] in the phone's language, or itself. */
internal fun inWords(context: Context, message: String): String {
    fun has(vararg parts: String) = parts.any { it in message }
    return when {
        has("the device is locked") -> context.getString(R.string.err_locked)
        has("the screen is off") -> context.getString(R.string.err_screen_off)
        has("a protected system screen", "protected system apps") -> context.getString(R.string.err_protected)
        has("accessibility service is off", "accessibility service was turned off") -> context.getString(R.string.err_a11y_off)
        has("screen capture is not enabled") -> context.getString(R.string.err_capture_off)
        has("risky steps were not approved") -> context.getString(R.string.err_not_approved)
        has("no text field is focused") -> context.getString(R.string.err_no_field)
        message.startsWith("screen changed from ") -> context.getString(R.string.err_screen_changed)
        else -> NOT_FOUND.firstNotNullOfOrNull { it.matchEntire(message) }?.let { context.getString(R.string.err_not_found, it.groupValues[1]) }
            ?: TIME_LIMIT.matchEntire(message)?.let { context.getString(R.string.err_time_limit, it.groupValues[1]) }
            ?: message
    }
}

private val NOT_FOUND = listOf(Regex("no on-screen element matches (.*)", RegexOption.DOT_MATCHES_ALL), Regex("image (\".*\") not found on screen"))
private val TIME_LIMIT = Regex("maximum run time reached \\((\\d+)s\\)")

internal fun RunResult.inWords(context: Context): RunResult {
    val e = error ?: return this
    val said = inWords(context, e.message)
    return if (said == e.message) this else copy(error = e.copy(message = said), reason = if (reason == e.message) said else reason)
}

internal fun RunEvent.inWords(context: Context): RunEvent = when (this) {
    is RunEvent.StepEnd -> error?.let { copy(error = it.copy(message = inWords(context, it.message))) } ?: this
    is RunEvent.Error -> copy(error = error.copy(message = inWords(context, error.message)))
    else -> this
}

/** Why a run failed, for a notification: in the phone's language, or at least what kind of trouble it was. Of the engine's own result. */
internal fun RunResult.why(context: Context): String? {
    val e = error ?: return reason
    val said = inWords(context, e.message)
    return if (said != e.message) said else "${context.getString(category(e.category.json))}: $said"
}

private fun category(c: String): Int = when (c) {
    "validation" -> R.string.err_cat_validation
    "unsupported" -> R.string.err_cat_unsupported
    "permission" -> R.string.err_cat_permission
    "environment" -> R.string.err_cat_environment
    "target" -> R.string.err_cat_target
    "limit" -> R.string.err_cat_limit
    "expression" -> R.string.err_cat_expression
    "action" -> R.string.err_cat_action
    "user" -> R.string.err_cat_user
    "internal" -> R.string.err_cat_internal
    "display" -> R.string.err_cat_display
    "timeout" -> R.string.err_cat_timeout
    else -> R.string.err_cat_internal
}

/** The name of a kind of step as the app shows it; null for one this version does not know. */
internal fun stepName(context: Context, type: String): String? = when (type) {
    "click" -> R.string.step_click
    "move" -> R.string.step_move
    "drag" -> R.string.step_drag
    "scroll" -> R.string.step_scroll
    "key" -> R.string.step_key
    "type" -> R.string.step_type
    "wait" -> R.string.step_wait
    "waitFor" -> R.string.step_wait_for
    "if" -> R.string.step_if
    "loop" -> R.string.step_loop
    "forEach" -> R.string.step_for_each
    "try" -> R.string.step_try
    "group" -> R.string.step_group
    "break" -> R.string.step_break
    "continue" -> R.string.step_continue
    "stop" -> R.string.step_stop
    "runFlow" -> R.string.step_run_flow
    "setVar" -> R.string.step_set_var
    "clipboard" -> R.string.step_clipboard
    "log" -> R.string.step_log
    "http" -> R.string.step_http
    "file" -> R.string.step_file
    "notify" -> R.string.step_notify
    "confirm" -> R.string.step_confirm
    "launchApp" -> R.string.step_launch_app
    "openUrl" -> R.string.step_open_url
    "window" -> R.string.step_window
    "androidGlobal" -> R.string.step_android_global
    "switchProfile" -> R.string.step_switch_profile
    "ocr" -> R.string.step_ocr
    "findImage" -> R.string.step_find_image
    "pixelCheck" -> R.string.step_pixel_check
    "waitForPixel" -> R.string.step_wait_for_pixel
    "matchScene" -> R.string.step_match_scene
    else -> null
}?.let(context::getString)
