package com.projectteamforyou.autoflow.triggers

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import com.projectteamforyou.autoflow.engine.Trigger

/**
 * TIMEZONE_CHANGED / TIME_SET: schedules move to the new local time ([Scheduler.onClockChanged]).
 * BOOT_COMPLETED / MY_PACKAGE_REPLACED: restores schedules (alarms do not survive a reboot) and fires
 * `deviceEvent: bootCompleted` flows — only when the user left "start with the device" (autostart_set) on.
 * The work (reading the stored triggers, scheduling) runs off the main thread; goAsync keeps the receiver alive
 * until it is done.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action !in ACTIONS) return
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
        if (action == Intent.ACTION_TIMEZONE_CHANGED || action == Intent.ACTION_TIME_CHANGED) return Scheduler.onClockChanged(context)
        if (!TriggerEngine.autostart(context)) return
        val flows = TriggerEngine.all()
        flows.filter { it.trigger is Trigger.Schedule }.forEach { Scheduler.scheduleNext(context, it, replace = false) }
        DeviceEventMonitor.reconcile(context, flows.any { it.trigger is Trigger.DeviceEvent })
        if (action == Intent.ACTION_BOOT_COMPLETED) TriggerEngine.onDeviceEvent(context, "bootCompleted")
    }

    private companion object {
        const val TAG = "AutoFlowBoot"
        val ACTIONS = setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED)
    }
}

/**
 * Notification triggers. Only package name and title/text of new notifications are compared, in memory, against the
 * user's own trigger rules; nothing is stored, logged or sent. Requires the user to grant notification access.
 * The comparison runs on the trigger thread: the main thread never waits for the stored triggers to load.
 */
class NotificationTriggerService : NotificationListenerService() {
    private val seen = SeenNotifications()

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        sbn?.key?.let(seen::forget)
    }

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
            if (!seen.isNews(sbn.key, text, sbn.notification)) return
            TriggerEngine.background {
                TriggerEngine.init(app)
                if (TriggerEngine.all().any { it.trigger is Trigger.Notification }) TriggerEngine.onNotification(app, pkg, text)
            }
        } catch (e: Exception) {
            Log.w("AutoFlowTriggers", "notification not checked: ${e.javaClass.simpleName}")
        }
    }
}

/**
 * Android reports every update of a notification like a new one: a download posts its progress several times a second
 * under the same title. Such a running notification only counts when its words changed; any other one also when it is
 * posted anew with the same words (a camera's "Motion detected"), and a chat when it has one more message.
 */
internal class SeenNotifications(private val max: Int = 200) {
    private val last = object : LinkedHashMap<String, String>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > max
    }

    @Synchronized
    fun isNews(key: String, text: String, n: android.app.Notification?): Boolean {
        val extras = n?.extras
        val quiet = android.app.Notification.FLAG_ONLY_ALERT_ONCE or android.app.Notification.FLAG_ONGOING_EVENT or android.app.Notification.FLAG_FOREGROUND_SERVICE
        val running = n == null || n.flags and quiet != 0 || (extras?.getInt(android.app.Notification.EXTRA_PROGRESS_MAX) ?: 0) > 0
        @Suppress("DEPRECATION")
        val messages = extras?.getParcelableArray(android.app.Notification.EXTRA_MESSAGES)
        val stamp = (messages?.lastOrNull() as? android.os.Bundle)?.getLong("time") ?: if (running) 0L else n?.`when` ?: 0L
        return "$stamp\n$text".let { last.put(key, it) != it }
    }

    @Synchronized
    fun forget(key: String) {
        last.remove(key)
    }
}
