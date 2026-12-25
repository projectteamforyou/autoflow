package com.projectteamforyou.autoflow.run

import android.content.Context
import android.os.PowerManager
import android.util.Log
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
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
import com.projectteamforyou.autoflow.system.Notifications
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns every native run in the process. Runs execute on [Dispatchers.Default] (never the main thread); each one streams
 * its RunEvents to the bridge, keeps the foreground "run" notification current and shows the floating Halt button
 * while anything is running. The foreground service exists only while at least one run is active.
 */
object RunManager {
    private const val TAG = "AutoFlowRuns"
    private const val WAKE_LOCK_MAX_MS = 30 * 60_000L
    /** Steps performed through the accessibility service. */
    private val INPUT_STEPS = setOf("click", "drag", "scroll", "key", "type", "androidGlobal")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    class Active(val flow: Flow, val run: FlowRun, val origin: String, val drivesInput: Boolean = true) {
        @Volatile var state: RunState = RunState.IDLE
        @Volatile var countdownMs: Long = 0
        @Volatile var stepLabel: String? = null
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
    fun isRunning(flowId: String) = runs.values.any { it.flow.id == flowId }
    /** A run that is not paused needs the screen on (the Halt overlay keeps it from timing out). */
    fun keepsScreenOn() = runs.values.any { it.state != RunState.PAUSED }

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
    )

    /** Starts a run and returns its id; events arrive on [BridgeEvents]. */
    fun start(context: Context, req: StartRequest): String {
        val app = context.applicationContext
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
                confirmScreenChange = { _, _ -> req.approvedScreenChange },
                resolveFlow = resolve,
                onEvent = { e -> active?.let { onEvent(app, it, e) } },
            ),
        )
        val a = Active(req.flow, run, req.origin, drivesInput(req.flow, resolve))
        active = a
        runs[run.id] = a
        // A trigger-started run: the web app learns its id before any of its events (it buffers early ones anyway).
        (backend as? AndroidBackend)?.paused = { run.currentState == RunState.PAUSED }
        if (req.origin != "manual") {
            BridgeEvents.triggerRun(run.id, req.flow.id, triggerSource(req.origin))
        }
        RunService.update(app)
        updateWakeLock(app)
        a.job = scope.launch {
            val result = try {
                run.start()
            } finally {
                runs.remove(run.id)
                updateWakeLock(app)
            }
            val source = if (req.origin == "manual") "manual" else triggerSource(req.origin)
            FinishedRuns.ended(app, FinishedRuns.Finished(run.id, req.flow.id, req.flow.name, source, result, a.events.list())) {
                BridgeEvents.runEnded(run.id, result.toJson())
            }
            Log.i(TAG, "run ${run.id} (${req.origin}) ended: ${result.status.json}")
            RunService.update(app)
            AutoFlowAccessibilityService.instance?.onRunsChanged()
            // Trigger-started runs have nobody watching: every way such a run does not happen (device locked, screen
            // capture not enabled, risk or a changed screen not approved, a failing step) ends as FAILED with a message.
            if (req.origin != "manual" && result.status == RunStatus.FAILED) {
                Notifications.postRunFailed(app, req.flow.id, req.flow.name, result.error?.message ?: result.reason)
            }
        }
        AutoFlowAccessibilityService.instance?.onRunsChanged()
        return run.id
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
        val json = e.toJson()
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
        val hit = runs.values.filter { it.state != RunState.PAUSED && it.drivesInput }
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
        val active = runs.values.filter { it.state != RunState.PAUSED }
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
