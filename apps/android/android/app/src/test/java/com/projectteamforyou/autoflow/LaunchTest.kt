package com.projectteamforyou.autoflow

import android.content.Context
import android.webkit.WebView
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import java.io.File

/** The start path (Google Play rejections were freezes at launch): Application, activity, first-run dialog, recreation. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class LaunchTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()

    @Before
    fun setUp() {
        newProcess()
        installWebView()
    }

    @Test
    fun `cold start shows the app and the first-run disclosure once`() {
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        val web = c.get().bridge?.webView
        assertNotNull("the WebView is there", web)
        assertNull("nothing covers the first frame", ShadowAlertDialog.getLatestAlertDialog())
        advance(800)
        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        assertTrue(dialog.isShowing)
        dialog.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).performClick()
        advance(10)
        assertFalse(dialog.isShowing)
        c.pause().stop().destroy()
        ShadowAlertDialog.reset()

        val again = Robolectric.buildActivity(MainActivity::class.java).setup()
        advance(2000)
        assertNull("only on the first launch", ShadowAlertDialog.getLatestAlertDialog())
        again.pause().stop().destroy()
    }

    @Test
    fun `a recreated activity destroys its own WebView and keeps the first-run disclosure`() {
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        val old: WebView = c.get().bridge.webView
        c.recreate()
        assertTrue("the old WebView is destroyed", shadowOf(old).wasDestroyCalled())
        val new = c.get().bridge.webView
        assertFalse(shadowOf(new).wasDestroyCalled())
        advance(800)
        assertTrue("not lost by the recreation", ShadowAlertDialog.getLatestAlertDialog().isShowing)
        // Recreated again with the dialog on screen: it neither leaks nor blocks the next request.
        c.recreate()
        advance(2000)
        c.pause().stop().destroy()
    }

    @Test
    fun `damaged stored triggers never stop the app from starting`() {
        for (text in listOf("", "{", "[]", "null", """{"flows":7}""", """{"flows":[null,1,{"id":"x"}],"emergencyStop":"x","library":[3]}""", "\u0000".repeat(5000))) {
            File(app.filesDir, "triggers.json").writeText(text)
            newProcess()
            val c = Robolectric.buildActivity(MainActivity::class.java).setup()
            TriggerEngine.init(app)
            advance(100)
            c.pause().stop().destroy()
        }
        assertEquals(0, TriggerEngine.all().size)
    }

    @Test
    fun `opening the app never waits for the stored triggers`() {
        // The trigger lock held by a slow restore must not block the main thread: Application and plugin only queue it.
        val holding = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val t = Thread { synchronized(TriggerEngine) { holding.countDown(); release.await() } }.apply { start() }
        holding.await()
        val done = java.util.concurrent.atomic.AtomicBoolean()
        val watchdog = Thread { Thread.sleep(15_000); if (!done.get()) release.countDown() }.apply { isDaemon = true; start() }
        val start = System.nanoTime()
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        advance(1000)
        val ms = (System.nanoTime() - start) / 1_000_000
        done.set(true)
        assertEquals("still held: the launch did not need it", 1L, release.count)
        release.countDown()
        t.join()
        watchdog.interrupt()
        assertTrue("launched in $ms ms", ms < 15_000)
        assertTrue(idleUntil { true })
        c.pause().stop().destroy()
    }

    private fun helped(a: MainActivity) = a.findViewById<android.view.View>(R.id.webview_retry) != null

    @Test
    fun `an old WebView is checked again on every try, and the app opens once it is updated`() {
        installWebView("80.0.3987.99")
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        assertTrue(helped(c.get()))
        assertNull("the app itself is not started", c.get().bridge)
        repeat(2) {
            val before = c.get()
            before.findViewById<android.view.View>(R.id.webview_retry).performClick()
            shadowOf(android.os.Looper.getMainLooper()).idle()
            assertTrue("starts over", before.isDestroyed || before.isChangingConfigurations || before !== c.get())
            assertTrue("still too old", helped(c.get()))
        }
        c.recreate()
        assertTrue(helped(c.get()))
        installWebView()
        c.recreate()
        assertFalse(helped(c.get()))
        assertNotNull(c.get().bridge.webView)
        c.pause().stop().destroy()
    }

    @Test
    fun `the update button opens the store page of the WebView, in the browser when there is no Play Store`() {
        installWebView("80.0.3987.99")
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        val shadowApp = shadowOf(RuntimeEnvironment.getApplication())
        c.get().findViewById<android.view.View>(R.id.webview_update).performClick()
        assertEquals("market://details?id=com.google.android.webview", shadowApp.nextStartedActivity.dataString)
        shadowApp.checkActivities(true) // starting something no app handles throws, as on a phone
        val browser = android.content.ComponentName("com.browser", "com.browser.Main")
        shadowOf(app.packageManager).addActivityIfNotPresent(browser)
        shadowOf(app.packageManager).addIntentFilterForActivity(browser, android.content.IntentFilter(android.content.Intent.ACTION_VIEW).apply { addCategory("android.intent.category.DEFAULT"); addDataScheme("https") })
        c.get().findViewById<android.view.View>(R.id.webview_update).performClick()
        assertEquals("https://play.google.com/store/apps/details?id=com.google.android.webview", shadowApp.nextStartedActivity.dataString)
        c.pause().stop().destroy()
    }

    /** A phone without any WebView: creating one throws. */
    @org.robolectric.annotation.Implements(WebView::class)
    class NoWebView : org.robolectric.shadows.ShadowWebView() {
        @org.robolectric.annotation.Implementation
        fun __constructor__(context: Context, attrs: android.util.AttributeSet?, defStyleAttr: Int, defStyleRes: Int, js: Map<String, Any>?, privateBrowsing: Boolean) {
            throw android.util.AndroidRuntimeException("android.webkit.WebViewFactory\$MissingWebViewPackageException: Failed to load WebView provider: No WebView installed")
        }
    }

    @Test
    @Config(shadows = [ShadowServiceWorkers::class, NoWebView::class])
    fun `a phone without a WebView gets help in its language with a way to the store`() {
        val seen = HashSet<String>()
        for (lang in listOf("en", "ko", "ja", "zh-rCN", "zh-rTW", "de", "fr", "es", "pt-rBR", "ru", "in", "vi")) {
            RuntimeEnvironment.setQualifiers("+$lang")
            val c = Robolectric.buildActivity(MainActivity::class.java).setup()
            assertNull(c.get().bridge)
            for (id in listOf(R.string.webview_title, R.string.webview_body, R.string.webview_update, R.string.webview_retry, R.string.pick_point_start)) assertTrue("$lang: ${c.get().getString(id)}", seen.add(c.get().getString(id)))
            shadowOf(RuntimeEnvironment.getApplication()).clearNextStartedActivities()
            c.get().findViewById<android.view.View>(R.id.webview_update).performClick()
            assertEquals("market://details?id=com.google.android.webview", shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity.dataString)
            advance(1000)
            assertNull("nothing covers it", ShadowAlertDialog.getLatestAlertDialog())
            c.pause().stop().destroy()
        }
    }

    @Test
    fun `a page that did not load leads to the same help`() {
        val c = Robolectric.buildActivity(MainActivity::class.java).setup()
        val bridge = c.get().bridge
        assertFalse(helped(c.get()))
        bridge.webViewClient.onPageCommitVisible(bridge.webView, bridge.errorUrl)
        assertTrue(helped(c.get()))
        c.recreate()
        assertFalse("a new try loads the page again", helped(c.get()))
        c.pause().stop().destroy()
    }
}
