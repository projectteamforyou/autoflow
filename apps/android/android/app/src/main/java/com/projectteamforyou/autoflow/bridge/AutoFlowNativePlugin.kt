package com.projectteamforyou.autoflow.bridge

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import androidx.core.content.FileProvider
import java.io.File
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.a11y.AccessibilityDisclosure
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.a11y.ProtectedScreens
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.FlowParseException
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.engine.Target
import com.projectteamforyou.autoflow.engine.Value
import com.projectteamforyou.autoflow.engine.placeRect
import com.projectteamforyou.autoflow.keyforge.ProfileManager
import com.projectteamforyou.autoflow.run.FinishedRuns
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.run.RunRequests
import com.projectteamforyou.autoflow.run.TemplateImages
import com.projectteamforyou.autoflow.secrets.SecretStore
import com.projectteamforyou.autoflow.system.CaptureService
import com.projectteamforyou.autoflow.system.DeviceState
import com.projectteamforyou.autoflow.system.Intents
import com.projectteamforyou.autoflow.system.QuickFlows
import com.projectteamforyou.autoflow.system.ScreenCapture
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlin.math.roundToInt

/**
 * Capacitor plugin "AutoFlowNative" — the Android side of `BridgeCommands` in packages/core/src/bridge.ts.
 *
 * Method names are the bridge command names exactly (device_info, run_start, …). Because Capacitor resolves calls
 * with an object only, every command resolves `{ value: <result> }` (`{ value: null }` for void results); see
 * apps/android/web-bridge.ts for the typed adapter. Errors reject with `code` = an ErrorCategory
 * ("validation", "permission", "unsupported", "internal"…). Events are delivered on the "autoflow://event" listener
 * as BridgeEvent objects.
 */
