package com.projectteamforyou.autoflow.run

import android.content.Context
import android.os.PowerManager
import android.util.Log
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.a11y.ProtectedScreens
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.Approvals
import com.projectteamforyou.autoflow.engine.Backend
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.engine.Flow
import com.projectteamforyou.autoflow.engine.FlowRun
import com.projectteamforyou.autoflow.engine.RunError
import com.projectteamforyou.autoflow.engine.RunEvent
import com.projectteamforyou.autoflow.engine.RunOptions
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.engine.Step
import com.projectteamforyou.autoflow.engine.walkSteps
import com.projectteamforyou.autoflow.engine.RunStatus
import com.projectteamforyou.autoflow.engine.Value
import com.projectteamforyou.autoflow.secrets.SecretStore
import com.projectteamforyou.autoflow.system.DeviceState
import com.projectteamforyou.autoflow.system.Notifications
import com.projectteamforyou.autoflow.system.QuickFlows
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns every native run in the process. Runs execute on [Dispatchers.Default] (never the main thread); each one streams
 * its RunEvents to the bridge, keeps the foreground "run" notification current and shows the floating Halt button
 * while anything is running. The foreground service exists only while at least one run is active.
 */
object RunManager {
    private const val TAG = "AutoFlowRuns"
    /** Until the app below is in front again and takes touches. */
    private const val LEAVE_MS = 900L
    private const val WAKE_LOCK_MAX_MS = 30 * 60_000L
    /** Steps performed through the accessibility service. */
    private val INPUT_STEPS = setOf("click", "drag", "scroll", "key", "type", "androidGlobal")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    class Active(val flow: Flow, val run: FlowRun, val origin: String, val drivesInput: Boolean = true) {
        @Volatile var state: RunState = RunState.IDLE
        @Volatile var countdownMs: Long = 0
        @Volatile var stepLabel: String? = null
        /** The start bar is on the screen: nothing has begun yet. */
        @Volatile var waiting = false
        /** Offered after a run that ended over another app ([StartRequest.again]). */
        var again = false
        /** The user was back in AutoFlow meanwhile: the flow may have been changed there, so this copy is not offered again. */
        @Volatile var returned = false
        var job: Job? = null
        val startedAt: Long = System.currentTimeMillis()
        internal val events = EventTail()
    }

    private val runs = ConcurrentHashMap<String, Active>()
    /** Paused runs that were already named as the reason why a trigger did not start its flow. */
    private val pausedNoticed: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val lastTriggerStart = ConcurrentHashMap<String, Long>()

    /** Flows the native side knows (from triggers_sync and run_start's optional library) for runFlow steps. */
    private val library = ConcurrentHashMap<String, Flow>()

    fun rememberFlows(flows: Collection<Flow>) {
        flows.forEach { library[it.id] = it }
    }

    fun active(): Collection<Active> = runs.values
    fun hasActiveRuns() = runs.isNotEmpty()
    fun isActiveRun(runId: String) = runs.containsKey(runId)
    /** One that still waits at the start bar has not begun: Run again, or a trigger, takes its place ([start]). */
    fun isRunning(flowId: String) = runs.values.any { it.flow.id == flowId && !it.waiting }
    /** Runs that have begun; one that waits at the start bar can be cancelled there and needs no Halt button. */
    fun hasStartedRuns() = runs.values.any { !it.waiting }
    fun isWaiting(runId: String) = runs[runId]?.waiting == true
    /** A run that is not paused needs the screen on (the Halt overlay keeps it from timing out). */
    fun keepsScreenOn() = runs.values.any { it.state != RunState.PAUSED && !it.waiting }

    /** Every run that has begun is paused: the button under Halt resumes them. */
    fun allPaused() = runs.values.filter { !it.waiting }.let { all -> all.isNotEmpty() && all.all { it.state == RunState.PAUSED } }

    /** Moves the app out of the way; set by the page's plugin. */
    @Volatile var leaveApp: (() -> Unit)? = null

