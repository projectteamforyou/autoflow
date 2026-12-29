package com.projectteamforyou.autoflow.run

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.bridge.BridgeEvents

/**
 * Flows asked for outside the app: a launcher shortcut or the Quick Settings tile opens [MainActivity] with the flow's id
 * and nothing else. Nothing is started here. The id waits until the app is on the screen of an unlocked phone and goes to
 * the page, once, which starts the flow as its own Run button does (questions and start bar included). Any app can send
 * such an intent, so that is all it can bring about.
 */
object RunRequests {
    const val ACTION = "com.projectteamforyou.autoflow.action.RUN_FLOW"
    const val EXTRA_FLOW = "flowId"
    /** Somebody who sees the app later than this is not waiting for the flow any more. */
    internal const val KEEP_MS = 2 * 60_000L
    /** The second of two quick taps on a shortcut means the same one run. */
    internal const val TWICE_MS = 1_500L
    private const val MAX_WAITING = 5
    /** The schema's id. */
    private val ID = Regex("[A-Za-z0-9_-]{1,64}")

    /** Flow ids and when they were asked for (elapsedRealtime), oldest first. Guarded by this object. */
    private val waiting = LinkedHashMap<String, Long>()
    private var last: Pair<String, Long>? = null

    fun isFlowId(id: String) = ID.matches(id)

    fun intent(context: Context, flowId: String): Intent = Intent(context, MainActivity::class.java)
        .setAction(ACTION).putExtra(EXTRA_FLOW, flowId).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    /** The flow [intent] asks for; null for every other intent, one opened again from the list of recent apps too. */
    fun flowOf(intent: Intent?): String? {
        if (intent?.action != ACTION || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return null
        return try {
            intent.getStringExtra(EXTRA_FLOW)?.takeIf(::isFlowId)
        } catch (_: RuntimeException) {
            null // extras of another app that cannot be read here
        }
    }

    @Synchronized
    fun add(flowId: String) {
        val now = SystemClock.elapsedRealtime()
        if (last?.let { (id, at) -> id == flowId && now - at < TWICE_MS } == true) return
        last = flowId to now
        waiting.remove(flowId)
        waiting[flowId] = now
        while (waiting.size > MAX_WAITING) waiting.remove(waiting.keys.first())
    }

    @get:Synchronized
    val any: Boolean get() = waiting.isNotEmpty()

    /** Tells the page; what it does not hear stays here for `run_requests`. */
    fun tell() {
        for (id in synchronized(this) { waiting.keys.toList() }) BridgeEvents.runRequest(id)
    }

    /** True once for each request that is still wanted: the caller hands it to the page. */
    @Synchronized
    fun take(flowId: String): Boolean = waiting.remove(flowId)?.let { SystemClock.elapsedRealtime() - it <= KEEP_MS } == true

    @Synchronized
    fun takeAll(): List<String> = waiting.keys.toList().filter(::take)
}
