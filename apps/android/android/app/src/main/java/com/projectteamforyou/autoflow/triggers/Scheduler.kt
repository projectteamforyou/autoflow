package com.projectteamforyou.autoflow.triggers

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.Cron
import com.projectteamforyou.autoflow.engine.Flow
import com.projectteamforyou.autoflow.engine.Trigger
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.system.DeviceState
import com.projectteamforyou.autoflow.system.Notifications
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZonedDateTime
import java.util.concurrent.TimeUnit

/**
 * Schedule triggers. WorkManager periodic work for intervals ≥ 15 minutes (Android's minimum); exact alarms only when
 * the user granted "Alarms & reminders" (SCHEDULE_EXACT_ALARM is never assumed); cron times without that permission
 * run as inexact one-shot work that Android may delay to save battery.
 */
object Scheduler {
    private const val TAG = "AutoFlowScheduler"
    const val MIN_PERIODIC_MS = 15 * 60_000L
    private const val KEY_FLOW = "flowId"
    /** Prefix of the stored time a flow was last started by its schedule. */
    private const val FIRED = "fired:"
    /** Prefix: this periodic schedule follows its start date (those set before 1.5.3 counted from when they were saved). */
    private const val ANCHORED = "anchored:"
    /** A time of day missed by less than this (phone off, app killed) is made up for at the next start. */
    private const val CATCH_UP_MS = 30 * 60_000L
    private const val SMALL_CORRECTION_MS = 10 * 60_000L
    /** A delayed one-shot (cron without exact alarms): it only hands over to [handOff] when its time comes. */
    private const val KEY_DELAYED = "delayed"
    /** Per flow, the time (epoch ms) of the occurrence a one-shot alarm or one-shot work is currently set for. */
    private const val PREFS = "autoflow.schedule"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun noteNext(context: Context, flowId: String, at: Long) = prefs(context).edit().putLong(flowId, at).apply()

    /**
     * The next time of "every [every] ms": from the start date on, in steps of the interval, as on Windows
     * (schedule.rs `from_trigger`). "Every 24 hours from 09:00" is at 09:00, not at the time it was saved.
     */
    internal fun nextInterval(start: Long?, every: Long, now: Long): Long = when {
        start == null -> now + every
        start > now -> start
        else -> start + ((now - start) / every + 1) * every
    }

    private fun workName(id: String) = "schedule-$id"

    /** [restoring]: [next] was read back from storage at process start ([previous] is empty), so nothing changed. */
    fun reconcile(context: Context, previous: Collection<Flow>, next: Collection<Flow>, restoring: Boolean = false) {
        val nextById = next.associateBy { it.id }
        for (p in previous) {
            val n = nextById[p.id]
            if (p.trigger is Trigger.Schedule && (n == null || n.trigger != p.trigger)) cancel(context, p.id)
        }
        val prevById = previous.associateBy { it.id }
        for (n in next) {
            if (n.trigger !is Trigger.Schedule) continue
            // Unchanged schedules keep their pending work (KEEP); changed ones were cancelled above.
            scheduleNext(context, n, replace = !restoring && prevById[n.id]?.trigger != n.trigger)
        }
    }

    fun cancel(context: Context, flowId: String) {
        WorkManager.getInstance(context).cancelUniqueWork(workName(flowId))
        context.getSystemService(AlarmManager::class.java)?.cancel(alarmIntent(context, flowId))
        prefs(context).edit().remove(flowId).remove(FIRED + flowId).remove(ANCHORED + flowId).apply()
    }

