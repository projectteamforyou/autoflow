package com.projectteamforyou.autoflow.a11y

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Context
import android.graphics.RectF
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.Button
import android.widget.TextView
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.keyforge.ProfileManager
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.flow
import com.projectteamforyou.autoflow.support.flowJson
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWindowManagerImpl
import org.robolectric.util.ReflectionHelpers

/** The accessibility service with real runs: the Halt button, gestures, recording, key mappings and hotkeys. */
@RunWith(RobolectricTestRunner::class)
class ServiceTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var controller: ServiceController<AutoFlowAccessibilityService>
    private lateinit var service: AutoFlowAccessibilityService
    private val scope = CoroutineScope(Dispatchers.Default)

    @Before
    fun setUp() {
        newProcess()
        controller = connectService()
        service = controller.get()
        shadowOf(service).setCanDispatchGestures(true)
    }

    @After
    fun tearDown() {
        RunManager.haltAll("test")
        idleUntil { !RunManager.hasActiveRuns() }
        ProfileManager.apply(JsonArray(emptyList()), false)
        TriggerEngine.sync(app, JsonArray(emptyList()), null)
        scope.cancel()
        controller.destroy()
        idleUntil(50) { false }
    }

    private fun windows(): List<View> =
        Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views

    private fun halt(): View? = windows().firstOrNull { it.contentDescription == service.getString(R.string.halt_button) }
    private fun gestures() = shadowOf(service).gesturesDispatched
    private fun startPoint(g: GestureDescription) = RectF().also { g.getStroke(0).path.computeBounds(it, true) }.let { listOf(it.left, it.top) }

    private fun start(id: String, steps: String? = null): String {
        val f = if (steps == null) flow(id) else flow(id, steps)
        return RunManager.start(app, RunManager.StartRequest(f, approvedRisk = true, approvedScreenChange = false))
    }

    private fun front(pkg: String, cls: String) {
        val e = android.view.accessibility.AccessibilityEvent.obtain(android.view.accessibility.AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED)
        e.packageName = pkg
        e.className = cls
        service.onAccessibilityEvent(e)
    }

    private fun touch(v: View, action: Int, x: Float, y: Float) {
        val e = MotionEvent.obtain(0, android.os.SystemClock.uptimeMillis(), action, x, y, 0)
        v.dispatchTouchEvent(e)
        e.recycle()
    }

    private fun tap(v: View, x: Float, y: Float) {
        touch(v, MotionEvent.ACTION_DOWN, x, y)
        touch(v, MotionEvent.ACTION_UP, x, y)
    }

    @Test
    fun `the halt button shows while a flow runs and stops everything`() {
        start("a")
        start("b")
        assertTrue(idleUntil { halt() != null })
        assertNotEquals(0, (halt()!!.layoutParams as WindowManager.LayoutParams).flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        tap(halt()!!, 20f, 20f)
        assertTrue(idleUntil { !RunManager.hasActiveRuns() })
        assertTrue("gone with the last run", idleUntil { halt() == null })
    }

    @Test
    fun `stopping one run does not stop the others`() {
        val b = start("b")
        assertTrue(idleUntil { halt() != null })
        val a = start("a", """{"id":"h","type":"click","holdMs":5000,"target":{"kind":"point","x":200,"y":300}}""")
        assertTrue(idleUntil { advance(10); gestures().isNotEmpty() })
        val before = gestures().size
        RunManager.stop(a)
        assertTrue(idleUntil { gestures().size > before })
        // Android delivers the cancelling touch to the Halt button it was aimed at.
        val (x, y) = service.overlays.haltCenter()!!
        tap(halt()!!, x, y)
        assertTrue(idleUntil { !RunManager.isActiveRun(a) })
        assertFalse(idleUntil(300) { !RunManager.isActiveRun(b) })
        // The user's own tap on the very same spot still halts.
        tap(halt()!!, x, y)
        assertTrue(idleUntil { !RunManager.isActiveRun(b) })
    }

    @Test
    fun `stopping a run that only waits leaves the gesture of another one alone`() {
        start("press", """{"id":"h","type":"click","holdMs":5000,"target":{"kind":"point","x":200,"y":300}}""")
        assertTrue(idleUntil { advance(10); gestures().size == 1 })
        val waiting = start("waits")
        RunManager.stop(waiting)
        assertTrue(idleUntil { !RunManager.isActiveRun(waiting) })
        assertFalse("no cancelling touch", idleUntil(300) { gestures().size > 1 })
    }

    @Test
    fun `gestures of two runs come one after the other, and a cut-off tap is made again`() {
        val tap = """{"id":"t","type":"click","target":{"kind":"point","x":200,"y":300}}"""
        val a = start("a", tap)
        val b = start("b", tap)
        assertTrue(idleUntil { advance(10); gestures().size == 1 })
        assertFalse("the second waits for the first", idleUntil(300) { advance(10); gestures().size > 1 })
        gestures().last().callback()!!.onCancelled(null) // a finger on the screen
        assertTrue("again", idleUntil { advance(10); gestures().size == 2 })
        gestures().last().callback()!!.onCompleted(null)
        assertTrue(idleUntil { advance(10); gestures().size == 3 })
        gestures().last().callback()!!.onCompleted(null)
        assertTrue(idleUntil { !RunManager.isActiveRun(a) && !RunManager.isActiveRun(b) })
    }

    @Test
    fun `a run paused while its tap waited for its turn does not tap over Settings`() {
        start("press", """{"id":"h","type":"click","holdMs":5000,"target":{"kind":"point","x":200,"y":300}}""")
        assertTrue(idleUntil { advance(10); gestures().size == 1 })
        val b = start("b", """{"id":"t","type":"click","target":{"kind":"point","x":200,"y":300}}""")
        idleUntil(200) { advance(10); false }
        assertEquals("Halt stays while a tap under it only waits", View.VISIBLE, halt()!!.visibility)
        RunManager.pause(b)
        front("com.android.settings", "com.android.settings.Settings")
        val sent = gestures().size
        gestures()[0].callback()!!.onCancelled(null)
        assertFalse("nothing while it is paused", idleUntil(400) { advance(10); gestures().drop(sent).any { it.description().getStroke(0).duration > 1 } })
        RunManager.resume(b)
        assertTrue("and then it ends", idleUntil { advance(10); !RunManager.isActiveRun(b) })
        assertFalse(gestures().drop(sent).any { it.description().getStroke(0).duration > 1 })
    }

    @Test
    fun `a protected screen ends the runs that tap, not those that wait or are paused`() {
        val waits = start("waits")
        val taps = start("taps", """{"id":"w","type":"wait","ms":600000},{"id":"t","type":"click","target":{"kind":"point","x":1,"y":1}}""")
        val paused = start("paused", """{"id":"w","type":"wait","ms":600000},{"id":"t","type":"click","target":{"kind":"point","x":1,"y":1}}""")
        assertTrue(idleUntil { RunManager.pause(paused); RunManager.activeRuns().any { it.first == paused && it.second.state == com.projectteamforyou.autoflow.engine.RunState.PAUSED } })
        RunManager.failAll("locked")
        assertTrue(idleUntil { !RunManager.isActiveRun(taps) })
        assertTrue(RunManager.isActiveRun(waits) && RunManager.isActiveRun(paused))
    }

    @Test
    fun `a tap under the halt button waits until the button is really out of the way`() {
        start("a")
        assertTrue(idleUntil { halt() != null })
        val (x, y) = service.overlays.haltCenter()!!
        val before = gestures().size
        val job = scope.async { service.tap(x, y, 0, 1) }
        assertTrue(idleUntil { halt()!!.visibility == View.GONE })
        assertEquals("not before the window change has taken effect", before, gestures().size)
        assertTrue(idleUntil { advance(10); gestures().size > before })
        gestures().last().callback()!!.onCompleted(null)
        assertTrue(idleUntil { job.isCompleted })
        assertTrue(idleUntil { halt()!!.visibility == View.VISIBLE })
    }

    @Test
    fun `a list of swipes runs one after the other, along the path of the step`() {
        val run = start("a", """{"id":"l","type":"forEach","list":"[1, 2]","itemVar":"n","body":[{"id":"d","type":"drag","from":{"kind":"point","x":200,"y":400},"to":{"kind":"point","x":200,"y":100},"durationMs":300}]}""")
        repeat(2) { i ->
            assertTrue("swipe ${i + 1}", idleUntil { advance(10); gestures().size == i + 1 })
            val g = gestures().last()
            val stroke = g.description().getStroke(0)
            val b = RectF().also { stroke.path.computeBounds(it, true) }
            assertEquals(listOf(200f, 100f, 200f, 400f), listOf(b.left, b.top, b.right, b.bottom))
            assertEquals(300L, stroke.duration)
            assertFalse("the next one waits for this one", idleUntil(150) { gestures().size > i + 1 })
            g.callback()!!.onCompleted(null)
        }
        assertTrue(idleUntil { !RunManager.isActiveRun(run) })
        assertEquals(2, gestures().size)
    }

    @Test
    fun `an overlay taken down before its first frame does not stay`() {
        val v = View(service)
        assertTrue(service.overlays.add(v, service.overlays.paramsFor(true)))
        assertTrue(v in windows())
        ReflectionHelpers.setField(View::class.java, v, "mAttachInfo", null) // what a window is before its first frame
        service.overlays.remove(v)
        assertFalse(v in windows())
        service.overlays.remove(v) // unknown now: no crash
    }

    @Test
    fun `recording replays each touch into the app below, without recording it again`() {
        service.overlays.recorder.start()
        val root = windows().last() as ViewGroup
        assertEquals(service.getString(R.string.recording_banner), (root.getChildAt(0) as TextView).text)
        val before = gestures().size
        tap(root, 300f, 700f)
        val p = root.layoutParams as WindowManager.LayoutParams
        assertEquals("still records: a second tap may follow", 0, p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
        advance(TouchBurst.GAP_MS)
        assertNotEquals("touches pass through", 0, p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
        assertEquals("not before that has taken effect", before, gestures().size)
        advance(100)
        assertEquals(before + 1, gestures().size)
        assertEquals(listOf(300f, 700f), startPoint(gestures().last().description()))
        gestures().last().callback()!!.onCompleted(null)
        assertEquals("records again", 0, p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)

        advance(1000) // text right after a tap is the app's own answer to it
        val typed = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { text.add("hé"); addedCount = 2; fromIndex = 0 }
        service.onAccessibilityEvent(typed)
        val secret = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { text.add("hunter2"); addedCount = 7; fromIndex = 0; isPassword = true }
        service.onAccessibilityEvent(secret)
        val events = service.overlays.recorder.stop().map { it.toString() }
        assertEquals(2 + 4 + 14, events.size)
        assertTrue(events[2].contains("\"h\""))
        assertTrue("passwords only as placeholders", events.drop(6).all { "\"key\":\"x\"" in it && "\"sensitive\":true" in it })
        assertFalse(root in windows())
    }

    @Test
    fun `a double tap while recording is recorded whole and reaches the app as one double tap`() {
        service.overlays.recorder.start()
        val root = windows().last() as ViewGroup
        val before = gestures().size
        tap(root, 300f, 700f)
        advance(100)
        tap(root, 302f, 701f)
        advance(TouchBurst.GAP_MS + 100)
        assertEquals("one gesture for both taps", before + 1, gestures().size)
        val g = gestures().last().description()
        assertEquals(2, g.strokeCount)
        val gap = g.getStroke(1).startTime - (g.getStroke(0).startTime + g.getStroke(0).duration)
        assertTrue("the pause between the taps is kept: $gap", gap in 50..150)
        assertEquals("down and up of both", 4, service.overlays.recorder.stop().size)
    }

    @Test
    fun `recording that cannot show its overlay fails instead of pretending`() {
        val taken = View(service)
        val real = service.overlays
        ReflectionHelpers.setField(real, "wm", java.lang.reflect.Proxy.newProxyInstance(javaClass.classLoader, arrayOf(WindowManager::class.java)) { _, m, _ ->
            if (m.name == "addView") throw WindowManager.BadTokenException("refused") else null
        })
        assertFalse(real.add(taken, real.paramsFor(true)))
        try {
            real.recorder.start()
            org.junit.Assert.fail("should throw")
        } catch (_: IllegalStateException) {
        }
        assertFalse(real.recorder.active)
    }

    @Test
    fun `turning the service off fails the gesture in flight and removes every overlay`() {
        val id = start("tap", """{"id":"t","type":"click","target":{"kind":"point","x":100,"y":200}}""")
        assertTrue(idleUntil { gestures().isNotEmpty() })
        assertTrue(RunManager.isActiveRun(id))
        service.onUnbind(null)
        assertTrue("the run does not hang", idleUntil { !RunManager.isActiveRun(id) })
        assertNull(AutoFlowAccessibilityService.instance)
        assertTrue(idleUntil { halt() == null })
    }

    @Test
    fun `flows never act on the lock screen or in Settings`() {
        shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(true)
        for (pkg in listOf(null, "com.android.settings")) {
            if (pkg != null) {
                shadowOf(app.getSystemService(KeyguardManager::class.java)).setKeyguardLocked(false)
                ReflectionHelpers.setField(service, "foregroundPackage", pkg)
            }
            try {
                service.guardProtectedScreen()
                org.junit.Assert.fail("acted on ${pkg ?: "the lock screen"}")
            } catch (e: BackendException) {
                assertTrue(e.fatal)
            }
        }
    }

    private fun key(code: Int, meta: Int = 0, action: Int = KeyEvent.ACTION_DOWN): Boolean =
        ReflectionHelpers.callInstanceMethod(service, "onKeyEvent", ReflectionHelpers.ClassParameter.from(KeyEvent::class.java, KeyEvent(0, 0, action, code, 0, meta)))

    @Test
    fun `hotkeys start, pause and stop flows and never reach the app below`() {
        val ctrl = KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON
        val hotkeys = """{"start":{"key":"-","modifiers":["ctrl"]},"pause":{"key":"F8","modifiers":[]},"stop":{"key":"F9","modifiers":[]}}"""
        TriggerEngine.sync(app, Json.parseToJsonElement("[${flowJson("hot", hotkeys = hotkeys)}]") as JsonArray, Json.parseToJsonElement("""{"key":"Escape","modifiers":["ctrl","alt"]}"""))
        assertFalse("typing is left alone", key(KeyEvent.KEYCODE_MINUS))
        assertTrue(key(KeyEvent.KEYCODE_MINUS, ctrl))
        assertTrue("the release too", key(KeyEvent.KEYCODE_MINUS, ctrl, KeyEvent.ACTION_UP))
        assertTrue(RunManager.isRunning("hot"))
        assertTrue(idleUntil { RunManager.active().first().state == com.projectteamforyou.autoflow.engine.RunState.RUNNING })
        assertTrue(key(KeyEvent.KEYCODE_F8))
        assertTrue(idleUntil { !RunManager.keepsScreenOn() })
        assertTrue(key(KeyEvent.KEYCODE_F8))
        assertTrue(idleUntil { RunManager.keepsScreenOn() })
        assertTrue(key(KeyEvent.KEYCODE_F9))
        assertTrue(idleUntil { !RunManager.hasActiveRuns() })
        start("x")
        assertTrue(key(KeyEvent.KEYCODE_ESCAPE, ctrl or KeyEvent.META_ALT_ON or KeyEvent.META_ALT_LEFT_ON))
        assertTrue(idleUntil { !RunManager.hasActiveRuns() })
    }

    @Test
    fun `an edited key mapping replaces the old one at once`() {
        fun profiles(action: String) = Json.parseToJsonElement(
            """[{"id":"p","name":"P","enabled":true,"rules":[],"layers":[{"id":"base","mappings":[{"id":"m","from":{"kind":"key","key":"F6","modifiers":[]},"to":{"kind":"flow","flowId":"$action"}}]}]}]""",
        )
        TriggerEngine.sync(app, Json.parseToJsonElement("[${flowJson("one")},${flowJson("two")}]") as JsonArray, null)
        val (active, warnings) = ProfileManager.apply(profiles("one"), true)
        assertEquals("$warnings", "p", active)
        ProfileManager.apply(profiles("two"), true)
        assertTrue(key(KeyEvent.KEYCODE_F6))
        assertTrue(idleUntil(3000) { RunManager.hasActiveRuns() })
        assertEquals(listOf("two"), RunManager.active().map { it.flow.id })
    }

    @Test
    fun `global actions reach Android or say which version they need`() {
        for ((name, id) in mapOf("back" to AccessibilityService.GLOBAL_ACTION_BACK, "home" to AccessibilityService.GLOBAL_ACTION_HOME, "recents" to AccessibilityService.GLOBAL_ACTION_RECENTS, "notifications" to AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS, "quickSettings" to AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS, "powerDialog" to AccessibilityService.GLOBAL_ACTION_POWER_DIALOG)) {
            service.globalAction(name)
            assertEquals(id, shadowOf(service).globalActionsPerformed.last())
        }
        for (name in listOf("lockScreen", "screenshot")) {
            val works = runCatching { service.globalAction(name) }.isSuccess
            assertEquals(android.os.Build.VERSION.SDK_INT >= 28, works)
        }
    }

    @Test
    fun `the question of a confirm step can be answered`() {
        for ((label, answer) in listOf(R.string.confirm_yes to true, R.string.confirm_no to false)) {
            val job = scope.async { service.overlays.confirm("Send it?") }
            fun button(v: View): Button? = if (v is Button && v.text == service.getString(label)) v else (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { button(g.getChildAt(it)) } }
            assertTrue(idleUntil { windows().any { button(it) != null } })
            val w = windows().first { button(it) != null }
            assertNotNull(w)
            button(w)!!.performClick()
            assertTrue(idleUntil { job.isCompleted })
            assertEquals(answer, job.getCompleted())
            assertFalse(w in windows())
        }
    }

    @Test
    fun `turning the service off while a question is open fails the step instead of answering no`() {
        val ended = java.util.concurrent.ConcurrentHashMap<String, String>()
        val unsubscribe = com.projectteamforyou.autoflow.bridge.BridgeEvents.subscribe { e -> if ("runEnded" in e["kind"].toString()) ended["end"] = e["result"].toString() }
        val asks = """{"id":"q","type":"confirm","message":"Send it?","resultVar":"yes"},{"id":"after","type":"setVar","name":"went","value":"'on'"}"""
        fun no(v: View): Button? = if (v is Button && v.text == service.getString(R.string.confirm_no)) v else (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { no(g.getChildAt(it)) } }
        try {
            start("answered", asks)
            assertTrue(idleUntil { windows().any { no(it) != null } })
            windows().firstNotNullOf { no(it) }.performClick()
            assertTrue(idleUntil { ended.isNotEmpty() })
            assertTrue("a real no stays a no: $ended", "\"yes\":false" in ended["end"]!! && "\"went\":\"on\"" in ended["end"]!!)
            ended.clear()

            start("asks", asks)
            assertTrue(idleUntil { windows().any { no(it) != null } })
            service.onUnbind(null)
            assertTrue(idleUntil { ended.isNotEmpty() })
            val result = Json.parseToJsonElement(ended["end"]!!).toString()
            assertTrue(result, "\"status\":\"failed\"" in result && "\"category\":\"permission\"" in result)
            assertFalse("the run did not go on: $result", "went" in result)
        } finally {
            unsubscribe()
        }
    }
}