    class StartRequest(
        val flow: Flow,
        val inputs: Map<String, Value> = emptyMap(),
        val approvedRisk: Boolean,
        val approvedScreenChange: Boolean,
        val dryRun: Boolean = false,
        /** "manual" (from the app) or the trigger type that started it. */
        val origin: String = "manual",
        /**
         * A temporary variant of a saved flow ("run from here", "only this step"): it keeps the real flow's id, so it
         * must not replace the library copy that triggers start, nor have its approval remembered for the real flow.
         */
        val transient: Boolean = false,
        /**
         * Started with Run in the app: a flow that taps waits at a small bar over the other apps until "Start" is tapped
         * there. The app itself was in front, and after the countdown the flow tapped on AutoFlow.
         */
        val bar: Boolean = false,
        /** The bar that comes back when such a run is over: once more without a way back through AutoFlow. */
        val again: Boolean = false,
    )

    /** Starts a run and returns its id; events arrive on [BridgeEvents]. */
    fun start(context: Context, req: StartRequest): String {
        val app = context.applicationContext
        if (!req.dryRun) runs.values.filter { it.waiting && it.flow.id == req.flow.id }.forEach { it.run.stop("replaced") }
        val backend: Backend = if (req.dryRun) DryRunBackend(app) else AndroidBackend(app)
        val secrets = SecretStore.get(app)
        // The library this run resolves "run flow" against; a transient variant sees itself but does not replace the
        // saved copy that triggers start.
        val resolve: (String) -> Flow? = if (req.transient) {
            { id -> if (id == req.flow.id) req.flow else library[id] }
        } else {
            library[req.flow.id] = req.flow
            { id -> library[id] }
        }
        // An approval given in the app's pre-run sheet is remembered for trigger-started runs of exactly these steps
        // (and those of the flows they call). A dry run performs nothing and a transient run is not the saved flow,
        // so neither counts.
        val hash = Approvals.stepsHash(req.flow, resolve)
        val remember = req.origin == "manual" && req.approvedRisk && !req.dryRun && !req.transient
        var active: Active? = null
        val inputs = drivesInput(req.flow, resolve)
        // Started with Run and tapping in other apps: how it ends has to be said there.
        val away = req.bar && !req.dryRun && inputs
        val bar = away && (req.again || !opensAnApp(req.flow)) && AutoFlowAccessibilityService.instance != null
        val run = FlowRun(
            req.flow, backend,
            RunOptions(
                inputs = req.inputs,
                secret = { secrets.get(it) },
                // Asked only when the flow (with the flows it calls) has steps that need approval.
                confirmRisk = {
                    if (remember && hash != null) ApprovalStore.remember(app, req.flow.id, hash)
                    req.approvedRisk
                },
                // The bar may be tapped over an app that turned the screen; that alone is no other screen.
                confirmScreenChange = { was, now -> req.approvedScreenChange || (bar && was.width == now.height && was.height == now.width && was.scale == now.scale) },
                resolveFlow = resolve,
                onEvent = { e -> active?.let { onEvent(app, it, e) } },
                skipCountdown = bar,
            ),
        )
        if (req.again && !bar) return ""
        val a = Active(req.flow, run, req.origin, inputs)
        a.waiting = bar
        a.again = req.again
        active = a
        runs[run.id] = a
        // A trigger-started run: the web app learns its id before any of its events (it buffers early ones anyway).
        (backend as? AndroidBackend)?.paused = { run.currentState == RunState.PAUSED }
        if (req.origin != "manual") {
            BridgeEvents.triggerRun(run.id, req.flow.id, triggerSource(req.origin))
        } else if (req.again) {
            BridgeEvents.triggerRun(run.id, req.flow.id, "manual", waiting = bar)
        }
        RunService.update(app)
        updateWakeLock(app)
        a.job = scope.launch {
            val ended = try {
                if (bar) awaitStart(app, a)
                run.start()
            } finally {
                runs.remove(run.id)
                updateWakeLock(app)
            }
            val result = ended.inWords(app)
            val why = ended.why(app)
            val source = if (req.origin == "manual") "manual" else triggerSource(req.origin)
            FinishedRuns.ended(app, FinishedRuns.Finished(run.id, req.flow.id, req.flow.name, source, result, a.events.list())) {
                BridgeEvents.runEnded(run.id, result.toJson())
            }
            Log.i(TAG, "run ${run.id} (${req.origin}) ended: ${result.status.json}")
            // Before the service hears that nothing runs: started anew from the background, Android would refuse it.
            if (away && !a.waiting && !a.returned && result.status != RunStatus.FAILED) offerAgain(app, req)
            RunService.update(app)
            AutoFlowAccessibilityService.instance?.onRunsChanged()
            if (bar || (away && !MainActivity.onScreen)) {
                sayEnd(app, req.flow, result.status, why)
                if (result.status == RunStatus.FAILED) Notifications.postRunFailed(app, req.flow.id, req.flow.name, why)
            }
            // Trigger-started runs have nobody watching: every way such a run does not happen (device locked, screen
            // capture not enabled, risk or a changed screen not approved, a failing step) ends as FAILED with a message.
            if (req.origin != "manual" && result.status == RunStatus.FAILED) {
                Notifications.postRunFailed(app, req.flow.id, req.flow.name, why)
            }
        }
        AutoFlowAccessibilityService.instance?.onRunsChanged()
        return run.id
    }