    private fun alarmIntent(context: Context, flowId: String): PendingIntent = PendingIntent.getBroadcast(
        context, flowId.hashCode(),
        Intent(context, AlarmReceiver::class.java).setAction("com.projectteamforyou.autoflow.SCHEDULE").putExtra(KEY_FLOW, flowId),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Schedules the next firing of [flow]; called on sync, after each firing and after boot. */
    fun scheduleNext(context: Context, flow: Flow, replace: Boolean = true) {
        val t = flow.trigger as? Trigger.Schedule ?: return
        val now = System.currentTimeMillis()
        val end = t.endAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
        if (end != null && end <= now) {
            cancel(context, flow.id)
            return
        }
        val startAt = t.startAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
        val start = startAt ?: now
        val wm = WorkManager.getInstance(context)
        val exact = DeviceState.canScheduleExactAlarms(context)
        val cron = t.cron
        val everyMs = t.everyMs
        when {
            cron != null -> {
                val from = ZonedDateTime.now().let { z -> if (start > now) ZonedDateTime.ofInstant(Instant.ofEpochMilli(start - 60_000), z.zone) else z }
                val at = runCatching { Cron.parse(cron).next(from) }.getOrNull()?.toInstant()?.toEpochMilli() ?: return
                val noted = prefs(context).getLong(flow.id, 0L)
                // An exact alarm is gone after the phone was off. Shortly after its time it is made up for; if the alarm
                // is only just being delivered, the run it starts sets the next one over this one.
                if (exact && !replace && noted in (now - CATCH_UP_MS)..now && prefs(context).getLong(FIRED + flow.id, 0L) < noted) {
                    noteNext(context, flow.id, now + 60_000)
                    setAlarm(context, flow.id, now + 60_000, replace = false)
                    return
                }
                if (end != null && at > end) return
                // Asked again before that (boot restores twice, the app syncs when it opens): it stays.
                if (exact && !replace && noted > now && noted < at) return setAlarm(context, flow.id, noted, replace = false)
                // A noted time that has passed may belong to work Doze still holds back, which a restore keeps: noting the
                // following time instead would let a time zone change replace that work, and its run would be lost.
                val overdue = noted in 1..now
                if (replace || exact || !overdue) noteNext(context, flow.id, at)
                if (exact) setAlarm(context, flow.id, at, replace) else oneShot(context, flow.id, at - now, replace)
            }
            everyMs != null && everyMs >= MIN_PERIODIC_MS && startAt == null -> {
                val req = PeriodicWorkRequestBuilder<ScheduleWorker>(everyMs, TimeUnit.MILLISECONDS)
                    .setInitialDelay(everyMs, TimeUnit.MILLISECONDS)
                    .setInputData(workDataOf(KEY_FLOW to flow.id))
                    .addTag("autoflow-schedule")
                    .build()
                wm.enqueueUniquePeriodicWork(workName(flow.id), if (replace) ExistingPeriodicWorkPolicy.UPDATE else ExistingPeriodicWorkPolicy.KEEP, req)
            }
            // With a start date one occurrence after the other, each counted from that date: periodic work counts from
            // the end of the last run, and "daily at 09:00" came later every day.
            everyMs != null && (exact || everyMs >= MIN_PERIODIC_MS) -> {
                val first = startAt != null && !prefs(context).getBoolean(ANCHORED + flow.id, false)
                val fresh = replace || first
                // Unchanged (a sync after an unrelated edit, a process start, a reboot): keep the pending occurrence.
                // Counting from now again would push the alarm back on every sync, so it might never fire. Setting
                // the same time again is harmless and restores the alarm after a reboot.
                val noted = prefs(context).getLong(flow.id, 0L)
                val missed = !fresh && startAt != null && noted in 1..now && prefs(context).getLong(FIRED + flow.id, 0L) < noted
                val at = if (!fresh && noted > now) noted else if (missed) now + 60_000 else nextInterval(startAt, everyMs, now)
                noteNext(context, flow.id, at)
                if (startAt != null) prefs(context).edit().putBoolean(ANCHORED + flow.id, true).apply()
                if (exact) setAlarm(context, flow.id, at, fresh) else {
                    if (first) wm.cancelUniqueWork(workName(flow.id))
                    oneShot(context, flow.id, at - now, fresh)
                }
            }
            else -> Log.w(TAG, "${flow.id}: interval under 15 minutes without exact-alarm permission — not scheduled")
        }
    }

    /**
     * [replace] false (a restore at process start, a reboot, an unchanged sync): a pending one-shot is kept, so an
     * occurrence that is due or about to be (deferred by Doze) is not cancelled and pushed to the next cron time.
     */
    private fun oneShot(context: Context, flowId: String, delayMs: Long, replace: Boolean = true) {
        val req = OneTimeWorkRequestBuilder<ScheduleWorker>()
            .setInitialDelay(maxOf(0, delayMs), TimeUnit.MILLISECONDS)
            .setInputData(workDataOf(KEY_FLOW to flowId, "oneShot" to true, KEY_DELAYED to true))
            .addTag("autoflow-schedule")
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(workName(flowId), if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, req)
        // Exact-alarm permission revoked since the last schedule: an alarm left behind would fire the same occurrence twice.
        context.getSystemService(AlarmManager::class.java)?.cancel(alarmIntent(context, flowId))
    }

    private fun setAlarm(context: Context, flowId: String, at: Long, replace: Boolean = true) {
        val am = context.getSystemService(AlarmManager::class.java) ?: return
        try {
            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarmIntent(context, flowId))
            // Exact alarms allowed since the last schedule: drop the inexact one-shot (only ever a delayed hand-off;
            // the run itself goes in `schedule-<id>-now`), or it would fire the same occurrence a second time.
            WorkManager.getInstance(context).cancelUniqueWork(workName(flowId))
        } catch (e: SecurityException) {
            // Permission revoked between the check and the call: fall back to inexact work.
            oneShot(context, flowId, at - System.currentTimeMillis(), replace)
        }
    }

    /**
     * A retried one-shot worker: the flow is not started again, but the following occurrence must exist. If the first
     * attempt died before it rescheduled, nothing would fire until the next sync or boot. Idempotent: when the first
     * attempt (or a sync since) already set a later occurrence, that one is kept as it is.
     */
    fun ensureNextScheduled(context: Context, flowId: String) {
        TriggerEngine.init(context)
        val flow = TriggerEngine.all().firstOrNull { it.id == flowId } ?: return
        if (flow.trigger !is Trigger.Schedule) return
        // An alarm or delayed work never runs before its time, so a noted time in the future was set after this firing.
        if (prefs(context).getLong(flowId, 0L) > System.currentTimeMillis()) return
        scheduleNext(context, flow)
    }

