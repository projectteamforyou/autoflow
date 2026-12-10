package com.projectteamforyou.autoflow

import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import com.getcapacitor.BridgeActivity
import com.getcapacitor.WebViewListener
import com.projectteamforyou.autoflow.a11y.AccessibilityDisclosure
import com.projectteamforyou.autoflow.bridge.AutoFlowNativePlugin

/** Hosts the web app (apps/web/dist) and registers the native AutoFlow bridge. */
class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(AutoFlowNativePlugin::class.java)
        super.onCreate(savedInstanceState)
        hardenWebView()
        handleBack()
        recoverFromRendererCrash()
        // capacitor.config.json keeps WebView debugging off (it applies to release builds too); debug builds turn it
        // back on so CI can drive the UI over Chrome DevTools (scripts/play/demo-video.mjs). Release builds never do.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        // Play policy: explain the Accessibility service up front, inside the app, before it is ever requested.
        if (savedInstanceState == null) window.decorView.postDelayed({ AccessibilityDisclosure.maybeShowOnFirstRun(this) }, 700)
    }

    override fun onDestroy() {
        // A disclosure still on screen would otherwise stay "showing" forever and block every later request.
        AccessibilityDisclosure.onActivityDestroyed(this)
        super.onDestroy()
    }

    /**
     * Back goes to the previous screen (the web app's routes are history entries); only on the first screen does it
     * leave the app. Without this, Back from any screen closed AutoFlow.
     */
    private fun handleBack() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val webView = bridge?.webView ?: return leave()
                // Main thread only: whichever of the script's answer and the timeout comes first decides, once.
                var settled = false
                // A busy or hung page may answer late or never: after BACK_TIMEOUT_MS Back works as if unhandled.
                val fallback = Runnable {
                    if (!settled) {
                        settled = true
                        if (webView.canGoBack()) webView.goBack() else leave()
                    }
                }
                webView.postDelayed(fallback, BACK_TIMEOUT_MS)
                // The web app closes an open dialog first (window.__afBack in apps/web/src/main.tsx).
                webView.evaluateJavascript("(typeof window.__afBack === 'function' && window.__afBack()) === true") { handled ->
                    if (settled) return@evaluateJavascript
                    settled = true
                    webView.removeCallbacks(fallback)
                    if (handled == "true") return@evaluateJavascript
                    if (webView.canGoBack()) webView.goBack() else leave()
                }
            }

            private fun leave() {
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
                isEnabled = true
            }
        })
    }

    /**
     * When the WebView's renderer crashes or Android reclaims it for memory, an unhandled renderProcessGone kills
     * the whole app. Instead the dead WebView leaves the screen and the activity starts again with a fresh one.
     * Twice within a minute means it keeps crashing: then the activity closes rather than looping.
     */
    private fun recoverFromRendererCrash() {
        bridge?.addWebViewListener(object : WebViewListener() {
            override fun onRenderProcessGone(webView: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                Log.w(TAG, "WebView renderer gone (crashed=${detail?.didCrash()}); restarting the screen")
                (webView?.parent as? ViewGroup)?.removeView(webView)
                val now = SystemClock.elapsedRealtime()
                val looping = now - lastRendererGone < 60_000
                lastRendererGone = now
                if (looping) finish() else recreate()
                return true
            }
        })
    }

    /**
     * The app is served by Capacitor's local https server, so the WebView needs no file:// or content:// access, no
     * geolocation and no script-opened windows. Turning them off removes ways for injected content to read local
     * files or spawn windows outside the app's origin.
     */
    @Suppress("DEPRECATION")
    private fun hardenWebView() {
        val settings = bridge?.webView?.settings ?: return
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.allowFileAccessFromFileURLs = false
        settings.allowUniversalAccessFromFileURLs = false
        settings.setGeolocationEnabled(false)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) settings.safeBrowsingEnabled = true
    }

    private companion object {
        const val TAG = "AutoFlow"
        /** Survives recreate(): the activity instance is new, the process is not. */
        var lastRendererGone = 0L
        /** How long Back waits for the web app's answer before falling back to history / leaving. */
        const val BACK_TIMEOUT_MS = 300L
    }
}
