package com.projectteamforyou.autoflow.a11y

import android.content.Context
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.support.RecordedCall
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWindowManagerImpl
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.CopyOnWriteArrayList

/** "Pick on screen": out of the way first, so the point can be in another app, and not lost with the activity. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class PickPointTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var controller: ServiceController<AutoFlowAccessibilityService>
    private lateinit var service: AutoFlowAccessibilityService
    private var activity: ActivityController<MainActivity>? = null

    private class Page : PluginCall(null, "AutoFlowNative", "cb", "addListener", JSObject("""{"eventName":"autoflow://event"}""")) {
        val points = CopyOnWriteArrayList<JSObject>()
        override fun resolve(data: JSObject?) {
            if (data?.optString("kind") == "pointPicked") points.add(data)
        }
    }

    @Before
    fun setUp() {
        newProcess()
        installWebView()
        ReflectionHelpers.setField(BridgeEvents, "page", null)
        controller = connectService()
        service = controller.get()
    }

    @After
    fun tearDown() {
        close()
        controller.destroy()
        idleUntil(50) { false }
    }

    private fun open() = Page().also {
        activity = Robolectric.buildActivity(MainActivity::class.java).setup()
        plugin().invoke("addListener", it)
    }

    private fun close() {
        activity?.pause()?.stop()?.destroy()
        activity = null
    }

    private fun plugin() = activity!!.get().bridge.getPlugin("AutoFlowNative")

    /** The call as Capacitor makes it: on a thread of its own. */
    private fun pick(): RecordedCall {
        val c = RecordedCall("pick_point")
        Thread { plugin().invoke("pick_point", c) }.start()
        return c
    }

    private fun windows(): List<View> = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views
    private fun find(v: View, label: Int): Button? =
        if (v is Button && v.text == service.getString(label)) v else (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { find(g.getChildAt(it), label) } }
    private fun button(label: Int) = windows().firstNotNullOfOrNull { find(it, label) }
    private fun bar() = windows().firstOrNull { find(it, R.string.pick_point_start) != null }
    private fun crosshair() = windows().firstOrNull { (it.layoutParams as WindowManager.LayoutParams).width == ViewGroup.LayoutParams.MATCH_PARENT && find(it, R.string.action_cancel) != null }

    private fun touch(v: View, action: Int, x: Float, y: Float) {
        val e = MotionEvent.obtain(0, SystemClock.uptimeMillis(), action, x, y, 0)
        v.dispatchTouchEvent(e)
        e.recycle()
    }

    private fun choose(x: Float, y: Float) {
        button(R.string.pick_point_start)!!.performClick()
        assertTrue(idleUntil { crosshair() != null })
        crosshair()!!.let { touch(it, MotionEvent.ACTION_DOWN, x, y); touch(it, MotionEvent.ACTION_UP, x, y) }
    }

    private fun openedApp() = generateSequence { shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity }.any { it.component?.className == MainActivity::class.java.name }

    @Test
    fun `AutoFlow goes to the back and touches pass through until the user is where the point is`() {
        val page = open()
        val c = pick()
        assertTrue(idleUntil { bar() != null })
        assertTrue("AutoFlow is out of the way", shadowOf(activity!!.get()).isTaskMovedToBack())
        val p = bar()!!.layoutParams as WindowManager.LayoutParams
        assertEquals("only as big as its buttons", ViewGroup.LayoutParams.WRAP_CONTENT, p.width)
        assertEquals(ViewGroup.LayoutParams.WRAP_CONTENT, p.height)
        assertNotEquals("touches next to it reach the app below", 0, p.flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        assertEquals("no crosshair yet", null, crosshair())
        choose(120f, 340f)
        assertTrue(idleUntil { c.answers.isNotEmpty() && page.points.isNotEmpty() })
        val v = c.value as JSONObject
        assertEquals(listOf(120, 340), listOf(v.getInt("x"), v.getInt("y")))
        assertNotNull(v.getJSONObject("screen"))
        assertEquals(120, page.points.single().getInt("x"))
        assertTrue("back to AutoFlow", openedApp())
        assertEquals(null, crosshair() ?: bar())
    }

    @Test
    fun `the bar can be dragged by its buttons without pressing them`() {
        open()
        val c = pick()
        assertTrue(idleUntil { bar() != null })
        val bar = bar()!!
        val at = View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.AT_MOST)
        bar.measure(at, at)
        bar.layout(0, 0, bar.measuredWidth, bar.measuredHeight)
        val b = find(bar, R.string.action_cancel)!!
        val x = b.left + b.width / 2f
        val y = b.top + b.height / 2f
        val p = bar.layoutParams as WindowManager.LayoutParams
        val before = p.x to p.y
        touch(bar, MotionEvent.ACTION_DOWN, x, y)
        touch(bar, MotionEvent.ACTION_MOVE, x + 30, y + 60)
        touch(bar, MotionEvent.ACTION_MOVE, x + 60, y + 100)
        touch(bar, MotionEvent.ACTION_UP, x + 60, y + 100)
        advance(100)
        assertEquals(before.first + 60 to before.second + 100, p.x to p.y)
        assertEquals("not cancelled", 0, c.answers.size)
        touch(bar, MotionEvent.ACTION_DOWN, x, y)
        touch(bar, MotionEvent.ACTION_UP, x, y)
        assertTrue("a tap still is one", idleUntil { c.answers.isNotEmpty() })
        assertEquals("user", c.code)
    }

    @Test
    fun `cancel answers once, removes everything and comes back`() {
        open()
        for (atCrosshair in listOf(false, true)) {
            val c = pick()
            assertTrue(idleUntil { bar() != null })
            if (atCrosshair) button(R.string.pick_point_start)!!.performClick()
            button(R.string.action_cancel)!!.performClick()
            assertTrue(idleUntil { c.answers.isNotEmpty() })
            assertEquals("user", c.code)
            assertEquals(null, crosshair() ?: bar())
            assertTrue(openedApp())
        }
    }

    @Test
    fun `a second pick replaces the first`() {
        open()
        val first = pick()
        assertTrue(idleUntil { bar() != null })
        button(R.string.pick_point_start)!!.performClick()
        val second = pick()
        assertTrue(idleUntil { first.answers.isNotEmpty() })
        assertEquals("user", first.code)
        assertTrue(idleUntil { bar() != null })
        assertEquals("one window", null, crosshair())
        assertFalse(openedApp())
        choose(5f, 6f)
        assertTrue(idleUntil { second.answers.isNotEmpty() })
        assertEquals(5, (second.value as JSONObject).getInt("x"))
    }

    @Test
    fun `a pick outlives the activity and its point waits for the next page`() {
        open()
        pick()
        assertTrue(idleUntil { bar() != null })
        close()
        idleUntil(100) { false }
        assertNotNull("still picking", bar())
        choose(7f, 8f)
        assertTrue(idleUntil { openedApp() })
        val page = open()
        assertTrue(idleUntil { page.points.isNotEmpty() })
        assertEquals(listOf(7, 8), page.points.single().let { listOf(it.getInt("x"), it.getInt("y")) })
        close()
        val later = open()
        idleUntil(100) { false }
        assertEquals("once", 0, later.points.size)
    }

    @Test
    fun `a point nobody came back for is forgotten after five minutes`() {
        open()
        pick()
        assertTrue(idleUntil { bar() != null })
        close()
        choose(7f, 8f)
        assertTrue(idleUntil { openedApp() })
        advance(5 * 60_000L + 1000)
        val page = open()
        idleUntil(100) { false }
        assertEquals(0, page.points.size)
    }

    @Test
    fun `turning the service off fails the pick`() {
        open()
        val c = pick()
        assertTrue(idleUntil { bar() != null })
        val bar = bar()!!
        service.onUnbind(null)
        assertTrue(idleUntil { c.answers.isNotEmpty() })
        assertEquals("permission", c.code)
        assertFalse(bar in windows())
    }

    @Test
    fun `several places in one go, numbered, with undo and a correction`() {
        val page = open()
        val c = RecordedCall("pick_point", """{"many":true,"max":3}""")
        Thread { plugin().invoke("pick_point", c) }.start()
        assertTrue(idleUntil { bar() != null })
        button(R.string.pick_point_start)!!.performClick()
        val v = crosshair()!!
        fun tapAt(x: Float, y: Float, toX: Float = x, toY: Float = y) { touch(v, MotionEvent.ACTION_DOWN, x, y); touch(v, MotionEvent.ACTION_MOVE, toX, toY); touch(v, MotionEvent.ACTION_UP, toX, toY) }
        fun done(n: Int) = windows().firstNotNullOfOrNull { w -> (w as? ViewGroup)?.let { findText(it, service.getString(R.string.pick_done, n)) } }
        assertFalse("nothing to take yet", done(0)!!.isEnabled)
        tapAt(50f, 60f)
        tapAt(150f, 200f)
        button(R.string.pick_undo)!!.performClick()
        tapAt(200f, 300f)
        tapAt(52f, 61f, 90f, 100f) // the first one again: moved
        tapAt(250f, 100f)
        tapAt(20f, 400f) // no fourth
        assertEquals(0, c.answers.size)
        done(3)!!.performClick()
        assertTrue(idleUntil { c.answers.isNotEmpty() && page.points.isNotEmpty() })
        val want = listOf(90 to 100, 200 to 300, 250 to 100)
        fun of(o: JSONObject) = o.getJSONArray("points").let { a -> (0 until a.length()).map { a.getJSONObject(it).let { p -> p.getInt("x") to p.getInt("y") } } }
        assertEquals(want, of(c.value as JSONObject))
        assertEquals("a page that comes later gets them all", want, of(page.points.single()))
        assertEquals(90, (c.value as JSONObject).getInt("x"))
        assertFalse(service.overlays.takesTouches)
    }

    private fun findText(v: View, text: String): Button? =
        if (v is Button && v.text.toString() == text) v else (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { findText(g.getChildAt(it), text) } }

    @Test
    fun `recording begins with Record on the bar, over the other app`() {
        open()
        val rec = service.overlays.recorder
        fun start() = RecordedCall("record_start").also { c -> Thread { plugin().invoke("record_start", c) }.start(); assertTrue(idleUntil { button(R.string.record_bar_start) != null }) }
        val first = start()
        assertTrue("AutoFlow is out of the way", idleUntil { shadowOf(activity!!.get()).isTaskMovedToBack() })
        assertFalse("not yet", rec.active)
        assertEquals(0, first.answers.size)
        button(R.string.record_bar_start)!!.performClick()
        assertTrue(idleUntil { advance(20); first.answers.isNotEmpty() })
        assertTrue(rec.active)
        rec.stop()
        // ✕ on the bar, and Cancel in the app.
        for (inApp in listOf(false, true)) {
            val c = start()
            if (inApp) plugin().invoke("record_stop", RecordedCall("record_stop"))
            else windows().firstNotNullOf { findText(it, "✕") }.performClick()
            assertTrue(idleUntil { advance(20); c.answers.isNotEmpty() })
            assertEquals("user", c.code)
            assertFalse(rec.active)
            assertEquals(null, button(R.string.record_bar_start))
        }
    }

    private fun capture(data: String) = RecordedCall("image_capture", data).also { c -> Thread { plugin().invoke("image_capture", c) }.start() }
    private fun capturing(on: Boolean) = ReflectionHelpers.setField(com.projectteamforyou.autoflow.system.ScreenCapture, "projection", if (on) Shadow.newInstanceOf(android.media.projection.MediaProjection::class.java) else null)

    @Test
    fun `a picture is refused before the user leaves for nothing`() {
        open()
        val whole = """"region":{"x":0,"y":0,"w":0,"h":0}"""
        for ((data, code) in listOf(
            """{"ref":"",$whole}""" to "permission", """{$whole}""" to "validation", """{"ref":"../x",$whole}""" to "validation", """{"ref":"CON",$whole}""" to "validation",
            """{"ref":""}""" to "validation", """{"ref":"a","region":{"x":0,"y":0,"w":5,"h":0}}""" to "validation", """{"ref":"a","region":{"x":-4,"y":0,"w":5,"h":5}}""" to "validation",
            """{"ref":"a","region":{"x":0,"y":0,"w":3000,"h":5}}""" to "validation", """{"ref":"","region":{"x":"1","w":1e99}}""" to "validation",
        )) {
            val c = capture(data)
            assertTrue(idleUntil { c.answers.isNotEmpty() })
            assertEquals(data, code, c.code)
        }
        assertFalse(shadowOf(activity!!.get()).isTaskMovedToBack())
        assertEquals(null, button(R.string.capture_bar_start))
    }

    @Test
    fun `a capture waits at a bar over the other app, and comes back however it ends`() {
        open()
        capturing(true)
        try {
            fun start() = capture("""{"ref":"","region":{"x":0,"y":0,"w":0,"h":0}}""").also { assertTrue(idleUntil { button(R.string.capture_bar_start) != null }) }
            val first = start()
            assertTrue("AutoFlow is out of the way", idleUntil { shadowOf(activity!!.get()).isTaskMovedToBack() })
            windows().firstNotNullOf { findText(it, "✕") }.performClick()
            assertTrue(idleUntil { advance(20); first.answers.isNotEmpty() })
            assertEquals("user", first.code)
            assertTrue(openedApp())
            val replaced = start()
            val second = capture("""{"ref":"","region":{"x":0,"y":0,"w":0,"h":0}}""")
            assertTrue(idleUntil { advance(20); replaced.answers.isNotEmpty() })
            assertEquals("user", replaced.code)
            assertFalse(openedApp())
            assertTrue(idleUntil { button(R.string.capture_bar_start) != null })
            capturing(false) // Stop in the notification meanwhile
            button(R.string.capture_bar_start)!!.performClick()
            assertTrue(idleUntil { advance(20); second.answers.isNotEmpty() })
            assertEquals("permission", second.code)
            assertTrue(openedApp())
            capturing(true)
            start()
            close()
            assertTrue("nobody waits for it any more", idleUntil { advance(20); button(R.string.capture_bar_start) == null })
        } finally {
            capturing(false)
        }
    }

    @Test
    fun `nothing of AutoFlow is in the picture`() {
        service.overlays.setHaltVisible(true)
        var seen: List<View>? = null
        val shot = service.overlays.startCapture { windows().filter { it.visibility == View.VISIBLE }.also { seen = it } }
        assertTrue(idleUntil { button(R.string.capture_bar_start) != null })
        button(R.string.capture_bar_start)!!.performClick()
        assertTrue(idleUntil { advance(20); shot.isCompleted })
        assertEquals(emptyList<View>(), seen)
        assertEquals("the buttons are back", 2, windows().count { it.visibility == View.VISIBLE })
        assertTrue(openedApp())
        service.overlays.setHaltVisible(false)
    }

    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun `the picture is a PNG that can be imported`() {
        val rgba = ByteArray(6 * 4 * 4) { if (it % 4 == 3 || it % 4 == 1) -1 else 0 }
        val url = com.projectteamforyou.autoflow.system.ScreenCapture.Capture(0, 0, 6, 4, rgba).toPngDataUrl()
        val app = RuntimeEnvironment.getApplication()
        com.projectteamforyou.autoflow.run.TemplateImages.save(app, "shot", url)
        val back = android.graphics.BitmapFactory.decodeFile(java.io.File(com.projectteamforyou.autoflow.run.TemplateImages.dir(app), "shot.png").path)
        assertEquals(listOf(6, 4, 0xFF00FF00.toInt()), listOf(back.width, back.height, back.getPixel(5, 3)))
    }
}
