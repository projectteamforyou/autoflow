package com.projectteamforyou.autoflow.run

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.support.RecordedCall
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import com.getcapacitor.JSObject
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.CopyOnWriteArrayList

/** A launcher shortcut or the tile opens the app with a flow's id: the page is asked to run it once, when the user can see it. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class RunRequestsTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private var activity: ActivityController<MainActivity>? = null

    /** A page that listens; Capacitor hands it every event by [successCallback]. */
    private class Page : com.getcapacitor.PluginCall(null, "AutoFlowNative", "page", "addListener", JSObject("""{"eventName":"autoflow://event"}""")) {
        val asked = CopyOnWriteArrayList<String>()
        override fun resolve(data: JSObject?) { if (data?.optString("kind") == "runRequest") asked.add(data.getString("flowId")!!) }
    }

    @Before
    fun setUp() {
        newProcess()
        installWebView()
        RunRequests.takeAll()
        ReflectionHelpers.setField(RunRequests, "last", null)
    }

    @After
    fun tearDown() {
        activity?.pause()?.stop()?.destroy()
        idleUntil(50) { false }
    }

    private fun open(intent: Intent) { activity = Robolectric.buildActivity(MainActivity::class.java, intent).setup() }
    private fun plugin() = activity!!.get().bridge.getPlugin("AutoFlowNative")
    private fun listen() = Page().also { plugin().invoke("addListener", it) }
    private fun requests(): List<String> {
        val c = RecordedCall("run_requests")
        plugin().invoke("run_requests", c)
        assertTrue(idleUntil { c.answers.isNotEmpty() })
        return (c.value as JSONArray).let { a -> (0 until a.length()).map(a::getString) }
    }
    private fun ask(id: String) = RunRequests.intent(app, id)
    private fun settle() = idleUntil(150) { advance(20); false }

    @Test
    fun `after a cold start the page fetches the flow once, whatever happens to the activity`() {
        open(ask("f_1"))
        settle()
        assertEquals(listOf("f_1"), requests())
        assertEquals(emptyList<String>(), requests())
        activity!!.recreate() // font size
        val page = listen()
        settle()
        assertEquals("not again after a recreation", emptyList<String>(), requests() + page.asked)
        val state = Bundle().also { activity!!.saveInstanceState(it) }
        activity!!.pause().stop().destroy()
        // The process was closed: Android puts the activity back with the intent it was opened with first.
        activity = Robolectric.buildActivity(MainActivity::class.java, ask("f_1")).setup(state)
        settle()
        assertEquals(emptyList<String>(), requests())
        activity!!.pause().stop().destroy()
        open(ask("f_1").addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        settle()
        assertEquals("nor from the list of recent apps", emptyList<String>(), requests())
    }

    @Test
    fun `a page that is there hears it once, two quick taps count as one`() {
        open(Intent(app, MainActivity::class.java))
        val page = listen()
        activity!!.newIntent(ask("f_1"))
        activity!!.newIntent(ask("f_1"))
        activity!!.pause().resume()
        settle()
        assertEquals(listOf("f_1"), page.asked)
        assertEquals(emptyList<String>(), requests())
        advance(3000)
        activity!!.newIntent(ask("f_1"))
        activity!!.newIntent(ask("f-2"))
        settle()
        assertEquals("later it is asked for anew", listOf("f_1", "f_1", "f-2"), page.asked)
        activity!!.recreate()
        val next = listen()
        settle()
        assertEquals(0, next.asked.size)
    }

    @Test
    fun `nothing is handed over behind the lock screen or in the background`() {
        val guard = shadowOf(app.getSystemService(KeyguardManager::class.java))
        guard.setKeyguardLocked(true)
        open(ask("f_1"))
        val page = listen()
        settle()
        assertEquals(emptyList<String>(), requests() + page.asked)
        guard.setKeyguardLocked(false)
        advance(400)
        settle()
        assertEquals(listOf("f_1"), page.asked)
        activity!!.pause()
        activity!!.newIntent(ask("f_2"))
        settle()
        assertEquals(emptyList<String>(), requests())
        activity!!.resume()
        settle()
        assertEquals(listOf("f_1", "f_2"), page.asked)
    }

    @Test
    fun `one nobody saw for minutes is forgotten`() {
        shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(true)
        open(ask("f_1"))
        val page = listen()
        advance(RunRequests.KEEP_MS + 1000)
        shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(false)
        advance(400)
        settle()
        assertEquals(emptyList<String>(), requests() + page.asked)
    }

    @Test
    fun `only an id of the right form is taken from an intent, and nothing else`() {
        for (bad in listOf("", " ", "a b", "../x", "f_1\n", "플로우", "x".repeat(65), "<script>")) assertNull(bad, RunRequests.flowOf(ask(bad)))
        assertNull(RunRequests.flowOf(Intent(RunRequests.ACTION)))
        assertNull(RunRequests.flowOf(Intent(RunRequests.ACTION).putExtra(RunRequests.EXTRA_FLOW, 7)))
        assertNull(RunRequests.flowOf(Intent(Intent.ACTION_MAIN).putExtra(RunRequests.EXTRA_FLOW, "f_1")))
        assertNull(RunRequests.flowOf(null))
        assertEquals("f_1", RunRequests.flowOf(ask("f_1")))
        assertEquals(setOf(RunRequests.EXTRA_FLOW), ask("f_1").extras!!.keySet())
        repeat(20) { RunRequests.add("f$it") }
        assertEquals("a flood keeps the newest", listOf("f15", "f16", "f17", "f18", "f19"), RunRequests.takeAll())
    }
}