    /**
     * The device moved to another time zone or its clock was set: "every day at 9:00" means 9:00 now, while a pending
     * alarm or one-shot work still stands for what was 9:00. Only occurrences that are still ahead move; one that is due
     * now runs. A short interval only when it is further away than it can be (the clock was set back by hours).
     */
    fun onClockChanged(context: Context) {
        val now = System.currentTimeMillis()
        for (flow in TriggerEngine.all()) {
            val t = flow.trigger as? Trigger.Schedule ?: continue
            val noted = prefs(context).getLong(flow.id, 0L)
            val every = t.everyMs
            val start = t.startAt?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: 0L
            // The network corrected the clock by a moment, to before the time that has just been run: not once more.
            if (t.cron != null && prefs(context).getLong(FIRED + flow.id, 0L) - now in 1..SMALL_CORRECTION_MS) continue
            if (if (t.cron != null) noted > now else every != null && noted > maxOf(start, now + every)) scheduleNext(context, flow)
        }
    }

    /** Fires a scheduled flow and (for one-shot kinds) schedules the following occurrence. */
    suspend fun fireScheduled(context: Context, flowId: String, rescheduleAfter: Boolean) {
        TriggerEngine.init(context)
        val flow = TriggerEngine.all().firstOrNull { it.id == flowId } ?: return
        val t = flow.trigger as? Trigger.Schedule ?: return
        val now = System.currentTimeMillis()
        val startOk = t.startAt?.let { runCatching { Instant.parse(it).toEpochMilli() <= now }.getOrDefault(true) } ?: true
        val endOk = t.endAt?.let { runCatching { Instant.parse(it).toEpochMilli() > now }.getOrDefault(true) } ?: true
        if (rescheduleAfter) scheduleNext(context, flow)
        // Periodic work has no end of its own: past endAt it would wake the device at every interval for good.
        if (!endOk) cancel(context, flowId)
        if (!startOk || !endOk) return
        prefs(context).edit().putLong(FIRED + flowId, now).apply()
        val runId = RunManager.startFromTrigger(context, flow, "schedule") ?: return
        // Keep the worker (and so the process) alive while the run lasts, within WorkManager's 10-minute budget.
        val deadline = System.currentTimeMillis() + 9 * 60_000L
        while (RunManager.isActiveRun(runId) && System.currentTimeMillis() < deadline) delay(500)
    }

    class ScheduleWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
        override suspend fun doWork(): Result {
            val id = inputData.getString(KEY_FLOW) ?: return Result.success()
            // The system may stop this worker while it waits for the run (expedited jobs have a small quota) and
            // WorkManager then runs it again: the flow already started, so a retry must not start it a second time.
            // The following occurrence is still made sure of: the first attempt may have died before scheduling it.
            if (runAttemptCount > 0) {
                if (inputData.getBoolean("oneShot", false)) ensureNextScheduled(applicationContext, id)
                return Result.success()
            }
            if (inputData.getBoolean(KEY_DELAYED, false)) {
                handOff(applicationContext, id)
                return Result.success()
            }
            fireScheduled(applicationContext, id, rescheduleAfter = inputData.getBoolean("oneShot", false))
            return Result.success()
        }

        /**
         * Only asked for expedited work (the hand-off from [AlarmReceiver]) on Android 11 and older, where WorkManager
         * runs it in its own foreground service; Android 12+ uses expedited jobs and never shows this.
         */
        override suspend fun getForegroundInfo(): ForegroundInfo = ForegroundInfo(
            Notifications.ID_SCHEDULE_WORKER,
            NotificationCompat.Builder(applicationContext, Notifications.CHANNEL_RUNS)
                .setSmallIcon(R.drawable.ic_stat_autoflow)
                .setContentTitle(applicationContext.getString(R.string.app_name))
                .setContentText(applicationContext.getString(R.string.channel_runs))
                .setOngoing(true)
                .build(),
        )
    }

    /**
     * Starts the occurrence that is due now in its own unique work (`schedule-<id>-now`). The worker that runs the flow
     * reschedules the following occurrence under `schedule-<id>`; were it itself that work, the REPLACE would cancel
     * it at once and it could no longer keep the process alive while the run lasts.
     * Expedited: ordinary work is deferred in Doze, which would undo setExactAndAllowWhileIdle. No initial delay and
     * no constraints (expedited work allows neither); out of quota it runs as ordinary work.
     */
    private fun handOff(context: Context, flowId: String) {
        val req = OneTimeWorkRequestBuilder<ScheduleWorker>()
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setInputData(workDataOf(KEY_FLOW to flowId, "oneShot" to true))
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("${workName(flowId)}-now", ExistingWorkPolicy.REPLACE, req)
    }

    class AlarmReceiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val id = intent.getStringExtra(KEY_FLOW) ?: return
            // Hand over to a one-shot worker at once (a receiver only gets ~10 s; the run may last minutes).
            handOff(context, id)
        }
    }
}