    /** Holds a run at the start bar until "Start" is tapped. Cancelled there, or stopped from elsewhere: it ends as stopped. */
    private suspend fun awaitStart(app: Context, a: Active) {
        val overlays = AutoFlowAccessibilityService.instance?.overlays
        val go = try {
            overlays?.awaitStart(a.flow.name, a.again, { turnHint(a.flow, DeviceState.screen(app)) }) { a.run.stopRequested }
        } catch (e: Exception) {
            Log.w(TAG, "start bar: ${e.javaClass.simpleName}")
            null
        }
        when (go) {
            // Still "waiting": it ends without a word, for nothing has happened.
            false -> return a.run.stop("user")
            // No bar on the screen: the countdown it stands for, so that the app can still be changed.
            null -> {
                // Offered, not asked for: without a bar there is nobody who said yes.
                if (a.again) return a.run.stop("user")
                a.waiting = false
                AutoFlowAccessibilityService.instance?.onRunsChanged()
                var left = a.flow.limits.countdownMs
                while (left > 0 && !a.run.stopRequested) {
                    delay(minOf(left, 200L))
                    left -= 200L
                }
            }
            true -> {
                // Tapped while AutoFlow is still in front.
                if (AutoFlowAccessibilityService.instance?.frontPackage() == app.packageName) {
                    withContext(Dispatchers.Main) { leaveApp?.invoke() }
                    delay(LEAVE_MS)
                }
            }
        }
        a.waiting = false
        AutoFlowAccessibilityService.instance?.onRunsChanged()
        updateWakeLock(app)
        RunService.update(app)
    }

