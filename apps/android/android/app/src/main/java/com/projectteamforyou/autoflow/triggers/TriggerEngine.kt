package com.projectteamforyou.autoflow.triggers

import android.content.Context
import android.util.Log
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.Flow
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.engine.Hotkey
import com.projectteamforyou.autoflow.engine.Keyforge
import com.projectteamforyou.autoflow.engine.Platform
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.engine.Trigger
import com.projectteamforyou.autoflow.engine.isRunnableOn
import com.projectteamforyou.autoflow.keyforge.HotkeyRouter
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.system.DeviceState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native trigger registry (`triggers_sync`). Flows are persisted to app-private storage so schedules, device events and
 * hotkeys keep working when the WebView is gone, after a reboot (if autostart is on) and after app updates.
 *
 * Android support per trigger (capabilities.ts android column):
 * - schedule: WorkManager periodic work (≥ 15 min); shorter intervals and cron times use exact alarms only when the
 *   user granted "Alarms & reminders", otherwise cron falls back to inexact one-shot work.
 * - deviceEvent: charging, battery low, Wi-Fi, Bluetooth/wired headset (audio devices), input devices, boot.
 * - appEvent: the app in front, observed by the accessibility service.
 * - hotkey: hardware keyboard keys through the accessibility service.
 * - notification: notification access (NotificationListenerService), matched on-device and never stored.
 * - location: not available on Android yet (reported as failed, never silently ignored).
 *
 * Trigger-started runs use the same AndroidBackend as manual runs: steps that read the screen (pixel, scene, findImage,
 * ocr) need the screenCapture permission, which Android grants per process start in a consent dialog, so such a run
 * fails with category "permission" when the user has not enabled capture since the app last started.
 */
object TriggerEngine {
    private const val TAG = "AutoFlowTriggers"
    private const val FILE = "triggers.json"
    /** Written first and renamed over [FILE]; a leftover one is an interrupted write and is never read. */
    private const val TEMP_FILE = "triggers.json.tmp"
    private const val PREFS = "autoflow.triggers"

    @Volatile private var flows: Map<String, Flow> = emptyMap()
    /** Set once the stored set has been read (or a sync replaced it); read without the lock as a fast path. */
    @Volatile private var initialized = false
    /** Guards against re-entering [initLocked] on the thread that holds the lock. */
    private var initializing = false
    private val initQueued = AtomicBoolean(false)
    /** The emergency stop of the current set, kept for [reload]. */
    @Volatile private var emergencyHotkey: Hotkey? = null

    /** One background thread for trigger work that must stay off the main thread (startup restore, notifications). */
    private val worker: ExecutorService by lazy {
        Executors.newSingleThreadExecutor { r -> Thread(r, "AutoFlowTriggers").apply { isDaemon = true } }
    }

    fun all(): Collection<Flow> = flows.values

