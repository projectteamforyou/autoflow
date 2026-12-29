package com.projectteamforyou.autoflow.run

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.system.Intents
import com.projectteamforyou.autoflow.system.Notifications

/**
 * Foreground service that exists only while at least one flow is running (type `specialUse`, see the
 * PROPERTY_SPECIAL_USE_FGS_SUBTYPE in the manifest and docs/PLAY_RELEASE.md). It keeps a user-started automation alive
 * while the user is in another app and always offers Stop in the notification. `shortService` is not used because
 * runs legitimately last longer than its 3-minute budget (default limit is 10 minutes).
 */
class RunService : Service() {
    companion object {
        private const val TAG = "AutoFlowRunService"
        const val ACTION_STOP_ALL = "com.projectteamforyou.autoflow.action.STOP_ALL"
        const val ACTION_PAUSE_ALL = "com.projectteamforyou.autoflow.action.PAUSE_ALL"
        const val ACTION_RESUME_ALL = "com.projectteamforyou.autoflow.action.RESUME_ALL"
        private const val ACTION_REFRESH = "com.projectteamforyou.autoflow.action.REFRESH"

        @Volatile private var running = false
        @Volatile private var lastUpdate = 0L
        @Volatile private var lastStepUpdate = 0L
        @Volatile private var stepUpdatePending = false
        @Volatile private var refreshPending = false
        private val handler = Handler(Looper.getMainLooper())
        /** Token of every delayed refresh posted to [handler], so onDestroy can cancel them all. */
        private val REFRESH_TOKEN = Any()
        private const val MIN_UPDATE_MS = 250L

        /**
         * A run moved to another step: refreshes the notification's text, at most once per second (fast loops change
         * step many times a second). A change inside that second is shown when the second is over.
         */
        fun updateStep(context: Context) {
            if (!running) return
            val app = context.applicationContext
            val wait = 1000 - (SystemClock.elapsedRealtime() - lastStepUpdate)
            if (wait <= 0) {
                lastStepUpdate = SystemClock.elapsedRealtime()
                update(app)
                return
            }
            if (stepUpdatePending) return
            stepUpdatePending = true
            handler.postAtTime({
                stepUpdatePending = false
                lastStepUpdate = SystemClock.elapsedRealtime()
                update(app)
            }, REFRESH_TOKEN, SystemClock.uptimeMillis() + wait)
        }

        /**
         * Starts, refreshes or stops the service to match RunManager. Throttled to ~4 updates/s; an update that
         * arrives inside the 250 ms window is not lost: one refresh with the then-current state follows when the
         * window ends (the first step's label, or Paused right after a step change).
         */
        fun update(context: Context) {
            val app = context.applicationContext
            if (!RunManager.hasActiveRuns()) {
                if (running) app.stopService(Intent(app, RunService::class.java))
                return
            }
            val now = SystemClock.elapsedRealtime()
            if (running && now - lastUpdate < MIN_UPDATE_MS) {
                if (!refreshPending) {
                    refreshPending = true
                    val wait = (MIN_UPDATE_MS - (now - lastUpdate)).coerceIn(1L, MIN_UPDATE_MS)
                    handler.postAtTime({
                        refreshPending = false
                        update(app)
                    }, REFRESH_TOKEN, SystemClock.uptimeMillis() + wait)
                }
                return
            }
            lastUpdate = now
            if (running) {
                // Already foreground: just refresh the notification.
                if (Notifications.canPost(app)) {
                    try {
                        NotificationManagerCompat.from(app).notify(Notifications.ID_RUN_SERVICE, buildNotification(app))
                    } catch (_: SecurityException) {
                    }
                }
                return
            }
            try {
                ContextCompat.startForegroundService(app, Intent(app, RunService::class.java).setAction(ACTION_REFRESH))
            } catch (e: Exception) {
                // Android 12+ refuses background FGS starts unless exempt. The run still proceeds: the process is kept
                // alive by the bound accessibility service, and Halt stays reachable from the floating button.
                Log.w(TAG, "foreground service not started: ${e.javaClass.simpleName}")
            }
        }

        private fun action(context: Context, action: String, code: Int): PendingIntent = PendingIntent.getService(
            context, code, Intent(context, RunService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        fun buildNotification(context: Context): Notification {
            val runs = RunManager.active().toList()
            val first = runs.firstOrNull()
            val waiting = runs.isNotEmpty() && runs.all { it.waiting }
            val title = when {
                runs.size > 1 -> context.getString(R.string.run_notification_many, runs.size)
                // Nothing runs before Start is tapped.
                first != null && waiting -> first.flow.name
                first != null -> context.getString(R.string.run_notification_one, first.flow.name)
                else -> context.getString(R.string.app_name)
            }
            val text = if (waiting) context.getString(R.string.start_bar_hint) else when (first?.state) {
                RunState.COUNTDOWN -> context.getString(R.string.run_state_countdown, ((first.countdownMs + 999) / 1000).toInt())
                RunState.PAUSED -> context.getString(R.string.run_state_paused)
                // The step in progress (its name, e.g. "Click" or "Wait until"); the Stop action is right below.
                else -> first?.stepLabel?.let { stepName(context, it) } ?: context.getString(R.string.run_state_running)
            }
            val paused = runs.isNotEmpty() && runs.all { it.state == RunState.PAUSED }
            return NotificationCompat.Builder(context, Notifications.CHANNEL_RUNS)
                .setSmallIcon(R.drawable.ic_stat_autoflow)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(Intents.openApp(context))
                .addAction(0, context.getString(R.string.action_stop), action(context, ACTION_STOP_ALL, 1))
                .apply { if (!waiting) addAction(
                    0,
                    context.getString(if (paused) R.string.action_resume else R.string.action_pause),
                    action(context, if (paused) ACTION_RESUME_ALL else ACTION_PAUSE_ALL, 2),
                ) }
                .build()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // startForeground first, always: a started FGS must call it within seconds even if it is about to stop.
        try {
            ServiceCompat.startForeground(
                this, Notifications.ID_RUN_SERVICE, buildNotification(this),
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
            )
            running = true
        } catch (e: Exception) {
            Log.w(TAG, "startForeground failed: ${e.javaClass.simpleName}")
            // Started with startForegroundService: without a startForeground call the system kills the app (API 28+)
            // even when the service stops itself. Try once more with a minimal notification and the manifest's type.
            try {
                startForeground(
                    Notifications.ID_RUN_SERVICE,
                    NotificationCompat.Builder(this, Notifications.CHANNEL_RUNS)
                        .setSmallIcon(R.drawable.ic_stat_autoflow)
                        .setContentTitle(getString(R.string.app_name))
                        .setOngoing(true)
                        .build(),
                )
            } catch (e2: Exception) {
                Log.w(TAG, "minimal startForeground failed: ${e2.javaClass.simpleName}")
            }
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_STOP_ALL -> RunManager.haltAll("notification")
            ACTION_PAUSE_ALL -> RunManager.pauseAll()
            ACTION_RESUME_ALL -> RunManager.resumeAll()
        }
        if (!RunManager.hasActiveRuns()) stopSelf()
        // Never restarted by the system on its own: a run cannot resume after the process died.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        val wasForeground = running
        running = false
        // Pending delayed refreshes belong to this service instance; the flags are cleared with them, or the next run
        // would wait for a refresh that never comes.
        handler.removeCallbacksAndMessages(REFRESH_TOKEN)
        refreshPending = false
        stepUpdatePending = false
        // A run that started while this service was already stopping (the previous last run had just ended) saw
        // `running` still true and only refreshed the notification: start the service again for it, or that run would
        // go on with neither the foreground service nor its Stop notification.
        // Only after it really was in the foreground: when startForeground itself failed, starting again would loop.
        if (wasForeground && RunManager.hasActiveRuns()) {
            val app = applicationContext
            handler.post { update(app) }
        }
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Not reached for specialUse; kept so a future type change cannot leave runs without a stop.
        RunManager.haltAll("timeout")
        stopSelf()
    }
}