    /** The start bar again, as long as the user is in another app and nothing else runs the flow. */
    private fun offerAgain(app: Context, req: StartRequest) {
        val front = AutoFlowAccessibilityService.instance?.frontPackage() ?: return
        if (front == app.packageName || front in ProtectedScreens.PACKAGES || runs.values.any { it.flow.id == req.flow.id }) return
        try {
            start(app, StartRequest(req.flow, req.inputs, req.approvedRisk, req.approvedScreenChange, transient = req.transient, bar = true, again = true))
        } catch (e: Exception) {
            // Only an offer: the run that has just ended is still finished properly.
            Log.w(TAG, "not offered again: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    /** Back in AutoFlow: Run is right here, the offer over the other apps is over. */
    fun withdrawAgain() = runs.values.forEach {
        it.returned = true
        if (it.waiting && it.again) it.run.stop("user")
    }

    /** The run ended over another app, where nothing else says so. */
    private suspend fun sayEnd(app: Context, flow: Flow, status: RunStatus, why: String?) {
        // Android shows two lines: a long name would leave no room for what happened.
        val name = QuickFlows.shortName(flow.name)
        val text = when (status) {
            RunStatus.COMPLETED -> app.getString(R.string.run_done, name)
            RunStatus.FAILED -> app.getString(R.string.run_failed_title, name) + "\n" + (why ?: "")
            else -> return
        }
        withContext(Dispatchers.Main) {
            try {
                android.widget.Toast.makeText(app, text.trim(), android.widget.Toast.LENGTH_LONG).show()
            } catch (_: Exception) {
            }
        }
    }

    /** The flow goes to its app by itself before it touches anything. */
    private fun opensAnApp(flow: Flow): Boolean = firstMove(flow.steps) == true

    /** True: an app is opened first; false: something is touched first, or it cannot be told; null: neither happens in [steps]. */
    private fun firstMove(steps: List<Step>): Boolean? {
        for (s in steps) {
            if (s.meta.disabled) continue
            when (s) {
                is Step.Group -> firstMove(s.body)?.let { return it }
                is Step.Loop -> firstMove(s.body)?.let { return it }
                is Step.ForEach -> firstMove(s.body)?.let { return it }
                is Step.RunFlow -> return false
                else -> when {
                    s.type == "launchApp" -> return true
                    s.type in INPUT_STEPS -> return false
                    // Which branch is taken shows only during the run.
                    s.children().any { firstMove(it) != null } -> return false
                }
            }
        }
        return null
    }

    /**
     * Trigger-initiated start, honouring limits.preventOverlap and limits.cooldownMs. Risky steps run only when the
     * user approved exactly these steps (and those of the flows they call) in the app before ([ApprovalStore]); a flow
     * without risky steps is never asked. A recorded-screen mismatch is never auto-approved.
     */
    // Synchronized: triggers fire from several threads (main, trigger thread, boot, workers); the overlap check, the
    // cooldown stamp and the insert into [runs] (done synchronously by start) must not interleave.
    @Synchronized
    fun startFromTrigger(context: Context, flow: Flow, origin: String): String? {
        if (flow.limits.preventOverlap && isRunning(flow.id)) {
            Log.i(TAG, "skip ${flow.id}: already running")
            // A run somebody paused and forgot would keep a schedule from starting for good, without a word.
            runs.values.firstOrNull { it.flow.id == flow.id && it.state == RunState.PAUSED }?.let {
                if (pausedNoticed.add(it.run.id)) Notifications.postRunFailed(context, flow.id, flow.name, context.getString(R.string.run_blocked_by_paused))
            }
            return null
        }
        // The taps would end up in the recording, or be taken for the place that is being picked.
        if (AutoFlowAccessibilityService.instance?.overlays?.inUse == true && drivesInput(flow) { library[it] }) {
            Log.i(TAG, "skip ${flow.id}: the user records or picks a place")
            Notifications.postRunFailed(context, flow.id, flow.name, context.getString(R.string.run_blocked_by_recording))
            return null
        }
        // Not the wall clock: corrected by a day, it would hold the flow back for that day.
        val now = android.os.SystemClock.elapsedRealtime()
        val last = lastTriggerStart[flow.id]
        if (last != null && flow.limits.cooldownMs > 0 && now - last < flow.limits.cooldownMs) {
            Log.i(TAG, "skip ${flow.id}: cooldown")
            return null
        }
        lastTriggerStart[flow.id] = now
        val approved = Approvals.isApproved(ApprovalStore.all(context), flow.id, Approvals.stepsHash(flow) { id -> if (id == flow.id) flow else library[id] })
        return start(context, StartRequest(flow, approvedRisk = approved, approvedScreenChange = false, origin = origin))
    }

    /** The bridge's TriggerSource for a start origin; origins are already those names ("schedule", "hotkey", …). */
    private fun triggerSource(origin: String): String = when (origin) {
        "hotkey", "gesture", "schedule", "appEvent", "deviceEvent", "keyforge", "notification" -> origin
        else -> "deviceEvent"
    }

    private fun onEvent(context: Context, a: Active, e: RunEvent) {
        if (a.waiting) return // cancelled at the start bar
        when (e) {
            is RunEvent.State -> {
                val wasPaused = a.state == RunState.PAUSED
                a.state = e.state
                RunService.update(context)
                // Paused / resumed: the screen may time out again, or must stay on again.
                if (wasPaused != (e.state == RunState.PAUSED)) {
                    AutoFlowAccessibilityService.instance?.onRunsChanged()
                    updateWakeLock(context)
                }
            }
            is RunEvent.Countdown -> {
                a.countdownMs = e.remainingMs
                RunService.update(context)
            }
            is RunEvent.StepStart -> {
                a.stepLabel = e.stepType
                RunService.updateStep(context)
            }
            else -> Unit
        }
        val json = e.inWords(context).toJson()
        a.events.add(json)
        BridgeEvents.run(a.run.id, json)
    }

    /** Runs that are under way, for a page that was loaded after they started. */
    fun activeRuns(): List<Pair<String, Active>> = runs.entries.map { it.key to it.value }.sortedBy { it.second.startedAt }

    fun pause(runId: String) = runs[runId]?.run?.pause()
    fun resume(runId: String) = runs[runId]?.run?.resume()
    /**
     * Stop. A long press / drag of this run does not stay held: ending its coroutine cancels its own gesture. Not
     * [AutoFlowAccessibilityService.cancelGestures] as for Halt, which would cut off the gesture of another run.
     */
    fun stop(runId: String, reason: String = "user") {
        runs[runId]?.run?.stop(reason)
    }

    fun pauseAll() = runs.values.forEach { it.run.pause() }
    fun resumeAll() = runs.values.forEach { it.run.resume() }

    /** Halt: stops every run immediately and cancels any gesture in flight. */
    fun haltAll(reason: String = "halt") {
        runs.values.forEach { it.run.stop(reason) }
        AutoFlowAccessibilityService.instance?.cancelGestures()
    }

    /**
     * A protected system screen came to the front: every run that drives input fails with category "permission". Not one
     * that only waits, asks a server or notifies, and not a paused one: the phone locks by itself while it is paused,
     * and each of its taps looks at the screen in front again anyway.
     */
    fun failAll(message: String) {
        val hit = runs.values.filter { it.state != RunState.PAUSED && it.drivesInput && !it.waiting }
        if (hit.isEmpty()) return
        hit.forEach { it.run.fail(RunError(message = message, category = ErrorCategory.PERMISSION)) }
        AutoFlowAccessibilityService.instance?.cancelGestures()
    }

    /** Whether running [flow] (with the flows it calls) taps, swipes or types. */
    private fun drivesInput(flow: Flow, resolve: (String) -> Flow?): Boolean {
        val seen = hashSetOf(flow.id)
        val next = ArrayDeque(listOf(flow))
        while (next.isNotEmpty()) {
            var found = false
            walkSteps(next.removeFirst().steps) { s, _, _ ->
                if (s.type in INPUT_STEPS) found = true
                if (s is Step.RunFlow && seen.add(s.flowId)) resolve(s.flowId)?.let(next::addLast)
            }
            if (found) return true
        }
        return false
    }

    /* The processor sleeps with the screen off, and a run started then (a notification, a schedule) stood still at its
     * first wait. Held while a run is under way and not paused, for half an hour at most: a flow that is meant to go on for
     * hours in a pocket must not empty the battery (and Google Play counts apps that do). */
    private var wakeLock: PowerManager.WakeLock? = null

    @Synchronized
    private fun updateWakeLock(context: Context) {
        val active = runs.values.filter { it.state != RunState.PAUSED && !it.waiting }
        try {
            if (active.isEmpty()) {
                wakeLock?.takeIf { it.isHeld }?.release()
                return
            }
            val lock = wakeLock ?: context.getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AutoFlow:run")?.also {
                it.setReferenceCounted(false)
                wakeLock = it
            }
            lock?.acquire(minOf(active.maxOf { it.flow.limits.maxDurationMs } + 60_000L, WAKE_LOCK_MAX_MS))
        } catch (e: Exception) {
            Log.w(TAG, "wake lock: ${e.javaClass.simpleName}")
        }
    }
}