    /** Runs [block] on the trigger thread; an exception is logged, never thrown (it must not kill the process). */
    fun background(block: () -> Unit) {
        try {
            worker.execute {
                try {
                    block()
                } catch (t: Throwable) {
                    Log.w(TAG, "background trigger work failed: ${t.javaClass.simpleName}: ${t.message}")
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "background trigger work not started: ${t.javaClass.simpleName}")
        }
    }

    /**
     * Restores the stored set on the trigger thread and returns at once: for the main thread (Application.onCreate,
     * the plugin's load), where reading a large triggers.json and scheduling work must not delay the first frame.
     */
    fun initAsync(context: Context) {
        if (initialized || !initQueued.compareAndSet(false, true)) return
        val app = context.applicationContext ?: context
        background { init(app) }
    }

    /** Restores the stored set; blocks until it is in place. Call off the main thread ([initAsync] there). */
    fun init(context: Context) {
        if (initialized) return
        initLocked(context.applicationContext ?: context)
    }

    @Synchronized
    private fun initLocked(context: Context) {
        if (initialized || initializing) return
        initializing = true
        try {
            val f = File(context.filesDir, FILE)
            // Left behind when the process died in the middle of a sync: possibly half-written, and FILE still holds the
            // last complete set.
            runCatching { File(context.filesDir, TEMP_FILE).delete() }
            if (f.isFile) {
                try {
                    val o = FlowParser.json.parseToJsonElement(f.readText()).jsonObject
                    (o["library"] as? JsonArray)?.let { rememberLibrary(it) }
                    // Restoring after a process start: pending schedules keep their next occurrence.
                    load(context, o["flows"] as? JsonArray ?: JsonArray(emptyList()), o["emergencyStop"]?.let { hotkeyOf(it) }, restoring = true)
                } catch (e: Exception) {
                    Log.w(TAG, "stored triggers unreadable: ${e.message}")
                }
            }
        } finally {
            initializing = false
            // Set last: callers on other threads take the fast path only once the restored set is in place.
            initialized = true
        }
    }

    private fun hotkeyOf(e: JsonElement): Hotkey? = try {
        val o = e.jsonObject
        Hotkey(
            (o["key"] as kotlinx.serialization.json.JsonPrimitive).content,
            (o["modifiers"] as? JsonArray)?.map { (it as kotlinx.serialization.json.JsonPrimitive).content } ?: emptyList(),
        )
    } catch (_: Exception) {
        null
    }

    data class SyncResult(val registered: List<String>, val failed: List<Pair<String, String>>) {
        fun toJson(): JsonObject = buildJsonObject {
            put("registered", buildJsonArray { registered.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            put("failed", buildJsonArray { failed.forEach { (id, reason) -> add(buildJsonObject { put("flowId", id); put("reason", reason) }) } })
        }
    }

    /**
     * Flows that the registered ones call through "run flow" but that have no trigger of their own. They are kept
     * (and stored) so a schedule or hotkey that fires after the process was restarted can still resolve them.
     */
    private fun rememberLibrary(library: JsonArray) {
        RunManager.rememberFlows(library.mapNotNull { runCatching { FlowParser.parse(it) }.getOrNull() })
    }

    /** `triggers_sync`: replaces the registered set. `library`: the flows those call (see [rememberLibrary]). */
    @Synchronized
    fun sync(context: Context, flowsJson: JsonArray, emergencyStop: JsonElement?, library: JsonArray? = null): SyncResult {
        // The stored set first (normally already restored by initAsync): schedules compare against it, so unchanged
        // ones keep their pending occurrence. Then a restore that comes later can never replace this newer set.
        if (!initialized) initLocked(context.applicationContext ?: context)
        library?.let { rememberLibrary(it) }
        val result = load(context, flowsJson, emergencyStop?.let { hotkeyOf(it) })
        val store = buildJsonObject {
            put("flows", JsonArray(flows.values.mapNotNull { it.source }))
            emergencyStop?.let { put("emergencyStop", it) }
            library?.let { put("library", it) }
        }
        writeStore(context, store.toString())
        return result
    }

    /**
     * Registers the current set again without changing it: after the user granted (or revoked) exact alarms or
     * notification access in Settings, schedules move between exact alarms and inexact work and the failure reasons
     * are recomputed. Pending occurrences are kept (nothing counts as changed).
     */
    @Synchronized
    fun reload(context: Context): SyncResult? {
        if (!initialized) return null
        val current = JsonArray(flows.values.mapNotNull { it.source })
        return load(context, current, emergencyHotkey)
    }

    /**
     * Temp file in the same folder, flushed to disk, then renamed over the target (atomic on the app's file system):
     * a crash in the middle leaves the previous triggers.json intact instead of a truncated one that would drop every
     * trigger on the next start.
     */
    private fun writeStore(context: Context, text: String) {
        val tmp = File(context.filesDir, TEMP_FILE)
        try {
            FileOutputStream(tmp).use { out ->
                out.write(text.toByteArray(Charsets.UTF_8))
                out.flush()
                out.fd.sync()
            }
            if (!tmp.renameTo(File(context.filesDir, FILE))) throw IOException("could not save the triggers")
        } finally {
            // Gone after a successful rename; removes the partial file after a failure.
            tmp.delete()
        }
    }

    /**
     * [restoring]: the set read back from storage when the process starts, not a change. Schedules then count as
     * unchanged; otherwise every cold start (the app opening, a schedule or event waking the process) would push each
     * short-interval alarm one interval later and update every periodic schedule as if it had been edited.
     */
    private fun load(context: Context, flowsJson: JsonArray, emergency: Hotkey?, restoring: Boolean = false): SyncResult {
        val registered = ArrayList<String>()
        val failed = ArrayList<Pair<String, String>>()
        val next = LinkedHashMap<String, Flow>()
        val known = ArrayList<Flow>()
        for (e in flowsJson) {
            val flow = try {
                FlowParser.parse(e)
            } catch (ex: Exception) {
                failed.add(((e as? JsonObject)?.get("id") as? kotlinx.serialization.json.JsonPrimitive)?.content.orEmpty() to "invalid flow: ${ex.message}")
                continue
            }
            known.add(flow)
            // A flow made for a PC would only fail here, every hour. It can still be called by another one.
            if (flow.trigger !is Trigger.Manual && !isRunnableOn(flow.steps, Platform.ANDROID)) {
                failed.add(flow.id to CANNOT_RUN)
                continue
            }
            next[flow.id] = flow
            val reason = unsupportedReason(context, flow)
            if (reason == null) registered.add(flow.id) else if (flow.trigger !is Trigger.Manual) failed.add(flow.id to reason)
        }
        val previous = flows
        flows = next
        emergencyHotkey = emergency
        RunManager.rememberFlows(known)
        HotkeyRouter.setEmergencyStop(emergency)
        // Each part on its own: a system service refusing one (WorkManager, a receiver) must neither abort the others
        // nor keep sync from saving the set.
        try {
            Scheduler.reconcile(context, previous.values, next.values, restoring)
        } catch (e: Exception) {
            Log.w(TAG, "schedules not updated: ${e.javaClass.simpleName}: ${e.message}")
        }
        try {
            DeviceEventMonitor.reconcile(context, next.values.any { it.trigger is Trigger.DeviceEvent })
        } catch (e: Exception) {
            Log.w(TAG, "device events not updated: ${e.javaClass.simpleName}: ${e.message}")
        }
        try {
            AutoFlowAccessibilityService.instance?.updateKeyFiltering()
        } catch (e: Exception) {
            Log.w(TAG, "key filtering not updated: ${e.javaClass.simpleName}")
        }
        return SyncResult(registered.filter { flows[it]?.trigger !is Trigger.Manual }, failed)
    }

    private const val CANNOT_RUN = "contains steps that cannot run on Android"

    private fun unsupportedReason(context: Context, flow: Flow): String? {
        if (!isRunnableOn(flow.steps, Platform.ANDROID)) return CANNOT_RUN
        return when (val t = flow.trigger) {
            is Trigger.Location -> "location triggers are not available on Android yet"
            is Trigger.Notification -> if (!DeviceState.notificationListenerEnabled(context)) "needs notification access (Settings › Notifications › Device & app notifications)" else null
            is Trigger.Schedule -> {
                val cron = t.cron
                val everyMs = t.everyMs
                when {
                cron == null && everyMs == null -> "schedule needs cron or everyMs"
                cron != null && runCatching { com.projectteamforyou.autoflow.engine.Cron.parse(cron) }.isFailure -> "invalid cron \"$cron\""
                everyMs != null && everyMs < Scheduler.MIN_PERIODIC_MS && !DeviceState.canScheduleExactAlarms(context) ->
                    "intervals under 15 minutes need the Alarms & reminders permission"
                else -> null
                }
            }
            else -> null
        }
    }

    /** Hotkey triggers and flows' own start hotkeys (the web arms a manual flow that has one). */
    fun hasHotkeyTriggers() = flows.values.any { it.trigger is Trigger.HotkeyTrigger || it.hotkeys.start != null }

    /* ------------------------------------------------------------- firing */

    fun fireById(context: Context, flowId: String, origin: String): Boolean {
        val flow = flows[flowId] ?: return false
        return fire(context, flow, origin)
    }

    /** Never throws: callers are system callbacks (key events, receivers, the accessibility service). */
    fun fire(context: Context, flow: Flow, origin: String): Boolean = try {
        val id = RunManager.startFromTrigger(context, flow, origin)
        if (id != null) Log.i(TAG, "${flow.id} started by $origin as $id")
        id != null
    } catch (e: Exception) {
        Log.w(TAG, "${flow.id} not started by $origin: ${e.javaClass.simpleName}: ${e.message}")
        false
    }

    fun onHotkey(context: Context, combo: String): Boolean {
        var hit = false
        val started = HashSet<String>()
        // Decided before anything starts: with one key for start and stop it stops a running flow, and does not stop
        // the one it has just started.
        val active = RunManager.active()
        val stopping = active.filter { Keyforge.comboKey(it.flow.hotkeys.stop.key, it.flow.hotkeys.stop.modifiers) == combo }
        val stoppingIds = stopping.mapTo(HashSet()) { it.flow.id }
        for (f in flows.values) {
            val t = f.trigger as? Trigger.HotkeyTrigger ?: continue
            if (Keyforge.comboKey(t.hotkey.key, t.hotkey.modifiers) != combo || f.id in stoppingIds) continue
            if (t.scope == "app" && !t.app.equals(AutoFlowAccessibilityService.instance?.foregroundPackage, ignoreCase = true)) continue
            hit = true
            started.add(f.id)
            BridgeEvents.hotkey("start", f.id)
            fire(context, f, "hotkey")
        }
        // Flows' own start hotkeys (hotkeys.start), whatever their trigger; once per flow even if both match.
        for (f in flows.values) {
            val h = f.hotkeys.start ?: continue
            if (Keyforge.comboKey(h.key, h.modifiers) != combo || f.id in started || f.id in stoppingIds) continue
            hit = true
            started.add(f.id)
            BridgeEvents.hotkey("start", f.id)
            fire(context, f, "hotkey")
        }
        // Running flows' own pause hotkeys: pause, or resume when already paused.
        for (a in active) {
            val h = a.flow.hotkeys.pause ?: continue
            if (Keyforge.comboKey(h.key, h.modifiers) != combo) continue
            if (a.state == RunState.PAUSED) RunManager.resume(a.run.id) else RunManager.pause(a.run.id)
            BridgeEvents.hotkey("pause", a.flow.id)
            hit = true
        }
        // Running flows' own stop hotkeys.
        for (a in stopping) {
            val h = a.flow.hotkeys.stop
            if (Keyforge.comboKey(h.key, h.modifiers) == combo) {
                RunManager.stop(a.run.id, "hotkey")
                BridgeEvents.hotkey("stop", a.flow.id)
                hit = true
            }
        }
        return hit
    }

    fun onForegroundApp(context: Context, previous: String?, current: String) {
        for (f in flows.values) {
            val t = f.trigger as? Trigger.AppEvent ?: continue
            val fires = when (t.event) {
                "launched", "focused" -> t.app.equals(current, ignoreCase = true)
                "closed" -> previous != null && t.app.equals(previous, ignoreCase = true)
                else -> false
            }
            if (fires) fire(context, f, "appEvent")
        }
    }

    fun onDeviceEvent(context: Context, event: String) {
        for (f in flows.values) {
            val t = f.trigger as? Trigger.DeviceEvent ?: continue
            if (t.event == event) fire(context, f, "deviceEvent")
        }
    }

    fun onNotification(context: Context, pkg: String, text: String) {
        for (f in flows.values) {
            val t = f.trigger as? Trigger.Notification ?: continue
            if (!t.app.equals(pkg, ignoreCase = true)) continue
            val needle = t.contains
            if (needle != null && !text.contains(needle, ignoreCase = true)) continue
            fire(context, f, "notification")
        }
    }

    /* ------------------------------------------------------------ autostart */

    fun autostart(context: Context): Boolean = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("autostart", true)
    fun setAutostart(context: Context, enabled: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("autostart", enabled).apply()
    }
}
