package com.projectteamforyou.autoflow.triggers

import android.app.AlarmManager

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.hardware.input.InputManager
import android.os.Build
import android.util.Log
import org.robolectric.RuntimeEnvironment
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.flowJson
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.newProcess
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowAlarmManager
import org.robolectric.util.ReflectionHelpers
import java.time.Instant
import java.time.ZoneId
import java.util.TimeZone

/** Schedules, device events, boot, app update and time zone, against Android's own alarm, work and input services. */
@RunWith(RobolectricTestRunner::class)
class TriggersTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    /** AutoFlow's own alarms (WorkManager sets some of its own on older versions). */
    private val alarms get() = shadowOf(app.getSystemService(AlarmManager::class.java)).scheduledAlarms
        .filter { shadowOf(it.operation).savedIntent.action == "com.projectteamforyou.autoflow.SCHEDULE" }
    private val zone = TimeZone.getDefault()

    @Before
    fun setUp() {
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setMinimumLoggingLevel(Log.ERROR).setExecutor(SynchronousExecutor()).build())
        newProcess()
        exactAlarms(true)
        // The system may send to receivers that are not exported (Android 12 and older check this permission for it).
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions("${app.packageName}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION")
    }

    @After
    fun tearDown() {
        TriggerEngine.sync(app, JsonArray(emptyList()), null)
        RunManager.haltAll("test")
        idleUntil { !RunManager.hasActiveRuns() }
        TimeZone.setDefault(zone)
    }

    private fun exactAlarms(on: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) ShadowAlarmManager.setCanScheduleExactAlarms(on)
    }

    private fun flow(id: String, trigger: String, cooldownMs: Long = 0) = flowJson(id, trigger = trigger, cooldownMs = cooldownMs)

    private fun sync(vararg flows: String) = TriggerEngine.sync(app, Json.parseToJsonElement(flows.joinToString(",", "[", "]")) as JsonArray, null)
        .also { r -> assertTrue("${r.failed}", r.failed.none { "invalid flow" in it.second }) }
    private fun work(id: String) = WorkManager.getInstance(app).getWorkInfosForUniqueWork("schedule-$id").get()
    private fun started(id: String) = idleUntil(3000) { RunManager.isRunning(id) }
    private fun send(action: String) {
        val i = Intent(action).setPackage(app.packageName)
        // The one the manifest declares for it (Robolectric does not deliver to it by itself).
        val info = app.packageManager.queryBroadcastReceivers(i, 0).map { it.activityInfo }.single { it.packageName == app.packageName && "autoflow" in it.name }
        val receiver = Class.forName(info.name).getDeclaredConstructor().newInstance() as BroadcastReceiver
        shadowOf(receiver).onReceive(app, i, java.util.concurrent.atomic.AtomicBoolean())
        idleUntil(500) { false }
    }

    @Test
    fun `schedules use exact alarms, periodic work or inexact work`() {
        val r = sync(
            flow("cron", """{"type":"schedule","cron":"0 9 * * *"}"""),
            flow("hourly", """{"type":"schedule","everyMs":3600000}"""),
            flow("fast", """{"type":"schedule","everyMs":60000}"""),
            flow("bad", """{"type":"schedule","cron":"61 9 * * *"}"""),
            flow("place", """{"type":"location","lat":1,"lng":1,"radiusM":100,"on":"enter"}"""),
        )
        assertEquals(listOf("cron", "hourly", "fast"), r.registered)
        assertEquals(setOf("bad", "place"), r.failed.map { it.first }.toSet())
        assertEquals(2, alarms.size)
        assertEquals(WorkInfo.State.ENQUEUED, work("hourly").single().state)

        // Alarms & reminders revoked: cron becomes inexact work (never both), the minute interval is reported.
        assumeTrue(Build.VERSION.SDK_INT >= 31)
        exactAlarms(false)
        val again = TriggerEngine.reload(app)!!
        assertEquals(listOf("cron", "hourly"), again.registered)
        assertEquals(WorkInfo.State.ENQUEUED, work("cron").single { !it.state.isFinished }.state)
    }

    @Test
    fun `an interval follows its start date, as on Windows`() {
        fun minutes(start: Long, every: Int): Long {
            val at = Instant.ofEpochMilli(System.currentTimeMillis() + start * 60_000)
            sync(flow("i", """{"type":"schedule","everyMs":${every * 60_000L},"startAt":"$at"}"""))
            val next = alarms.single().triggerAtMs
            sync()
            return Math.round((next - System.currentTimeMillis()) / 60_000.0)
        }
        assertEquals("starts in two hours", 120L, minutes(120, 1440))
        assertEquals("started five hours ago", 1140L, minutes(-300, 1440))
        assertEquals(2L, minutes(2, 10))
        assertEquals(7L, minutes(-3, 10))
    }

    @Test
    fun `a daily interval stays at its time, whenever the last run really came`() {
        val start = System.currentTimeMillis() - 5 * 3_600_000
        for (exact in listOf(true, false)) {
            if (!exact) { assumeTrue(Build.VERSION.SDK_INT >= 31); exactAlarms(false) }
            sync(flow("i", """{"type":"schedule","everyMs":86400000,"startAt":"${Instant.ofEpochMilli(start)}"}"""))
            runBlocking { Scheduler.fireScheduled(app, "i", rescheduleAfter = true) }
            val next = app.getSharedPreferences("autoflow.schedule", 0).getLong("i", 0)
            assertEquals("exact=$exact", start + 86_400_000, next)
            if (exact) assertEquals(next, alarms.single().triggerAtMs) else assertEquals(1, work("i").count { !it.state.isFinished })
            RunManager.haltAll("test")
            sync()
        }
    }

    @Test
    fun `a flow with steps for a PC is reported and never started`() {
        val pc = flowJson("pc", trigger = """{"type":"schedule","everyMs":3600000}""", steps = """{"id":"w","type":"window","op":"focus","match":{"app":"a.exe"}}""")
        assertEquals(listOf("pc"), sync(pc).failed.map { it.first })
        assertTrue(work("pc").all { it.state.isFinished })
        assertFalse(TriggerEngine.fireById(app, "pc", "schedule"))
    }

    @Test
    fun `a time of day missed while the phone was off is made up for when it is recent`() {
        fun next(missedMinutesAgo: Long, fired: Boolean): Long {
            sync(flow("nine", """{"type":"schedule","cron":"0 9 * * *"}"""))
            val was = System.currentTimeMillis() - missedMinutesAgo * 60_000
            app.getSharedPreferences("autoflow.schedule", 0).edit().putLong("nine", was).putLong("fired:nine", if (fired) was + 50 else 0).commit()
            newProcess()
            TriggerEngine.init(app)
            // Boot restores once more after the process has, and the app syncs when it is opened.
            send(Intent.ACTION_MY_PACKAGE_REPLACED)
            sync(flow("nine", """{"type":"schedule","cron":"0 9 * * *"}"""))
            return ((alarms.single().triggerAtMs - System.currentTimeMillis()) / 1000).also { sync() }
        }
        assertTrue(next(10, fired = false) in 50..61)
        assertTrue("already run", next(10, fired = true) > 61)
        assertTrue("too long ago", next(120, fired = false) > 61)
    }

    @Test
    fun `an unchanged sync or restart keeps the pending occurrence`() {
        val f = flow("fast", """{"type":"schedule","everyMs":600000}""")
        sync(f)
        val at = alarms.single().triggerAtMs
        Thread.sleep(20)
        sync(f)
        assertEquals(at, alarms.single().triggerAtMs)
        newProcess()
        TriggerEngine.init(app)
        assertEquals("restored from storage", listOf("fast"), TriggerEngine.all().map { it.id })
        assertEquals(at, alarms.single().triggerAtMs)
        sync()
        assertEquals("removed with the flow", 0, alarms.size)
    }

    @Test
    fun `a periodic schedule stops waking the device after its end`() {
        val end = System.currentTimeMillis() + 300
        sync(flow("ending", """{"type":"schedule","everyMs":3600000,"endAt":"${Instant.ofEpochMilli(end)}"}"""))
        assertEquals(WorkInfo.State.ENQUEUED, work("ending").single().state)
        while (System.currentTimeMillis() <= end) Thread.sleep(20)
        runBlocking { Scheduler.fireScheduled(app, "ending", rescheduleAfter = false) }
        assertFalse(RunManager.isRunning("ending"))
        assertTrue("no further wake-ups", work("ending").all { it.state.isFinished })
    }

    @Test
    fun `a daily time follows the device into another time zone`() {
        TimeZone.setDefault(TimeZone.getTimeZone("Asia/Seoul"))
        sync(flow("nine", """{"type":"schedule","cron":"0 9 * * *"}"""), flow("fast", """{"type":"schedule","everyMs":600000}"""))
        fun hour(zone: String) = alarms.map { Instant.ofEpochMilli(it.triggerAtMs).atZone(ZoneId.of(zone)) }.filter { it.minute == 0 && it.second == 0 && it.nano == 0 }.map { it.hour }
        assertEquals(listOf(9), hour("Asia/Seoul"))
        val fast = alarms.map { it.triggerAtMs }.toSet()
        TimeZone.setDefault(TimeZone.getTimeZone("Europe/Berlin"))
        send(Intent.ACTION_TIMEZONE_CHANGED)
        assertTrue("9:00 where the user is now", idleUntil(3000) { hour("Europe/Berlin") == listOf(9) })
        assertTrue("an interval does not move", alarms.any { it.triggerAtMs in fast })
    }

    @Test
    fun `an occurrence Doze still holds back survives a time zone change, also in a new process`() {
        assumeTrue(Build.VERSION.SDK_INT >= 31)
        exactAlarms(false)
        fun pending() = work("nine").filter { !it.state.isFinished }.map { it.id }
        for (cold in listOf(false, true)) for (action in listOf(Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_MY_PACKAGE_REPLACED)) {
            sync(flow("nine", """{"type":"schedule","cron":"0 9 * * *"}"""))
            val due = pending()
            assertEquals(1, due.size)
            // 9:00 has passed and the work has not run yet.
            app.getSharedPreferences("autoflow.schedule", 0).edit().putLong("nine", System.currentTimeMillis() - 60_000).commit()
            if (cold) newProcess()
            send(action)
            assertEquals("$action cold=$cold", due, pending())
        }
    }

    @Test
    fun `boot starts boot flows only with autostart on, an app update never does`() {
        sync(flow("boot", """{"type":"deviceEvent","event":"bootCompleted"}"""))
        send(Intent.ACTION_MY_PACKAGE_REPLACED)
        assertFalse(RunManager.isRunning("boot"))
        TriggerEngine.setAutostart(app, false)
        send(Intent.ACTION_BOOT_COMPLETED)
        assertFalse(RunManager.isRunning("boot"))
        TriggerEngine.setAutostart(app, true)
        send(Intent.ACTION_BOOT_COMPLETED)
        assertTrue(started("boot"))
    }

    @Test
    fun `power events start their flows`() {
        sync(flow("charge", """{"type":"deviceEvent","event":"charging"}"""), flow("low", """{"type":"deviceEvent","event":"batteryLow"}"""))
        app.sendBroadcast(Intent(Intent.ACTION_POWER_CONNECTED))
        advance(1)
        assertTrue(started("charge"))
        assertFalse(RunManager.isRunning("low"))
        app.sendBroadcast(Intent(Intent.ACTION_BATTERY_LOW))
        advance(1)
        assertTrue(started("low"))
    }

    @Test
    fun `only a real device that was connected counts as disconnected`() {
        sync(flow("off", """{"type":"deviceEvent","event":"deviceDisconnected"}"""))
        val listener = ReflectionHelpers.getField<InputManager.InputDeviceListener>(DeviceEventMonitor, "input")
        listener.onInputDeviceAdded(777) // unknown to the system: a virtual one that is already gone
        listener.onInputDeviceRemoved(777)
        assertFalse(idleUntil(300) { RunManager.isRunning("off") })
        @Suppress("UNCHECKED_CAST")
        val known = listener.javaClass.getDeclaredField("connected").apply { isAccessible = true }.get(listener) as HashSet<Int>
        known.add(5)
        listener.onInputDeviceRemoved(5)
        assertTrue(started("off"))
    }

    @Test
    fun `app and notification triggers match, cooldown and overlap hold`() {
        val notif = flow("msg", """{"type":"notification","app":"com.chat","contains":"Hello"}""", cooldownMs = 60_000)
        sync(flow("open", """{"type":"appEvent","app":"com.shop","event":"focused"}"""), notif)
        TriggerEngine.onForegroundApp(app, null, "com.other")
        assertFalse(RunManager.isRunning("open"))
        TriggerEngine.onForegroundApp(app, "com.other", "COM.SHOP")
        TriggerEngine.onForegroundApp(app, "com.other", "com.shop")
        assertEquals("no overlap", 1, RunManager.active().count { it.flow.id == "open" })
        TriggerEngine.onNotification(app, "com.chat", "bye")
        assertFalse(RunManager.isRunning("msg"))
        TriggerEngine.onNotification(app, "com.chat", "well HELLO there")
        assertTrue(RunManager.isRunning("msg"))
        RunManager.haltAll("test")
        assertTrue(idleUntil { !RunManager.hasActiveRuns() })
        TriggerEngine.onNotification(app, "com.chat", "hello again")
        assertFalse("cooldown", RunManager.isRunning("msg"))
    }
}
