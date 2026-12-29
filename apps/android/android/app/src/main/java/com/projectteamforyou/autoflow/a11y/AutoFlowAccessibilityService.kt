package com.projectteamforyou.autoflow.a11y

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.engine.Target
import com.projectteamforyou.autoflow.keyforge.HotkeyRouter
import com.projectteamforyou.autoflow.keyforge.ProfileManager
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * AutoFlow's accessibility service — the only way an Android app may perform taps and swipes for the user.
 *
 * It is enabled by the user in Settings › Accessibility after an in-app prominent disclosure, and it does exactly what
 * the user's own flows ask for:
 * - dispatchGesture for tap, double tap, long press (holdMs), swipe/drag and scroll (as a swipe),
 * - performGlobalAction for androidGlobal steps (Back, Home, Recents, notifications, quick settings…),
 * - ACTION_SET_TEXT into the focused editable field for type steps (append semantics, see [TextInput]),
 * - a floating Halt button (TYPE_ACCESSIBILITY_OVERLAY) while a run is active,
 * - hardware-keyboard hotkeys / Keyforge mappings, app-event triggers, the point picker and the recorder.
 *
 * It never acts on protected system screens ([ProtectedScreens]); it never reads screen content except to find the
 * focused text field or an element a flow explicitly targets, and nothing it sees is stored or sent anywhere.
 */
class AutoFlowAccessibilityService : AccessibilityService() {
    companion object {
        private const val PAUSE_POLL_MS = 50L
        private const val GESTURE_RETRY_MS = 150L
        private const val TAG = "AutoFlowA11y"

        @Volatile var instance: AutoFlowAccessibilityService? = null
            private set
    }

    val main = Handler(Looper.getMainLooper())
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    lateinit var overlays: Overlays
        private set
    lateinit var text: TextInput
        private set
    lateinit var keys: KeyActions
        private set

