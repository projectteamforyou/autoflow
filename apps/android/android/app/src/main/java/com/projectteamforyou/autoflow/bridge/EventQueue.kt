package com.projectteamforyou.autoflow.bridge

import com.getcapacitor.JSObject
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Bridge events on their way to the WebView, in order. A loop without a wait makes hundreds of thousands of run events
 * a second and the WebView takes them one by one on the main thread: sent as they came, they froze the app (its Stop
 * button too) and then used up the memory. They leave in small batches, and when more come than the page can take, the
 * oldest step events are left out. How a run stands and how it ended is never left out. Not thread-safe.
 */
internal class EventQueue {
    private class Item(val event: JsonObject) {
        val run: String?
        /** "stepStart", "var"…: what a run did step by step. Of a flood of these only the end is worth showing. */
        val isStep: Boolean
        val variable: String?
        var dropped = 0L

        init {
            val body = if (event.text("kind") == "run") event["event"] as? JsonObject else null
            val type = body?.text("type")
            run = if (body != null) event.text("runId") else null
            isStep = type in STEP_EVENTS
            variable = if (type == "var") body?.text("name") else null
        }

        fun toJs() = JSObject(event.toString()).also { if (dropped > 0) it.put("dropped", dropped) }
    }

    /** What to hand to the page, and the run that ended with it ("runEnded" only). */
    class Out(val js: JSObject, val kind: String?, val endedRun: String?)

    private var items = ArrayDeque<Item>()
    val size get() = items.size
    /** Thinned when it grows beyond this. */
    private var limit = FLOOD

    fun add(event: JsonObject) {
        items.addLast(Item(event))
        if (items.size > limit) {
            thin()
            // What is left may be a lot that has to stay: not looked through again for every event.
            limit = maxOf(FLOOD, items.size + ROOM)
        }
    }

    /** The next [BATCH] events, oldest first. */
    fun take(): List<Out> = List(minOf(BATCH, items.size)) {
        val i = items.removeFirst()
        Out(i.toJs(), i.event.text("kind"), endedRun(i.event))
    }

    /** Drops everything; returns the runs whose end was still on its way to the page. */
    fun clear(): List<String> = items.mapNotNull { endedRun(it.event) }.also { items.clear() }

    /** Leaves out the oldest step events, but no variable's latest value, and notes how many on the run's next event. */
    private fun thin() {
        var left = items.count { it.isStep } - KEEP
        val latest = HashSet<Item>()
        val seen = HashSet<Pair<String?, String>>()
        for (i in items.indices.reversed()) items[i].let { x -> x.variable?.let { if (seen.add(x.run to it)) latest.add(x) } }
        val missing = HashMap<String?, Long>()
        val kept = ArrayDeque<Item>(items.size)
        for (x in items) {
            if (x.isStep && left > 0) {
                left--
                if (x !in latest) {
                    missing[x.run] = (missing[x.run] ?: 0L) + x.dropped + 1
                    continue
                }
            }
            if (x.run != null) x.dropped += missing.remove(x.run) ?: 0L
            kept.addLast(x)
        }
        items = kept
    }

    private fun endedRun(event: JsonObject) = if (event.text("kind") == "runEnded") event.text("runId") else null

    companion object {
        private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.content
        /** Events for one turn of the main thread. */
        const val BATCH = 60
        /** More waiting than this is a flood; so many of the newest step events stay. */
        const val FLOOD = 1000
        const val KEEP = 300
        private const val ROOM = 500
        private val STEP_EVENTS = setOf("stepStart", "stepEnd", "log", "var", "retry", "timeout")
    }
}
