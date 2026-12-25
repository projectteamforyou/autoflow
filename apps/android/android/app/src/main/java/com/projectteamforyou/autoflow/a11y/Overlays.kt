package com.projectteamforyou.autoflow.a11y

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.system.DeviceState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.abs

/**
 * Windows drawn by the accessibility service (TYPE_ACCESSIBILITY_OVERLAY — no "draw over other apps" permission).
 * All view work happens on the main thread.
 */
class Overlays(private val service: AutoFlowAccessibilityService) {
    private val wm = service.getSystemService(WindowManager::class.java)
    private val density = service.resources.displayMetrics.density
    private fun dp(v: Int) = (v * density).toInt()

    private val bg = Color.parseColor("#0B0B1A")
    private val primary = Color.parseColor("#7C5CFF")
    private val danger = Color.parseColor("#EF4444")

    val recorder = Recorder(service, this)

    private fun params(w: Int, h: Int, touchable: Boolean = true, focusable: Boolean = false) = WindowManager.LayoutParams(
        w, h, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        (if (focusable) 0 else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) or
            (if (touchable) 0 else WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE) or
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT,
    )

    fun add(view: View, p: WindowManager.LayoutParams) = try {
        wm.addView(view, p)
        true
    } catch (_: Exception) {
        false
    }

    /**
     * Not only when `isAttachedToWindow`: that turns true with the window's first frame, and a window taken down before
     * it (a run or question that ended at once) stayed on screen for good. An unknown view only throws, caught here.
     */
    fun remove(view: View?) {
        if (view != null) try {
            wm.removeView(view)
        } catch (_: Exception) {
        }
    }

    fun update(view: View, p: WindowManager.LayoutParams) {
        try {
            wm.updateViewLayout(view, p)
        } catch (_: Exception) {
        }
    }

    fun removeAll() {
        remove(halt)
        halt = null
        recorder.stopOverlay()
        picker?.let { remove(it) }
        picker = null
        pendingPick?.completeExceptionally(service.turnedOff())
        pendingPick = null
        remove(startBar)
        startBar = null
        pendingStart?.complete(false)
        pendingStart = null
        confirmView?.let { remove(it) }
        confirmView = null
        // The service is going away: the step fails like a gesture then does. "No" would be an answer the user never
        // gave, and the run would go on down that branch.
        pendingConfirm?.completeExceptionally(service.turnedOff())
        pendingConfirm = null
    }

    /* ---------------------------------------------------------------- Halt */

    private var halt: View? = null
    private var haltParams: WindowManager.LayoutParams? = null

