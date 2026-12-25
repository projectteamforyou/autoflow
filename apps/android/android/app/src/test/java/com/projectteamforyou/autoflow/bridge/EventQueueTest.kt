package com.projectteamforyou.autoflow.bridge

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class EventQueueTest {
    private fun run(event: String) = Json.parseToJsonElement("""{"kind":"run","runId":"r","event":$event}""") as JsonObject

    @Test
    fun `a flood keeps states, latest values and the newest steps, and counts the rest`() {
        val q = EventQueue()
        q.add(run("""{"type":"state","state":"running","at":1}"""))
        q.add(run("""{"type":"var","name":"once","value":7,"at":2}"""))
        repeat(50_000) { q.add(run("""{"type":"stepStart","stepId":"s","stepType":"setVar","path":"0","at":$it}""")) }
        q.add(run("""{"type":"state","state":"completed","at":3}"""))
        q.add(Json.parseToJsonElement("""{"kind":"runEnded","runId":"r","result":{}}""") as JsonObject)
        val got = generateSequence { q.take().ifEmpty { null } }.onEach { assertTrue(it.size <= EventQueue.BATCH) }.flatten().map { it.js }.toList()
        assertTrue("${got.size}", got.size <= EventQueue.FLOOD + 3)
        assertEquals("running", got[0].getJSONObject("event").getString("state"))
        assertEquals("once", got[1].getJSONObject("event").getString("name"))
        assertEquals("runEnded", got.last().getString("kind"))
        assertEquals("completed", got[got.size - 2].getJSONObject("event").getString("state"))
        assertEquals(49_999, got[got.size - 3].getJSONObject("event").getInt("at"))
        assertEquals("every event is there or counted", 50_004L, got.size + got.sumOf { it.optLong("dropped") })
    }

    @Test
    fun `steps that fail over and over do not hold up the end of the run`() {
        val q = EventQueue()
        repeat(20_000) { q.add(run("""{"type":"stepEnd","stepId":"s","ok":false,"durationMs":0,"error":{"message":"no"},"at":$it}""")) }
        assertTrue("${q.size}", q.size <= 2 * EventQueue.FLOOD)
    }
}