    @Volatile var foregroundPackage: String? = null
        private set
    @Volatile var foregroundClass: String? = null
        private set
    /** The app in front as triggers and key profiles see it: the lock screen does not change it. */
    private var lastApp: String? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        overlays = Overlays(this)
        text = TextInput(this)
        keys = KeyActions(this)
        instance = this
        updateKeyFiltering()
        onRunsChanged()
        BridgeEvents.permission("accessibility", true)
        Log.i(TAG, "connected")
        // Just switched on from AutoFlow's own request: back to the app, which now shows it on, instead of leaving
        // the user in Settings. Never on a reconnect after a reboot or an update (nothing is pending then).
        try {
            if (AccessibilityDisclosure.onServiceConnected(this)) overlays.openApp()
        } catch (e: Exception) {
            Log.w(TAG, "could not return to the app: ${e.javaClass.simpleName}")
        }
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        shutdown()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }

    /** What was waiting for this service (a gesture, a question, a point) fails with when it goes away. */
    fun turnedOff() = BackendException("the AutoFlow accessibility service was turned off", ErrorCategory.PERMISSION)

    private fun shutdown() {
        if (instance !== this) return
        instance = null
        if (::overlays.isInitialized) overlays.removeAll()
        // A gesture in flight never reports back once the service is unbound: its step would wait until the user
        // stopped the run by hand. Main thread, like the gesture callbacks, so a continuation is resumed only once.
        val waiting = ArrayList(inFlight)
        inFlight.clear()
        for (cont in waiting) {
            if (cont.isActive) cont.resumeWithException(turnedOff())
        }
        scope.cancel()
        BridgeEvents.permission("accessibility", false)
    }

    override fun onInterrupt() = Unit

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::overlays.isInitialized) overlays.onScreenChanged()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        event ?: return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> onWindowChanged(event.packageName?.toString(), event.className?.toString())
            AccessibilityEvent.TYPE_VIEW_FOCUSED -> if (::overlays.isInitialized) overlays.recorder.onFocus(event)
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> if (::overlays.isInitialized) overlays.recorder.onTextChanged(event)
        }
    }

    private fun onWindowChanged(pkg: String?, cls: String?) {
        pkg ?: return
        // Our own overlay windows are not "the app in front".
        if (pkg == packageName && cls != MainActivity::class.java.name) return
        val reason = ProtectedScreens.reason(pkg, cls, keyguardLocked())
        if (reason != null && RunManager.hasActiveRuns()) {
            RunManager.failAll("AutoFlow stopped because $reason. Flows never act on lock, permission or Settings screens.")
        }
        // The keyboard or a System UI panel opening over the app: the app in front is still the same one (a protected
        // System UI window, such as the bouncer, is still recorded so the guard sees it).
        if (reason == null && ProtectedScreens.overlaysForegroundApp(pkg, cls, currentImePackage())) return
        foregroundPackage = pkg
        foregroundClass = cls
        // The lock screen covers the app, it does not close it: unlocking the phone started "app opened" flows, and
        // locking it "app closed" ones that could only fail.
        if (keyguardLocked()) return
        val previous = lastApp
        lastApp = pkg
        if (previous != pkg) {
            // A failing trigger or profile switch must not take the accessibility service (and the process) down.
            try {
                TriggerEngine.onForegroundApp(this, previous, pkg)
            } catch (e: Exception) {
                Log.w(TAG, "app-event triggers failed: ${e.javaClass.simpleName}: ${e.message}")
            }
            try {
                ProfileManager.onForegroundApp(pkg)
            } catch (e: Exception) {
                Log.w(TAG, "profile switch failed: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    override fun onKeyEvent(event: KeyEvent): Boolean = HotkeyRouter.onKeyEvent(this, event)

    /**
     * Key filtering is requested only while hotkeys or Keyforge mappings exist, or a run is active (its stop/pause
     * hotkeys and the emergency stop) — least privilege. Applied on the main thread; callable from any thread.
     */
    fun updateKeyFiltering() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { updateKeyFiltering() }
            return
        }
        if (instance !== this) return
        val info: AccessibilityServiceInfo = runCatching { serviceInfo }.getOrNull() ?: return
        val want = HotkeyRouter.needsKeyEvents()
        val has = info.flags and AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS != 0
        if (want != has) {
            info.flags = if (want) info.flags or AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS else info.flags and AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS.inv()
            try {
                serviceInfo = info
            } catch (e: Exception) {
                Log.w(TAG, "key filtering not changed: ${e.javaClass.simpleName}")
            }
        }
        if (!want) HotkeyRouter.clearConsumed()
    }

    fun onRunsChanged() {
        main.post {
            if (::overlays.isInitialized) overlays.setHaltVisible(RunManager.hasStartedRuns(), keepScreenOn = RunManager.keepsScreenOn(), paused = RunManager.allPaused())
            // Running flows' stop/pause hotkeys and the emergency stop need key events only while something runs.
            updateKeyFiltering()
        }
    }

    /* ------------------------------------------------------------- guards */

    /** Package of the current soft keyboard; null when the setting cannot be read. */
    private fun currentImePackage(): String? = try {
        Settings.Secure.getString(contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)?.substringBefore('/')?.ifBlank { null }
    } catch (_: Exception) {
        null
    }

    private fun keyguardLocked(): Boolean = getSystemService(KeyguardManager::class.java)?.isKeyguardLocked ?: false

    /** Throws a fatal "permission" error when the screen in front must not be automated. */
    fun guardProtectedScreen() {
        protectedReason()?.let { throw BackendException("AutoFlow will not act because $it.", ErrorCategory.PERMISSION, fatal = true) }
    }

    /** The app in front, asked now: an app that only comes back to the front does not always say so with an event. */
    fun frontPackage(): String? = try {
        rootInActiveWindow?.packageName?.toString()
    } catch (_: Exception) {
        null
    } ?: foregroundPackage

    /** [frontPackage] for a flow that asks: AutoFlow's own Stop button or start bar over an app is not the app in front. */
    fun frontApp(): String? = frontPackage().let { if (it == packageName && !MainActivity.onScreen) foregroundPackage else it }

    /** Why the screen in front must not be automated; null when it may. */
    fun protectedReason(): String? {
        val pkg = frontPackage()
        val cls = if (pkg == foregroundPackage) foregroundClass else null
        return ProtectedScreens.reason(pkg, cls, keyguardLocked()) ?: if (screenOff()) "the screen is off" else null
    }

    /** A phone without a lock is not "locked" then, but its taps land nowhere, and the run ended as if they had. */
    private fun screenOff(): Boolean = getSystemService(PowerManager::class.java)?.isInteractive == false

    fun guardPackage(pkg: String) {
        ProtectedScreens.reason(pkg, null, false)?.let {
            throw BackendException("flows cannot open protected system apps ($pkg)", ErrorCategory.PERMISSION, fatal = true)
        }
    }

    /* ----------------------------------------------------------- gestures */

    /** Counts the gestures sent by [send]; tells a stale cancel request from the gesture currently in flight. */
    private val gestureSeq = AtomicLong()

    /** Gestures sent and not answered yet (main thread only); [shutdown] fails them. */
    private val inFlight = HashSet<CancellableContinuation<Unit>>()

    /** One gesture at a time: Android cancels the one in flight when another arrives, so two runs broke each other's. */
    private val gestures = kotlinx.coroutines.sync.Mutex()

    /**
     * Sends [gesture] when it is its turn. Looked at again right before it goes out, because its turn may come long after
     * the step began: the run must not be [paused], and the screen in front none that flows never touch.
     * [again]: how often one that was cut off is sent again (only for a single short tap: nothing, or nearly nothing,
     * came of it, while a long press, a swipe or a double tap may have done something already).
     * [points]: where the Halt button must be out of the way, only while this gesture is on the screen.
     */
    private suspend fun dispatch(gesture: GestureDescription, points: List<Pair<Float, Float>>, paused: () -> Boolean, again: Int = 0) {
        var left = again
        while (true) {
            // While the user records or picks a place this one would be taken for theirs.
            while (paused() || overlays.takesTouches) delay(PAUSE_POLL_MS)
            try {
                // Not waited for inside: a paused run must not hold up the others.
                val sent = gestures.withLock {
                    if (paused() || overlays.takesTouches) return@withLock false
                    guardProtectedScreen()
                    overlays.withHaltClear(points) { send(gesture) }
                    true
                }
                if (sent) return
            } catch (e: GestureCancelled) {
                if (left-- <= 0) throw BackendException("the gesture was interrupted (the screen changed or was touched)", ErrorCategory.TARGET)
                delay(GESTURE_RETRY_MS)
            }
        }
    }

    private class GestureCancelled : Exception()

    private suspend fun send(gesture: GestureDescription) = withContext(Dispatchers.Main.immediate) {
        suspendCancellableCoroutine<Unit> { cont ->
            val seq = gestureSeq.incrementAndGet()
            inFlight.add(cont)
            val accepted = dispatchGesture(
                gesture,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        inFlight.remove(cont)
                        if (cont.isActive) cont.resume(Unit)
                    }

                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        inFlight.remove(cont)
                        if (cont.isActive) cont.resumeWithException(GestureCancelled())
                    }
                },
                main,
            )
            if (!accepted) {
                inFlight.remove(cont)
                if (cont.isActive) cont.resumeWithException(BackendException("Android refused the gesture", ErrorCategory.ACTION))
                return@suspendCancellableCoroutine
            }
            // A step timeout (or Stop) cancels the coroutine that waits here, not the gesture: without this a long
            // press or drag would stay held until its own duration ends. Runs on whichever thread cancels;
            // cancelGestures posts to the main thread. Skipped when a newer gesture was sent meanwhile (that one already
            // replaced this one, and cancelling now would interrupt it instead).
            cont.invokeOnCancellation {
                main.post { inFlight.remove(cont) }
                cancelGestures(onlyGesture = seq)
            }
        }
    }

    private fun duration(ms: Long): Long = ms.coerceIn(1L, GestureDescription.getMaxGestureDuration())

    /** Tap, double/triple tap (one gesture, strokes 120 ms apart) or long press when [holdMs] > 0. */
    suspend fun tap(x: Float, y: Float, holdMs: Long, clicks: Int, paused: () -> Boolean = { false }) {
        val path = Path().apply { moveTo(x, y) }
        val press = if (holdMs > 0) duration(holdMs) else 40L
        val builder = GestureDescription.Builder()
        for (i in 0 until clicks.coerceIn(1, 3)) builder.addStroke(GestureDescription.StrokeDescription(path, i * (press + 80L), press))
        dispatch(builder.build(), listOf(x to y), paused, again = if (holdMs <= 0 && clicks <= 1) 2 else 0)
    }

    suspend fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long, paused: () -> Boolean = { false }) {
        val path = Path().apply {
            moveTo(x1, y1)
            lineTo(x2, y2)
        }
        val g = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, duration(maxOf(durationMs, 50L)))).build()
        dispatch(g, listOf(x1 to y1, x2 to y2), paused)
    }

    /**
     * Cancels any in-flight gesture (Halt): a new 1 ms touch on our own Halt button supersedes it harmlessly (the
     * button ignores that touch, [Overlays.expectOwnTouch]: taken for the user's, it would stop every run when only
     * one run was stopped or a single step timed out).
     * With [onlyGesture] (a [gestureSeq] value) nothing happens unless that gesture is still the latest one sent.
     */
    fun cancelGestures(onlyGesture: Long? = null) {
        main.post {
            if (onlyGesture != null && gestureSeq.get() != onlyGesture) return@post
            if (!::overlays.isInitialized) return@post
            val c = overlays.haltCenter() ?: return@post
            val p = Path().apply { moveTo(c.first, c.second) }
            overlays.expectOwnTouch(c)
            dispatchGesture(GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(p, 0, 1)).build(), null, null)
        }
    }

    fun globalAction(action: String) {
        val id = when (action) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "quickSettings" -> GLOBAL_ACTION_QUICK_SETTINGS
            "powerDialog" -> GLOBAL_ACTION_POWER_DIALOG
            "lockScreen" -> if (Build.VERSION.SDK_INT >= 28) GLOBAL_ACTION_LOCK_SCREEN else unsupported(action)
            "screenshot" -> if (Build.VERSION.SDK_INT >= 28) GLOBAL_ACTION_TAKE_SCREENSHOT else unsupported(action)
            else -> unsupported(action)
        }
        if (!performGlobalAction(id)) throw BackendException("Android refused the $action action", ErrorCategory.ACTION)
    }

    private fun unsupported(action: String): Nothing =
        throw BackendException("\"$action\" needs Android 9 or later", ErrorCategory.UNSUPPORTED)

    fun findElement(selector: Target.ElementSelector): Rect? = NodeFinder.find(this, selector)
}