@CapacitorPlugin(
    name = "AutoFlowNative",
    permissions = [Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])],
)
class AutoFlowNativePlugin : Plugin() {
    /** Last line of defence: a launch body that throws is logged instead of crashing the app (bodies reject their call). */
    private val crashGuard = CoroutineExceptionHandler { _, e -> Log.w(TAG, "plugin task failed: ${e.javaClass.simpleName}: ${e.message}") }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate + crashGuard)
    private var unsubscribe: (() -> Unit)? = null
    private val lastPermissions = HashMap<String, Boolean>()
    /** Trigger-relevant access last seen ([handleOnResume] re-registers the triggers when one changes). */
    private var lastExactAlarm: Boolean? = null
    private var lastNotificationListener: Boolean? = null

    /*
     * Bridge events are queued and handed to the WebView in one main-thread task at most every [EVENT_FLUSH_MS]: a fast
     * loop emits hundreds of run events a second, and one main-thread post per event starved the UI. Order is kept;
     * anything but a plain run event (runEnded, triggerRun, hotkey, permission…) flushes the queue right away.
     */
    private val mainHandler = Handler(Looper.getMainLooper())
    private val outbox = EventQueue()
    /** Guarded by [outbox]. */
    private var flushPosted = false
    /** Guarded by [outbox]; uptimeMillis of the last flush. */
    private var lastFlush = 0L
    private val flushTask = Runnable { flushEvents() }

    /**
     * Moves the app out of the way. What was in front before shows then, usually the app a flow is for. Right after the
     * accessibility service was switched on that is Android's Settings, where nothing may be tapped: Home instead.
     */
    private val leave: () -> Unit = {
        activity?.moveTaskToBack(true)
        mainHandler.postDelayed({ homeFromSettings(LEFT_CHECKS) }, LEFT_MS)
    }

    /** Looks a few times: how soon the screen behind shows depends on the phone and its animations. */
    private fun homeFromSettings(left: Int) {
        val svc = AutoFlowAccessibilityService.instance ?: return
        val front = svc.frontPackage()
        if (front in ProtectedScreens.PACKAGES) {
            Log.i(TAG, "home instead of $front")
            svc.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME)
        } else if (left > 1) {
            mainHandler.postDelayed({ homeFromSettings(left - 1) }, LEFT_MS)
        }
    }

    override fun load() {
        // Never blocks: the stored triggers are restored on the trigger thread (usually already by AutoFlowApp).
        TriggerEngine.initAsync(context)
        unsubscribe = BridgeEvents.attachPage(this) { event ->
            enqueueEvent(event, urgent = (event["kind"] as? JsonPrimitive)?.content != "run")
        }
        RunManager.leaveApp = leave
        snapshotPermissions(emit = false)
        snapshotTriggerAccess()
    }

    override fun handleOnDestroy() {
        // Not the one of the activity that took this one's place.
        if (RunManager.leaveApp === leave) RunManager.leaveApp = null
        unsubscribe?.invoke()
        unsubscribe = null
        val unseen = synchronized(outbox) {
            mainHandler.removeCallbacks(flushTask)
            flushPosted = false
            outbox.clear()
        }
        unseen.forEach { FinishedRuns.missed(context, it) }
        scope.cancel()
        super.handleOnDestroy()
    }

    private fun enqueueEvent(event: JsonObject, urgent: Boolean) {
        synchronized(outbox) {
            outbox.add(event)
            if (urgent) {
                mainHandler.removeCallbacks(flushTask)
                mainHandler.post(flushTask)
                flushPosted = true
            } else if (!flushPosted) {
                val wait = (EVENT_FLUSH_MS - (SystemClock.uptimeMillis() - lastFlush)).coerceIn(0L, EVENT_FLUSH_MS)
                mainHandler.postDelayed(flushTask, wait)
                flushPosted = true
            }
        }
    }

    /** Main thread: delivers the next queued events, in order, as one "autoflow://event" notification each. */
    private fun flushEvents() {
        val batch = synchronized(outbox) {
            lastFlush = SystemClock.uptimeMillis()
            val next = outbox.take()
            // The rest after the main thread had time for the user.
            flushPosted = outbox.size > 0
            mainHandler.removeCallbacks(flushTask)
            if (flushPosted) mainHandler.postDelayed(flushTask, EVENT_FLUSH_MS)
            next
        }
        if (bridge == null) return
        for (event in batch) {
            // The page does not listen yet, or was just loaded again: the end of a run is kept for it, a picked point waits.
            val heard = unsubscribe != null && hasListeners(BridgeEvents.EVENT_NAME)
            event.endedRun?.let { if (heard) FinishedRuns.seen(it) else FinishedRuns.missed(context, it) }
            // Either now or as an answer of run_requests, never both; and not when it was put off or answered meanwhile.
            if (event.kind == "runRequest" && !(heard && MainActivity.inView(context) && RunRequests.take(event.js.getString("flowId").orEmpty()))) continue
            try {
                notifyListeners(BridgeEvents.EVENT_NAME, event.js, event.kind == "pointPicked")
            } catch (e: Exception) {
                Log.w(TAG, "event not delivered: ${e.javaClass.simpleName}")
            }
        }
    }

    /** Returning from Settings: report every permission whose state changed. */
    override fun handleOnResume() {
        super.handleOnResume()
        RunManager.withdrawAgain()
        snapshotPermissions(emit = true)
        if (snapshotTriggerAccess()) {
            // Exact alarms or notification access changed in Settings: register the current triggers again so
            // schedules move to (or off) exact alarms and failure reasons are up to date. Off the main thread.
            scope.launch(Dispatchers.Default) {
                try {
                    TriggerEngine.reload(context)
                } catch (e: Exception) {
                    Log.w(TAG, "triggers not reloaded: ${e.javaClass.simpleName}: ${e.message}")
                }
            }
        }
    }

    /** Records the trigger-relevant access; true when it changed since the previous snapshot (not on the first). */
    private fun snapshotTriggerAccess(): Boolean {
        val exact = runCatching { DeviceState.canScheduleExactAlarms(context) }.getOrDefault(false)
        val listener = runCatching { DeviceState.notificationListenerEnabled(context) }.getOrDefault(false)
        val changed = (lastExactAlarm != null && lastExactAlarm != exact) || (lastNotificationListener != null && lastNotificationListener != listener)
        lastExactAlarm = exact
        lastNotificationListener = listener
        return changed
    }

    private fun snapshotPermissions(emit: Boolean) {
        for (p in DeviceState.PERMISSIONS) {
            val granted = (DeviceState.permissionStatus(context, p)["granted"] as JsonPrimitive).booleanOrNull ?: false
            if (emit && lastPermissions[p] != null && lastPermissions[p] != granted) BridgeEvents.permission(p, granted)
            lastPermissions[p] = granted
        }
    }

    /* -------------------------------------------------------------- helpers */

    private fun args(call: PluginCall): JsonObject = FlowParser.json.parseToJsonElement(call.data.toString()).jsonObject

    private fun ok(call: PluginCall, value: JsonElement = JsonNull) {
        call.resolve(wrap(value))
    }

    private fun wrap(value: JsonElement) = JSObject(buildJsonObject { put("value", value) }.toString())

    private fun fail(call: PluginCall, message: String, code: String) = call.reject(message, code)

    private fun JsonObject.bool(k: String) = (this[k] as? JsonPrimitive)?.booleanOrNull ?: false
    private fun JsonObject.string(k: String) = (this[k] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** Runs [block] off the main thread and maps exceptions to rejections. */
    private fun async(call: PluginCall, block: suspend () -> JsonElement) {
        scope.launch {
            try {
                // Written and parsed again on the way to the page: not on the main thread, answers can be large.
                call.resolve(withContext(Dispatchers.Default) { wrap(block()) })
            } catch (e: CancellationException) {
                fail(call, "cancelled", "user")
            } catch (e: FlowParseException) {
                fail(call, e.message ?: "invalid flow", "validation")
            } catch (e: BackendException) {
                fail(call, e.message ?: "failed", e.category.json)
            } catch (e: IllegalArgumentException) {
                fail(call, e.message ?: "invalid arguments", "validation")
            } catch (e: Exception) {
                fail(call, e.message ?: e.javaClass.simpleName, "internal")
            }
        }
    }

    private fun a11yOrReject(call: PluginCall): AutoFlowAccessibilityService? {
        val svc = AutoFlowAccessibilityService.instance
        if (svc == null) fail(call, "Turn on AutoFlow in Settings › Accessibility first", "permission")
        return svc
    }

    /* ------------------------------------------------------------- commands */

    @PluginMethod
    fun device_info(call: PluginCall) = async(call) { DeviceState.deviceInfo(context) }

    @PluginMethod
    fun permissions_status(call: PluginCall) = async(call) {
        buildJsonArray { DeviceState.PERMISSIONS.forEach { add(DeviceState.permissionStatus(context, it)) } }
    }

    @PluginMethod
    fun permission_request(call: PluginCall) {
        val permission = args(call).string("permission") ?: return fail(call, "permission is required", "validation")
        // "exactAlarm" is not part of permissions_status (the web's NativePermission list) but can be asked for by name.
        if (permission !in DeviceState.PERMISSIONS && permission != "exactAlarm") return fail(call, "unknown permission $permission", "validation")
        if (permission == "notifications" && Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "onNotificationPermission")
            return
        }
        // Asked by a run that is about to start: Settings would come up under its first taps.
        if (args(call).bool("quiet")) return ok(call, DeviceState.permissionStatus(context, permission))
        if (permission == "screenCapture") {
            // Granted in the system consent dialog, per process start; never through Settings.
            if (ScreenCapture.isActive) return ok(call, DeviceState.permissionStatus(context, permission))
            requestScreenCapture(call)
            return
        }
        val status = DeviceState.permissionStatus(context, permission)
        if (status["granted"] != JsonPrimitive(true) && permission in A11Y_PAGES) {
            // Play policy: the prominent disclosure always comes before Android's Accessibility settings.
            val act = activity ?: return fail(call, "AutoFlow is not in the foreground", "environment")
            AccessibilityDisclosure.request(act) { agreed -> ok(call, JsonObject(status + ("declined" to JsonPrimitive(!agreed)))) }
            return
        }
        if (status["granted"] != JsonPrimitive(true) && permission !in setOf("location", "overlay")) {
            // Special-access permissions can only be granted by the user in Settings.
            Intents.start(context, Intents.settings(context, permission))
        }
        ok(call, status)
    }

    @PermissionCallback
    private fun onNotificationPermission(call: PluginCall) {
        val status = DeviceState.permissionStatus(context, "notifications")
        val granted = status["granted"] == JsonPrimitive(true)
        BridgeEvents.permission("notifications", granted)
        // Android 13+: after two denials the request returns "denied" without showing anything (and no rationale is
        // due). Then the only way left is the app's notification settings, so the button is never a dead end.
        if (!granted && Build.VERSION.SDK_INT >= 33) {
            val act = activity
            val silent = try {
                act != null && !act.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
            } catch (_: Exception) {
                false
            }
            if (silent && !args(call).bool("quiet")) Intents.start(context, Intents.settings(context, "notifications"))
        }
        ok(call, status)
    }

    /** Screen capture: the system consent dialog; [CaptureService] then takes the projection into the foreground. */
    private fun requestScreenCapture(call: PluginCall) {
        if (activity == null) return fail(call, "AutoFlow is not in the foreground", "environment")
        try {
            startActivityForResult(call, ScreenCapture.consentIntent(context), "onScreenCaptureResult")
        } catch (e: Exception) {
            fail(call, "screen capture is not available on this device: ${e.message ?: e.javaClass.simpleName}", "unsupported")
        }
    }

    @ActivityCallback
    private fun onScreenCaptureResult(call: PluginCall?, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            if (call != null) ok(call, JsonObject(DeviceState.permissionStatus(context, "screenCapture") + ("declined" to JsonPrimitive(true))))
            return
        }
        val started = try {
            CaptureService.start(context, result.resultCode, data)
        } catch (e: Exception) {
            if (call != null) fail(call, "screen capture could not start: ${e.message ?: e.javaClass.simpleName}", "internal")
            return
        }
        scope.launch {
            try {
                // getMediaProjection runs inside the foreground service (Android 10+ rule); give it a moment to attach.
                var waited = 0
                while (started && !ScreenCapture.isActive && waited < 4000) {
                    delay(50)
                    waited += 50
                }
                if (call != null) ok(call, DeviceState.permissionStatus(context, "screenCapture"))
            } catch (e: CancellationException) {
                if (call != null) fail(call, "cancelled", "user")
            } catch (e: Exception) {
                if (call != null) fail(call, e.message ?: e.javaClass.simpleName, "internal")
            }
        }
    }

    @PluginMethod
    fun run_start(call: PluginCall) = async(call) {
        val a = args(call)
        val flow = FlowParser.parse(a["flow"] ?: throw IllegalArgumentException("flow is required"))
        (a["library"] as? JsonArray)?.let { lib -> RunManager.rememberFlows(lib.mapNotNull { runCatching { FlowParser.parse(it) }.getOrNull() }) }
        val inputs = (a["inputs"] as? JsonObject)?.mapValues { (_, v) -> Value.fromJson(v) } ?: emptyMap()
        val request = RunManager.StartRequest(flow, inputs, a.bool("approvedRisk"), a.bool("approvedScreenChange"), a.bool("dryRun"), transient = a.bool("transient"), bar = a.bool("bar"))
        // One at a time, like the triggers: a second tap on Run started the same macro twice, both tapping at once.
        val runId = synchronized(RunManager) {
            check(!flow.limits.preventOverlap || request.dryRun || !RunManager.isRunning(flow.id)) { "“${flow.name}” is already running" }
            RunManager.start(context, request)
        }
        val waiting = RunManager.isWaiting(runId)
        // Out of the way, so that the user can open the app the flow is for.
        if (waiting) mainHandler.postDelayed(leave, BAR_FIRST_MS)
        buildJsonObject { put("runId", runId); if (waiting) put("waiting", true) }
    }

    @PluginMethod
    fun run_pause(call: PluginCall) {
        RunManager.pause(args(call).string("runId") ?: return fail(call, "runId is required", "validation"))
        ok(call)
    }

    @PluginMethod
    fun run_resume(call: PluginCall) {
        RunManager.resume(args(call).string("runId") ?: return fail(call, "runId is required", "validation"))
        ok(call)
    }

    @PluginMethod
    fun run_stop(call: PluginCall) {
        val a = args(call)
        RunManager.stop(a.string("runId") ?: return fail(call, "runId is required", "validation"), a.string("reason") ?: "user")
        ok(call)
    }

    @PluginMethod
    fun runs_active(call: PluginCall) {
        val list = RunManager.activeRuns().map { (id, a) ->
            buildJsonObject {
                put("runId", id)
                put("flowId", a.flow.id)
                put("startedAt", a.startedAt)
                put("paused", a.state == RunState.PAUSED)
                put("waiting", a.waiting)
            }
        }
        ok(call, buildJsonObject { put("runs", JsonArray(list)) })
    }

    /**
     * Runs that ended while no page was there ([FinishedRuns]), oldest first. The page asks once after it began to listen
     * for events, stores them in its run history and asks again with their ids in `ack`, which removes them here. A few
     * at a time, until none is left: after a night of schedules they are many, and the app has only just started.
     */
    @PluginMethod
    fun runs_finished(call: PluginCall) = async(call) {
        val ack = (args(call)["ack"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        val runs = FinishedRuns.take(context, ack.toSet())
        buildJsonObject { put("runs", JsonArray(runs.take(FinishedRuns.BATCH))) }
    }

    @PluginMethod
    fun halt_all(call: PluginCall) {
        RunManager.haltAll("halt")
        BridgeEvents.hotkey("halt")
        ok(call)
    }

    @PluginMethod
    fun run_requests(call: PluginCall) = async(call) {
        // Not before the user can see it: they come as events then (MainActivity.passRunRequests).
        buildJsonArray { if (MainActivity.inView(context)) RunRequests.takeAll().forEach { add(JsonPrimitive(it)) } }
    }

    @PluginMethod
    fun quick_sync(call: PluginCall) {
        val flows = args(call)["flows"] as? JsonArray ?: return fail(call, "flows is required", "validation")
        // Begun here, not in the background task: the calls come in order, and the last list has to win.
        val done = QuickFlows.sync(context, QuickFlows.itemsOf(flows))
        async(call) { done.await(); JsonNull }
    }

    @PluginMethod
    fun flow_shortcut(call: PluginCall) = async(call) {
        val a = args(call)
        val id = a.string("flowId")?.takeIf(RunRequests::isFlowId) ?: throw IllegalArgumentException("flowId is required")
        QuickFlows.pin(context, QuickFlows.Item(id, QuickFlows.shortName(a.string("name").orEmpty())))
        JsonNull
    }

    @PluginMethod
    fun triggers_sync(call: PluginCall) = async(call) {
        val a = args(call)
        (a["known"] as? JsonArray)?.let { k -> QuickFlows.known(context, k.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.toSet()) }
        TriggerEngine.sync(context, a["flows"] as? JsonArray ?: JsonArray(emptyList()), a["emergencyStop"], a["library"] as? JsonArray).toJson()
    }

    @PluginMethod
    fun record_start(call: PluginCall) {
        val svc = a11yOrReject(call) ?: return
        // maskSensitive is not needed: on Android only password fields are sensitive, and those are always masked.
        scope.launch {
            try {
                val begun = svc.overlays.startRecording()
                leave()
                begun.await()
                ok(call)
            } catch (e: CancellationException) {
                fail(call, "cancelled", "user")
            } catch (e: Exception) {
                fail(call, "recording could not start: ${e.message ?: e.javaClass.simpleName}", "internal")
            }
        }
    }

    @PluginMethod
    fun record_stop(call: PluginCall) {
        val svc = AutoFlowAccessibilityService.instance
        scope.launch {
            try {
                svc?.overlays?.cancelRecord()
                val events = svc?.overlays?.recorder?.stop() ?: emptyList()
                val missed = svc?.overlays?.recorder?.missed ?: 0
                ok(call, buildJsonObject { put("events", JsonArray(events)); put("screen", DeviceState.screen(context).toJson()); if (missed > 0) put("missed", missed) })
            } catch (e: CancellationException) {
                fail(call, "cancelled", "user")
            } catch (e: Exception) {
                fail(call, "recording could not stop: ${e.message ?: e.javaClass.simpleName}", "internal")
            }
        }
    }

    @PluginMethod
    fun pick_point(call: PluginCall) {
        val svc = a11yOrReject(call) ?: return
        val a = args(call)
        val max = if (a.bool("many")) ((a["max"] as? JsonPrimitive)?.doubleOrNull?.toInt() ?: MANY_POINTS).coerceIn(2, MANY_POINTS) else 1
        scope.launch {
            try {
                // Picking goes on in the service when this activity, now in the background, is destroyed: the point then
                // arrives as an event only (BridgeEvents.pointPicked).
                val pick = svc.overlays.startPick(max)
                // Out of the way, so the user can open the app the point is in. Not when nothing could be shown.
                if (pick.isActive) leave()
                ok(call, pick.await())
            } catch (e: CancellationException) {
                fail(call, "point picking was cancelled", "user")
            } catch (e: BackendException) {
                fail(call, e.message ?: "point picking failed", e.category.json)
            } catch (e: Exception) {
                fail(call, "point picking failed: ${e.message ?: e.javaClass.simpleName}", "internal")
            }
        }
    }

    /** The built-in display only (Android has no extended desktop); ids match the engine's default display. */
    @PluginMethod
    fun displays_list(call: PluginCall) = async(call) { JsonArray(listOf(DeviceState.displayJson(context))) }

    /** One display: nothing to tell apart. */
    @PluginMethod
    fun displays_identify(call: PluginCall) = ok(call)

    @PluginMethod
    fun deck_pin(call: PluginCall) = fail(call, "Android has a single display; Stage mode needs a second monitor on Windows", "unsupported")

    /** Captures a normalized region of the built-in display as a Scene: dHash + PNG thumbnail (needs screen capture). */
    @PluginMethod
    fun scene_capture(call: PluginCall) = async(call) {
        val a = args(call)
        val displayId = a.string("displayId") ?: "primary"
        if (displayId != "primary") throw IllegalArgumentException("display \"$displayId\" is not connected")
        val r = a["region"] as? JsonObject ?: throw IllegalArgumentException("region is required")
        fun num(k: String): Double = (r[k] as? JsonPrimitive)?.doubleOrNull ?: Double.NaN
        val region = Target.Rect(num("x"), num("y"), num("w"), num("h"))
        fun unit(v: Double) = v.isFinite() && v >= 0.0 && v <= 1.0
        if (!(unit(region.x) && unit(region.y) && unit(region.w) && unit(region.h)) || region.w <= 0.0 || region.h <= 0.0) {
            throw IllegalArgumentException("the scene region must be a normalized rectangle inside the display")
        }
        // Same placement and clamping as the engine's scene probes (scene_rect in apps/desktop).
        val s = DeviceState.screen(context)
        val b = Target.Rect(0.0, 0.0, s.width.toDouble(), s.height.toDouble())
        val r0 = placeRect(b, region, "normalized")
        val rect = r0.copy(w = maxOf(1.0, minOf(r0.w, b.x + b.w - r0.x)), h = maxOf(1.0, minOf(r0.h, b.y + b.h - r0.y)))
        val cap = ScreenCapture.sceneCapture(context, rect.x.roundToInt(), rect.y.roundToInt(), rect.w.roundToInt(), rect.h.roundToInt())
        buildJsonObject { put("hash", cap.hash); put("thumb", cap.thumb); put("width", cap.width); put("height", cap.height) }
    }

    @PluginMethod
    fun profiles_apply(call: PluginCall) = async(call) {
        val a = args(call)
        val (active, warnings) = ProfileManager.apply(a["profiles"] ?: JsonArray(emptyList()), a.bool("enabled"))
        buildJsonObject {
            put("active", active?.let { JsonPrimitive(it) } ?: JsonNull)
            put("warnings", buildJsonArray { warnings.forEach { add(JsonPrimitive(it)) } })
        }
    }

    @PluginMethod
    fun secret_set(call: PluginCall) = async(call) {
        val a = args(call)
        SecretStore.get(context).set(a.string("name") ?: throw IllegalArgumentException("name is required"), a.string("value") ?: throw IllegalArgumentException("value is required"))
        JsonNull
    }

    @PluginMethod
    fun secret_delete(call: PluginCall) = async(call) {
        SecretStore.get(context).delete(args(call).string("name") ?: throw IllegalArgumentException("name is required"))
        JsonNull
    }

    @PluginMethod
    fun secret_list(call: PluginCall) = async(call) {
        buildJsonArray { SecretStore.get(context).names().forEach { add(JsonPrimitive(it)) } }
    }

    /** Saves a template image (`data:image/png;base64,…`) as AutoFlow/images/<ref>.png for findImage / image targets. */
    @PluginMethod
    fun image_import(call: PluginCall) = async(call) {
        val a = args(call)
        TemplateImages.save(
            context,
            a.string("ref") ?: throw IllegalArgumentException("ref is required"),
            a.string("dataUrl") ?: throw IllegalArgumentException("dataUrl is required"),
        )
        JsonNull
    }

    /**
     * A picture of the screen for `findImage` / image targets: AutoFlow leaves, the user opens the other app and taps
     * "Capture" on a small bar. A region of 0 × 0, or as large as the screen, is the whole screen, whichever way the phone is
     * held by then. Without a ref it is only answered, for the page to cut out the part that is then imported.
     */
    @PluginMethod
    fun image_capture(call: PluginCall) {
        val a = args(call)
        val ref = a.string("ref") ?: return fail(call, "ref is required", "validation")
        val r = a["region"] as? JsonObject ?: return fail(call, "region is required", "validation")
        fun num(k: String): Double = (r[k] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() } ?: -1.0
        val (x, y, w, h) = listOf("x", "y", "w", "h").map { num(it).roundToInt() }
        if (x < 0 || y < 0 || w < 0 || h < 0 || (w == 0) != (h == 0)) return fail(call, "the region must be a rectangle on the screen, in px", "validation")
        if ((a.string("displayId") ?: "primary") != "primary") return fail(call, "that display is not connected", "validation")
        val s = DeviceState.screen(context)
        val whole = w == 0 || (x == 0 && y == 0 && ((w == s.width && h == s.height) || (w == s.height && h == s.width)))
        try {
            // Said before the user goes to the other app for nothing.
            if (ref.isNotEmpty()) TemplateImages.check(ref, if (whole) s.width else w, if (whole) s.height else h)
        } catch (e: IllegalArgumentException) {
            return fail(call, e.message ?: "invalid ref", "validation")
        }
        if (!ScreenCapture.isActive) return fail(call, "screen capture is not enabled: allow it in AutoFlow under Permissions", "permission")
        val svc = a11yOrReject(call) ?: return
        scope.launch {
            try {
                val shot = svc.overlays.startCapture {
                    // Not of this activity, which does not hear that the phone was turned while it is in the background.
                    val now = DeviceState.screen(svc)
                    if (whole) ScreenCapture.capture(context, 0, 0, now.width, now.height) else ScreenCapture.capture(context, x, y, w, h)
                }
                if (shot.isActive) leave()
                val taken = try {
                    shot.await()
                } catch (e: CancellationException) {
                    // This page is gone: nobody waits for the picture any more, and the bar goes with it.
                    shot.cancel()
                    throw e
                }
                call.resolve(withContext(Dispatchers.Default) {
                    val url = taken.toPngDataUrl()
                    if (ref.isNotEmpty()) TemplateImages.save(context, ref, url)
                    wrap(buildJsonObject { put("width", taken.w); put("height", taken.h); put("dataUrl", url) })
                })
            } catch (e: CancellationException) {
                fail(call, "the capture was cancelled", "user")
            } catch (e: BackendException) {
                fail(call, e.message ?: "the capture failed", e.category.json)
            } catch (e: IllegalArgumentException) {
                fail(call, e.message ?: "the picture cannot be stored", "validation")
            } catch (e: Exception) {
                fail(call, "the capture failed: ${e.message ?: e.javaClass.simpleName}", "internal")
            } catch (_: OutOfMemoryError) {
                fail(call, "there is not enough memory for the picture", "environment")
            }
        }
    }

    @PluginMethod
    fun image_list(call: PluginCall) = async(call) {
        buildJsonArray { TemplateImages.list(context).forEach { add(JsonPrimitive(it)) } }
    }

    @PluginMethod
    fun image_delete(call: PluginCall) = async(call) {
        TemplateImages.delete(context, args(call).string("ref") ?: throw IllegalArgumentException("ref is required"))
        JsonNull
    }

    /** Launchable apps (`{ label, package }`) for the launchApp step's app picker. */
    @PluginMethod
    fun apps_list(call: PluginCall) = async(call) { DeviceState.launchableApps(context) }

    @PluginMethod
    fun open_settings(call: PluginCall) {
        val page = args(call).string("page") ?: "app"
        if (page == "screenCapture") {
            if (ScreenCapture.isActive) ok(call) else requestScreenCapture(call)
            return
        }
        if (page in A11Y_PAGES) {
            val act = activity ?: return fail(call, "AutoFlow is not in the foreground", "environment")
            AccessibilityDisclosure.request(act) { agreed -> ok(call, buildJsonObject { put("declined", !agreed) }) }
            return
        }
        if (!Intents.start(context, Intents.settings(context, page))) return fail(call, "could not open settings", "environment")
        ok(call)
    }

    @PluginMethod
    fun open_external(call: PluginCall) {
        val url = args(call).string("url") ?: ""
        if (!url.startsWith("https://") || url.length > 2048) return fail(call, "only https links can be opened", "validation")
        val intent = android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
            .addCategory(android.content.Intent.CATEGORY_BROWSABLE)
            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
            return fail(call, "no browser is available", "environment")
        }
        ok(call)
    }

    @PluginMethod
    fun autostart_set(call: PluginCall) {
        TriggerEngine.setAutostart(context, args(call).bool("enabled"))
        ok(call)
    }

    /**
     * `file_save`: the WebView ignores `<a download>`, so backups, exports and run logs went nowhere on Android.
     * The file is written to the app's shared cache folder (the only FileProvider scope) and offered through the
     * share sheet, where the user picks Files/Drive/e-mail. Files older than a day are cleared on the next save.
     */
    @PluginMethod
    fun file_save(call: PluginCall) {
        val a = args(call)
        val name = shareFileName(a.string("name"))
        val mime = a.string("mime")?.substringBefore(';')?.trim()?.takeIf { Regex("^[a-z]+/[A-Za-z0-9.+-]+$").matches(it) } ?: "application/octet-stream"
        val data = a.string("base64") ?: return fail(call, "file_save: base64 is required", "validation")
        val bytes = try {
            Base64.decode(data, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return fail(call, "file_save: invalid data", "validation")
        }
        val act = activity ?: return fail(call, "file_save: no screen to show the share sheet on", "unavailable")
        val uri = try {
            val dir = File(context.cacheDir, "shared").apply { mkdirs() }
            val cutoff = System.currentTimeMillis() - 86_400_000L
            dir.listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }
            val file = File(dir, name)
            file.writeBytes(bytes)
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        } catch (e: Exception) {
            return fail(call, "file_save: ${e.message ?: "cannot write the file"}", "failed")
        }
        val send = Intent(Intent.ACTION_SEND)
            .setType(mime)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_TITLE, name)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(name, uri)
        val chooser = Intent.createChooser(send, name).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        act.runOnUiThread {
            try {
                act.startActivity(chooser)
                ok(call)
            } catch (e: ActivityNotFoundException) {
                fail(call, "file_save: no app can receive the file", "unavailable")
            } catch (e: RuntimeException) {
                // On the UI thread: anything else thrown here would crash the app instead of rejecting the call.
                fail(call, "file_save: ${e.message ?: e.javaClass.simpleName}", "failed")
            }
        }
    }

    /** Whether device-boot flows start with the device (Settings shows the stored value, default on). */
    @PluginMethod
    fun autostart_get(call: PluginCall) {
        ok(call, JsonPrimitive(TriggerEngine.autostart(context)))
    }
}

