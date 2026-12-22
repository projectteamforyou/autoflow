package com.projectteamforyou.autoflow.triggers

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import com.projectteamforyou.autoflow.engine.Trigger

/**
 * TIMEZONE_CHANGED: cron schedules move to the new local time ([Scheduler.onTimeZoneChanged]).
 * BOOT_COMPLETED / MY_PACKAGE_REPLACED: restores schedules (alarms do not survive a reboot) and fires
 * `deviceEvent: bootCompleted` flows — only when the user left "start with the device" (autostart_set) on.
 * The work (reading the stored triggers, scheduling) runs off the main thread; goAsync keeps the receiver alive
 * until it is done.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED && action != Intent.ACTION_TIMEZONE_CHANGED) return
        val app = context.applicationContext ?: context
        val pending = goAsync()
        try {
            Thread({
                try {
                    restore(app, action)
                } catch (t: Throwable) {
                    Log.w(TAG, "boot restore failed: ${t.javaClass.simpleName}: ${t.message}")
                } finally {
                    pending.finish()
                }
            }, "AutoFlowBoot").start()
        } catch (t: Throwable) {
            Log.w(TAG, "boot restore not started: ${t.javaClass.simpleName}")
            pending.finish()
        }
    }

    private fun restore(context: Context, action: String) {
        TriggerEngine.init(context)
        if (action == Intent.ACTION_TIMEZONE_CHANGED) return Scheduler.onTimeZoneChanged(context)
        if (!TriggerEngine.autostart(context)) return
        val flows = TriggerEngine.all()
        flows.filter { it.trigger is Trigger.Schedule }.forEach { Scheduler.scheduleNext(context, it, replace = false) }
        DeviceEventMonitor.reconcile(context, flows.any { it.trigger is Trigger.DeviceEvent })
        if (action == Intent.ACTION_BOOT_COMPLETED) TriggerEngine.onDeviceEvent(context, "bootCompleted")
    }

    private companion object {
        const val TAG = "AutoFlowBoot"
    }
}

/**
 * Notification triggers. Only package name and title/text of new notifications are compared, in memory, against the
 * user's own trigger rules; nothing is stored, logged or sent. Requires the user to grant notification access.
 * The comparison runs on the trigger thread: the main thread never waits for the stored triggers to load.
 */
class NotificationTriggerService : NotificationListenerService() {
    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        sbn ?: return
        try {
            if (sbn.packageName == packageName) return
            val app = applicationContext ?: return
            val pkg = sbn.packageName ?: return
            // A group summary repeats its children (one new message is posted as the message and as its group's
            // summary): matching it too would start the flow twice for one notification.
            if ((sbn.notification?.flags ?: 0) and android.app.Notification.FLAG_GROUP_SUMMARY != 0) return
            val extras = sbn.notification?.extras
            val text = listOfNotNull(
                extras?.getCharSequence(android.app.Notification.EXTRA_TITLE),
                extras?.getCharSequence(android.app.Notification.EXTRA_TEXT),
                extras?.getCharSequence(android.app.Notification.EXTRA_BIG_TEXT),
            ).joinToString("\n")
            TriggerEngine.background {
                TriggerEngine.init(app)
                if (TriggerEngine.all().any { it.trigger is Trigger.Notification }) TriggerEngine.onNotification(app, pkg, text)
            }
        } catch (e: Exception) {
            Log.w("AutoFlowTriggers", "notification not checked: ${e.javaClass.simpleName}")
        }
    }
}
