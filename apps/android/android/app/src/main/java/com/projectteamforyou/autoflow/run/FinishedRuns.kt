package com.projectteamforyou.autoflow.run

import android.content.Context
import android.util.Log
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.engine.RunResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * Runs that ended while no page was there to hear of it (a schedule after a reboot, the app swiped away): the run
 * history lives in the web app, so they were in no list at all. The newest [MAX_RUNS] wait in the app's private files
 * until the page has taken them over (`runs_finished`). A run whose end reached a page is not stored.
 */
object FinishedRuns {
    private const val TAG = "AutoFlowFinished"
    internal const val FILE = "finished-runs.json"
    /** Written first and renamed over [FILE]; a leftover one is an interrupted write and is never read. */
    private const val TEMP_FILE = "finished-runs.json.tmp"
    const val MAX_RUNS = 50
    /** Runs in one answer of `runs_finished`. */
    const val BATCH = 8
    /** All of them together: the file is written anew with every run that ends, also by a schedule that fires each minute. */
    private const val MAX_TOTAL_CHARS = 600_000

    class Finished(val runId: String, val flowId: String, val flowName: String, val source: String, private val result: RunResult, private val events: List<JsonObject>) {
        fun toJson(): JsonObject = buildJsonObject {
            put("runId", runId)
            put("flowId", flowId)
            put("flowName", flowName)
            put("startedAt", result.startedAt)
            put("endedAt", result.endedAt)
            put("result", shortResult(result.toJson()))
            put("events", JsonArray(events))
            put("source", source)
        }
    }

    /** One task at a time and in order: `runs_finished` never misses a run whose storing was asked for before it. */
    private val disk = Dispatchers.IO.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + disk)

    /** Ended, and not known yet whether the page heard of it. */
    private val unsettled = ConcurrentHashMap<String, Finished>()

    /**
     * A run ended: [tell] sends that to the page, which then answers with [seen] or [missed] (AutoFlowNativePlugin).
     * Without a page the run is stored before this returns, while the foreground service still keeps the process alive.
     */
    suspend fun ended(context: Context, run: Finished, tell: () -> Unit) {
        unsettled[run.runId] = run
        val page = BridgeEvents.page
        tell()
        if (page == null || BridgeEvents.page !== page) missed(context, run.runId)?.join()
    }

    /** The page was told how [runId] ended. */
    fun seen(runId: String) {
        unsettled.remove(runId)
    }

    /** No page heard of the end of [runId]: stored, in the background. */
    fun missed(context: Context, runId: String): Job? {
        val run = unsettled.remove(runId) ?: return null
        val app = context.applicationContext ?: context
        return scope.launch {
            try {
                write(app, newest(read(app).filter { it.id != runId } + run.toJson()))
            } catch (e: Exception) {
                Log.w(TAG, "run $runId not stored: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    /** Forgets the runs in [ack] and returns the others, oldest first. */
    suspend fun take(context: Context, ack: Set<String>): List<JsonObject> = withContext(disk) {
        val all = read(context)
        val left = all.filter { it.id !in ack }
        if (left.size < all.size) {
            try {
                write(context, left)
            } catch (e: Exception) {
                // They are offered again next time; the page knows their ids.
                Log.w(TAG, "acknowledged runs not removed: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
        left
    }

    /** The newest runs that fit; the last one always does. */
    private fun newest(runs: List<JsonObject>): List<JsonObject> {
        var room = MAX_TOTAL_CHARS
        val kept = runs.asReversed().take(MAX_RUNS).takeWhile { room -= it.toString().length; room >= 0 }
        return if (kept.isEmpty()) runs.takeLast(1) else kept.asReversed()
    }

    private val JsonObject.id: String? get() = (this["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A damaged file counts as empty (the next run replaces it), a damaged entry is left out. */
    private fun read(context: Context): List<JsonObject> {
        val f = File(context.filesDir, FILE)
        if (!f.isFile) return emptyList()
        return try {
            (FlowParser.json.parseToJsonElement(f.readText()).jsonObject["runs"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it.id != null }
        } catch (e: Exception) {
            Log.w(TAG, "stored runs unreadable: ${e.javaClass.simpleName}")
            emptyList()
        }
    }

    /** Atomic, like the triggers' file: a crash in the middle leaves the previous list intact. */
    private fun write(context: Context, runs: List<JsonObject>) {
        val f = File(context.filesDir, FILE)
        if (runs.isEmpty()) {
            f.delete()
            return
        }
        val tmp = File(context.filesDir, TEMP_FILE)
        try {
            FileOutputStream(tmp).use { out ->
                out.write(buildJsonObject { put("runs", JsonArray(runs)) }.toString().toByteArray(Charsets.UTF_8))
                out.flush()
                out.fd.sync()
            }
            if (!tmp.renameTo(f)) throw IOException("could not save the runs")
        } finally {
            tmp.delete()
        }
    }
}

/**
 * The last events of a run, for [FinishedRuns]. Long values are cut like in the web app's run history (shortEvent in
 * runner.ts): a clipboard of a megabyte, read twice a second, must not fill the memory. Thread-safe.
 */
internal class EventTail {
    private val events = ArrayDeque<Pair<JsonObject, Int>>()
    private var chars = 0

    fun add(event: JsonObject) {
        val e = shortEvent(event)
        // Only the texts and values can be long; the rest of an event is counted as a hundred characters.
        val size = 100 + (e["message"] ?: e["value"])?.toString().orEmpty().length
        synchronized(this) {
            events.addLast(e to size)
            chars += size
            while (events.size > MAX_EVENTS || chars > MAX_CHARS) chars -= events.removeFirst().second
        }
    }

    fun list(): List<JsonObject> = synchronized(this) { events.map { it.first } }

    companion object {
        const val MAX_EVENTS = 200
        /** All events of one run together: fifty runs are read, and handed to the page, at once. */
        private const val MAX_CHARS = 40_000
    }
}

private const val MAX_TEXT = 2_000
private const val MAX_VARS_CHARS = 20_000

private fun cut(s: String) = if (s.length > MAX_TEXT) "${s.take(MAX_TEXT)}… (${s.length})" else s

/** [v] itself, or the beginning of its text when that is long. */
private fun shortValue(v: JsonElement): JsonElement = when (v) {
    JsonNull -> v
    is JsonPrimitive -> if (v.isString && v.content.length > MAX_TEXT) JsonPrimitive(cut(v.content)) else v
    else -> v.toString().let { if (it.length > MAX_TEXT) JsonPrimitive(cut(it)) else v }
}

private fun shortEvent(e: JsonObject): JsonObject {
    val key = when ((e["type"] as? JsonPrimitive)?.content) {
        "log" -> "message"
        "var" -> "value"
        else -> return e
    }
    val old = e[key] ?: return e
    val new = shortValue(old)
    return if (new === old) e else JsonObject(e + (key to new))
}

private fun shortResult(r: JsonObject): JsonObject {
    val vars = r["vars"] as? JsonObject ?: return r
    var room = MAX_VARS_CHARS
    val kept = vars.mapValues { shortValue(it.value) }.filter { (k, v) ->
        room -= k.length + v.toString().length
        room >= 0
    }
    return JsonObject(r + ("vars" to JsonObject(kept)))
}
