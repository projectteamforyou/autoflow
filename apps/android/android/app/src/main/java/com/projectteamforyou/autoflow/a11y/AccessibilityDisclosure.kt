package com.projectteamforyou.autoflow.a11y

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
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
    /** Wall-clock time (survives a reboot, unlike elapsedRealtime) of the last Agree that opened Settings; cleared when the round trip ends. */
    private const val KEY_SENT_AT = "settings_sent_at"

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
                .setMessage(activity.getString(R.string.a11y_disclosure_body, settingsLabel(activity)))
                .setCancelable(false)
                .setPositiveButton(R.string.a11y_disclosure_agree) { _, _ ->
                    val e = prefs(activity).edit().putBoolean(KEY_ACCEPTED, true)
                    // The round trip to Settings starts: bring the user back once the service is on ([onServiceConnected]),
                    // or explain a blocked switch when they come back without it ([onActivityResumed]).
                    if (Intents.start(activity, Intents.settings(activity, "accessibility"))) e.putLong(KEY_SENT_AT, System.currentTimeMillis())
                    e.apply()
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

    /**
     * The service's name exactly as Android Settings lists it: Settings shows it in the system language, which can
     * differ from AutoFlow's own (per-app language). The dialog used to name an English "AutoFlow automations" in
     * every language, so users looked for an entry that was not there.
     */
    private fun settingsLabel(context: Context): String = try {
        val config = Configuration(context.resources.configuration)
        config.setLocales(Resources.getSystem().configuration.locales)
        context.createConfigurationContext(config).getString(R.string.accessibility_service_label)
    } catch (_: Exception) {
        context.getString(R.string.accessibility_service_label)
    }

    /**
     * The accessibility service connected. When the user just switched it on after Agree, AutoFlow comes back to the
     * front: otherwise they were left in Settings, several Backs away from the flow they were setting up.
     */
    fun onServiceConnected(context: Context): Boolean {
        val p = prefs(context)
        val sentAt = p.getLong(KEY_SENT_AT, 0L)
        if (sentAt == 0L) return false
        p.edit().remove(KEY_SENT_AT).apply()
        return A11ySetup.bringBackOnConnect(sentAt, System.currentTimeMillis())
    }

    /**
     * MainActivity.onResume: the user came back from Settings. If the service is still off where Android may have
     * greyed out the switch ("Restricted setting", Android 13+ for apps installed outside an app store), say how to
     * lift it instead of leaving a switch that cannot be turned on.
     */
    fun onActivityResumed(activity: Activity) {
        val p = prefs(activity)
        val sentAt = p.getLong(KEY_SENT_AT, 0L)
        if (sentAt == 0L) return
        val now = System.currentTimeMillis()
        // Cheap checks first: the app-op / installer lookup only when the service is still off.
        val enabled = DeviceState.accessibilityEnabled(activity)
        val decision = A11ySetup.onReturn(sentAt, now, enabled, mayBeRestricted = !enabled && DeviceState.accessibilityMayBeRestricted(activity))
        if (decision == A11ySetup.OnReturn.WAIT) return
        p.edit().remove(KEY_SENT_AT).apply()
        if (decision != A11ySetup.OnReturn.RESTRICTED_HELP || showing || activity.isFinishing || activity.isDestroyed) return
        try {
            AlertDialog.Builder(activity)
                .setTitle(R.string.a11y_restricted_title)
                .setMessage(activity.getString(R.string.a11y_restricted_body, settingsLabel(activity)))
                .setPositiveButton(R.string.a11y_restricted_open) { _, _ -> Intents.start(activity, Intents.settings(activity, "app")) }
                .setNegativeButton(R.string.action_cancel, null)
                .show()
        } catch (_: Exception) {
            // A window that cannot be shown (activity going away) is only a missed hint.
        }
    }

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
