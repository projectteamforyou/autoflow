package com.projectteamforyou.autoflow.a11y

/**
 * Decisions for the "turn on the accessibility service" round trip (pure, unit-tested; the Android side is in
 * [AccessibilityDisclosure]).
 *
 * After Agree, the user is in Android Settings. Two things used to lose them there:
 * - once AutoFlow was switched on, nothing brought them back: they were left in Settings, several Backs away from the
 *   app, and many never came back;
 * - on Android 13+ an app installed outside an app store (the APK from the website) gets a greyed-out switch
 *   ("Restricted setting") and Android never says how to lift it, so the setup dead-ended.
 */
object A11ySetup {
    /** How long after Agree the service connecting still counts as "the user just turned it on for us". */
    const val RETURN_WINDOW_MS = 10 * 60_000L

    /** A resume sooner than this after Agree is the dialog's own activity, not the user coming back from Settings. */
    const val MIN_AWAY_MS = 1_500L

    /** AppOpsManager.MODE_ALLOWED: "Allow restricted settings" was granted, or the install was never restricted. */
    const val MODE_ALLOWED = 0

    /** Installers whose apps Android does not put behind "Restricted setting". */
    private val STORES = setOf(
        "com.android.vending",
        "com.sec.android.app.samsungapps",
        "com.huawei.appmarket",
        "com.xiaomi.market",
        "com.xiaomi.mipicks",
        "com.heytap.market",
        "com.oppo.market",
        "com.bbk.appstore",
        "com.amazon.venezia",
    )

    /** [sentAt] is the wall-clock time of Agree (0 = none pending); true while the round trip is still fresh. */
    fun fresh(sentAt: Long, now: Long): Boolean = sentAt > 0 && now >= sentAt && now - sentAt <= RETURN_WINDOW_MS

    /** The service just connected: bring the app back to the front when the user turned it on from our request. */
    fun bringBackOnConnect(sentAt: Long, now: Long): Boolean = fresh(sentAt, now)

    enum class OnReturn {
        /** Nothing pending, or the user came back too soon to have been in Settings: keep waiting. */
        WAIT,
        /** The round trip is over (on, given up or stale): forget it. */
        DONE,
        /** Over, and the service is still off where Android may have blocked the switch: explain how to unblock it. */
        RESTRICTED_HELP,
    }

    /** The app came back to the front (MainActivity.onResume). */
    fun onReturn(sentAt: Long, now: Long, enabled: Boolean, mayBeRestricted: Boolean): OnReturn = when {
        sentAt <= 0 -> OnReturn.WAIT
        !fresh(sentAt, now) -> OnReturn.DONE
        enabled -> OnReturn.DONE
        now - sentAt < MIN_AWAY_MS -> OnReturn.WAIT
        mayBeRestricted -> OnReturn.RESTRICTED_HELP
        else -> OnReturn.DONE
    }

    /**
     * Whether Android may show AutoFlow's switch as "Restricted setting" ([sdk] 33+). [restrictedOpMode] is the
     * app-op "android:access_restricted_settings" for this app (null when it cannot be read); [installer] the
     * installing package. Allowed op = never restricted (or already lifted); otherwise anything but an app store may be.
     */
    fun mayBeRestricted(sdk: Int, installer: String?, restrictedOpMode: Int?): Boolean {
        if (sdk < 33) return false
        if (restrictedOpMode == MODE_ALLOWED) return false
        return installer == null || installer !in STORES
    }
}
