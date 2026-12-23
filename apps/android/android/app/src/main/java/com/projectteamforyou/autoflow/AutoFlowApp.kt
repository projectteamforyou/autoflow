package com.projectteamforyou.autoflow

import android.app.Application
import android.util.Log
import androidx.work.Configuration
import com.projectteamforyou.autoflow.system.Notifications
import com.projectteamforyou.autoflow.triggers.TriggerEngine

class AutoFlowApp : Application(), Configuration.Provider {
    /**
     * WorkManager's own start gives up with an exception on its thread when the storage is full or its database cannot
     * be opened, which took the whole app down a second after every start. With these handlers only schedules stop.
     */
    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder()
            .setInitializationExceptionHandler { Log.e(TAG, "schedules are unavailable: ${it.javaClass.simpleName}: ${it.message}") }
            .setSchedulingExceptionHandler { Log.e(TAG, "a schedule could not be set: ${it.javaClass.simpleName}: ${it.message}") }
            .build()

    override fun onCreate() {
        super.onCreate()
        Notifications.createChannels(this)
        // Restores synced triggers (device events, hotkeys, app events) whenever the process starts — e.g. when Android
        // binds the accessibility service after a reboot or an app update. On the trigger thread: reading a large
        // triggers.json and scheduling work must never delay (or hang) the app's start.
        TriggerEngine.initAsync(this)
    }

    private companion object {
        const val TAG = "AutoFlowApp"
    }
}
