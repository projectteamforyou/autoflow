package com.projectteamforyou.autoflow.a11y

import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.annotation.SuppressLint
import android.graphics.Color
import android.graphics.Path
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.util.DisplayMetrics
import android.util.Log
import android.util.TypedValue
import android.view.Display
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.FrameLayout
import android.widget.TextView
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

import kotlin.math.abs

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
    /** What of a burst is still to be passed on: more touches than one gesture may have. */
    private val pending = ArrayDeque<List<TouchBurst.Stroke<Path>>>()
    private var banner: TextView? = null
    /** Touches of the user that went past the recorder while it passed others on; they are not in the recording. */
    var missed = 0
        private set
    /** Every touch on the screen since the overlay let them through, the replayed ones too. */
    private var outside = 0
    private var lastOutside = 0L
    @Volatile var active = false
        private set

    private fun now() = SystemClock.uptimeMillis() - t0

    private fun record(e: JsonObject) {
        val full = synchronized(events) {
            if (events.size >= MAX_EVENTS) return
            events.add(e)
            events.size >= MAX_EVENTS
        }
        BridgeEvents.recording(e)
        // No silent end: the banner goes and AutoFlow comes to the front, as with "Done".
        if (full) service.main.post(::finish)
    }

    /** Ended here, over the other app: AutoFlow comes back and takes the recording over. */
    private fun finish() {
        stopOverlay()
        BridgeEvents.recordingEnded()
        overlays.openApp()
    }

    /** The screen as it is held now. A game is recorded lying down and the recording ended standing up. */
    private fun screenNow() = DisplayMetrics().also { service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)?.getRealMetrics(it) }

    /**
     * Password fields are masked whatever the app's "mask sensitive fields" switch says (that switch is for apps
     * and fields the desktop recorder flags): the accessibility disclosure promises that passwords are never read.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun start() {
        stopOverlay()
        overlays.cancelStart()
        synchronized(events) { events.clear() }
        t0 = SystemClock.uptimeMillis()
        missed = 0
        active = true
        val root = FrameLayout(service)
        val banner = TextView(service).apply {
            text = service.getString(R.string.recording_banner)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(overlays.dpx(16), overlays.dpx(8), overlays.dpx(16), overlays.dpx(8))
            background = GradientDrawable().apply { cornerRadius = overlays.dpx(18).toFloat(); setColor(Color.parseColor("#EF4444")) }
            setOnClickListener { finish() }
            // Dragged off what it covers; a tap ends the recording.
            var downX = 0f
            var downY = 0f
            var fromX = 0f
            var fromY = 0f
            var moved = false
            setOnTouchListener { v, e ->
                when (e.actionMasked) {
                    MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; fromX = v.translationX; fromY = v.translationY; moved = false }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = e.rawX - downX
                        val dy = e.rawY - downY
                        if (moved || dx * dx + dy * dy > overlays.dpx(8) * overlays.dpx(8)) {
                            moved = true
                            val side = maxOf(0, root.width - v.width) / 2f
                            v.translationX = (fromX + dx).coerceIn(-side, side)
                            v.translationY = (fromY + dy).coerceIn(-v.top.toFloat(), maxOf(0, root.height - v.bottom).toFloat())
                        }
                    }
                    MotionEvent.ACTION_UP -> if (!moved) v.performClick()
                }
                true
            }
        }
        // Turned, or its text got longer: a bar that was dragged stays where it can be tapped.
        root.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            val side = maxOf(0, root.width - banner.width) / 2f
            banner.translationX = banner.translationX.coerceIn(-side, side)
            banner.translationY = banner.translationY.coerceIn(-banner.top.toFloat(), maxOf(0, root.height - banner.bottom).toFloat())
        }
        this.banner = banner
        root.addView(banner, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = overlays.dpx(40) })
        val fingers = LinkedHashMap<Int, Finger>()
        var ours = false
        root.setOnTouchListener { _, e ->
            if (e.actionMasked == MotionEvent.ACTION_DOWN) ours = cameBack(e)
            if (!ours) when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    fingers.clear()
                    fingerDown(fingers, e, 0)
                }
                MotionEvent.ACTION_POINTER_DOWN -> fingerDown(fingers, e, e.actionIndex)
                MotionEvent.ACTION_MOVE -> for (i in 0 until e.pointerCount) fingers[e.getPointerId(i)]?.moveTo(screenX(e, i), screenY(e, i))
                MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_UP -> fingerUp(fingers, e, e.actionIndex)
                // The system took the touch over (Back or Home swipe): it was not meant for the app and is not recorded.
                MotionEvent.ACTION_CANCEL -> {
                    fingers.clear()
                    if (!burst.isEmpty) service.main.postDelayed(flush, flushDelay())
                }
                // Only told that there was one, not where.
                MotionEvent.ACTION_OUTSIDE -> if (passing()) {
                    outside++
                    lastOutside = SystemClock.uptimeMillis()
                }
            }
            true
        }
        val p = overlays.paramsFor(touchable = true).apply { flags = flags or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH }
        if (!overlays.add(root, p)) {
            // Without the overlay nothing would ever be recorded, behind an app that says "Recording".
            active = false
            throw IllegalStateException("the recording overlay could not be shown")
        }
        overlay = root
        params = p
        banner.post { IntArray(2).let { at -> banner.getLocationOnScreen(at); Log.i("AutoFlowRecorder", "recording banner at ${at[0] + banner.width / 2},${at[1] + banner.height / 2}") } }
        watchKeyboard(true)
    }

    /** One finger on the screen, from its down to its up. */
    private class Finger(val downAt: Long, val x: Float, val y: Float, val onKeyboard: Rect?) {
        val path = Path().apply { moveTo(x, y) }
        fun moveTo(x: Float, y: Float) = path.lineTo(x, y)
    }

    // Raw coordinates exist per finger only from API 29 on. A path may not leave the screen on the left or top.
    private fun screenX(e: MotionEvent, i: Int) = (e.getX(i) + e.rawX - e.x).coerceAtLeast(0f)
    private fun screenY(e: MotionEvent, i: Int) = (e.getY(i) + e.rawY - e.y).coerceAtLeast(0f)

    private fun fingerDown(fingers: MutableMap<Int, Finger>, e: MotionEvent, i: Int) {
        rememberPasswordFields()
        service.main.removeCallbacks(flush)
        burst.touched(SystemClock.uptimeMillis())
        val x = screenX(e, i)
        val y = screenY(e, i)
        fingers[e.getPointerId(i)] = Finger(SystemClock.uptimeMillis(), x, y, keyboardAt(x, y))
    }

    /** A touch is recorded when it ends: press and release together, so a cancelled one leaves nothing behind. */
    private fun fingerUp(fingers: MutableMap<Int, Finger>, e: MotionEvent, i: Int) {
        val f = fingers.remove(e.getPointerId(i))
        if (f != null) {
            val x = screenX(e, i)
            val y = screenY(e, i)
            f.moveTo(x, y)
            val upAt = SystemClock.uptimeMillis()
            // Typing is recorded as text: the touches on the keys as well would enter every letter twice.
            if (f.onKeyboard == null) {
                // Two thumbs overlap; one after the other they are two taps, interleaved they would read as swipes.
                val down = maxOf(f.downAt - t0, lastUp + 1)
                val up = maxOf(upAt - t0, down)
                lastUp = up
                val s = screenNow()
                val on = buildJsonObject { put("width", s.widthPixels); put("height", s.heightPixels) }
                record(buildJsonObject { put("t", down); put("kind", "mouseDown"); put("x", f.x.toInt()); put("y", f.y.toInt()); put("button", "left"); put("screen", on) })
                record(buildJsonObject { put("t", up); put("kind", "mouseUp"); put("x", x.toInt()); put("y", y.toInt()); put("button", "left"); put("screen", on) })
            }
            // Letters tapped just before reach the app in the same burst, and their text comes after this touch. And where
            // Android lists no windows, a key of the keyboard cannot be told from a button of the app.
            if (f.onKeyboard != null) keysInBurst = true
            appTap = if (f.onKeyboard == null && !keysInBurst && windowsKnown()) upAt else 0
            enterTap = if (f.onKeyboard != null && isEnterKey(f.onKeyboard, x, y)) upAt - t0 else -1
            typing = f.onKeyboard != null && enterTap < 0
            burst.add(f.path, f.downAt, upAt)
        }
        if (burst.size >= WAITING_SHOWN) banner?.text = service.getString(R.string.recording_waiting, burst.size)
        if (fingers.isEmpty() && !burst.isEmpty) service.main.postDelayed(flush, if (burst.full || (keysInBurst && burst.size >= KEYS_AT_ONCE)) 0 else flushDelay())
    }

    /* ---------------------------------------------------------------- keyboard */

    private var lastUp = -1L
    /** When the keyboard's Enter key was tapped last (recording time), until it is known whether the app got a new line. */
    private var enterTap = -1L
    private var lastText = -1L
    /** The last touch was on a key of the keyboard other than Enter: what changes in the text now was typed. */
    private var typing = false
    /** When the app itself was touched last, 0 once a key of the keyboard was: a suggestion or key of its own writes text. */
    private var appTap = 0L
    /** Text fields (accessibility node hashes) that were password fields in this recording. */
    private val secretFields: MutableSet<Int> = ConcurrentHashMap.newKeySet()
    /** The field that has the focus was one, for events that do not say which field they are about. */
    @Volatile private var secretFocus = false
    /** The burst that is being collected has touches on the keyboard. */
    private var keysInBurst = false
    private val scanning = AtomicBoolean(false)
    private val scanAgain = AtomicBoolean(false)
    private val scanner = Executors.newSingleThreadExecutor { r -> Thread(r, "autoflow-recorder").apply { isDaemon = true } }

    private fun windowsKnown() = try { service.windows.isNotEmpty() } catch (_: Exception) { false }
    private val enter = Runnable {
        // "Search", "Go" and "Send" change no text, so no text event tells of them.
        // After the text it submits: letters tapped just before it reach the app, and are recorded, only with it.
        if (active && enterTap >= 0) key("Enter", sensitive = false, t = maxOf(enterTap, lastText + 2))
        enterTap = -1
    }

    private fun keyboardOpen() = try { service.windows.any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD } } catch (_: Exception) { false }

    /** The on-screen keyboard's bounds when it is under this point. Only its place on the screen is read. */
    private fun keyboardAt(x: Float, y: Float): Rect? = try {
        service.windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
            ?.let { w -> Rect().also { w.getBoundsInScreen(it) } }
            ?.takeIf { it.contains(x.toInt(), y.toInt()) }
    } catch (_: Exception) {
        null
    }

    /**
     * Every common layout has Enter / Search / Send at the right end of the lowest row. From Android 10 on the keyboard's
     * window can reach down to the screen edge, with the system's own keyboard button in the strip below that row.
     */
    private fun isEnterKey(k: Rect, x: Float, y: Float): Boolean {
        val screen = screenNow()
        val strip = if (Build.VERSION.SDK_INT >= 29 && k.bottom >= screen.heightPixels) overlays.dpx(48) else 0
        val bottom = k.bottom - strip
        return x > k.right - k.width() * 0.2f && y <= bottom && y > bottom - (k.height() - strip) * 0.22f
    }

    /**
     * While recording: where the keyboard is (window list), and every text change. The service otherwise takes events
     * at most every 100 ms, and what is typed faster than that would be missing from the recording.
     */
    private fun watchKeyboard(on: Boolean) {
        try {
            val info = service.serviceInfo ?: return
            info.notificationTimeout = if (on) 0 else IDLE_NOTIFICATION_MS
            info.eventTypes = if (on) info.eventTypes or AccessibilityEvent.TYPE_VIEW_FOCUSED else info.eventTypes and AccessibilityEvent.TYPE_VIEW_FOCUSED.inv()
            info.flags = if (on) info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS else info.flags and AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS.inv()
            service.serviceInfo = info
        } catch (_: Exception) {
            // Recording still works, with the keyboard's touches in it.
        }
    }

    /**
     * Passes the recorded touches through: overlay untouchable → same gesture → touchable again. The gesture waits until
     * the change has reached the system's touch dispatch; sent at once it could land on this overlay instead of the app
     * (and be recorded and replayed again).
     */
    private fun replay(strokes: List<TouchBurst.Stroke<Path>>) {
        keysInBurst = false
        val v = overlay ?: return
        val p = params ?: return
        pending.addAll(TouchBurst.gestures(strokes))
        if (pending.isEmpty()) return
        outside = 0
        p.flags = p.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        overlays.update(v, p)
        service.main.postDelayed({
            // The finger was quicker than the change.
            noteMissed(outside)
            sendNext(v)
        }, settle)
    }

    /** The gesture on its way to the app, until a moment after Android said that it is done. */
    private var flight: List<TouchBurst.Stroke<Path>> = emptyList()
    private var flightEnds = 0L
    /** Those of its touches that landed here instead. */
    private val back = ArrayList<TouchBurst.Stroke<Path>>()
    private var resent = 0
    /** How long the system takes to let touches through; longer once it was seen to be slower. */
    private var settle = Overlays.WINDOW_SETTLE_MS

    /**
     * On a busy phone the overlay still takes touches when the gesture arrives: it is our own then, not one of the user's
     * (it was recorded as one more tap), and the app has not had it.
     */
    private fun cameBack(e: MotionEvent): Boolean {
        if (SystemClock.uptimeMillis() > flightEnds) return false
        // While it is under way no finger gets here. After it, one tapping the same place in a steady rhythm does.
        if (flightEnds != Long.MAX_VALUE && e.flags and FROM_ACCESSIBILITY == 0) return false
        val s = flight.firstOrNull { it !in back && startsAt(it.path, e.rawX, e.rawY) } ?: return false
        back.add(s)
        // After its end nobody else looks.
        if (flightEnds != Long.MAX_VALUE) service.main.post { if (sendAgain()) replay(emptyList()) }
        return true
    }

    private fun startsAt(path: Path, x: Float, y: Float): Boolean {
        val at = path.approximate(1f)
        return at.size >= 3 && abs(at[1] - x) <= 1.5f && abs(at[2] - y) <= 1.5f
    }

    /** What came back goes out once more, with more time for the overlay to get out of the way. False when there is nothing to send. */
    private fun sendAgain(): Boolean {
        if (back.isEmpty()) return false
        val again = TouchBurst.gestures(back.toList())
        back.clear()
        settle = (settle * 2).coerceAtMost(MAX_SETTLE_MS)
        if (++resent > MAX_RESENT) return false
        pending.addAll(0, again)
        return true
    }

    /** Typing goes on without the recorder (its text is what is recorded), and nobody types blind for long. */
    private fun flushDelay() = if (keysInBurst) KEYS_GAP_MS else burst.gap

    private fun passing() = params?.let { it.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE != 0 } == true

    /** [n] touches went to the app without the recorder. The next ones are waited for in their rhythm. */
    private fun noteMissed(n: Int) {
        outside = 0
        if (n <= 0) return
        // Keys of the keyboard are recorded as text, and a touch that went past does not say whether it was one.
        if (!keyboardOpen()) missed += n
        burst.wentPast(lastOutside)
    }

    /** The overlay takes touches again. */
    private fun restore(v: FrameLayout) {
        val p = params ?: return
        if (overlay !== v) return
        p.flags = p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
        overlays.update(v, p)
        banner?.setText(R.string.recording_banner)
    }

    private fun sendNext(v: FrameLayout) {
        if (overlay !== v) return
        val strokes = pending.removeFirstOrNull() ?: return restore(v)
        val sentAt = SystemClock.uptimeMillis()
        flight = strokes
        flightEnds = Long.MAX_VALUE
        back.clear()
        // Whatever happens, the overlay takes touches again: a gesture Android refuses is one tap the app misses.
        val ok = try {
            val g = GestureDescription.Builder().apply { strokes.forEach { addStroke(GestureDescription.StrokeDescription(it.path, it.startMs, it.durationMs)) } }.build()
            service.dispatchGesture(
                g,
                object : android.accessibilityservice.AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(d: GestureDescription?) {
                        if (overlay !== v) return
                        flightEnds = SystemClock.uptimeMillis() + FLIGHT_MS
                        noteMissed(outside - (strokes.size - back.size))
                        if (back.isEmpty()) resent = 0
                        else if (sendAgain()) {
                            service.main.postDelayed({ sendNext(v) }, settle)
                            return
                        }
                        if (pending.isNotEmpty()) return sendNext(v)
                        restore(v)
                        // The app has the tap only now, and may answer it with text.
                        if (appTap > 0) appTap = SystemClock.uptimeMillis()
                        service.main.removeCallbacks(enter)
                        if (enterTap >= 0) service.main.postDelayed(enter, ENTER_WAIT_MS)
                    }
                    // A finger on the screen ends a gesture of ours. What was left goes on once it is still again.
                    override fun onCancelled(d: GestureDescription?) {
                        if (overlay !== v) return
                        flightEnds = 0
                        val begun = SystemClock.uptimeMillis() - sentAt
                        noteMissed(outside - strokes.count { it.startMs <= begun })
                        restore(v)
                        if (pending.isNotEmpty()) service.main.postDelayed(flush, flushDelay())
                    }
                },
                service.main,
            )
        } catch (_: RuntimeException) {
            false
        }
        if (!ok) {
            flightEnds = 0
            pending.clear()
            restore(v)
        }
    }

    /**
     * A keyboard with suggestions, and every Korean or Japanese one, replaces what it has just written ("hel" by "hell",
     * ㅎ by 하): only the difference is what was typed.
     */
    fun onTextChanged(e: AccessibilityEvent) {
        if (!active) return
        val added = e.addedCount.coerceAtLeast(0)
        val removed = e.removedCount.coerceAtLeast(0)
        if (added == 0 && removed == 0) return
        if (isSecret(e)) {
            // Never record password characters, not even towards the app's own WebView: placeholders only.
            if (added == 0) repeat(removed.coerceAtMost(MAX_KEYS)) { key("Backspace", sensitive = true) }
            else repeat(added.coerceAtMost(MAX_KEYS)) { key("x", sensitive = true) }
            return
        }
        val from = e.fromIndex.coerceAtLeast(0)
        val new = part(e.text.joinToString(""), from, added)
        val old = part(e.beforeText?.toString() ?: "", from, removed)
        var same = 0
        while (same < new.length && same < old.length && new[same] == old[same]) same++
        // The app put it there because of the tap before (its own suggestion, dial pad or "Paste"): that tap does it again.
        if (added > 0 && appTap > 0 && (passing() || SystemClock.uptimeMillis() - appTap in 0..APP_TEXT_MS)) {
            appTap = 0
            return
        }
        // Not between the halves of an emoji.
        if (same > 0 && new[same - 1].isHighSurrogate()) same--
        // A message app empties its box once the text is sent (Send on the keyboard or in the app): nobody deleted it.
        if (added == 0 && removed > 1 && old.codePointCount(0, old.length) > 1 && !typing && e.text.all { it.isNullOrEmpty() }) return
        val gone = if (old.length == removed) old.codePointCount(same, old.length) else removed
        lastText = now()
        if (enterTap >= 0 && (new.indexOf('\n', same) >= 0 || (new.length == same && gone > 0))) enterTap = -1
        repeat(gone.coerceAtMost(MAX_KEYS)) { key("Backspace", sensitive = false) }
        var i = same
        while (i < new.length) {
            val n = new.offsetByCodePoints(i, 1)
            val c = new.substring(i, n)
            key(if (c == "\n") "Enter" else c, sensitive = false)
            i = n
        }
    }

    /**
     * A password field, also while its characters are shown: the eye button makes `isPassword` false, but the promise
     * that passwords are never read holds. The field is still of a password type, or was one before (seen when it got
     * the focus, or on the screen when the eye was tapped).
     */
    private fun isSecret(e: AccessibilityEvent): Boolean {
        val node = try { e.source } catch (_: RuntimeException) { null }
        if (node == null) return e.isPassword || secretFocus
        if (e.isPassword || isPasswordField(node)) secretFields.add(node.hashCode())
        secretFocus = node.hashCode() in secretFields
        return secretFocus
    }

    private fun isPasswordField(node: AccessibilityNodeInfo): Boolean {
        val variation = node.inputType and InputType.TYPE_MASK_VARIATION
        return node.isPassword || when (node.inputType and InputType.TYPE_MASK_CLASS) {
            InputType.TYPE_CLASS_TEXT -> variation in setOf(InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)
            InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
            else -> false
        }
    }

    fun onFocus(e: AccessibilityEvent) {
        if (active) isSecret(e)
    }

    /** Notes the password fields of the screen before a tap reaches it, which may be the one that shows their characters. */
    private fun rememberPasswordFields() {
        // One look at a time: quick taps must not queue up behind a large page.
        // One more after it, though: the screen may be another one by now.
        scanAgain.set(true)
        if (!scanning.compareAndSet(false, true)) return
        scanner.execute {
            try {
                while (scanAgain.getAndSet(false)) scanPasswordFields()
            } catch (_: RuntimeException) {
                // The window went away.
            } finally {
                scanning.set(false)
            }
            // Asked for between the last look and here.
            if (scanAgain.get()) rememberPasswordFields()
        }
    }

    private fun scanPasswordFields() {
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        service.rootInActiveWindow?.let(queue::add)
        var left = MAX_SCAN
        while (active && queue.isNotEmpty() && left-- > 0) {
            val n = queue.removeFirst()
            if (isPasswordField(n)) secretFields.add(n.hashCode())
            for (k in 0 until n.childCount) n.getChild(k)?.let(queue::add)
        }
    }

    private fun part(text: String, from: Int, count: Int) = if (from + count <= text.length) text.substring(from, from + count) else text.takeLast(count)

    private fun key(k: String, sensitive: Boolean, t: Long = now()) {
        val mods = buildJsonArray { }
        record(buildJsonObject { put("t", t); put("kind", "keyDown"); put("key", k); put("modifiers", mods); if (sensitive) put("sensitive", true) })
        record(buildJsonObject { put("t", t + 1); put("kind", "keyUp"); put("key", k); put("modifiers", mods); if (sensitive) put("sensitive", true) })
    }

    fun stopOverlay() {
        if (active) watchKeyboard(false)
        active = false
        service.main.removeCallbacks(flush)
        service.main.removeCallbacks(enter)
        enterTap = -1
        lastText = -1
        typing = false
        lastUp = -1
        appTap = 0
        keysInBurst = false
        secretFocus = false
        secretFields.clear()
        burst.take()
        pending.clear()
        flightEnds = 0
        back.clear()
        resent = 0
        settle = Overlays.WINDOW_SETTLE_MS
        banner = null
        overlay?.let { overlays.remove(it) }
        overlay = null
        params = null
    }

    /** Ends recording and returns everything recorded since start. */
    fun stop(): List<JsonObject> {
        stopOverlay()
        return synchronized(events) { ArrayList(events).also { events.clear() } }
    }

    private companion object {
        /** So many touches waiting to be passed on are worth a word: the app has not reacted to them yet. */
        const val WAITING_SHOWN = 4
        const val KEYS_GAP_MS = 180L
        /** After Android said that a gesture is done, its last touch may still be on the way. */
        const val FLIGHT_MS = 150L
        /** MotionEvent.FLAG_IS_ACCESSIBILITY_EVENT (not in the SDK), set by Android 11 and later. */
        const val FROM_ACCESSIBILITY = 0x800
        const val MAX_SETTLE_MS = 400L
        const val MAX_RESENT = 3
        const val KEYS_AT_ONCE = 10
        /** android:notificationTimeout in accessibility_service_config.xml. */
        const val IDLE_NOTIFICATION_MS = 100L
        /** How long after its key was tapped an app may take to show a new line. */
        const val ENTER_WAIT_MS = 400L
        const val MAX_KEYS = 500
        const val MAX_EVENTS = 20_000
        const val MAX_SCAN = 600
        /** From a tap on the app to the text it writes itself; nobody starts typing this soon after tapping a field. */
        const val APP_TEXT_MS = 700L
    }
}

