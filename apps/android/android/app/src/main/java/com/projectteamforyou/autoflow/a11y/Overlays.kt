package com.projectteamforyou.autoflow.a11y

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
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
import com.projectteamforyou.autoflow.run.RunManager
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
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
        pendingPick?.cancel()
        pendingPick = null
        confirmView?.let { remove(it) }
        confirmView = null
        pendingConfirm?.complete(false) // the service is going away: the confirm step gets "no" instead of hanging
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
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        var moved = false
        var own = false
        v.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = p.x; startY = p.y; moved = false
                    own = isOwnTouch(e)
                }
                MotionEvent.ACTION_MOVE -> if (!own) {
                    val dx = e.rawX - downX
                    val dy = e.rawY - downY
                    if (moved || dx * dx + dy * dy > dp(8) * dp(8)) {
                        moved = true
                        p.x = (startX - dx).toInt()
                        p.y = (startY + dy).toInt()
                        update(v, p)
                    }
                }
                MotionEvent.ACTION_UP -> if (!moved && !own) RunManager.haltAll("halt button")
            }
            true
        }
        if (add(v, p)) {
            halt = v
            haltParams = p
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
                // The window could not be shown: answer "no" instead of waiting for a dialog nobody can see.
                answer.complete(false)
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

    private var picker: View? = null
    private var pendingPick: CompletableDeferred<Pair<Int, Int>>? = null

    /** Full-screen crosshair; resolves with the touched point in physical px, or throws when cancelled. */
    @SuppressLint("ClickableViewAccessibility")
    suspend fun pickPoint(): Pair<Int, Int> {
        val result = CompletableDeferred<Pair<Int, Int>>()
        var mine: View? = null // see [confirm]
        try {
          withContext(Dispatchers.Main) {
            pendingPick?.cancel()
            picker?.let { remove(it) }
            pendingPick = result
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
            v.addView(Button(service).apply {
                text = service.getString(R.string.action_cancel)
                setOnClickListener { result.cancel() }
            }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = dp(64) })
            v.setOnTouchListener { _, e ->
                v.px = e.x
                v.py = e.y
                v.invalidate()
                if (e.actionMasked == MotionEvent.ACTION_UP) result.complete(e.rawX.toInt() to e.rawY.toInt())
                true
            }
            mine = v
            val shown = add(v, params(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT).apply {
                if (android.os.Build.VERSION.SDK_INT >= 28) layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            })
            if (shown) picker = v else result.cancel() // no crosshair on screen: cancelled rather than waiting forever
          }
          return result.await()
        } finally {
            // Only this call's crosshair: a newer pick (which cancelled this one) has put up its own, and removing
            // that one would leave the newer call waiting for a touch on a crosshair that is no longer there.
            withContext(Dispatchers.Main + kotlinx.coroutines.NonCancellable) {
                mine?.let { remove(it) }
                if (picker === mine) picker = null
                if (pendingPick === result) pendingPick = null
            }
        }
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
        /** A few frames: until a window change (hidden, touches passing through) reaches the system's touch dispatch. */
        const val WINDOW_SETTLE_MS = 50L
        /** How long the service's own cancelling touch may take to arrive. */
        private const val OWN_TOUCH_MS = 500L
        private const val MAX_QUESTION = 4_000
    }
}