    /**
     * Shows or hides the Halt button. [keepScreenOn]: the screen must not time out while a flow runs (with the screen
     * off its taps land nowhere, its waits stall with the CPU asleep and the lock screen then fails the run, so a long
     * loop silently died at the display timeout). Off while every run is paused, so a run left paused cannot keep the
     * display on for hours. It only keeps an already-on screen on: it never wakes the device or blocks the power key.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun setHaltVisible(visible: Boolean, keepScreenOn: Boolean = visible) {
        if (!visible) {
            remove(halt)
            halt = null
            return
        }
        val shown = halt
        val shownParams = haltParams
        if (shown != null) {
            if (shownParams != null && keepScreenOn != (shownParams.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON != 0)) {
                shownParams.flags = keepFlag(shownParams.flags, keepScreenOn)
                update(shown, shownParams)
            }
            return
        }
        val size = dp(56)
        val v = TextView(service).apply {
            text = "■"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
            gravity = Gravity.CENTER
            contentDescription = service.getString(R.string.halt_button)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(danger)
                setStroke(dp(3), Color.WHITE)
            }
            elevation = dp(6).toFloat()
        }
        val p = params(size, size).apply {
            flags = keepFlag(flags, keepScreenOn)
            gravity = Gravity.TOP or Gravity.END
            x = dp(12)
            y = (service.resources.displayMetrics.heightPixels * 0.35f).toInt()
        }
        // Tap = Halt (stop every run). Drag = move the button out of the way.
        val drag = Drag(v, p, towardsLeft = true)
        var own = false
        v.setOnTouchListener { _, e ->
            if (e.actionMasked == MotionEvent.ACTION_DOWN) own = isOwnTouch(e)
            if (!own) drag.onTouch(e)
            if (e.actionMasked == MotionEvent.ACTION_UP && !drag.moved && !own) RunManager.haltAll("halt button")
            true
        }
        if (add(v, p)) {
            halt = v
            haltParams = p
            v.post { IntArray(2).let { at -> v.getLocationOnScreen(at); Log.i(TAG, "halt button at ${at[0] + size / 2},${at[1] + size / 2}") } }
        }
    }

    /** Moves a floating window with the finger, once it went further than a tap does. [towardsLeft]: x counts from the right edge. */
    private inner class Drag(private val v: View, private val p: WindowManager.LayoutParams, private val towardsLeft: Boolean) {
        private var downX = 0f
        private var downY = 0f
        private var startX = 0
        private var startY = 0
        var moved = false
            private set

        fun onTouch(e: MotionEvent) {
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = p.x; startY = p.y; moved = false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX
                    val dy = e.rawY - downY
                    if (moved || dx * dx + dy * dy > dp(8) * dp(8)) {
                        moved = true
                        p.x = (if (towardsLeft) startX - dx else startX + dx).toInt()
                        p.y = (startY + dy).toInt()
                        update(v, p)
                    }
                }
            }
        }
    }

    /** Halt stays above a full-screen question. */
    private fun raiseHalt() {
        val v = halt ?: return
        val p = haltParams ?: return
        try {
            wm.removeViewImmediate(v)
        } catch (_: Exception) {
        }
        if (!add(v, p)) halt = null
    }

    private fun keepFlag(flags: Int, on: Boolean) =
        if (on) flags or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON else flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON.inv()

    /** Center of the Halt button in screen px (for cancelling gestures), or null when hidden. */
    fun haltCenter(): Pair<Float, Float>? {
        // Also null while [withHaltClear] has it hidden for a gesture next to it: the 1 ms cancelling touch would then
        // land on the app below, right where that gesture is (a long press cut short would end as a tap there).
        val v = halt?.takeIf { it.visibility == View.VISIBLE } ?: return null
        val loc = IntArray(2)
        v.getLocationOnScreen(loc)
        return (loc[0] + v.width / 2f) to (loc[1] + v.height / 2f)
    }

    /** Where and until when the service's own cancelling touch lands on the Halt button (main thread only). */
    private var ownTouch: Triple<Float, Float, Long>? = null

    /** The next touch at exactly [at] is the service cancelling a gesture ([AutoFlowAccessibilityService.cancelGestures]). */
    fun expectOwnTouch(at: Pair<Float, Float>) {
        ownTouch = Triple(at.first, at.second, SystemClock.uptimeMillis() + OWN_TOUCH_MS)
    }

    private fun isOwnTouch(e: MotionEvent): Boolean {
        val (x, y, until) = ownTouch ?: return false
        // Injected coordinates arrive as sent (a pixel of rounding at most); a finger that lands on that very pixel in
        // that moment only has to tap again.
        if (SystemClock.uptimeMillis() > until || abs(e.rawX - x) > 1f || abs(e.rawY - y) > 1f) return false
        ownTouch = null
        return true
    }

    /**
     * Runs [block] with the Halt button hidden if any gesture point would land on it. Hiding a window takes effect with
     * the next frame: a gesture sent at once would still hit the button, and a tap on it stops every run.
     */
    suspend fun <T> withHaltClear(points: List<Pair<Float, Float>>, block: suspend () -> T): T {
        val hide = withContext(Dispatchers.Main.immediate) {
            val v = halt ?: return@withContext false
            val loc = IntArray(2)
            v.getLocationOnScreen(loc)
            val pad = dp(8)
            val hit = points.any { (x, y) -> x >= loc[0] - pad && x <= loc[0] + v.width + pad && y >= loc[1] - pad && y <= loc[1] + v.height + pad }
            if (hit) v.visibility = View.GONE
            hit
        }
        try {
            if (hide) delay(WINDOW_SETTLE_MS)
            return block()
        } finally {
            // NonCancellable: a step timeout or Stop cancels this coroutine while the gesture is in flight, and a plain
            // withContext would then throw before running the block and leave the Halt button hidden.
            if (hide) withContext(NonCancellable + Dispatchers.Main.immediate) { halt?.visibility = View.VISIBLE }
        }
    }

    /* ------------------------------------------------------------- confirm */

    private var confirmView: View? = null
    private var pendingConfirm: CompletableDeferred<Boolean>? = null

    suspend fun confirm(message: String): Boolean {
        val answer = CompletableDeferred<Boolean>()
        // Outside the block that puts it up: when Stop comes in that moment, the block throws after the window is there,
        // and a full-screen window nobody removes takes every touch on the phone.
        var view: View? = null
        try {
          withContext(Dispatchers.Main) {
            // Turned off on the way here: [removeAll] has run already, and nobody would answer for this question.
            if (AutoFlowAccessibilityService.instance !== service) throw service.turnedOff()
            val card = LinearLayout(service).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(20), dp(18), dp(20), dp(12))
                background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(bg); setStroke(dp(1), primary) }
                elevation = dp(8).toFloat()
                addView(TextView(service).apply {
                    text = service.getString(R.string.confirm_title)
                    setTextColor(Color.parseColor("#A3A3C2"))
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                })
                // Scrolls when it does not fit (text read from the screen, large fonts, landscape): the buttons below it
                // always keep their place. The question covers the whole screen; without them there was no way out.
                addView(ScrollView(service).apply {
                    addView(TextView(service).apply {
                        text = if (message.length > MAX_QUESTION) message.take(MAX_QUESTION) + "…" else message
                        setTextColor(Color.WHITE)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                        setPadding(0, dp(6), 0, dp(12))
                    })
                }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                addView(LinearLayout(service).apply {
                    gravity = Gravity.END
                    addView(Button(service).apply { text = service.getString(R.string.confirm_no); setOnClickListener { answer.complete(false) } })
                    addView(Button(service).apply { text = service.getString(R.string.confirm_yes); setOnClickListener { answer.complete(true) } })
                })
            }
            val frame = FrameLayout(service).apply {
                setBackgroundColor(Color.parseColor("#66000000"))
                setPadding(dp(16), dp(32), dp(16), dp(32))
                addView(card, FrameLayout.LayoutParams(dp(320), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
            }
            view = frame
            if (add(frame, params(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))) {
                confirmView = frame
                pendingConfirm = answer
                raiseHalt()
            } else {
                // Android refuses the window (the service is being turned off): fails instead of waiting for a dialog
                // nobody can see, or taking that for a "no".
                answer.completeExceptionally(BackendException("the question could not be shown on the screen", ErrorCategory.PERMISSION))
            }
          }
          return answer.await()
        } finally {
            withContext(Dispatchers.Main + kotlinx.coroutines.NonCancellable) {
                view?.let { remove(it) }
                if (confirmView === view) confirmView = null
                if (pendingConfirm === answer) pendingConfirm = null
            }
        }
    }

    /* -------------------------------------------------------- point picker */

    /** The window of the pick under way: first the small bar, then the crosshair. Main thread only, like [pendingPick]. */
    private var picker: View? = null
    private var pendingPick: CompletableDeferred<Pair<Int, Int>>? = null

    /**
     * `pick_point`: lets the user pick a point in any app and answers `{ x, y, screen }`. In the service's own scope: the
     * app is in the background meanwhile, where Android may destroy its activity. The point is therefore also sent as an
     * event, before the app comes back to the front. Call on the main thread: the bar is up when this returns, or the
     * result is no longer active.
     */
    fun startPick(): Deferred<JsonObject> {
        if (AutoFlowAccessibilityService.instance !== service) throw service.turnedOff()
        return service.scope.async {
            val (x, y) = pickPoint()
            val screen = DeviceState.screen(service).toJson()
            BridgeEvents.pointPicked(x, y, screen)
            openApp()
            buildJsonObject { put("x", x); put("y", y); put("screen", screen) }
        }
    }

    /**
     * A small bar that lets touches through to the app below until "Pick a point" is tapped, then a full-screen
     * crosshair. Resolves with the touched point in physical px. Throws when cancelled (also by a newer pick) and when
     * the service is turned off.
     */
    private suspend fun pickPoint(): Pair<Int, Int> {
        val result = CompletableDeferred<Pair<Int, Int>>()
        try {
            withContext(Dispatchers.Main.immediate) {
                pendingPick?.cancel()
                cancelStart()
                pendingPick = result
                showPickBar(result)
            }
            return result.await()
        } finally {
            withContext(Dispatchers.Main.immediate + NonCancellable) {
                // Not when a newer pick cancelled this one: the window on screen is that one's.
                if (pendingPick === result) {
                    remove(picker)
                    picker = null
                    pendingPick = null
                }
            }
        }
    }

    /* ------------------------------------------------------------ start bar */

    private var startBar: View? = null
    private var pendingStart: CompletableDeferred<Boolean>? = null

    /**
     * A small bar over the other apps: the user opens the app the flow is for and taps "Start". True when that was tapped,
     * false when it was cancelled ([stopped] too, or by the bar of another run); null when no window could be shown.
     */
    /** Another bar or the recorder takes the place of the start bar: its run is over before it began. */
    fun cancelStart() {
        pendingStart?.complete(false)
    }

    suspend fun awaitStart(name: String, again: Boolean, stopped: () -> Boolean): Boolean? {
        val answer = CompletableDeferred<Boolean>()
        var view: View? = null
        try {
            val shown = withContext(Dispatchers.Main) {
                if (AutoFlowAccessibilityService.instance !== service) return@withContext false
                pendingStart?.complete(false)
                remove(startBar)
                val (bar, p) = floatingBar()
                bar.addView(TextView(service).apply {
                    // What to do: AutoFlow has just gone, and a name with a button said nothing.
                    val hint = service.getString(if (again) R.string.start_bar_again else R.string.start_bar_hint)
                    text = hint
                    contentDescription = "$name. $hint"
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    maxLines = 3
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    maxWidth = dp(132)
                    setPadding(0, 0, dp(8), 0)
                })
                bar.addView(Button(service).apply {
                    text = service.getString(R.string.start_bar_start)
                    setOnClickListener { answer.complete(true) }
                })
                bar.addView(Button(service).apply {
                    text = "✕"
                    contentDescription = service.getString(R.string.action_cancel)
                    minWidth = 0
                    minimumWidth = dp(48)
                    setOnClickListener { answer.complete(false) }
                })
                view = bar
                add(bar, p).also { ok ->
                    if (ok) {
                        startBar = bar
                        pendingStart = answer
                        bar.post {
                            val at = IntArray(2)
                            val middle = { b: View -> b.getLocationOnScreen(at); "${at[0] + b.width / 2},${at[1] + b.height / 2}" }
                            Log.i(TAG, "start bar at ${middle(bar.getChildAt(1))} cancel ${middle(bar.getChildAt(2))}")
                        }
                    }
                }
            }
            if (!shown) return null
            // Stopped in the app, by a hotkey or the notification: nobody taps the bar any more.
            val until = SystemClock.elapsedRealtime() + START_WAITS_MS
            while (!answer.isCompleted && !stopped() && SystemClock.elapsedRealtime() < until) kotlinx.coroutines.withTimeoutOrNull(STOP_POLL_MS) { answer.join() }
            return answer.isCompleted && answer.await()
        } finally {
            withContext(Dispatchers.Main + NonCancellable) {
                view?.let { remove(it) }
                if (startBar === view) startBar = null
                if (pendingStart === answer) pendingStart = null
            }
            // Gone from the screen only with the next frame: the first tap may be meant for what is under it.
            delay(WINDOW_SETTLE_MS)
        }
    }

    /** Shows [v] in place of the window the pick had; no window on screen: cancelled rather than waiting forever. */
    private fun showPicker(result: CompletableDeferred<Pair<Int, Int>>, v: View, p: WindowManager.LayoutParams) {
        remove(picker)
        picker = v
        if (!add(v, p)) {
            picker = null
            result.cancel()
        }
    }

    private fun pickCancelButton(result: CompletableDeferred<Pair<Int, Int>>) = Button(service).apply {
        text = service.getString(R.string.action_cancel)
        // The user may be in another app by now; AutoFlow is where the pick began.
        setOnClickListener { if (result.isActive) { result.cancel(); openApp() } }
    }

    /** An empty bar near the top that can be dragged out of the way and lets touches beside it through to the app below. */
    private fun floatingBar(): Pair<LinearLayout, WindowManager.LayoutParams> {
        val p = params(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(64)
        }
        val bar = object : LinearLayout(service) {
            val drag = Drag(this, p, towardsLeft = false)

            // Dragged from anywhere, its buttons too: they get a touch only as long as it is a tap.
            override fun onInterceptTouchEvent(e: MotionEvent): Boolean {
                drag.onTouch(e)
                return drag.moved
            }

            @SuppressLint("ClickableViewAccessibility")
            override fun onTouchEvent(e: MotionEvent): Boolean {
                if (e.actionMasked != MotionEvent.ACTION_DOWN) drag.onTouch(e)
                return true
            }
        }
        bar.apply {
            setPadding(dp(12), dp(8), dp(12), dp(8))
            gravity = Gravity.CENTER_VERTICAL
            background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(bg); setStroke(dp(1), primary) }
            elevation = dp(8).toFloat()
        }
        return bar to p
    }

    private fun showPickBar(result: CompletableDeferred<Pair<Int, Int>>) {
        val (bar, p) = floatingBar()
        bar.addView(Button(service).apply {
            text = service.getString(R.string.pick_point_start)
            setOnClickListener { if (result.isActive) showCrosshair(result) }
        })
        bar.addView(pickCancelButton(result))
        showPicker(result, bar, p)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun showCrosshair(result: CompletableDeferred<Pair<Int, Int>>) {
        val v = object : FrameLayout(service) {
            var px = -1f
            var py = -1f
            val line = Paint().apply { color = primary; strokeWidth = dp(2).toFloat() }
            init {
                setWillNotDraw(false)
                setBackgroundColor(Color.parseColor("#33000000"))
            }
            override fun onDraw(c: Canvas) {
                if (px >= 0) {
                    c.drawLine(px, 0f, px, height.toFloat(), line)
                    c.drawLine(0f, py, width.toFloat(), py, line)
                }
            }
        }
        v.addView(TextView(service).apply {
            text = service.getString(R.string.pick_point_hint)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = GradientDrawable().apply { cornerRadius = dp(20).toFloat(); setColor(bg) }
        }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = dp(64) })
        v.addView(pickCancelButton(result), FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = dp(64) })
        v.setOnTouchListener { _, e ->
            v.px = e.x
            v.py = e.y
            v.invalidate()
            if (e.actionMasked == MotionEvent.ACTION_UP) result.complete(e.rawX.toInt() to e.rawY.toInt())
            true
        }
        // With a screen reader a finger only explores: it arrives as hovering, and a double tap as a click without a place.
        // The place is where the finger was last; its position is spoken when it stops.
        var explored: Pair<Int, Int>? = null
        v.contentDescription = service.getString(R.string.pick_point_hint)
        v.setOnHoverListener { _, e ->
            v.px = e.x
            v.py = e.y
            v.invalidate()
            explored = e.rawX.toInt() to e.rawY.toInt()
            if (e.actionMasked == MotionEvent.ACTION_HOVER_EXIT && v.width > 0 && v.height > 0) {
                v.contentDescription = "${(e.x * 100 / v.width).toInt()}%, ${(e.y * 100 / v.height).toInt()}%. ${service.getString(R.string.pick_point_hint)}"
            }
            false
        }
        v.setOnClickListener { explored?.let { at -> result.complete(at) } }
        showPicker(result, v, params(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT).apply {
            if (android.os.Build.VERSION.SDK_INT >= 28) layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        })
    }

    /** Brings the AutoFlow app to the front (after picking/recording, the web UI continues there). */
    fun openApp() {
        try {
            service.startActivity(Intent(service, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        } catch (_: Exception) {
        }
    }

    internal fun paramsFor(touchable: Boolean) = params(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, touchable)
    internal fun dpx(v: Int) = dp(v)
    internal val brandBg get() = bg

    companion object {
        private const val TAG = "AutoFlowOverlays"
        /** A few frames: until a window change (hidden, touches passing through) reaches the system's touch dispatch. */
        const val WINDOW_SETTLE_MS = 50L
        /** How long the service's own cancelling touch may take to arrive. */
        private const val OWN_TOUCH_MS = 500L
        private const val MAX_QUESTION = 4_000
        /** How soon the start bar goes away when its run is stopped elsewhere. */
        private const val STOP_POLL_MS = 200L
        /** A bar nobody taps goes away. */
        private const val START_WAITS_MS = 30 * 60_000L
    }
}