/**
 * Touches that follow each other within [gap], replayed as one gesture with their own timing. Replaying each touch
 * by itself made the overlay let touches through for the time of the replay: the second tap of a double tap then went
 * past the recorder, and the app underneath got the two taps too far apart to be a double tap. Tapping steadily lost
 * every other tap the same way, so the wait follows the rhythm, and a long series reaches the app when it is over.
 */
internal class TouchBurst<P> {
    class Stroke<P>(val path: P, val startMs: Long, val durationMs: Long)

    private val strokes = ArrayList<Stroke<P>>()
    private var first = 0L
    private var lastUp = -1L
    /** From the last touch to the one after it; 0 while there was none lately. */
    private var pause = 0L

    val isEmpty: Boolean get() = strokes.isEmpty()
    val size: Int get() = strokes.size

    /** No more room: replay now instead of waiting for another touch. */
    val full: Boolean get() = strokes.size >= MAX_TOUCHES || strokes.lastOrNull()?.let { it.startMs + it.durationMs >= MAX_BURST_MS } == true

    /** A finger came down. */
    fun touched(at: Long) {
        if (lastUp >= 0) pause = (at - lastUp).coerceAtLeast(1)
    }

    /** One came down that the recorder did not get; when it left the screen is not known. */
    fun wentPast(at: Long) {
        touched(at)
        lastUp = at
    }

