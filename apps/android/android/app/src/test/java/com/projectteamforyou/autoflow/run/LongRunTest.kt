package com.projectteamforyou.autoflow.run

import android.content.Context
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.flow
import com.projectteamforyou.autoflow.support.flowJson
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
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
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWindowManagerImpl
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/** Runs over time: floods of events, screen off, a service that connects late, fields that get the focus late. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class LongRunTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val results = ConcurrentHashMap<String, JsonObject>()
    private lateinit var unsubscribe: () -> Unit

    @Before
    fun setUp() {
        newProcess()
        unsubscribe = BridgeEvents.subscribe { e -> if ((e["kind"] as? JsonPrimitive)?.content == "runEnded") results[(e["runId"] as JsonPrimitive).content] = e["result"]!!.jsonObject }
    }

    @After
    fun tearDown() {
        RunManager.haltAll("test")
        idleUntil(20_000) { !RunManager.hasActiveRuns() }
        unsubscribe()
    }

    private fun start(id: String, steps: String) = RunManager.start(app, RunManager.StartRequest(flow(id, steps), approvedRisk = true, approvedScreenChange = false))
    private val tap = """{"id":"t","type":"click","target":{"kind":"point","x":100,"y":200}}"""
    private val wait = """{"id":"w","type":"wait","ms":600000}"""

    /** Counts what reaches the page; each event costs the main thread some time, as handing it to the WebView does. */
    private class Page : PluginCall(null, "AutoFlowNative", "cb", "addListener", JSObject("""{"eventName":"autoflow://event"}""")) {
        @Volatile var events = 0
        @Volatile var ended = false
        override fun resolve(data: JSObject?) {
            events++
            if (data?.optString("kind") == "runEnded") ended = true
            val until = System.nanoTime() + 20_000
            while (System.nanoTime() < until) Unit
        }
    }

    @Test
    fun `a loop without a wait leaves the main thread free and still ends`() {
        installWebView()
        val activity = Robolectric.buildActivity(MainActivity::class.java).setup()
        val page = Page()
        activity.get().bridge.getPlugin("AutoFlowNative").invoke("addListener", page)
        start("spin", """{"id":"l","type":"loop","mode":"count","count":1000000,"indexVar":"n","body":[{"id":"x","type":"setVar","name":"hits","value":"n + 1"}]}""")
        val turns = List(30) {
            Thread.sleep(30)
            val before = page.events
            shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(50))
            page.events - before
        }
        assertTrue("events of one turn: $turns", turns.all { it <= 3 * 60 } && turns.sum() > 0)
        RunManager.haltAll("test")
        assertTrue("its end arrives", idleUntil(20_000) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(50)); page.ended })
        activity.pause().stop().destroy()
    }

    @Test
    fun `the processor stays awake while a run is under way, not while it is paused or over`() {
        val id = start("w", wait)
        val lock = ReflectionHelpers.getField<PowerManager.WakeLock>(RunManager, "wakeLock")
        assertTrue(lock.isHeld)
        assertTrue(idleUntil { RunManager.pause(id); !lock.isHeld })
        RunManager.resume(id)
        assertTrue(idleUntil { lock.isHeld })
        RunManager.stop(id)
        assertTrue(idleUntil { !RunManager.hasActiveRuns() && !lock.isHeld })
    }

    @Test
    fun `typing waits for a field that gets the focus late`() {
        val c = connectService()
        shadowOf(c.get()).setCanDispatchGestures(true)
        val id = start("t", """{"id":"y","type":"type","text":"hello"}""")
        assertFalse("not at once", idleUntil(1500) { results.containsKey(id) })
        assertTrue("but not for ever", idleUntil(6000) { results.containsKey(id) })
        assertTrue(results[id].toString().contains(app.getString(com.projectteamforyou.autoflow.R.string.err_no_field)))
        c.destroy()
    }

    @Test
    fun `a flow that woke the process waits for the enabled service to connect`() {
        Settings.Secure.putString(app.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, "${app.packageName}/${AutoFlowAccessibilityService::class.java.name}")
        val id = RunManager.startFromTrigger(app, FlowParser.parse(flowJson("s", steps = tap)), "schedule")!!
        assertFalse(idleUntil(500) { results.containsKey(id) })
        val c = connectService()
        shadowOf(c.get()).setCanDispatchGestures(true)
        assertTrue(idleUntil { shadowOf(c.get()).gesturesDispatched.isNotEmpty() })
        shadowOf(c.get()).gesturesDispatched[0].callback()!!.onCompleted(null)
        assertTrue(idleUntil { results.containsKey(id) })
        assertEquals("\"completed\"", results[id]!!["status"].toString())
        c.destroy()
    }

    @Test
    fun `a question whose run is stopped while it is put up does not stay on the screen`() {
        val c = connectService()
        val service = c.get()
        fun windows() = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views.size
        val before = windows()
        val scope = CoroutineScope(Executors.newSingleThreadExecutor().asCoroutineDispatcher())
        val job = scope.async { service.overlays.confirm("Send it?") }
        Thread.sleep(200) // waiting for the main thread
        val busy = CountDownLatch(1)
        scope.launch { busy.await() }
        Thread.sleep(50)
        shadowOf(Looper.getMainLooper()).idle() // the window goes up
        assertEquals(before + 1, windows())
        job.cancel()
        busy.countDown()
        assertTrue(idleUntil { windows() == before })
        c.destroy()
    }
}
