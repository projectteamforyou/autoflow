package com.projectteamforyou.autoflow

import android.app.KeyguardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import com.getcapacitor.WebViewListener
import com.projectteamforyou.autoflow.a11y.AccessibilityDisclosure
import com.projectteamforyou.autoflow.bridge.AutoFlowNativePlugin
import com.projectteamforyou.autoflow.run.RunRequests

/** Hosts the web app (apps/web/dist) and registers the native AutoFlow bridge. */
class MainActivity : BridgeActivity() {
    /** This activity's WebView lost its renderer ([recoverFromRendererCrash]); [releaseWebView] then only destroys it. */
    private var rendererGone = false
    /** The page is replaced by [showWebViewHelp]. */
    private var helpShown = false

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(AutoFlowNativePlugin::class.java)
        super.onCreate(savedInstanceState)
        // Not of an activity that Android puts back (font size, a process that was closed): its intent was seen to before.
        if (savedInstanceState == null) askedToRun(intent)
        if (bridge == null) {
            // No WebView at all (BridgeActivity has put up the same layout then), or a too old one ([load]).
            showWebViewHelp()
            return
        }
        hardenWebView()
        handleBack()
        recoverFromRendererCrash()
        helpWhenPageFails()
        // capacitor.config.json keeps WebView debugging off (it applies to release builds too); debug builds turn it
        // back on so CI can drive the UI over Chrome DevTools (scripts/play/demo-video.mjs). Release builds never do.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        // Play policy: explain the Accessibility service up front, inside the app, before it is ever requested.
        // Also after a recreate: the first-run flag is only set once the dialog was really shown.
        window.decorView.postDelayed({ if (!isDestroyed) AccessibilityDisclosure.maybeShowOnFirstRun(this) }, 700)
    }

    override fun onStart() {
        super.onStart()
        onScreen = true
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        askedToRun(intent)
        passRunRequests()
    }

    private fun askedToRun(from: Intent?) {
        val flow = RunRequests.flowOf(from) ?: return
        // Used up: nothing reads it a second time.
        intent = Intent(this, MainActivity::class.java)
        RunRequests.add(flow)
    }

    /** Hands them to the page once the user can see it: resumed, and no lock screen over it (it goes a moment after). */
    private fun passRunRequests() {
        if (!resumed || isDestroyed || !RunRequests.any) return
        if (locked(this)) window.decorView.postDelayed(::passRunRequests, UNLOCK_POLL_MS) else RunRequests.tell()
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onStop() {
        onScreen = false
        super.onStop()
    }

    /**
     * Checks the WebView's version before Capacitor starts: its own answer to an old one, the error page in the web
     * assets, went on to the app itself on "Try again", past this check and into the blank screen.
     */
    override fun load() {
        val c = CapConfig.loadDefault(this).also { config = it }
        if (webViewIsCurrent(c)) return super.load()
        // Inflated already, and of no use: [onCreate] shows the help in its place.
        findViewById<WebView>(com.getcapacitor.android.R.id.webview)?.let(::releaseWebView)
    }

    private fun webViewIsCurrent(config: CapConfig): Boolean {
        val info = WebView.getCurrentWebViewPackage() ?: return false
        val major = info.versionName?.let { Regex("\\d+").find(it) }?.value?.toIntOrNull() ?: return false
        return major >= if (info.packageName == "com.huawei.webview") config.minHuaweiWebViewVersion else config.minWebViewVersion
    }

    /** What to do about a WebView that is missing, too old or cannot open the page. "Try again" starts over, checks included. */
    private fun showWebViewHelp() {
        setContentView(R.layout.no_webview)
        helpShown = true
        findViewById<View>(R.id.webview_update).setOnClickListener { openWebViewInStore() }
        findViewById<View>(R.id.webview_retry).setOnClickListener { recreate() }
    }

    private fun openWebViewInStore() {
        // On Android 8 and 9 it is Chrome that shows web content in apps.
        val current = try {
            WebView.getCurrentWebViewPackage()?.packageName
        } catch (_: RuntimeException) {
            null
        }
        val id = current?.takeIf { it.startsWith("com.android.chrome") || it.startsWith("com.google.android.webview") } ?: "com.google.android.webview"
        for (url in listOf("market://details?id=$id", "https://play.google.com/store/apps/details?id=$id")) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                return
            } catch (e: RuntimeException) {
                Log.w(TAG, "could not open $url: ${e.javaClass.simpleName}")
            }
        }
    }

    /** The page did not load (Capacitor then opens server.errorPath): the same help, in the user's language. */
    private fun helpWhenPageFails() {
        bridge?.addWebViewListener(object : WebViewListener() {
            override fun onPageCommitVisible(view: WebView?, url: String?) {
                if (!helpShown && url != null && url == bridge?.errorUrl) showWebViewHelp()
            }
        })
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        passRunRequests()
        // Back from Android's Accessibility settings without the service on: explain a blocked ("Restricted") switch.
        AccessibilityDisclosure.onActivityResumed(this)
    }

    override fun onDestroy() {
        // A disclosure still on screen would otherwise stay "showing" forever and block every later request.
        AccessibilityDisclosure.onActivityDestroyed(this)
        // Taken before super: BridgeActivity keeps the bridge field, but read it while the activity is still whole.
        val webView = bridge?.webView
        super.onDestroy()
        webView?.let { releaseWebView(it) }
    }

    /**
     * Capacitor destroys the WebView only in onDetachedFromWindow. When an activity is recreated before its window
     * was ever attached (a config/overlay change right after launch, dark mode, font size, split screen…), that never
     * runs and the old WebView keeps the whole app running as a zombie next to the new one: duplicate requests,
     * heartbeats and trigger syncs, plugin calls failing on Capacitor's quit "dead thread". So the WebView of THIS
     * activity is stopped and destroyed here. Never WebView.pauseTimers(): it is global and would freeze the new one.
     */
    private fun releaseWebView(webView: WebView) {
        // A WebView whose renderer is gone must not be used again (onRenderProcessGone): only destroy() is safe.
        if (!rendererGone) {
            try {
                webView.stopLoading()
                webView.loadUrl("about:blank")
            } catch (e: RuntimeException) {
                Log.w(TAG, "stopping the old WebView failed: ${e.message}")
            }
        }
        try {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.removeAllViews()
            webView.destroy()
        } catch (e: RuntimeException) {
            Log.w(TAG, "destroying the old WebView failed: ${e.message}")
        }
    }

    /** Capacitor's handler destroys the WebView again; [releaseWebView] may have done it already, so never crash here. */
    override fun onDetachedFromWindow() {
        try {
            super.onDetachedFromWindow()
        } catch (e: RuntimeException) {
            Log.w(TAG, "WebView cleanup on detach failed: ${e.message}")
        }
    }

    /**
     * Back goes to the previous screen (the web app's routes are history entries); only on the first screen does it
     * leave the app. Without this, Back from any screen closed AutoFlow.
     */
    private fun handleBack() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val webView = bridge?.webView?.takeIf { !helpShown } ?: return leave()
                // Main thread only: whichever of the script's answer and the timeout comes first decides, once.
                var settled = false
                // A busy or hung page may answer late or never: after BACK_TIMEOUT_MS Back works as if unhandled.
                val fallback = Runnable {
                    // isDestroyed: the WebView may already be destroyed (releaseWebView) when this runs late
                    if (!settled && !isDestroyed) {
                        settled = true
                        if (webView.canGoBack()) webView.goBack() else leave()
                    }
                }
                webView.postDelayed(fallback, BACK_TIMEOUT_MS)
                // The web app closes an open dialog first (window.__afBack in apps/web/src/main.tsx).
                // The page only acts before its own deadline (same wall clock as Date.now()): a script that runs after
                // the fallback already went back must not also close a dialog, or one Back press would do two things.
                val deadline = System.currentTimeMillis() + BACK_TIMEOUT_MS - BACK_SCRIPT_MARGIN_MS
                webView.evaluateJavascript("(Date.now() <= $deadline && typeof window.__afBack === 'function' && window.__afBack()) === true") { handled ->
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
                rendererGone = true
                // Nobody listens any more: a run that ends before the new page is there is kept for it (FinishedRuns).
                bridge?.reset()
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

    companion object {
        private const val TAG = "AutoFlow"
        /** The app is on screen: Android then lets it open other apps. */
        @Volatile internal var onScreen = false
        @Volatile private var resumed = false
        private const val UNLOCK_POLL_MS = 300L

        private fun locked(context: android.content.Context) = context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true

        /** The user has the app before them, and no lock screen over it. */
        internal fun inView(context: android.content.Context) = resumed && !locked(context)

        /** Survives recreate(): the activity instance is new, the process is not. */
        private var lastRendererGone = 0L
        /** How long Back waits for the web app's answer before falling back to history / leaving. */
        const val BACK_TIMEOUT_MS = 800L
        /** The page must answer this much before the fallback, so the two can never both act. */
        const val BACK_SCRIPT_MARGIN_MS = 200L
    }
}
