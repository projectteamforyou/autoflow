package com.projectteamforyou.autoflow.bridge

import android.content.Context
import android.content.Intent
import android.provider.Settings
import com.getcapacitor.PluginHandle
import com.getcapacitor.PluginMethod
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.support.RecordedCall
import com.projectteamforyou.autoflow.support.ShadowServiceWorkers
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.installWebView
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.triggers.TriggerEngine
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog
import java.io.File
import java.util.concurrent.atomic.AtomicReference

/** Every bridge command, called through Capacitor's own dispatch on a background thread, like the web app does. */
@RunWith(RobolectricTestRunner::class)
@Config(shadows = [ShadowServiceWorkers::class])
class BridgeTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var activity: ActivityController<MainActivity>
    private lateinit var plugin: PluginHandle

    @Before
    fun setUp() {
        newProcess()
        // A service another test left connected would wait for a person's answer (pick_point).
        org.robolectric.util.ReflectionHelpers.setStaticField(com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService::class.java, "instance", null)
        installWebView()
        activity = Robolectric.buildActivity(MainActivity::class.java).setup()
        plugin = activity.get().bridge.getPlugin("AutoFlowNative")
    }

    @After
    fun tearDown() {
        RunManager.haltAll("test")
        idleUntil { !RunManager.hasActiveRuns() }
        activity.pause().stop().destroy()
        ShadowAlertDialog.reset()
    }

    /** Capacitor rethrows what a plugin method throws on its plugin thread, which kills the app: here it fails the test. */
    private fun call(method: String, data: String = "{}", wait: Boolean = true): RecordedCall {
        val c = RecordedCall(method, data)
        val thrown = AtomicReference<Throwable?>()
        val t = Thread { try { plugin.invoke(method, c) } catch (e: Throwable) { thrown.set(e) } }.apply { start() }
        idleUntil { !t.isAlive }
        thrown.get()?.let { throw AssertionError("$method($data) would crash the app", it) }
        if (wait) {
            if (!idleUntil(5000) { c.answers.isNotEmpty() }) fail("$method($data) never answered")
            assertEquals("$method($data) answered more than once: ${c.answers}", 1, c.answers.size)
        }
        return c
    }

    private val methods = AutoFlowNativePlugin::class.java.declaredMethods.filter { it.isAnnotationPresent(PluginMethod::class.java) }.map { it.name }.sorted()

    @Test
    fun `a page that is loaded again finds the run that is under way`() {
        val before = System.currentTimeMillis()
        val flow = """{"schemaVersion":"1.0","id":"f_long","name":"Long","createdAt":"2026-10-19T00:00:00.000Z","updatedAt":"2026-10-19T00:00:00.000Z","limits":{"countdownMs":0},"steps":[{"id":"w","type":"wait","ms":600000}]}"""
        fun runs() = (call("runs_active").value as org.json.JSONObject).getJSONArray("runs")
        assertEquals(0, runs().length())
        val id = (call("run_start", """{"flow":$flow,"approvedRisk":true,"approvedScreenChange":false}""").value as org.json.JSONObject).getString("runId")
        val run = runs().getJSONObject(0)
        assertEquals(id, run.getString("runId"))
        assertEquals("f_long", run.getString("flowId"))
        assertTrue(run.getLong("startedAt") in before..System.currentTimeMillis())
        assertEquals(false, run.getBoolean("paused"))
        // Only a run that has begun can be paused.
        assertTrue(idleUntil { RunManager.pause(id); runs().getJSONObject(0).getBoolean("paused") })
    }

    @Test
    fun `malformed input is answered, never a crash`() {
        val big = "x".repeat(70_000)
        val values = listOf("null", "1", "-1e308", "true", "\"\"", "\"$big\"", "[]", "[null,1,\"a\"]", "{}", "{\"a\":{\"b\":[1]}}", "\"\\u0000\\ud800\"", "\"../../etc/passwd\"")
        val keys = listOf("permission", "page", "runId", "reason", "flow", "flows", "library", "inputs", "emergencyStop", "profiles", "enabled", "name", "value", "ref", "dataUrl", "url", "region", "displayId", "base64", "mime", "dryRun", "transient", "approvedRisk", "ack")
        for (m in methods) {
            for (v in listOf(null) + values) {
                // These wait for the user's answer when asked for something valid; nothing here is.
                val data = if (v == null) "{}" else keys.joinToString(",", "{", "}") { "\"$it\":$v" }
                call(m, data)
            }
        }
        assertTrue("all commands covered: $methods", methods.size >= 29)
    }

    @Test
    fun `device info, permissions, displays and apps`() {
        val info = call("device_info").value as JSONObject
        assertEquals("android", info.getString("platform"))
        assertEquals(1, info.getJSONArray("screens").length())
        val perms = call("permissions_status").value as JSONArray
        val names = (0 until perms.length()).map { perms.getJSONObject(it).getString("permission") }
        assertEquals(listOf("accessibility", "overlay", "notifications", "location", "notificationListener", "batteryOptimization", "inputMonitoring", "screenCapture"), names)
        assertEquals("primary", (call("displays_list").value as JSONArray).getJSONObject(0).getString("id"))
        assertNotNull(call("apps_list").value)
        assertEquals("unsupported", call("deck_pin").code)
    }

    @Test
    fun `accessibility is requested only through the disclosure`() {
        advance(800)
        ShadowAlertDialog.getLatestAlertDialog().getButton(android.app.AlertDialog.BUTTON_NEGATIVE).performClick()
        advance(10)
        for ((method, data) in listOf("permission_request" to """{"permission":"accessibility"}""", "open_settings" to """{"page":"accessibility"}""", "open_settings" to """{"page":"inputMonitoring"}""")) {
            shadowOf(RuntimeEnvironment.getApplication()).clearNextStartedActivities()
            val c = call(method, data, wait = false)
            advance(10)
            val d = ShadowAlertDialog.getLatestAlertDialog()
            assertTrue(d.isShowing)
            assertNull("Settings only after Agree", shadowOf(activity.get()).nextStartedActivity)
            d.getButton(android.app.AlertDialog.BUTTON_POSITIVE).performClick()
            assertTrue(idleUntil { c.answers.isNotEmpty() })
            assertEquals(1, c.answers.size)
            assertFalse((c.value as JSONObject).getBoolean("declined"))
            assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, shadowOf(activity.get()).nextStartedActivity.action)
        }
    }

    @Test
    fun `coming back from Settings without the service explains a blocked switch once, a launch never does`() {
        // Installed by no store (as here): Android 13+ greys the switch out and says so in this app-op.
        if (android.os.Build.VERSION.SDK_INT >= 33) shadowOf(app.getSystemService(android.app.AppOpsManager::class.java))
            .setMode("android:access_restricted_settings", android.os.Process.myUid(), app.packageName, android.app.AppOpsManager.MODE_ERRORED)
        advance(800)
        val first = ShadowAlertDialog.getLatestAlertDialog()
        activity.pause().resume()
        advance(10)
        assertTrue("nothing new on a plain resume", ShadowAlertDialog.getLatestAlertDialog() === first)
        first.getButton(android.app.AlertDialog.BUTTON_POSITIVE).performClick()
        advance(10)
        Thread.sleep(1600)
        activity.pause().resume()
        advance(10)
        val hint = ShadowAlertDialog.getLatestAlertDialog()
        assertEquals(android.os.Build.VERSION.SDK_INT >= 33, hint !== first)
        if (hint !== first) assertEquals(app.getString(com.projectteamforyou.autoflow.R.string.a11y_restricted_title), shadowOf(hint).title)
        activity.pause().resume()
        advance(10)
        assertTrue("only once", ShadowAlertDialog.getLatestAlertDialog() === hint)
    }

    @Test
    fun `every settings page opens or answers`() {
        for (page in listOf("overlay", "notifications", "notificationListener", "batteryOptimization", "exactAlarm", "app", "nonsense")) {
            shadowOf(RuntimeEnvironment.getApplication()).clearNextStartedActivities()
            call("open_settings", """{"page":"$page"}""")
            assertNotNull(page, shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity)
        }
    }

    @Test
    fun `external links are https only`() {
        for (u in listOf("http://a.com", "javascript:alert(1)", "file:///data", "intent://x#Intent;end", "HTTPS", "https://" + "a".repeat(3000))) {
            assertEquals("validation", call("open_external", JSONObject().put("url", u).toString()).code)
        }
        call("open_external", """{"url":"https://autoflowmacro.com/ko/"}""")
        val i = shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity
        assertEquals(Intent.ACTION_VIEW, i.action)
        assertTrue(i.hasCategory(Intent.CATEGORY_BROWSABLE))
    }

    @Test
    fun `saving a file keeps long names of every script and their extension`() {
        val dir = File(app.cacheDir, "shared")
        for (name in listOf("출근 알림.autoflow.json", "가".repeat(120) + ".autoflow.json", "a".repeat(400) + ".csv", "../../x.json", "...", "😀".repeat(90) + ".json")) {
            dir.deleteRecursively()
            val c = call("file_save", JSONObject().put("name", name).put("mime", "application/json").put("base64", "e30=").toString())
            assertNull("$name: ${c.answers}", c.code)
            val saved = dir.listFiles()!!.single()
            assertEquals("{}", saved.readText())
            assertTrue(saved.name.toByteArray().size <= 255)
            if (name.endsWith(".autoflow.json")) assertTrue(saved.name, saved.name.endsWith(".autoflow.json"))
            if (name.endsWith(".csv")) assertTrue(saved.name, saved.name.endsWith(".csv"))
        }
        assertEquals("validation", call("file_save", """{"name":"a.json"}""").code)
    }

    @Test
    fun `autostart is stored`() {
        assertEquals(true, call("autostart_get").value)
        call("autostart_set", """{"enabled":false}""")
        assertEquals(false, call("autostart_get").value)
        assertFalse(TriggerEngine.autostart(app))
        call("autostart_set", """{"enabled":true}""")
    }
}