    /**
     * How long to wait for another touch. The next one of the same rhythm must not come while this one is passed on, which
     * takes as long as the touch did and a moment more: then it is waited for.
     */
    val gap: Long
        get() {
            val busy = GAP_MS + PASS_MS + (strokes.lastOrNull()?.durationMs ?: 0)
            return if (pause in 1..busy) (pause + LATE_MS).coerceIn(GAP_MS, MAX_GAP_MS) else GAP_MS
        }

    fun add(path: P, downAt: Long, upAt: Long) {
        if (strokes.isEmpty()) first = downAt
        // Strokes of one gesture must not overlap: that would be a second finger.
        val free = strokes.lastOrNull()?.let { it.startMs + it.durationMs + 1 } ?: 0
        // The upper bound keeps the gesture within Android's 60 s whatever the pause was.
        lastUp = upAt
        strokes.add(Stroke(path, (downAt - first).coerceIn(free, free + MAX_SPAN_MS), (upAt - downAt).coerceIn(1, MAX_TOUCH_MS)))
    }

    fun take(): List<Stroke<P>> = ArrayList(strokes).also { strokes.clear() }

    companion object {
        /** Longer than the pause in steady tapping (three a second), short enough that a single tap still feels direct. */
        const val GAP_MS = 300L
        private const val MAX_GAP_MS = 1_000L
        /** Until the overlay lets touches through, and takes them again. */
        private const val PASS_MS = 150L
        /** The next one may come so much later than the last one did. */
        private const val LATE_MS = 150L
        private const val MAX_TOUCH_MS = 10_000L
        private const val MAX_SPAN_MS = 10_000L
        private const val MAX_TOUCHES = 200
        private const val MAX_BURST_MS = 60_000L
        /** Android allows 20 strokes and 60 s per gesture. */
        private const val MAX_STROKES = 10
        private const val MAX_GESTURE_MS = 50_000L
        /** The pauses of a long series are shortened: the app has waited long enough. */
        private const val SHORT_PAUSE_MS = 80L

        /** [strokes] as gestures Android accepts, one after the other. */
        fun <P> gestures(strokes: List<Stroke<P>>): List<List<Stroke<P>>> {
            val out = ArrayList<ArrayList<Stroke<P>>>()
            var before = 0L
            var end = 0L
            for (s in strokes) {
                val pause = (s.startMs - before).let { if (strokes.size > MAX_STROKES) minOf(it, SHORT_PAUSE_MS) else it }
                before = s.startMs + s.durationMs
                val open = out.lastOrNull()?.takeIf { it.size < MAX_STROKES && end + pause + s.durationMs <= MAX_GESTURE_MS }
                val at = if (open == null) 0 else end + pause
                (open ?: ArrayList<Stroke<P>>().also(out::add)).add(Stroke(s.path, at, s.durationMs))
                end = at + s.durationMs
            }
            return out
        }
    }
}
