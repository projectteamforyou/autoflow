package com.projectteamforyou.autoflow.bridge

import android.os.SystemClock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Process-wide fan-out of `BridgeEvent`s (packages/core/src/bridge.ts). The Capacitor plugin subscribes while the
 * WebView is alive and forwards each event to JS as the "autoflow://event" listener; native parts (run notification,
 * Halt overlay) subscribe too.
 */
object BridgeEvents {
    const val EVENT_NAME = "autoflow://event"

    private val listeners = CopyOnWriteArraySet<(JsonObject) -> Unit>()

    fun subscribe(listener: (JsonObject) -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    /** The plugin whose page gets the events; null while there is no WebView (nobody sees what is sent then). */
    @Volatile var page: Any? = null
        private set

    /** A point picked while no page was there, and when (elapsedRealtime). Guarded by this object. */
    private var keptPoint: Pair<JsonObject, Long>? = null

    /**
     * Like [subscribe], for the plugin of a page ([owner]). A point picked shortly before, while the page was gone, is
     * sent again: the app had been closed under the pick and was opened again with its result.
     */
    fun attachPage(owner: Any, listener: (JsonObject) -> Unit): () -> Unit {
        val point = synchronized(this) {
            listeners.add(listener)
            page = owner
            keptPoint.also { keptPoint = null }
        }
        if (point != null && SystemClock.elapsedRealtime() - point.second <= KEEP_POINT_MS) listener(point.first)
        return {
            synchronized(this) {
                listeners.remove(listener)
                // A newer page may be there already: Android can destroy the old activity after it created the next one.
                if (page === owner) page = null
            }
        }
    }

    fun emit(event: JsonObject) {
        for (l in listeners) {
            try {
                l(event)
            } catch (_: Throwable) {
                /* one broken listener must not starve the others */
            }
        }
    }

    fun run(runId: String, event: JsonElement) = emit(buildJsonObject { put("kind", "run"); put("runId", runId); put("event", event) })
    fun runEnded(runId: String, result: JsonElement) = emit(buildJsonObject { put("kind", "runEnded"); put("runId", runId); put("result", result) })
    /**
     * A trigger started [runId] (TriggerSource in bridge.ts: hotkey, schedule, appEvent, deviceEvent, keyforge,
     * notification); the web app then follows the run like its own. Sent before the run's own events.
     */
    fun triggerRun(runId: String, flowId: String, source: String, waiting: Boolean = false) =
        emit(buildJsonObject { put("kind", "triggerRun"); put("runId", runId); put("flowId", flowId); put("source", source); if (waiting) put("waiting", true) })
    fun hotkey(action: String, flowId: String? = null) = emit(buildJsonObject { put("kind", "hotkey"); put("action", action); flowId?.let { put("flowId", it) } })
    fun permission(permission: String, granted: Boolean) = emit(buildJsonObject { put("kind", "permission"); put("permission", permission); put("granted", granted) })
    fun recording(event: JsonObject) = emit(buildJsonObject { put("kind", "recording"); put("event", event) })
    fun profileActivated(profileId: String?) = emit(buildJsonObject { put("kind", "profileActivated"); put("profileId", profileId?.let { kotlinx.serialization.json.JsonPrimitive(it) } ?: kotlinx.serialization.json.JsonNull) })
    /** The recording was ended over the other app: the page takes it over. */
    fun recordingEnded() = emit(buildJsonObject { put("kind", "recordingEnded") })
    /** A flow asked for outside the app ([com.projectteamforyou.autoflow.run.RunRequests]): the page runs it as with its Run button. */
    fun runRequest(flowId: String) = emit(buildJsonObject { put("kind", "runRequest"); put("flowId", flowId) })
    /** [picked]: the answer of `pick_point`. */
    fun pointPicked(picked: JsonObject) {
        val event = JsonObject(picked + ("kind" to kotlinx.serialization.json.JsonPrimitive("pointPicked")))
        synchronized(this) { keptPoint = if (page == null) event to SystemClock.elapsedRealtime() else null }
        emit(event)
    }

    /** Somebody who opens the app later than this is not waiting for the point any more. */
    private const val KEEP_POINT_MS = 5 * 60_000L
}
