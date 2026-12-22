package com.projectteamforyou.autoflow.a11y

import android.accessibilityservice.GestureDescription
import android.annotation.SuppressLint
import android.graphics.Color
import android.graphics.Path
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.FrameLayout
import android.widget.TextView
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Recording on Android. Accessibility cannot observe other apps' touches, so while recording a transparent overlay
 * receives each touch, records it (mouseDown/mouseUp with physical px, like the desktop recorder's RecordedEvent) and
 * replays the same tap or swipe into the app underneath with dispatchGesture. Taps that follow each other quickly (a
 * double tap) are replayed together, see [TouchBurst]. Typed text is taken from
 * text-change events; in password fields only placeholders flagged `sensitive` are recorded — never the characters —
 * so packages/core record.ts turns them into {{secret:…}}.
 *
 * Recording only happens between record_start and record_stop (or the on-screen Done chip), with a visible banner.
 */
class Recorder(private val service: AutoFlowAccessibilityService, private val overlays: Overlays) {
    private val events = ArrayList<JsonObject>()
    private var overlay: FrameLayout? = null
    private var params: WindowManager.LayoutParams? = null
    private var t0 = 0L
    private val burst = TouchBurst<Path>()
    private val flush = Runnable { replay(burst.take()) }
    @Volatile var active = false
        private set

    private fun now() = SystemClock.uptimeMillis() - t0

    private fun record(e: JsonObject) {
        synchronized(events) { if (events.size < 20_000) events.add(e) }
        BridgeEvents.recording(e)
    }

    /**
     * Password fields are masked whatever the app's "mask sensitive fields" switch says (that switch is for apps
     * and fields the desktop recorder flags): the accessibility disclosure promises that passwords are never read.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun start() {
        stopOverlay()
        synchronized(events) { events.clear() }
        t0 = SystemClock.uptimeMillis()
        active = true
        val root = FrameLayout(service)
        val banner = TextView(service).apply {
            text = service.getString(R.string.recording_banner)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(overlays.dpx(16), overlays.dpx(8), overlays.dpx(16), overlays.dpx(8))
            background = GradientDrawable().apply { cornerRadius = overlays.dpx(18).toFloat(); setColor(Color.parseColor("#EF4444")) }
            setOnClickListener {
                stopOverlay()
                overlays.openApp()
            }
        }
        root.addView(banner, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = overlays.dpx(40) })
        val path = Path()
        var downAt = 0L
        var sx = 0f
        var sy = 0f
        var lx = 0f
        var ly = 0f
        root.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    service.main.removeCallbacks(flush)
                    downAt = SystemClock.uptimeMillis()
                    sx = e.rawX; sy = e.rawY; lx = sx; ly = sy
                    path.reset()
                    path.moveTo(sx, sy)
                    record(buildJsonObject { put("t", now()); put("kind", "mouseDown"); put("x", sx.toInt()); put("y", sy.toInt()); put("button", "left") })
                }
                MotionEvent.ACTION_MOVE -> {
                    lx = e.rawX; ly = e.rawY
                    path.lineTo(lx, ly)
                }
                MotionEvent.ACTION_UP -> {
                    lx = e.rawX; ly = e.rawY
                    path.lineTo(lx, ly)
                    record(buildJsonObject { put("t", now()); put("kind", "mouseUp"); put("x", lx.toInt()); put("y", ly.toInt()); put("button", "left") })
                    burst.add(Path(path), downAt, SystemClock.uptimeMillis())
                    service.main.postDelayed(flush, if (burst.full) 0 else TouchBurst.GAP_MS)
                }
            }
            true
        }
        val p = overlays.paramsFor(touchable = true)
        if (!overlays.add(root, p)) {
            // Without the overlay nothing would ever be recorded, behind an app that says "Recording".
            active = false
            throw IllegalStateException("the recording overlay could not be shown")
        }
        overlay = root
        params = p
    }

    /**
     * Passes the recorded touches through: overlay untouchable → same gesture → touchable again. The gesture waits until
     * the change has reached the system's touch dispatch; sent at once it could land on this overlay instead of the app
     * (and be recorded and replayed again).
     */
    private fun replay(strokes: List<TouchBurst.Stroke<Path>>) {
        val v = overlay ?: return
        val p = params ?: return
        if (strokes.isEmpty()) return
        p.flags = p.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        overlays.update(v, p)
        val g = GestureDescription.Builder().apply { strokes.forEach { addStroke(GestureDescription.StrokeDescription(it.path, it.startMs, it.durationMs)) } }.build()
        val restore = Runnable {
            if (overlay === v) {
                p.flags = p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
                overlays.update(v, p)
            }
        }
        service.main.postDelayed({
            if (overlay !== v) return@postDelayed
            val ok = service.dispatchGesture(
                g,
                object : android.accessibilityservice.AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(d: GestureDescription?) = restore.run()
                    override fun onCancelled(d: GestureDescription?) = restore.run()
                },
                service.main,
            )
            if (!ok) restore.run()
        }, Overlays.WINDOW_SETTLE_MS)
    }

    fun onTextChanged(e: AccessibilityEvent) {
        if (!active) return
        val added = e.addedCount
        if (added <= 0 && e.removedCount > 0) {
            repeat(e.removedCount.coerceAtMost(50)) { key("Backspace", sensitive = e.isPassword) }
            return
        }
        if (added <= 0) return
        if (e.isPassword) {
            // Never record password characters, not even towards the app's own WebView: placeholders only.
            repeat(added.coerceAtMost(200)) { key("x", sensitive = true) }
            return
        }
        val text = e.text.joinToString("")
        val from = e.fromIndex.coerceAtLeast(0)
        val chunk = if (from + added <= text.length) text.substring(from, from + added) else text.takeLast(added)
        var i = 0
        while (i < chunk.length) {
            val n = chunk.offsetByCodePoints(i, 1)
            val c = chunk.substring(i, n)
            key(if (c == "\n") "Enter" else c, sensitive = e.isPassword)
            i = n
        }
    }

    private fun key(k: String, sensitive: Boolean) {
        val t = now()
        val mods = buildJsonArray { }
        record(buildJsonObject { put("t", t); put("kind", "keyDown"); put("key", k); put("modifiers", mods); if (sensitive) put("sensitive", true) })
        record(buildJsonObject { put("t", t + 1); put("kind", "keyUp"); put("key", k); put("modifiers", mods); if (sensitive) put("sensitive", true) })
    }

    fun stopOverlay() {
        active = false
        service.main.removeCallbacks(flush)
        burst.take()
        overlay?.let { overlays.remove(it) }
        overlay = null
        params = null
    }

    /** Ends recording and returns everything recorded since start. */
    fun stop(): List<JsonObject> {
        stopOverlay()
        return synchronized(events) { ArrayList(events).also { events.clear() } }
    }
}