private const val TAG = "AutoFlowPlugin"
/** The start bar is seen before the app moves away behind it. */
private const val BAR_FIRST_MS = 250L
/** Between two looks at what is in front now, and how many. */
private const val LEFT_MS = 300L
private const val LEFT_CHECKS = 5
/** Places in one pick, as many as an easy flow holds. */
private const val MANY_POINTS = 20
/** Longest wait before queued run events reach the WebView. */
private const val EVENT_FLUSH_MS = 50L

/** File systems allow 255 bytes per name, and a Korean or Japanese letter takes 3: room left for "(1)" copies. */
private const val MAX_NAME_BYTES = 200

/**
 * A safe file name for [raw]. Letters and digits of every script are kept (a flow named "출근 알림" exports as
 * 출근-알림.autoflow.json, as on the web and desktop); path separators and other punctuation become "_". A long name
 * loses the end of its stem, never its extension: a cut-off ".autoflow.json" could not be imported again.
 */
internal fun shareFileName(raw: String?): String {
    val clean = raw?.replace(Regex("[^\\p{L}\\p{N}._-]"), "_")?.trimStart('.')?.ifBlank { null } ?: return "autoflow.json"
    val ext = Regex("(\\.[A-Za-z0-9]{1,12}){1,2}$").find(clean)?.value.orEmpty()
    val stem = StringBuilder()
    var bytes = ext.length
    for (cp in clean.dropLast(ext.length).codePoints().toArray()) {
        val c = String(Character.toChars(cp))
        bytes += c.toByteArray(Charsets.UTF_8).size
        if (bytes > MAX_NAME_BYTES) break
        stem.append(c)
    }
    return "$stem$ext"
}

/** Bridge pages and permissions that lead to Android's Accessibility settings. */
private val A11Y_PAGES = setOf("accessibility", "inputMonitoring")
