package com.projectteamforyou.autoflow.a11y

import android.content.Context
import android.graphics.Rect
import android.graphics.RectF
import android.text.InputType
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.support.uptime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWindowManagerImpl

/** What real fingers and keyboards do to a recording: interrupted touches, two thumbs, predictive and Korean typing. */
@RunWith(RobolectricTestRunner::class)
class RecorderTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var service: AutoFlowAccessibilityService
    private lateinit var root: ViewGroup

    @Before
    fun setUp() {
        newProcess()
        service = connectService().get()
        shadowOf(service).setCanDispatchGestures(true)
        service.overlays.recorder.start()
        root = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views.last() as ViewGroup
    }

    private fun gestures() = shadowOf(service).gesturesDispatched
    private fun recorded() = service.overlays.recorder.stop().map { it.toString() }
    private fun touch(action: Int, x: Float, y: Float) {
        val e = MotionEvent.obtain(0, uptime(), action, x, y, 0)
        root.dispatchTouchEvent(e)
        e.recycle()
    }
    private fun tap(x: Float, y: Float) { touch(MotionEvent.ACTION_DOWN, x, y); advance(40); touch(MotionEvent.ACTION_UP, x, y) }
    /** A touch as Android delivers those of an accessibility service. */
    private fun ours(x: Float, y: Float) = listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP).forEach { action ->
        val pp = arrayOf(MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER })
        val pc = arrayOf(MotionEvent.PointerCoords().apply { this.x = x; this.y = y; pressure = 1f; size = 1f })
        val e = MotionEvent.obtain(0, uptime(), action, 1, pp, pc, 0, 0, 1f, 1f, 0, 0, 0x1002, 0x800)
        root.dispatchTouchEvent(e)
        e.recycle()
    }
    private fun fingers(action: Int, vararg at: Triple<Int, Float, Float>) {
        val pp = at.map { p -> MotionEvent.PointerProperties().apply { id = p.first; toolType = MotionEvent.TOOL_TYPE_FINGER } }.toTypedArray()
        val pc = at.map { p -> MotionEvent.PointerCoords().apply { x = p.second; y = p.third; pressure = 1f; size = 1f } }.toTypedArray()
        val e = MotionEvent.obtain(0, uptime(), action, at.size, pp, pc, 0, 0, 1f, 1f, 0, 0, 0x1002, 0)
        root.dispatchTouchEvent(e)
        e.recycle()
    }
    private fun keys(events: List<String>) = events.filter { "keyDown" in it }.map { Regex("\"key\":\"(.*?)\"").find(it)!!.groupValues[1] }

    /** The text that is left when the recorded keys are typed. */
    private fun typed(keys: List<String>): String {
        val out = StringBuilder()
        for (k in keys) if (k == "Backspace") out.setLength(out.offsetByCodePoints(out.length, -1)) else out.append(k)
        return out.toString()
    }

    @Test
    fun `a Home or Back swipe leaves nothing in the recording`() {
        touch(MotionEvent.ACTION_DOWN, 500f, 1900f); advance(60); touch(MotionEvent.ACTION_MOVE, 500f, 1500f); touch(MotionEvent.ACTION_CANCEL, 500f, 1500f)
        advance(500)
        tap(300f, 700f); advance(400)
        val e = recorded()
        assertEquals(e.toString(), 2, e.size)
        assertTrue(e.all { "\"x\":300" in it })
    }

    @Test
    fun `a tap followed by an interrupted touch still reaches the app, and a later tap too`() {
        tap(300f, 700f); advance(100)
        touch(MotionEvent.ACTION_DOWN, 1f, 900f); advance(30); touch(MotionEvent.ACTION_CANCEL, 60f, 900f)
        advance(400)
        assertEquals(1, gestures().size)
        gestures().last().callback()!!.onCompleted(null)
        advance(61_000)
        tap(500f, 700f); advance(400)
        assertEquals(2, gestures().size)
    }

    @Test
    fun `a tap passed on that comes back is not recorded again, and goes to the app once more`() {
        // While it is on its way.
        tap(300f, 700f); advance(400)
        assertEquals(1, gestures().size)
        tap(300f, 700f)
        gestures().last().callback()!!.onCompleted(null); advance(400)
        assertEquals("sent again", 2, gestures().size)
        gestures().last().callback()!!.onCompleted(null)
        // Just after it was said to be done.
        advance(50); ours(300f, 700f); advance(600)
        assertEquals("sent again", 3, gestures().size)
        gestures().last().callback()!!.onCompleted(null); advance(600)
        assertEquals(3, gestures().size)
        // The user's own next tap at that very place counts.
        tap(300f, 700f); advance(600)
        assertEquals(4, gestures().size)
        assertEquals(4, recorded().size)
    }

    @Test
    fun `a gesture that always comes back does not go round forever, and another touch meanwhile is the user's`() {
        tap(300f, 700f); advance(400)
        repeat(4) { tap(300f, 700f); gestures().last().callback()!!.onCompleted(null); advance(700) }
        assertEquals("three more tries", 4, gestures().size)
        tap(500f, 900f); advance(700)
        assertTrue(recorded().any { "\"x\":500" in it })
    }

    @Test
    fun `two overlapping thumbs are two taps`() {
        fingers(MotionEvent.ACTION_DOWN, Triple(0, 200f, 1000f)); advance(40)
        fingers(MotionEvent.ACTION_POINTER_DOWN or (1 shl 8), Triple(0, 200f, 1000f), Triple(1, 800f, 1000f)); advance(30)
        fingers(MotionEvent.ACTION_POINTER_UP or (0 shl 8), Triple(0, 200f, 1000f), Triple(1, 800f, 1000f)); advance(10)
        fingers(MotionEvent.ACTION_MOVE, Triple(1, 800f, 1000f)); advance(30)
        fingers(MotionEvent.ACTION_UP, Triple(1, 800f, 1000f)); advance(400)
        val g = gestures().single().description()
        assertEquals(2, g.strokeCount)
        for (i in 0..1) assertEquals("no swipe", 0f, RectF().also { g.getStroke(i).path.computeBounds(it, true) }.width())
        val e = recorded()
        assertEquals(listOf("mouseDown" to 200, "mouseUp" to 200, "mouseDown" to 800, "mouseUp" to 800), e.map { Regex("\"kind\":\"(\\w+)\"").find(it)!!.groupValues[1] to Regex("\"x\":(\\d+)").find(it)!!.groupValues[1].toInt() })
        val t = e.map { Regex("\"t\":(\\d+)").find(it)!!.groupValues[1].toLong() }
        assertTrue("in order: $t", t[2] > t[1])
    }

    @Test
    fun `a touch that slides off the screen edge does not break the recorder`() {
        touch(MotionEvent.ACTION_DOWN, 5f, 700f); advance(20); touch(MotionEvent.ACTION_MOVE, -3f, 700f); touch(MotionEvent.ACTION_UP, -3f, 700f)
        advance(400)
        assertEquals(1, gestures().size)
    }

    @Test
    fun `keyboards that rewrite the word record what was typed`() {
        val cases = listOf(listOf("h", "he", "hel", "hell", "hello"), listOf("ㅎ", "하", "한", "한ㄱ", "한구", "한국"), listOf("teh", "the"), listOf("😀", "😁"))
        for (steps in cases) {
            service.overlays.recorder.start()
            val act = Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
            shadowOf(app.getSystemService(android.view.accessibility.AccessibilityManager::class.java)).setEnabled(true)
            val frame = object : android.widget.FrameLayout(act) {
                override fun requestSendAccessibilityEvent(child: View, e: AccessibilityEvent): Boolean {
                    if (e.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) service.onAccessibilityEvent(e)
                    return true
                }
            }
            val edit = EditText(act).apply { inputType = InputType.TYPE_CLASS_TEXT }
            frame.addView(edit)
            act.setContentView(frame)
            edit.requestFocus()
            advance(10)
            val ic = edit.onCreateInputConnection(EditorInfo())!!
            for (s in steps) { ic.setComposingText(s, 1); advance(150) }
            ic.finishComposingText()
            val k = keys(recorded())
            assertEquals("$steps recorded as $k", edit.text.toString(), typed(k))
        }
    }

    private fun showKeyboard() {
        val w = AccessibilityWindowInfo.obtain()
        shadowOf(w).setType(AccessibilityWindowInfo.TYPE_INPUT_METHOD)
        shadowOf(w).setBoundsInScreen(Rect(0, 1200, 1000, 2000))
        shadowOf(service).setWindows(listOf(w))
    }

    @Test
    fun `touches on the keyboard reach it but are not recorded as clicks`() {
        showKeyboard()
        tap(300f, 700f); advance(400); gestures().last().callback()!!.onCompleted(null)
        tap(400f, 1500f); advance(400); gestures().last().callback()!!.onCompleted(null)
        val typed = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { text.add("h"); addedCount = 1; fromIndex = 0 }
        service.onAccessibilityEvent(typed)
        advance(1000)
        assertEquals("both were passed on", 2, gestures().size)
        val e = recorded()
        assertEquals(2, e.count { "mouse" in it })
        assertEquals(listOf("h"), keys(e))
    }

    @Test
    fun `the keyboard's Search or Send key is recorded as Enter, once`() {
        showKeyboard()
        tap(950f, 1900f); advance(400); gestures().last().callback()!!.onCompleted(null); advance(500)
        assertEquals(listOf("Enter"), keys(service.overlays.recorder.stop().map { it.toString() }))

        service.overlays.recorder.start()
        root = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views.last() as ViewGroup
        tap(950f, 1900f); advance(400); gestures().last().callback()!!.onCompleted(null)
        service.onAccessibilityEvent(AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { text.add("a\n"); addedCount = 1; fromIndex = 1; beforeText = "a" })
        advance(500)
        assertEquals("a new line in a text box", listOf("Enter"), keys(recorded()))
    }

    private fun textChange(text: String, from: Int, added: Int, removed: Int, before: String) = service.onAccessibilityEvent(
        AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { this.text.add(text); fromIndex = from; addedCount = added; removedCount = removed; beforeText = before },
    )

    @Test
    fun `letters and Search tapped quickly are recorded in that order, and a box emptied by Send is no deletion`() {
        showKeyboard()
        tap(200f, 1500f); advance(60); tap(300f, 1500f); advance(60); tap(950f, 1900f)
        advance(400)
        assertEquals("one burst", 1, gestures().size)
        // The app sees the touches only now.
        textChange("h", 0, 1, 0, ""); advance(50); textChange("hi", 1, 1, 0, "h"); advance(20)
        gestures().last().callback()!!.onCompleted(null)
        advance(30)
        textChange("", 0, 0, 2, "hi")
        advance(600)
        val downs = recorded().filter { "keyDown" in it }
        assertEquals(listOf("h", "i", "Enter"), downs.sortedBy { Regex("\"t\":(\\d+)").find(it)!!.groupValues[1].toLong() }.let(::keys))
    }

    @Test
    fun `text deleted on the keyboard is still recorded as deleted`() {
        showKeyboard()
        tap(950f, 1600f); advance(400); gestures().last().callback()!!.onCompleted(null)
        textChange("", 0, 0, 2, "hi")
        assertEquals(listOf("Backspace", "Backspace"), keys(recorded()))
    }

    @Test
    fun `a password stays hidden while the eye button shows it`() {
        val act = Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
        val edit = EditText(act).apply { inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
        act.setContentView(edit)
        // Shown: the event no longer says "password", the field is still of a password type.
        edit.transformationMethod = null
        val node = edit.createAccessibilityNodeInfo()
        val e = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED).apply { text.add("Ab9"); fromIndex = 2; addedCount = 1; beforeText = "Ab"; isPassword = false }
        shadowOf(e).setSourceNode(node)
        service.onAccessibilityEvent(e)
        val r = recorded()
        assertEquals(listOf("x"), keys(r))
        assertTrue(r.toString(), r.all { "\"sensitive\":true" in it } && r.none { "9" in it.substringAfter("\"key\"").substringBefore("}") })
    }

    @Test
    fun `a password is hidden also when it was shown before the first letter, or the field is not named`() {
        val act = Robolectric.buildActivity(android.app.Activity::class.java).setup().get()
        fun event(edit: EditText?, type: Int, char: String = "") = AccessibilityEvent.obtain(type).apply {
            if (char.isNotEmpty()) { text.add(char); addedCount = 1 }
            isPassword = false
            if (edit != null) shadowOf(this).setSourceNode(edit.createAccessibilityNodeInfo())
        }
        val shown = EditText(act).apply { inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD }
        val plain = EditText(act).apply { inputType = InputType.TYPE_CLASS_TEXT }
        act.setContentView(android.widget.LinearLayout(act).apply { addView(shown); addView(plain) })
        service.onAccessibilityEvent(event(shown, AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED, "9"))
        service.onAccessibilityEvent(event(null, AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED, "8"))
        service.onAccessibilityEvent(event(plain, AccessibilityEvent.TYPE_VIEW_FOCUSED))
        service.onAccessibilityEvent(event(null, AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED, "a"))
        service.onAccessibilityEvent(event(plain, AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED, "b"))
        assertEquals(listOf("x", "x", "a", "b"), keys(recorded()))
    }

    @Test
    fun `a letter typed right before a button of the app is not lost`() {
        showKeyboard()
        tap(200f, 1500f); advance(60); tap(900f, 700f)
        advance(400); gestures().last().callback()!!.onCompleted(null)
        textChange("ok", 1, 1, 0, "o")
        assertEquals(listOf("k"), keys(recorded()))
    }

    @Test
    fun `text the app writes because of a tap is not typed once more`() {
        showKeyboard()
        tap(300f, 700f); advance(400); gestures().last().callback()!!.onCompleted(null)
        textChange("seoul weather", 0, 13, 1, "s")
        tap(400f, 1500f); advance(700); gestures().last().callback()!!.onCompleted(null)
        textChange("seoul weathers", 13, 1, 0, "seoul weather")
        assertEquals(listOf("s"), keys(recorded()))
    }

    @Test
    fun `an emoji deleted where Enter is on other keyboards is a deletion, not Enter`() {
        showKeyboard()
        tap(950f, 1900f); advance(400); gestures().last().callback()!!.onCompleted(null)
        textChange("", 0, 0, 2, "\uD83D\uDE00")
        advance(600)
        assertEquals(listOf("Backspace"), keys(recorded()))
    }

    @Test
    fun `each touch carries the screen as it was held`() {
        tap(300f, 700f); advance(400)
        org.robolectric.RuntimeEnvironment.setQualifiers("+land")
        tap(500f, 300f); advance(400)
        val s = recorded().filter { "mouseDown" in it }.map { Regex("\"width\":(\\d+),\"height\":(\\d+)").find(it)!!.groupValues.drop(1).map(String::toInt) }
        assertTrue(s.toString(), s[0][0] < s[0][1] && s[1][0] > s[1][1])
    }

    /** Taps every [period] ms, as Android delivers them: past the recorder while its window lets touches through. */
    private fun tapSteadily(period: Int, n: Int = 20): Int {
        service.overlays.recorder.start()
        root = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views.last() as ViewGroup
        val p = root.layoutParams as WindowManager.LayoutParams
        fun open() = p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE == 0
        var answered = gestures().size
        var due = 0L
        fun pass(ms: Int) = repeat(ms / 10) {
            advance(10)
            if (gestures().size == answered) return@repeat
            val g = gestures().last()
            if (due == 0L) {
                val d = g.description()
                due = uptime() + d.getStroke(d.strokeCount - 1).let { it.startTime + it.duration } + 20
                repeat(d.strokeCount) { touch(MotionEvent.ACTION_OUTSIDE, 0f, 0f) } // Android tells of every touch elsewhere
            }
            if (uptime() < due) return@repeat
            due = 0
            answered = gestures().size
            g.callback()!!.onCompleted(null)
        }
        repeat(n) {
            val seen = open()
            touch(if (seen) MotionEvent.ACTION_DOWN else MotionEvent.ACTION_OUTSIDE, 300f, 700f)
            if (!seen && due > 0) { // a real finger ends a gesture that is under way
                due = 0
                answered = gestures().size
                gestures().last().callback()!!.onCancelled(null)
            }
            pass(60)
            if (seen) touch(MotionEvent.ACTION_UP, 300f, 700f)
            pass(period - 60)
        }
        pass(8000)
        assertEquals("the app got all it was to get", true, open())
        return recorded().count { "mouseDown" in it }
    }

    @Test
    fun `steady tapping is recorded whole, and what is missing is counted`() {
        for (period in 150..700 step 50) {
            val got = tapSteadily(period)
            assertEquals("every $period ms", 20, got + service.overlays.recorder.missed)
            // The second of a slower series may come just while the first is passed on; from then on the rhythm is known.
            assertTrue("every $period ms: $got of 20", got >= if (period >= 400) 19 else 20)
        }
    }

    @Test
    fun `the banner can be dragged off what it covers, and a tap on it ends the recording`() {
        val ended = java.util.concurrent.CopyOnWriteArrayList<String>()
        val off = com.projectteamforyou.autoflow.bridge.BridgeEvents.subscribe { ended.add(it["kind"].toString()) }
        val b = root.getChildAt(0)
        val w = View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY)
        root.measure(w, w)
        root.layout(0, 0, 1080, 1080)
        val (x, y) = b.left + b.width / 2f to b.top + b.height / 2f
        touch(MotionEvent.ACTION_DOWN, x, y); touch(MotionEvent.ACTION_MOVE, x, y + 300); touch(MotionEvent.ACTION_UP, x, y + 300)
        assertEquals(300f, b.translationY)
        assertTrue(service.overlays.recorder.active)
        touch(MotionEvent.ACTION_DOWN, x, y + 300); touch(MotionEvent.ACTION_UP, x, y + 300)
        assertTrue(!service.overlays.recorder.active)
        assertTrue("$ended", ended.any { "recordingEnded" in it })
        assertEquals("not a touch of the app", 0, recorded().size)
        off()
    }

    @Test
    fun `the recorder also covers the strip beside the camera`() {
        if (android.os.Build.VERSION.SDK_INT >= 28) assertEquals(WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES, (root.layoutParams as WindowManager.LayoutParams).layoutInDisplayCutoutMode)
    }
}