/**
 * Touches that follow each other within [GAP_MS], replayed as one gesture with their own timing. Replaying each touch
 * by itself made the overlay let touches through for the time of the replay: the second tap of a double tap then went
 * past the recorder, and the app underneath got the two taps too far apart to be a double tap.
 */
internal class TouchBurst<P> {
    class Stroke<P>(val path: P, val startMs: Long, val durationMs: Long)

    private val strokes = ArrayList<Stroke<P>>()
    private var first = 0L

    /** No more room: replay now instead of waiting for another touch. */
    val full: Boolean get() = strokes.size >= MAX_STROKES || strokes.lastOrNull()?.let { it.startMs + it.durationMs >= MAX_SPAN_MS } == true

    fun add(path: P, downAt: Long, upAt: Long) {
        if (strokes.isEmpty()) first = downAt
        // Strokes of one gesture must not overlap: that would be a second finger.
        val free = strokes.lastOrNull()?.let { it.startMs + it.durationMs + 1 } ?: 0
        strokes.add(Stroke(path, (downAt - first).coerceAtLeast(free), (upAt - downAt).coerceIn(1, MAX_TOUCH_MS)))
    }

    fun take(): List<Stroke<P>> = ArrayList(strokes).also { strokes.clear() }

    companion object {
        /** Longer than the pause inside a quick double tap, short enough that a single tap still feels direct. */
        const val GAP_MS = 180L
        private const val MAX_TOUCH_MS = 10_000L
        /** Android allows 20 strokes and 60 s per gesture. */
        private const val MAX_STROKES = 10
        private const val MAX_SPAN_MS = 10_000L
    }
}
