package com.projectteamforyou.autoflow.a11y

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.abs

/**
 * Windows drawn by the accessibility service (TYPE_ACCESSIBILITY_OVERLAY — no "draw over other apps" permission).
 * All view work happens on the main thread.
 */
class Overlays(private val service: AutoFlowAccessibilityService) {
    private val wm = service.getSystemService(WindowManager::class.java)
    /** Asked each time: the display size can be changed in Settings while the service is on. */
    private fun dp(v: Int) = (v * service.resources.displayMetrics.density).toInt()

    private val bg = Color.parseColor("#0B0B1A")
    private val primary = Color.parseColor("#7C5CFF")
    private val danger = Color.parseColor("#EF4444")

    val recorder = Recorder(service, this)

    /** Where the user has put the Halt button and the bars, one place for each way the phone is held. */
    private val places by lazy { service.getSharedPreferences("autoflow.overlays", Context.MODE_PRIVATE) }

    private fun placeKey(what: String) = DeviceState.screen(service).let { "$what.${if (it.width > it.height) "wide" else "tall"}" }

    /** Puts [p] where [what] was left the last time, if it was ever moved. */
    private fun atLastPlace(what: String, p: WindowManager.LayoutParams, w: Int, h: Int) {
        val (x, y) = places.getString(placeKey(what), null)?.split(',')?.mapNotNull { it.toIntOrNull() }?.takeIf { it.size == 2 } ?: return
        p.x = x
        p.y = y
        keepOnScreen(p, w, h)
    }

    /** x counts from the right edge ([Gravity.END]) or from the middle. */
    private fun keepOnScreen(p: WindowManager.LayoutParams, w: Int, h: Int) {
        val s = DeviceState.screen(service)
        val room = maxOf(0, s.width - w)
        p.x = if (p.gravity and Gravity.END == Gravity.END) p.x.coerceIn(0, room) else p.x.coerceIn(-room / 2, room / 2)
        p.y = p.y.coerceIn(0, maxOf(0, s.height - h))
    }

    private fun params(w: Int, h: Int, touchable: Boolean = true, focusable: Boolean = false) = WindowManager.LayoutParams(
        w, h, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        (if (focusable) 0 else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) or
            (if (touchable) 0 else WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE) or
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT,
    ).apply { title = service.getString(R.string.app_name) } // said by a screen reader when the window opens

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
        removeHalt()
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
    private var pause: PauseButton? = null

    private fun removeHalt() {
        remove(halt)
        halt = null
        remove(pause)
        pause = null
    }

    /**
     * Shows or hides the Halt button. [keepScreenOn]: the screen must not time out while a flow runs (with the screen
     * off its taps land nowhere, its waits stall with the CPU asleep and the lock screen then fails the run, so a long
     * loop silently died at the display timeout). Off while every run is paused, so a run left paused cannot keep the
     * display on for hours. It only keeps an already-on screen on: it never wakes the device or blocks the power key.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun setHaltVisible(visible: Boolean, keepScreenOn: Boolean = visible, paused: Boolean = false) {
        if (!visible) return removeHalt()
        pause?.setPaused(paused)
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
            // A sign on a button of a fixed size: it does not grow with the letters.
            setTextSize(TypedValue.COMPLEX_UNIT_DIP, 22f)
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
        }
        placeHalt(p)
        // Tap = Halt (stop every run). Drag = move the button out of the way.
        val drag = Drag(v, p, "halt", towardsLeft = true) { pause?.follow(p) }
        var own = false
        v.setOnTouchListener { _, e ->
            if (e.actionMasked == MotionEvent.ACTION_DOWN) own = isOwnTouch(e)
            if (!own) drag.onTouch(e)
            if (e.actionMasked == MotionEvent.ACTION_UP && !drag.moved && !own) RunManager.haltAll("halt button")
            true
        }
        // A screen reader clicks without a touch.
        v.setOnClickListener { RunManager.haltAll("halt button") }
        saysButton(v)
        if (add(v, p)) {
            halt = v
            haltParams = p
            v.post { IntArray(2).let { at -> v.getLocationOnScreen(at); Log.i(TAG, "halt button at ${at[0] + size / 2},${at[1] + size / 2}") } }
            pause = PauseButton(paused).takeIf { it.show(p) }
        }
    }

    private fun placeHalt(p: WindowManager.LayoutParams) {
        p.x = dp(12)
        p.y = (DeviceState.screen(service).height * 0.35f).toInt()
        atLastPlace("halt", p, p.width, p.height)
    }

    private fun saysButton(v: View) = v.setAccessibilityDelegate(object : View.AccessibilityDelegate() {
        override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(host, info)
            info.className = Button::class.java.name
        }
    })

    /**
     * The phone was turned, or its display size changed: what floats goes where it belongs now. Android only pushes a window
     * back onto the screen: Halt and Pause then lay on top of each other, and a bar as wide as the phone was long lost its ✕.
     */
    fun onScreenChanged() {
        val h = halt
        val p = haltParams
        if (h != null && p != null) {
            placeHalt(p)
            update(h, p)
            pause?.follow(p)
        }
        for (bar in listOfNotNull(startBar, picker?.takeIf { !crosshair })) if (bar is LinearLayout) place(bar, bar.layoutParams as WindowManager.LayoutParams)
    }

