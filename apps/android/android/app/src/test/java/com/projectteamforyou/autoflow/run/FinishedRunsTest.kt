package com.projectteamforyou.autoflow.run

import android.content.Context
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.support.RecordedCall
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.flow
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/** Runs that end while no page is there reach the page's run history later; those it saw are not offered again. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class FinishedRunsTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val file get() = File(app.filesDir, "finished-runs.json")
    private var activity: ActivityController<MainActivity>? = null

    /** The page's listener for bridge events. */
    private class Page : PluginCall(null, "AutoFlowNative", "cb", "addListener", JSObject("""{"eventName":"autoflow://event"}""")) {
        val ended = CopyOnWriteArrayList<String>()
        override fun resolve(data: JSObject?) {
            if (data?.optString("kind") == "runEnded") ended.add(data.getString("runId")!!)
        }
    }

    @Before
    fun setUp() {
        newProcess()
        installWebView()
        // A page another test left behind.
        ReflectionHelpers.setField(BridgeEvents, "page", null)
    }

    @After
    fun tearDown() {
        RunManager.haltAll("test")
        idleUntil { !RunManager.hasActiveRuns() }
        close()
    }

    private fun open(listen: Boolean = true): Page {
        activity = Robolectric.buildActivity(MainActivity::class.java).setup()
        return Page().also { if (listen) plugin().invoke("addListener", it) }
    }

    private fun close() {
        activity?.pause()?.stop()?.destroy()
        activity = null
    }

    private fun plugin() = activity!!.get().bridge.getPlugin("AutoFlowNative")

    private fun finished(vararg ack: String): List<JSONObject> {
        val c = RecordedCall("runs_finished", if (ack.isEmpty()) "{}" else JSONObject().put("ack", JSONArray(ack.toList())).toString())
        plugin().invoke("runs_finished", c)
        assertTrue(idleUntil { c.answers.isNotEmpty() })
        val runs = (c.value as JSONObject).getJSONArray("runs")
        return List(runs.length()) { runs.getJSONObject(it) }
    }

    private fun steps(n: Int) = (1..n).joinToString(",") { """{"id":"s$it","type":"log","level":"info","message":"m$it"}""" }

    private fun run(id: String, steps: String = steps(1), origin: String = "schedule"): String {
        val runId = RunManager.start(app, RunManager.StartRequest(flow(id, steps), approvedRisk = false, approvedScreenChange = false, origin = origin))
        assertTrue(idleUntil { !RunManager.isActiveRun(runId) })
        return runId
    }

    /** The file is not there before the first run has been written. */
    private fun kept(id: String) = file.isFile && id in file.readText()
    private fun stored() = if (file.isFile) JSONObject(file.readText()).getJSONArray("runs").length() else 0

    @Test
    fun `a run without a page is handed over once, with its result and last events`() {
        val id = run("morning", steps(150))
        assertTrue("kept across a restart", idleUntil { stored() == 1 })
        val page = open()
        val r = finished().single()
        assertEquals(id, r.getString("runId"))
        assertEquals("morning", r.getString("flowId"))
        assertEquals("morning", r.getString("flowName"))
        assertEquals("schedule", r.getString("source"))
        assertEquals("completed", r.getJSONObject("result").getString("status"))
        assertEquals(r.getJSONObject("result").getLong("startedAt"), r.getLong("startedAt"))
        assertEquals(r.getJSONObject("result").getLong("endedAt"), r.getLong("endedAt"))
        val events = r.getJSONArray("events")
        assertEquals("only the end of a long run", 200, events.length())
        assertEquals("completed", events.getJSONObject(199).getString("state"))
        assertEquals("offered again until it is acknowledged", id, finished("other").single().getString("runId"))
        assertEquals(0, finished(id).size)
        assertEquals(0, finished().size)
        assertEquals(0, page.ended.size)
    }

    @Test
    fun `a run the page saw is not stored`() {
        val page = open()
        val id = run("seen")
        assertTrue(idleUntil { id in page.ended })
        assertEquals(0, finished().size)
        assertFalse(file.exists())
    }

    @Test
    fun `a run that ends before the page listens, or as it goes away, is kept`() {
        open(listen = false)
        val early = run("early")
        assertTrue(idleUntil { stored() == 1 })
        assertEquals(early, finished().single().getString("runId"))
        close()

        val page = open()
        val late = RunManager.start(app, RunManager.StartRequest(flow("late", steps(1)), approvedRisk = false, approvedScreenChange = false))
        // Without turning the main looper: its end is still on its way to the page when that is destroyed.
        val until = System.nanoTime() + 10_000_000_000
        while (RunManager.isActiveRun(late) && System.nanoTime() < until) Thread.sleep(5)
        Thread.sleep(100)
        ReflectionHelpers.callInstanceMethod<Any?>(plugin().instance, "handleOnDestroy")
        assertTrue(idleUntil { stored() == 2 })
        assertFalse(late in page.ended)
        close()
        open()
        assertEquals(listOf("schedule", "manual"), finished().map { it.getString("source") })
    }

    @Test
    fun `the newest fifty are kept, and a damaged file costs only itself`() {
        for (text in listOf("", "{", "[]", "null", """{"runs":7}""", "\u0000".repeat(500))) {
            file.writeText(text)
            open()
            assertEquals(text, 0, finished().size)
            close()
        }
        file.writeText("""{"runs":[null,3,{"flowId":"no id"},{"runId":"good"}]}""")
        // Each stored before the next one starts: two that end in the same moment may be stored in either order.
        val ids = (1..52).map { n -> run("f$n").also { id -> assertTrue(idleUntil { kept(id) }) } }
        assertEquals(50, stored())
        open()
        // A few at a time, as the page asks for them: each question acknowledges the answer before.
        val got = ArrayList<String>()
        var part = finished()
        while (part.isNotEmpty()) {
            assertTrue("${part.size}", part.size <= FinishedRuns.BATCH)
            val now = part.map { it.getString("runId") }
            got += now
            part = finished(*now.toTypedArray())
        }
        assertEquals(ids.takeLast(50), got)
    }

    @Test
    fun `all kept runs together stay small`() {
        // Each about 40,000 characters: the newest ones that fit are kept.
        val long = (1..30).joinToString(",") { """{"id":"s$it","type":"log","level":"info","message":"${"y".repeat(1900)}"}""" }
        val ids = (1..25).map { n -> run("g$n", long).also { id -> assertTrue(idleUntil { kept(id) }) } }
        assertTrue("${file.length()}", file.length() < 700_000)
        assertTrue(stored() in 5..24)
        assertTrue(ids.last() in file.readText())
    }

    @Test
    fun `long texts are cut before they are kept`() {
        run("big", """{"id":"a","type":"setVar","name":"s","value":"'${"x".repeat(1500)}'"},{"id":"b","type":"setVar","name":"s","value":"s + s + s + s"},{"id":"n","type":"setVar","name":"n","value":"7"}""")
        assertTrue(idleUntil { stored() == 1 })
        open()
        val r = finished().single()
        val vars = r.getJSONObject("result").getJSONObject("vars")
        assertEquals("${r.getJSONObject("result")}", "completed", r.getJSONObject("result").getString("status"))
        assertEquals("x".repeat(2000) + "… (6000)", vars.getString("s"))
        assertEquals(7, vars.getInt("n"))
        assertTrue(file.length() < 10_000)
    }
}
