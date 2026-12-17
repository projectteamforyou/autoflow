package com.projectteamforyou.autoflow.a11y

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.system.DeviceState
import com.projectteamforyou.autoflow.system.Intents

/**
 * Google Play "prominent disclosure" for the AccessibilityService API (User Data policy).
 *
 * A native dialog, shown inside the app during normal use and always before AutoFlow sends the user to Android's
 * Accessibility settings: on first launch, and from every path that opens those settings (bridge
 * `permission_request` / `open_settings`). It names the data the service accesses, what it is used for and that it is
 * not collected or shared, and asks for an explicit Agree / No thanks. Back and taps outside do not dismiss it.
 */
object AccessibilityDisclosure {
    private const val PREFS = "autoflow.a11y"
    private const val KEY_ACCEPTED = "disclosure_accepted_v1"
    private const val KEY_FIRST_RUN_SHOWN = "disclosure_first_run_shown_v1"

    @Volatile private var showing = false
    /** The visible dialog and its activity (UI thread only); cleared when it is dismissed or the activity goes. */
    private var dialog: AlertDialog? = null
    private var dialogActivity: Activity? = null

    /** Callbacks waiting for the visible dialog's answer (a second request while it is showing joins the first). */
    private val pending = ArrayList<(Boolean) -> Unit>()

    private fun deliver(agreed: Boolean) {
        val waiting = synchronized(pending) {
            val copy = ArrayList(pending)
            pending.clear()
            copy
        }
        for (cb in waiting) cb(agreed)
    }

    fun accepted(context: Context): Boolean = prefs(context).getBoolean(KEY_ACCEPTED, false)

    /**
     * Shows the disclosure (on the UI thread) and calls [onResult] with the user's answer. On Agree it also opens
     * Android Settings › Accessibility with AutoFlow's entry highlighted. Never short-circuits on an earlier Agree:
     * the user sees what they agree to every time AutoFlow sends them to that screen.
     */
    fun request(activity: Activity, onShown: (() -> Unit)? = null, onResult: (agreed: Boolean) -> Unit) {
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread onResult(false)
            // A dialog whose activity went away without onActivityDestroyed (should not happen) no longer blocks.
            val owner = dialogActivity
            if (showing && (dialog == null || owner == null || owner.isFinishing || owner.isDestroyed)) reset()
            synchronized(pending) { pending.add(onResult) }
            if (showing) {
                onShown?.invoke()
                return@runOnUiThread
            }
            showing = true
            dialogActivity = activity
            dialog = AlertDialog.Builder(activity)
                .setTitle(R.string.a11y_disclosure_title)
                .setMessage(R.string.a11y_disclosure_body)
                .setCancelable(false)
                .setPositiveButton(R.string.a11y_disclosure_agree) { _, _ ->
                    prefs(activity).edit().putBoolean(KEY_ACCEPTED, true).apply()
                    Intents.start(activity, Intents.settings(activity, "accessibility"))
                    deliver(true)
                }
                .setNegativeButton(R.string.a11y_disclosure_decline) { _, _ -> deliver(false) }
                .setOnDismissListener { d ->
                    // Delivered asynchronously: after [reset] (activity destroyed) a newer dialog may already show.
                    if (dialog === d) {
                        showing = false
                        dialog = null
                        dialogActivity = null
                        deliver(false) // dismissed without a button (activity going away): nobody is left waiting
                    }
                }
                .show()
            onShown?.invoke()
        }
    }

    /**
     * MainActivity.onDestroy: a dialog still showing in [activity] is closed (its dismiss listener answers "no"), and
     * the state is reset even if dismissing fails, so the next request shows the disclosure again.
     */
    fun onActivityDestroyed(activity: Activity) {
        if (dialogActivity !== activity) return
        try {
            dialog?.dismiss()
        } catch (_: Exception) {
        }
        reset()
    }

    private fun reset() {
        showing = false
        dialog = null
        dialogActivity = null
        deliver(false)
    }

    /** First launch: explain the service once, up front, if it is not on yet. Later requests come from the app's UI. */
    fun maybeShowOnFirstRun(activity: Activity) {
        val p = prefs(activity)
        if (p.getBoolean(KEY_FIRST_RUN_SHOWN, false) || DeviceState.accessibilityEnabled(activity)) return
        // Marked only once the dialog is on screen: an activity destroyed before that (a recreate right after
        // launch) must not lose the first-run explanation for good.
        request(activity, onShown = { p.edit().putBoolean(KEY_FIRST_RUN_SHOWN, true).apply() }) { }
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
