package com.projectteamforyou.autoflow.a11y

import com.projectteamforyou.autoflow.a11y.A11ySetup.OnReturn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class A11ySetupTest {
    private val sent = 1_000_000L

    @Test fun bringsTheAppBackOnlyRightAfterAgree() {
        assertTrue(A11ySetup.bringBackOnConnect(sent, sent + 20_000))
        // Nothing pending: a reconnect after a reboot or an update never pulls the app to the front.
        assertFalse(A11ySetup.bringBackOnConnect(0, sent))
        // Long after Agree, or a stored time from before a reboot (elapsedRealtime restarted).
        assertFalse(A11ySetup.bringBackOnConnect(sent, sent + A11ySetup.RETURN_WINDOW_MS + 1))
        assertFalse(A11ySetup.bringBackOnConnect(sent, sent - 1))
    }

    @Test fun returningFromSettings() {
        val back = sent + 30_000
        assertEquals(OnReturn.WAIT, A11ySetup.onReturn(0, back, enabled = false, mayBeRestricted = true))
        assertEquals(OnReturn.DONE, A11ySetup.onReturn(sent, back, enabled = true, mayBeRestricted = true))
        assertEquals(OnReturn.RESTRICTED_HELP, A11ySetup.onReturn(sent, back, enabled = false, mayBeRestricted = true))
        // A Play install whose switch simply was not turned on: no nagging dialog.
        assertEquals(OnReturn.DONE, A11ySetup.onReturn(sent, back, enabled = false, mayBeRestricted = false))
        // The resume that follows the dialog itself is not a return from Settings.
        assertEquals(OnReturn.WAIT, A11ySetup.onReturn(sent, sent + 200, enabled = false, mayBeRestricted = true))
        // Stale round trip: forgotten without a dialog.
        assertEquals(OnReturn.DONE, A11ySetup.onReturn(sent, sent + A11ySetup.RETURN_WINDOW_MS + 1, enabled = false, mayBeRestricted = true))
    }

    @Test fun restrictedSettingsOnlyForSideloadsOnAndroid13Plus() {
        assertTrue(A11ySetup.mayBeRestricted(33, "com.google.android.packageinstaller", 2))
        assertTrue(A11ySetup.mayBeRestricted(35, "com.android.chrome", null))
        assertTrue(A11ySetup.mayBeRestricted(34, null, null))
        assertFalse(A11ySetup.mayBeRestricted(32, "com.google.android.packageinstaller", 2))
        assertFalse(A11ySetup.mayBeRestricted(34, "com.android.vending", null))
        assertFalse(A11ySetup.mayBeRestricted(34, "com.sec.android.app.samsungapps", 2))
        // "Allow restricted settings" already granted (or the install was never restricted).
        assertFalse(A11ySetup.mayBeRestricted(34, "com.google.android.packageinstaller", A11ySetup.MODE_ALLOWED))
    }
}
