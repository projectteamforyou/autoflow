package com.projectteamforyou.autoflow.support

import android.os.Looper
import android.os.SystemClock
import com.getcapacitor.JSObject
import com.getcapacitor.MessageHandler
import com.getcapacitor.PluginCall
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import org.json.JSONObject
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.CopyOnWriteArrayList

/** Runs the main looper and lets background threads work until [done] (or [timeoutMs] of real time passed). */
fun idleUntil(timeoutMs: Long = 10_000, done: () -> Boolean): Boolean {
    val end = System.nanoTime() + timeoutMs * 1_000_000
    while (System.nanoTime() < end) {
        shadowOf(Looper.getMainLooper()).idle()
        if (done()) return true
        Thread.sleep(5)
    }
    return done()
}

/** Moves the main looper's clock forward (postDelayed work runs). */
fun advance(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(ms))

/** A bridge call that records its answer instead of sending it to a WebView. */
class RecordedCall(method: String, data: String = "{}") : PluginCall(NO_HANDLER, "AutoFlowNative", "cb", method, JSObject(data)) {
    /** Exactly one entry per answer: `{value: …}` or `{error, code}`. */
    val answers = CopyOnWriteArrayList<JSONObject>()
    override fun resolve(data: JSObject?) { answers.add(data ?: JSONObject()) }
    override fun resolve() { answers.add(JSONObject()) }
    override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) {
        answers.add(JSONObject().put("error", msg).put("code", code))
    }
    val value: Any? get() = answers.single().opt("value")
    val code: String? get() = answers.single().optString("code").ifEmpty { null }

    private companion object {
        val NO_HANDLER: MessageHandler? = null
    }
}

/** The accessibility service, created and connected as Android does it. */
fun connectService(): ServiceController<AutoFlowAccessibilityService> {
    val c = Robolectric.buildService(AutoFlowAccessibilityService::class.java).create()
    ReflectionHelpers.callInstanceMethod<Any?>(c.get(), "onServiceConnected")
    shadowOf(Looper.getMainLooper()).idle()
    return c
}

fun uptime() = SystemClock.uptimeMillis()

/** A WebView new enough for the app (minWebViewVersion in capacitor.config.json), as on an up-to-date phone. */
fun installWebView(version: String = "140.0.7339.51") = org.robolectric.shadows.ShadowWebView.setCurrentWebViewPackage(
    android.content.pm.PackageInfo().apply { packageName = "com.google.android.webview"; versionName = version },
)

/** Robolectric keeps static state between tests of one Android version: the trigger engine as in a new process. */
fun newProcess() {
    val e = com.projectteamforyou.autoflow.triggers.TriggerEngine
    // Let a restore queued by the test's own Application finish first, so it cannot land in the middle of the test.
    val idle = java.util.concurrent.CountDownLatch(1)
    e.background { idle.countDown() }
    idle.await()
    ReflectionHelpers.setField(e, "flows", emptyMap<String, Any>())
    ReflectionHelpers.setField(e, "initialized", false)
    ReflectionHelpers.getField<java.util.concurrent.atomic.AtomicBoolean>(e, "initQueued").set(false)
}

/** Robolectric has no service worker controller; Capacitor asks for it while it sets up the WebView. */
@org.robolectric.annotation.Implements(android.webkit.ServiceWorkerController::class)
class ShadowServiceWorkers {
    companion object {
        @JvmStatic
        @org.robolectric.annotation.Implementation
        fun getInstance(): android.webkit.ServiceWorkerController = object : android.webkit.ServiceWorkerController() {
            override fun getServiceWorkerWebSettings() = throw UnsupportedOperationException()
            override fun setServiceWorkerClient(client: android.webkit.ServiceWorkerClient?) = Unit
        }
    }
}
