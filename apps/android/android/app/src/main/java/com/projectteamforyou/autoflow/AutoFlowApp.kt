package com.projectteamforyou.autoflow

import android.app.Application
import com.projectteamforyou.autoflow.system.Notifications
import com.projectteamforyou.autoflow.triggers.TriggerEngine

class AutoFlowApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifications.createChannels(this)
        // Restores synced triggers (device events, hotkeys, app events) whenever the process starts — e.g. when Android
        // binds the accessibility service after a reboot or an app update. On the trigger thread: reading a large
        // triggers.json and scheduling work must never delay (or hang) the app's start.
        TriggerEngine.initAsync(this)
    }
}