    /** Pause and Resume under the Halt button: elsewhere they are only in a notification, which may be turned off. */
    @SuppressLint("ViewConstructor")
    private inner class PauseButton(private var paused: Boolean) : View(service) {
        private val size = dp(48)
        private val p = params(size, size).apply { gravity = Gravity.TOP or Gravity.END }
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }

        init {
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(bg); setStroke(dp(2), Color.WHITE) }
            elevation = dp(6).toFloat()
            describe()
            saysButton(this)
            setOnClickListener { if (paused) RunManager.resumeAll() else RunManager.pauseAll() }
        }

        private fun describe() {
            contentDescription = service.getString(if (paused) R.string.action_resume else R.string.action_pause)
        }

        fun setPaused(now: Boolean) {
            if (now == paused) return
            paused = now
            describe()
            invalidate()
        }

        fun show(halt: WindowManager.LayoutParams): Boolean {
            place(halt)
            return add(this, p)
        }

        fun follow(halt: WindowManager.LayoutParams) {
            place(halt)
            update(this, p)
        }

        /** Under the Halt button, above it at the lower edge. */
        private fun place(halt: WindowManager.LayoutParams) {
            p.x = halt.x + (halt.width - size) / 2
            val below = halt.y + halt.height + dp(8)
            p.y = if (below + size <= DeviceState.screen(service).height) below else halt.y - dp(8) - size
        }

        override fun onDraw(c: Canvas) {
            val m = size / 2f
            val u = size / 12f
            if (paused) c.drawPath(Path().apply { moveTo(m - u * 1.4f, m - u * 2.2f); lineTo(m + u * 2.4f, m); lineTo(m - u * 1.4f, m + u * 2.2f); close() }, paint)
            else for (x in listOf(m - u * 1.8f, m + u * 0.6f)) c.drawRect(x, m - u * 2, x + u * 1.2f, m + u * 2, paint)
        }
    }

    /**
     * Moves a floating window with the finger, once it went further than a tap does, and remembers where it was left as
     * [what]. [towardsLeft]: x counts from the right edge.
     */
    private inner class Drag(private val v: View, private val p: WindowManager.LayoutParams, private val what: String, private val towardsLeft: Boolean, private val onMoved: () -> Unit = {}) {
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
                        keepOnScreen(p, v.width, v.height)
                        update(v, p)
                        onMoved()
                    }
                }
                MotionEvent.ACTION_UP -> if (moved) places.edit().putString(placeKey(what), "${p.x},${p.y}").apply()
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
     * Runs [block] with those of the app's own small windows hidden that a gesture point would land on: the Halt and Pause
     * buttons, and the bar of another flow that waits for its Start. Hiding a window takes effect with the next frame: a
     * gesture sent at once would still hit the button, and a tap on it stops every run. Without [points]: all of them.
     */
    suspend fun <T> withHaltClear(points: List<Pair<Float, Float>>?, block: suspend () -> T): T {
        val hide = withContext(Dispatchers.Main.immediate) {
            val loc = IntArray(2)
            val pad = dp(8)
            listOfNotNull(halt, pause, startBar, picker?.takeIf { !crosshair }).filter { v ->
                v.getLocationOnScreen(loc)
                points == null || points.any { (x, y) -> x >= loc[0] - pad && x <= loc[0] + v.width + pad && y >= loc[1] - pad && y <= loc[1] + v.height + pad }
            }.onEach { it.visibility = View.GONE }
        }
        try {
            if (hide.isNotEmpty()) delay(WINDOW_SETTLE_MS)
            return block()
        } finally {
            // NonCancellable: a step timeout or Stop cancels this coroutine while the gesture is in flight, and a plain
            // withContext would then throw before running the block and leave the Halt button hidden.
            if (hide.isNotEmpty()) withContext(NonCancellable + Dispatchers.Main.immediate) { hide.forEach { it.visibility = View.VISIBLE } }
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
                addView(card, FrameLayout.LayoutParams(minOf(dp(320), DeviceState.screen(service).width - dp(32)), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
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
    @Volatile private var pendingPick: CompletableDeferred<List<Pair<Int, Int>>>? = null
    /** The pick is past its bar: a window over the whole screen takes every touch. */
    @Volatile private var crosshair = false

    /** Every touch lands on the recorder or the crosshair now: a flow's own would be taken for the user's. */
    val takesTouches: Boolean get() = recorder.active || crosshair

    /** The user is about to record or to pick a place: no trigger starts a flow that taps. */
    val inUse: Boolean get() = takesTouches || pendingPick != null || recordWait != null

    /**
     * `pick_point`: lets the user pick a point in any app and answers `{ x, y, screen }`, with [max] above 1 up to so many
     * and `points` with all of them. In the service's own scope: the
     * app is in the background meanwhile, where Android may destroy its activity. The point is therefore also sent as an
     * event, before the app comes back to the front. Call on the main thread: the bar is up when this returns, or the
     * result is no longer active.
     */
    fun startPick(max: Int = 1): Deferred<JsonObject> {
        if (AutoFlowAccessibilityService.instance !== service) throw service.turnedOff()
        return service.scope.async {
            val points = pickPoints(max)
            val picked = buildJsonObject {
                put("x", points[0].first)
                put("y", points[0].second)
                put("screen", DeviceState.screen(service).toJson())
                if (max > 1) put("points", buildJsonArray { points.forEach { (x, y) -> add(buildJsonObject { put("x", x); put("y", y) }) } })
            }
            BridgeEvents.pointPicked(picked)
            openApp()
            picked
        }
    }

    /**
     * A small bar that lets touches through to the app below until "Pick a point" is tapped, then a full-screen
     * crosshair. Resolves with the touched points in physical px. Throws when cancelled (also by a newer pick) and when
     * the service is turned off.
     */
    private suspend fun pickPoints(max: Int): List<Pair<Int, Int>> {
        val result = CompletableDeferred<List<Pair<Int, Int>>>()
        try {
            withContext(Dispatchers.Main.immediate) {
                pendingPick?.cancel()
                cancelStart()
                pendingPick = result
                crosshair = false
                showPickBar(result, max)
            }
            return result.await()
        } finally {
            withContext(Dispatchers.Main.immediate + NonCancellable) {
                // Not when a newer pick cancelled this one: the window on screen is that one's.
                if (pendingPick === result) {
                    remove(picker)
                    picker = null
                    crosshair = false
                    pendingPick = null
                }
            }
        }
    }

    /* ------------------------------------------------------------ start bar */

    private var startBar: View? = null
    private var pendingStart: CompletableDeferred<Boolean>? = null
    /** The bar is the one that waits to record. */
    @Volatile private var recordWait: Any? = null

    /** Another bar or the recorder takes the place of the start bar: its run is over before it began. */
    fun cancelStart() {
        pendingStart?.complete(false)
    }

    /**
     * A small bar over the other apps: the user opens the app the flow is for and taps "Start". True when that was tapped,
     * false when it was cancelled ([stopped] too, or by the bar of another run); null when no window could be shown.
     * [turn]: what to say, once, when the phone is held the other way than the flow needs it.
     */
    suspend fun awaitStart(name: String, again: Boolean, turn: () -> Int? = { null }, stopped: () -> Boolean): Boolean? {
        // What to do: AutoFlow has just gone, and a name with a button said nothing.
        val hint = service.getString(if (again) R.string.start_bar_again else R.string.start_bar_hint)
        return awaitBar(hint, "$name. $hint", R.string.start_bar_start, "start bar", turn = turn, stopped = stopped)
    }

    /**
     * `image_capture`: the same bar with "Capture" on it, then [grab] while nothing of AutoFlow is on the screen, then
     * AutoFlow again. In the service's own scope, like [startPick]. Cancelled with ✕, or when another bar takes its place.
     */
    fun <T> startCapture(grab: suspend () -> T): Deferred<T> {
        if (AutoFlowAccessibilityService.instance !== service) throw service.turnedOff()
        return service.scope.async {
            val hint = service.getString(R.string.capture_bar_hint)
            when (awaitBar(hint, hint, R.string.capture_bar_start, "capture bar", onCancel = ::openApp) { false }) {
                false -> throw CancellationException("not captured")
                null -> throw BackendException("the bar could not be shown on the screen", ErrorCategory.ENVIRONMENT)
                true -> Unit
            }
            try {
                if (service.frontPackage() == service.packageName) {
                    RunManager.leaveApp?.invoke()
                    delay(LEAVE_MS)
                }
                withHaltClear(null) {
                    delay(CLEAR_FRAME_MS)
                    grab()
                }
            } finally {
                openApp()
            }
        }
    }

    /**
     * `record_start`: the same bar, "Record" on it, and the recording begins with that. Begun at once, the way to the app
     * was recorded as well (its icon on the home screen), and played inside the app later. In the service's own scope,
     * like [startPick]. Cancelled with ✕ or [cancelRecord].
     */
    fun startRecording(): Deferred<Unit> {
        if (AutoFlowAccessibilityService.instance !== service) throw service.turnedOff()
        val me = Any()
        recordWait = me
        return service.scope.async {
            try {
                val hint = service.getString(R.string.record_bar_hint)
                if (awaitBar(hint, hint, R.string.record_bar_start, "record bar", onCancel = ::openApp) { recordWait !== me } == false) throw CancellationException("not recorded")
                // Back in AutoFlow meanwhile, and tapped there.
                if (service.frontPackage() == service.packageName) {
                    RunManager.leaveApp?.invoke()
                    delay(LEAVE_MS)
                }
                recorder.start()
            } finally {
                if (recordWait === me) recordWait = null
            }
        }
    }

    /** Takes the bar that waits to record away; nothing when there is none. */
    fun cancelRecord() {
        recordWait = null
    }

    private suspend fun awaitBar(hint: String, spoken: String, go: Int, log: String, onCancel: () -> Unit = {}, turn: () -> Int? = { null }, stopped: () -> Boolean): Boolean? {
        val answer = CompletableDeferred<Boolean>()
        var view: View? = null
        /** Shows the hint again once the phone is held right; main thread only, null while there is nothing to take back. */
        var turnedBack: (() -> Unit)? = null
        try {
            val shown = withContext(Dispatchers.Main) {
                if (AutoFlowAccessibilityService.instance !== service) return@withContext false
                pendingStart?.complete(false)
                remove(startBar)
                val (bar, p) = floatingBar()
                val words = TextView(service).apply {
                    text = hint
                    contentDescription = spoken
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    setPadding(0, 0, dp(8), 0)
                    accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
                }
                bar.addView(words)
                fun say(text: String, spoken: String) {
                    words.text = text
                    words.contentDescription = spoken
                    place(bar, p)
                }
                val start = Button(service).apply {
                    text = service.getString(go)
                    setOnClickListener {
                        // Asked now, not when the bar came: the user has gone to the app since, and it may have turned the screen.
                        val wrong = if (turnedBack == null) turn() else null
                        if (wrong == null) {
                            answer.complete(true)
                            return@setOnClickListener
                        }
                        turnedBack = { turnedBack = null; say(hint, spoken) }
                        service.getString(wrong).let { say(it, it) }
                        Log.i(TAG, "made with the phone turned the other way")
                    }
                }
                val cancel = Button(service).apply {
                    text = "✕"
                    contentDescription = service.getString(R.string.action_cancel)
                    minWidth = 0
                    minimumWidth = dp(48)
                    setOnClickListener { if (answer.complete(false)) onCancel() }
                }
                bar.addView(LinearLayout(service).apply {
                    gravity = Gravity.CENTER_VERTICAL
                    addView(start)
                    addView(cancel)
                })
                place(bar, p)
                view = bar
                add(bar, p).also { ok ->
                    if (ok) {
                        startBar = bar
                        pendingStart = answer
                        bar.post {
                            val at = IntArray(2)
                            val middle = { b: View -> b.getLocationOnScreen(at); "${at[0] + b.width / 2},${at[1] + b.height / 2}" }
                            Log.i(TAG, "$log at ${middle(start)} cancel ${middle(cancel)}")
                        }
                    }
                }
            }
            if (!shown) return null
            // Stopped in the app, by a hotkey or the notification: nobody taps the bar any more.
            val until = SystemClock.elapsedRealtime() + START_WAITS_MS
            while (!answer.isCompleted && !stopped() && SystemClock.elapsedRealtime() < until) {
                kotlinx.coroutines.withTimeoutOrNull(STOP_POLL_MS) { answer.join() }
                withContext(Dispatchers.Main) { turnedBack?.let { if (turn() == null) it() } }
            }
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
    private fun showPicker(result: CompletableDeferred<List<Pair<Int, Int>>>, v: View, p: WindowManager.LayoutParams) {
        remove(picker)
        picker = v
        if (!add(v, p)) {
            picker = null
            result.cancel()
        }
    }

    private fun pickCancelButton(result: CompletableDeferred<List<Pair<Int, Int>>>) = Button(service).apply {
        text = service.getString(R.string.action_cancel)
        // The user may be in another app by now; AutoFlow is where the pick began.
        setOnClickListener { if (result.isActive) { result.cancel(); openApp() } }
    }

    /** An empty bar near the top that can be dragged out of the way and lets touches beside it through to the app below. */
    private fun floatingBar(): Pair<LinearLayout, WindowManager.LayoutParams> {
        val p = params(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        }
        val bar = object : LinearLayout(service) {
            val drag = Drag(this, p, "bar", towardsLeft = false)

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
            background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(bg); setStroke(dp(1), primary) }
            elevation = dp(8).toFloat()
        }
        return bar to p
    }

    /** Sizes [bar] for the screen as it is now and puts it where the user has left such a bar, or near the top. */
    private fun place(bar: LinearLayout, p: WindowManager.LayoutParams) {
        fit(bar)
        p.x = 0
        p.y = dp(64)
        atLastPlace("bar", p, bar.measuredWidth, bar.measuredHeight)
        if (bar === startBar || bar === picker) update(bar, p)
    }

    /**
     * Once [bar] has its content: too wide for the screen (long words, large fonts, a small phone), its parts go below each
     * other. In one row the last button, Cancel, was squeezed to nothing.
     */
    private fun fit(bar: LinearLayout) {
        val any = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
        val room = DeviceState.screen(service).width - dp(16)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        for (i in 0 until bar.childCount) when (val part = bar.getChildAt(i)) {
            is Button -> Unit
            is TextView -> { part.maxWidth = dp(132); part.maxLines = 3 }
            is LinearLayout -> (part.getChildAt(0) as Button).maxWidth = Int.MAX_VALUE
        }
        bar.measure(any, any)
        val cut = (bar.getChildAt(0) as TextView).layout?.let { it.lineCount > 0 && it.getEllipsisCount(it.lineCount - 1) > 0 } == true
        if (bar.measuredWidth > room || cut) {
            bar.orientation = LinearLayout.VERTICAL
            bar.gravity = Gravity.CENTER_HORIZONTAL
            for (i in 0 until bar.childCount) when (val part = bar.getChildAt(i)) {
                is Button -> Unit
                is TextView -> { part.maxWidth = room - dp(24); part.maxLines = 6 }
                is LinearLayout -> (part.getChildAt(0) as Button).maxWidth = room - dp(24) - dp(56)
            }
            bar.measure(any, any)
        }
    }

    private fun showPickBar(result: CompletableDeferred<List<Pair<Int, Int>>>, max: Int) {
        val (bar, p) = floatingBar()
        bar.addView(Button(service).apply {
            text = service.getString(R.string.pick_point_start)
            setOnClickListener { if (result.isActive) showCrosshair(result, max) }
        })
        bar.addView(pickCancelButton(result))
        place(bar, p)
        showPicker(result, bar, p)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun showCrosshair(result: CompletableDeferred<List<Pair<Int, Int>>>, max: Int) {
        val many = max > 1
        /** The places so far, in the order they are tapped later; physical px, like a touch. */
        val points = ArrayList<Pair<Int, Int>>()
        val v = object : FrameLayout(service) {
            var px = -1f
            var py = -1f
            val origin = IntArray(2)
            val mark = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER; textSize = dp(15).toFloat(); isFakeBoldText = true }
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
                getLocationOnScreen(origin)
                points.forEachIndexed { i, (x, y) ->
                    val (mx, my) = (x - origin[0]).toFloat() to (y - origin[1]).toFloat()
                    mark.color = Color.WHITE
                    c.drawCircle(mx, my, dp(16).toFloat(), mark)
                    mark.color = primary
                    c.drawCircle(mx, my, dp(14).toFloat(), mark)
                    mark.color = Color.WHITE
                    c.drawText("${i + 1}", mx, my + dp(5), mark)
                }
            }
        }
        val hint = service.getString(if (many) R.string.pick_many_hint else R.string.pick_point_hint)
        v.addView(TextView(service).apply {
            text = hint
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = GradientDrawable().apply { cornerRadius = dp(20).toFloat(); setColor(bg) }
        }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = dp(64) })
        val undo = Button(service).apply { text = service.getString(R.string.pick_undo) }
        val done = Button(service)
        fun changed() {
            undo.isEnabled = points.isNotEmpty()
            done.isEnabled = points.isNotEmpty()
            done.text = service.getString(R.string.pick_done, points.size)
            v.invalidate()
        }
        if (many) {
            undo.setOnClickListener { points.removeLastOrNull(); changed() }
            done.setOnClickListener { if (points.isNotEmpty()) result.complete(points.toList()) }
            changed()
        }
        val buttons = LinearLayout(service).apply {
            gravity = Gravity.CENTER
            if (many) {
                addView(undo)
                addView(done)
            }
            addView(pickCancelButton(result))
        }
        val any = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
        buttons.measure(any, any)
        if (buttons.measuredWidth > DeviceState.screen(service).width) buttons.orientation = LinearLayout.VERTICAL
        v.addView(buttons, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = dp(64) })
        /** The number under the finger, which moves with it. */
        var held = -1
        v.setOnTouchListener { _, e ->
            val at = e.rawX.toInt() to e.rawY.toInt()
            if (e.actionMasked == MotionEvent.ACTION_DOWN && many) {
                val near = dp(24)
                held = points.indexOfLast { (x, y) -> abs(x - at.first) <= near && abs(y - at.second) <= near }
                if (held < 0 && points.size < max) {
                    points.add(at)
                    held = points.lastIndex
                }
            }
            val shows = !many || (held >= 0 && e.actionMasked != MotionEvent.ACTION_UP && e.actionMasked != MotionEvent.ACTION_CANCEL)
            v.px = if (shows) e.x else -1f
            v.py = e.y
            if (many && held in points.indices && e.actionMasked != MotionEvent.ACTION_CANCEL) points[held] = at
            if (many) changed() else v.invalidate()
            if (!many && e.actionMasked == MotionEvent.ACTION_UP) result.complete(listOf(at))
            true
        }
        // With a screen reader a finger only explores: it arrives as hovering, and a double tap as a click without a place.
        // The place is where the finger was last; its position is spoken when it stops.
        var explored: Pair<Int, Int>? = null
        v.contentDescription = hint
        v.setOnHoverListener { _, e ->
            v.px = e.x
            v.py = e.y
            v.invalidate()
            explored = e.rawX.toInt() to e.rawY.toInt()
            if (e.actionMasked == MotionEvent.ACTION_HOVER_EXIT && v.width > 0 && v.height > 0) {
                v.contentDescription = "${(e.x * 100 / v.width).toInt()}%, ${(e.y * 100 / v.height).toInt()}%. $hint"
            }
            false
        }
        v.setOnClickListener {
            explored?.let { at ->
                if (!many) result.complete(listOf(at)) else if (points.size < max) {
                    points.add(at)
                    changed()
                }
            }
        }
        crosshair = true
        showPicker(result, v, paramsFor(touchable = true))
    }

    /** Brings the AutoFlow app to the front (after picking/recording, the web UI continues there). */
    fun openApp() {
        try {
            service.startActivity(Intent(service, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        } catch (_: Exception) {
        }
    }

    /** The whole screen, the strip beside the camera of a phone held sideways too: games take touches there. */
    internal fun paramsFor(touchable: Boolean) = params(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, touchable).apply {
        if (android.os.Build.VERSION.SDK_INT >= 28) layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
    }
    internal fun dpx(v: Int) = dp(v)
    internal val brandBg get() = bg

    companion object {
        private const val TAG = "AutoFlowOverlays"
        /** A few frames: until a window change (hidden, touches passing through) reaches the system's touch dispatch. */
        const val WINDOW_SETTLE_MS = 50L
        /** Until the mirror of the screen has the picture without the bar. */
        private const val CLEAR_FRAME_MS = 500L
        /** How long the service's own cancelling touch may take to arrive. */
        private const val OWN_TOUCH_MS = 500L
        private const val MAX_QUESTION = 4_000
        /** How soon the start bar goes away when its run is stopped elsewhere. */
        private const val STOP_POLL_MS = 200L
        /** Until the app below is in front again. */
        private const val LEAVE_MS = 900L
        /** A bar nobody taps goes away. */
        private const val START_WAITS_MS = 30 * 60_000L
    }
}
