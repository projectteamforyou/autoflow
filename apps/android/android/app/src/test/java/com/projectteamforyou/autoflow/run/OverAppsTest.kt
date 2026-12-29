package com.projectteamforyou.autoflow.run

import android.app.NotificationManager
import android.content.Context
import android.os.PowerManager
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.support.WAIT
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.flow
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.support.uptime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowToast
import org.robolectric.shadows.ShadowWindowManagerImpl
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.CopyOnWriteArrayList

/** What stands over the other apps while a flow runs there: the buttons, the bars, and the word at the end. */
@RunWith(RobolectricTestRunner::class)
class OverAppsTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val ends = CopyOnWriteArrayList<String>()
    private lateinit var service: AutoFlowAccessibilityService
    private lateinit var off: () -> Unit

    @Before
    fun setUp() {
        newProcess()
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        connect()
        off = BridgeEvents.subscribe { e -> if ("runEnded" in e["kind"].toString()) ends.add(e["result"].toString()) }
    }

    private fun connect() {
        service = connectService().get()
        shadowOf(service).setCanDispatchGestures(true)
        ReflectionHelpers.setField(service, "foregroundPackage", "com.game")
    }

    @After
    fun tearDown() {
        // Halt ends a run at its start bar, too; one that is offered again after it as well.
        idleUntil { RunManager.haltAll("test"); !RunManager.hasActiveRuns() }
        service.onUnbind(null)
        off()
        idleUntil(50) { false }
    }

    private fun windows(): List<View> = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views
    private fun buttons(v: View): List<Button> = if (v is Button) listOf(v) else (v as? ViewGroup)?.let { g -> (0 until g.childCount).flatMap { buttons(g.getChildAt(it)) } }.orEmpty()
    private fun named(id: Int) = windows().firstOrNull { it.contentDescription == service.getString(id) }
    private fun bar() = windows().lastOrNull { buttons(it).size == 2 }
    private fun gestures() = shadowOf(service).gesturesDispatched
    private fun place(v: View) = (v.layoutParams as WindowManager.LayoutParams).let { it.x to it.y }
    private fun touch(v: View, action: Int, x: Float, y: Float) = MotionEvent.obtain(0, uptime(), action, x, y, 0).let { v.dispatchTouchEvent(it); it.recycle() }
    private fun drag(v: View, dx: Float, dy: Float) { touch(v, MotionEvent.ACTION_DOWN, 5f, 5f); touch(v, MotionEvent.ACTION_MOVE, 5f + dx, 5f + dy); touch(v, MotionEvent.ACTION_UP, 5f + dx, 5f + dy) }
    private fun titles() = shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.map { it.extras.getString("android.title") }
    private fun texts() = shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.map { it.extras.getCharSequence("android.text").toString() }

    private fun start(id: String, steps: String, bar: Boolean = false) = RunManager.start(app, RunManager.StartRequest(flow(id, steps), approvedRisk = true, approvedScreenChange = false, bar = bar))
    private fun tapStep(x: Int = 200, y: Int = 300) = """{"id":"t","type":"click","target":{"kind":"point","x":$x,"y":$y}}"""
    private fun answerTaps(done: () -> Boolean) = idleUntil { gestures().lastOrNull()?.callback()?.onCompleted(null); advance(20); done() }

    @Test
    fun `pause and resume right under the Halt button`() {
        val id = start("a", WAIT)
        assertTrue(idleUntil { named(R.string.action_pause) != null })
        val state = { RunManager.activeRuns().first { it.first == id }.second.state }
        assertTrue(idleUntil { state() == RunState.RUNNING })
        named(R.string.action_pause)!!.performClick()
        assertTrue(idleUntil { state() == RunState.PAUSED && named(R.string.action_resume) != null })
        named(R.string.action_resume)!!.performClick()
        assertTrue(idleUntil { state() == RunState.RUNNING && named(R.string.action_pause) != null })
        RunManager.stop(id)
        assertTrue("both go with the last run", idleUntil { named(R.string.action_pause) == null && named(R.string.halt_button) == null })
    }

    @Test
    fun `the buttons stay where they were dragged, each way the phone is held`() {
        start("a", WAIT)
        assertTrue(idleUntil { named(R.string.halt_button) != null })
        val usual = place(named(R.string.halt_button)!!)
        drag(named(R.string.halt_button)!!, -60f, 90f)
        val moved = place(named(R.string.halt_button)!!)
        assertEquals(usual.first + 60 to usual.second + 90, moved)
        assertTrue("Pause goes along", place(named(R.string.action_pause)!!).second > moved.second)
        drag(named(R.string.halt_button)!!, 0f, 9000f)
        assertTrue("never off the screen", place(named(R.string.halt_button)!!).second < 470)
        drag(named(R.string.halt_button)!!, 0f, -100f)
        val last = place(named(R.string.halt_button)!!)
        idleUntil { RunManager.haltAll(); named(R.string.halt_button) == null }
        start("a", WAIT)
        assertTrue(idleUntil { named(R.string.halt_button) != null })
        assertEquals(last, place(named(R.string.halt_button)!!))
        idleUntil { RunManager.haltAll(); named(R.string.halt_button) == null }
        RuntimeEnvironment.setQualifiers("+land")
        start("a", WAIT)
        assertTrue(idleUntil { named(R.string.halt_button) != null })
        assertNotEquals("held sideways it has a place of its own", last, place(named(R.string.halt_button)!!))
    }

    @Test
    fun `a tap of another flow does not land on the start bar`() {
        start("waits", tapStep(), bar = true)
        assertTrue(idleUntil { bar() != null })
        val bar = bar()!!
        val at = IntArray(2).also { bar.getLocationOnScreen(it) }
        RunManager.startFromTrigger(app, flow("sched", tapStep(at[0] + 3, at[1] + 3)), "schedule")
        assertTrue(idleUntil { bar.visibility == View.GONE })
        assertTrue(answerTaps { ends.isNotEmpty() })
        assertTrue(idleUntil { bar.visibility == View.VISIBLE })
        assertTrue(RunManager.isWaiting(RunManager.activeRuns().single().first))
    }

    @Test
    fun `nothing taps into a recording`() {
        val going = start("going", """{"id":"w","type":"wait","ms":400},${tapStep()}""")
        service.overlays.recorder.start()
        assertNull("a schedule does not start it, and says so", RunManager.startFromTrigger(app, flow("sched", tapStep()), "schedule"))
        assertTrue(texts().toString(), app.getString(R.string.run_blocked_by_recording) in texts())
        assertTrue("one that taps nothing does", RunManager.startFromTrigger(app, flow("quiet", WAIT), "schedule") != null)
        assertFalse("a run that was going waits", idleUntil(1200) { advance(20); gestures().isNotEmpty() })
        service.overlays.recorder.stop()
        assertTrue(answerTaps { !RunManager.isActiveRun(going) })
        assertEquals(1, gestures().size)
    }

    @Test
    fun `a flow that opens its app itself says how it ended, and is offered again`() {
        val main = android.content.ComponentName("com.game", "com.game.Main")
        shadowOf(app.packageManager).addActivityIfNotPresent(main)
        shadowOf(app.packageManager).addIntentFilterForActivity(main, android.content.IntentFilter("android.intent.action.MAIN").apply { addCategory("android.intent.category.LAUNCHER") })
        val launch = """{"id":"l","type":"launchApp","app":"com.game"}"""
        ShadowToast.reset()
        start("fails", """$launch,${tapStep(90_000)}""", bar = true)
        assertNull("it needs no bar to begin", bar())
        assertTrue(idleUntil { ShadowToast.shownToastCount() == 1 })
        assertTrue(ShadowToast.getTextOfLatestToast(), app.getString(R.string.err_cat_target) in ShadowToast.getTextOfLatestToast())
        assertTrue(idleUntil { app.getString(R.string.run_failed_title, "fails") in titles() })
        assertNull(bar())
        start("works", """$launch,${tapStep()}""", bar = true)
        assertTrue(answerTaps { ShadowToast.shownToastCount() == 2 })
        assertEquals(app.getString(R.string.run_done, "works"), ShadowToast.getTextOfLatestToast())
        assertTrue("once more from here", idleUntil { bar() != null })
    }

    @Test
    fun `with the screen off a tap fails instead of counting as done`() {
        ReflectionHelpers.callInstanceMethod<Any?>(shadowOf(app.getSystemService(PowerManager::class.java)), "turnScreenOn", ReflectionHelpers.ClassParameter.from(Boolean::class.javaPrimitiveType, false))
        RunManager.startFromTrigger(app, flow("night", tapStep()), "schedule")
        assertTrue(answerTaps { ends.isNotEmpty() })
        assertTrue(ends[0], "\"status\":\"failed\"" in ends[0] && "\"category\":\"permission\"" in ends[0])
        assertEquals(0, gestures().size)
        // The end is said to the page first, then to the user.
        assertTrue(idleUntil { app.getString(R.string.err_screen_off) in texts() })
    }

    @Test
    @Config(qualifiers = "ko")
    fun `a Korean phone reads in Korean why a schedule failed and what runs`() {
        shadowOf(app.getSystemService(android.app.KeyguardManager::class.java)).setKeyguardLocked(true)
        RunManager.startFromTrigger(app, flow("daily", tapStep()), "schedule")
        assertTrue(idleUntil { texts().any { it.startsWith("휴대폰이 잠겨") } })
        assertTrue("in the history, too: ${ends[0]}", "휴대폰이 잠겨" in ends[0])
        start("w", WAIT)
        assertTrue(idleUntil { RunManager.active().any { it.stepLabel != null } })
        assertEquals("대기", RunService.buildNotification(app).extras.getCharSequence("android.text").toString())
        assertEquals("찾기 실패: \"확인\" 없음", inWords(app, "찾기 실패: \"확인\" 없음"))
        assertTrue("image \"확인\" not found on screen".let { inWords(app, it) }.endsWith(": \"확인\""))
        assertTrue("600" in inWords(app, "maximum run time reached (600s)"))
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    @Config(sdk = [36])
    fun `every button of the start bar keeps its size on small screens and with large letters`() {
        val scope = CoroutineScope(Dispatchers.Default)
        for (lang in listOf("fr", "vi", "de", "ko")) for (w in listOf(320, 360)) for (font in listOf(1f, 1.3f, 2f)) {
            service.onUnbind(null)
            RuntimeEnvironment.setFontScale(font)
            RuntimeEnvironment.setQualifiers("$lang-w${w}dp-h640dp-xhdpi")
            connect()
            val job = scope.async { service.overlays.awaitStart("x", true) { false } }
            assertTrue(idleUntil { bar() != null })
            val bar = bar()!!
            bar.measure(View.MeasureSpec.makeMeasureSpec(w * 2, View.MeasureSpec.AT_MOST), View.MeasureSpec.makeMeasureSpec(1280, View.MeasureSpec.AT_MOST))
            bar.layout(0, 0, bar.measuredWidth, bar.measuredHeight)
            val (go, cancel) = buttons(bar)
            val text = (bar as ViewGroup).getChildAt(0) as android.widget.TextView
            assertTrue("$lang $w $font: ✕ is ${cancel.width / 2} dp", cancel.width >= 96 && go.width >= 96)
            if (font == 2f) assertEquals("$lang $w: nothing cut", 0, (0 until text.lineCount).sumOf { text.layout.getEllipsisCount(it) })
            job.cancel()
            idleUntil { job.isCompleted }
        }
        scope.cancel()
    }

    private fun made(places: List<Pair<Int, Int>>, screen: String? = null, before: String = "") = com.projectteamforyou.autoflow.engine.FlowParser.parse(
        com.projectteamforyou.autoflow.support.flowJson("m", before + places.joinToString(",") { (x, y) -> tapStep(x, y).replace("\"t\"", "\"t$x-$y\"") }).let { if (screen == null) it else it.replaceFirst("{", "{\"screen\":$screen,") },
    )
    private val tall = com.projectteamforyou.autoflow.engine.ScreenInfo(1080, 2400, 3.0)
    private val wide = com.projectteamforyou.autoflow.engine.ScreenInfo(2400, 1080, 3.0)

    @Test
    fun `which way a flow was made shows in its places, and only when it is certain`() {
        val rec = """{"width":1080,"height":2400,"scale":3}"""
        assertEquals(R.string.made_upright, turnHint(made(listOf(500 to 2000)), wide))
        assertEquals(R.string.made_sideways, turnHint(made(listOf(2000 to 500)), tall))
        assertEquals(R.string.made_upright, turnHint(made(listOf(500 to 500, 500 to 2000), rec), wide))
        for ((why, hint) in listOf(
            "held right" to turnHint(made(listOf(500 to 2000), rec), tall),
            "fits both ways" to turnHint(made(listOf(500 to 500), rec), wide),
            "a game: recorded sideways, saved upright" to turnHint(made(listOf(2000 to 500), rec), wide),
            "the app turns the screen after the first tap" to turnHint(made(listOf(500 to 500, 2000 to 500)), tall),
            "fits neither way" to turnHint(made(listOf(500 to 2000, 2000 to 500)), wide),
            "another phone" to turnHint(made(listOf(500 to 2000), """{"width":720,"height":2000,"scale":2}"""), wide),
            "opens its app first" to turnHint(made(listOf(500 to 2000), rec, """{"id":"l","type":"launchApp","app":"com.game"},"""), wide),
            "touches nothing" to turnHint(flow("w", WAIT), wide),
        )) assertNull(why, hint)
    }

    @Test
    @Config(qualifiers = "w800dp-h360dp-land-mdpi")
    fun `a flow made upright says so once at Start, and starts when the phone is turned`() {
        val id = start("up", tapStep(200, 700), bar = true)
        assertTrue(idleUntil { bar() != null })
        fun words() = ((bar() as ViewGroup).getChildAt(0) as android.widget.TextView).text.toString()
        fun go() = buttons(bar()!!)[0]
        assertEquals(service.getString(R.string.start_bar_hint), words())
        go().performClick()
        assertTrue(idleUntil { words() == service.getString(R.string.made_upright) })
        assertTrue("it still waits", RunManager.isWaiting(id))
        RuntimeEnvironment.setQualifiers("w360dp-h800dp-port-mdpi")
        assertTrue("turned", idleUntil { words() == service.getString(R.string.start_bar_hint) })
        RuntimeEnvironment.setQualifiers("w800dp-h360dp-land-mdpi")
        go().performClick()
        assertTrue(idleUntil { words() == service.getString(R.string.made_upright) })
        go().performClick()
        assertTrue("told once, it does as asked", idleUntil { !RunManager.isWaiting(id) })
    }

    @Test
    fun `turning the phone keeps Halt and Pause apart, and a screen reader can press Halt`() {
        RuntimeEnvironment.setQualifiers("w360dp-h800dp-port-mdpi")
        start("a", WAIT)
        assertTrue(idleUntil { named(R.string.halt_button) != null })
        drag(named(R.string.halt_button)!!, 0f, 9000f)
        RuntimeEnvironment.setQualifiers("w800dp-h360dp-land-mdpi")
        service.onConfigurationChanged(service.resources.configuration)
        val halt = named(R.string.halt_button)!!
        val pause = named(R.string.action_pause)!!
        assertTrue("on the screen: ${place(halt)}", place(halt).second + halt.layoutParams.height <= 360)
        assertTrue("${place(halt)} ${place(pause)}", place(pause).second >= place(halt).second + halt.layoutParams.height || place(pause).second + pause.layoutParams.height <= place(halt).second)
        assertTrue(halt.performAccessibilityAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK, null))
        assertTrue(idleUntil { !RunManager.hasActiveRuns() })
    }

    @Test
    fun `a flow that waits at its bar is not called running`() {
        start("later", tapStep(), bar = true)
        assertTrue(idleUntil { bar() != null })
        assertEquals("later", RunService.buildNotification(app).extras.getString("android.title"))
    }
}
