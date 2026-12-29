package com.projectteamforyou.autoflow.run

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.util.Base64
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.engine.RunState
import com.projectteamforyou.autoflow.support.advance
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.flow
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.newProcess
import com.projectteamforyou.autoflow.system.CaptureService
import com.projectteamforyou.autoflow.system.Notifications
import com.projectteamforyou.autoflow.system.ScreenCapture
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.After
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
import org.robolectric.shadows.ShadowNotificationManager
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket

/** Steps run by the real engine and AndroidBackend, the run notification and its buttons, and the capture service. */
@RunWith(RobolectricTestRunner::class)
class StepsTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val nm: ShadowNotificationManager get() = shadowOf(app.getSystemService(NotificationManager::class.java))
    private val results = java.util.concurrent.ConcurrentHashMap<String, JsonObject>()
    private lateinit var unsubscribe: () -> Unit

    @Before
    fun setUp() {
        newProcess()
        if (Build.VERSION.SDK_INT >= 33) shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        unsubscribe = BridgeEvents.subscribe { e ->
            if ((e["kind"] as? JsonPrimitive)?.content == "runEnded") results[(e["runId"] as JsonPrimitive).content] = e["result"]!!.jsonObject
        }
    }

    @After
    fun tearDown() {
        RunManager.haltAll("test")
        idleUntil { !RunManager.hasActiveRuns() }
        unsubscribe()
    }

    private fun start(id: String, vararg steps: String, dry: Boolean = false): String =
        RunManager.start(app, RunManager.StartRequest(flow(id, steps.joinToString(",")), approvedRisk = true, approvedScreenChange = false, dryRun = dry))

    /** Runs to the end: "" on success, else "category: message". */
    private fun run(vararg steps: String, dry: Boolean = false): String {
        val id = start("f", *steps, dry = dry)
        assertTrue("run ended", idleUntil(20_000) { results.containsKey(id) })
        val r = results[id]!!
        if ((r["status"] as JsonPrimitive).content == "completed") return ""
        val e = r["error"] as? JsonObject ?: return r.toString()
        return "${(e["category"] as? JsonPrimitive)?.content}: ${(e["message"] as? JsonPrimitive)?.content}"
    }

    private fun note(id: Int): Notification? = nm.getNotification(id)
    private fun title(n: Notification) = n.extras.getCharSequence(Notification.EXTRA_TITLE).toString()

    @Test
    fun `file steps stay inside AutoFlow's folder`() {
        val dir = File(app.getExternalFilesDir(null), "AutoFlow")
        assertEquals("", run(
            """{"id":"a","type":"file","op":"write","path":"notes/a.txt","content":"one"}""",
            """{"id":"b","type":"file","op":"append","path":"notes/a.txt","content":" two"}""",
            """{"id":"c","type":"file","op":"copy","path":"notes/a.txt","dest":"b.txt"}""",
            """{"id":"d","type":"file","op":"move","path":"b.txt","dest":"c/d.txt"}""",
            """{"id":"e","type":"file","op":"read","path":"c/d.txt","resultVar":"text"}""",
            """{"id":"f","type":"file","op":"write","path":"e.txt","content":"{{text}}!"}""",
            """{"id":"g","type":"file","op":"delete","path":"c/d.txt"}""",
        ))
        assertEquals("one two!", File(dir, "e.txt").readText())
        assertFalse(File(dir, "b.txt").exists() || File(dir, "c/d.txt").exists())
        for (path in listOf("../x.txt", "../AutoFlowOther/x", "a/../../../databases/x")) {
            assertTrue(path, run("""{"id":"a","type":"file","op":"write","path":"$path","content":"x"}""").startsWith("permission"))
        }
        assertTrue(run("""{"id":"a","type":"file","op":"read","path":"none.txt"}""").startsWith("target"))
    }

    @Test
    fun `which app is in front, asked by package or name, and nothing about others`() {
        fun log(expr: String) = """{"id":"a","type":"file","op":"write","path":"w.txt","content":"{{$expr}}"}"""
        fun answer(expr: String): String {
            assertEquals("", run(log(expr)))
            return File(app.getExternalFilesDir(null), "AutoFlow/w.txt").readText()
        }
        assertTrue(run(log("windowActive('x')")).startsWith("permission: AutoFlow's accessibility service is off"))
        val service = connectService().get()
        val game = android.content.pm.PackageInfo().apply {
            packageName = "com.game"
            applicationInfo = android.content.pm.ApplicationInfo().apply { packageName = "com.game"; nonLocalizedLabel = "Super Game" }
        }
        shadowOf(app.packageManager).installPackage(game)
        org.robolectric.util.ReflectionHelpers.setField(service, "foregroundPackage", "com.game")
        for ((q, yes) in listOf("com.game" to true, "COM.GAME" to true, "super" to true, "Super Game" to true, "com" to false, "Chess" to false)) {
            assertEquals(q, "$yes", answer("windowActive('$q')"))
        }
        // Asked anew: another app came to the front, one whose name Android keeps from us.
        org.robolectric.util.ReflectionHelpers.setField(service, "foregroundPackage", "com.hidden")
        assertEquals("false true", answer("windowActive('super')}} {{windowActive('com.hidden')"))
        assertTrue(run(log("windowOpen('x')")).startsWith("unsupported: 1 step(s) are not supported on android"))
        val e = org.junit.Assert.assertThrows(com.projectteamforyou.autoflow.engine.BackendException::class.java) { AndroidBackend(app).windowIs("x", false) }
        assertEquals(com.projectteamforyou.autoflow.engine.ErrorCategory.UNSUPPORTED, e.category)
        assertTrue(e.message!!.startsWith("windowOpen() works only on Windows"))
    }

    @Test
    fun `moving or copying a file onto itself keeps it`() {
        val f = File(File(app.getExternalFilesDir(null), "AutoFlow"), "keep.txt").apply { parentFile!!.mkdirs(); writeText("mine") }
        for (op in listOf("copy", "move")) {
            run("""{"id":"a","type":"file","op":"$op","path":"keep.txt","dest":"AutoFlow/keep.txt"}""")
            assertTrue(op, f.isFile)
            assertEquals("mine", f.readText())
        }
    }

    @Test
    fun `clipboard, notification, app and link steps`() {
        assertEquals("", run("""{"id":"a","type":"clipboard","op":"set","value":"copied"}"""))
        assertEquals("copied", app.getSystemService(ClipboardManager::class.java).primaryClip!!.getItemAt(0).text)

        assertEquals("", run("""{"id":"a","type":"notify","title":"Done","body":"All of it"}"""))
        assertTrue(nm.allNotifications.any { title(it) == "Done" && it.channelId == Notifications.CHANNEL_FLOW })

        shadowOf(app).clearNextStartedActivities()
        // In the background without the service Android 10+ opens nothing and says nothing.
        if (Build.VERSION.SDK_INT >= 29) {
            assertTrue(run("""{"id":"a","type":"openUrl","url":"https://example.com"}""").startsWith("permission"))
            assertNull(shadowOf(app).nextStartedActivity)
        }
        com.projectteamforyou.autoflow.MainActivity.onScreen = true
        assertEquals("", run("""{"id":"a","type":"openUrl","url":"https://example.com/a?b=1"}"""))
        assertEquals(Intent.ACTION_VIEW, shadowOf(app).nextStartedActivity.action)
        assertTrue(run("""{"id":"a","type":"launchApp","app":"com.not.here"}""").startsWith("target"))
        assertEquals("", run("""{"id":"a","type":"launchApp","app":"${app.packageName}"}"""))
        assertEquals(app.packageName, shadowOf(app).nextStartedActivity.component!!.packageName)
        com.projectteamforyou.autoflow.MainActivity.onScreen = false
    }

    @Test
    fun `steps say which permission is missing`() {
        for (s in listOf(
            """{"id":"a","type":"click","target":{"kind":"point","x":10,"y":10}}""",
            """{"id":"a","type":"type","text":"x"}""",
            """{"id":"a","type":"key","key":"Enter"}""",
            """{"id":"a","type":"scroll","dy":120}""",
            """{"id":"a","type":"androidGlobal","action":"home"}""",
            """{"id":"a","type":"ocr","region":{"x":0,"y":0,"w":10,"h":10},"resultVar":"t"}""",
            """{"id":"a","type":"pixelCheck","at":{"kind":"point","x":1,"y":1},"resultVar":"t"}""",
            """{"id":"a","type":"waitForPixel","at":{"kind":"point","x":1,"y":1},"color":"#ffffff","timeoutMs":100}""",
            """{"id":"a","type":"drag","from":{"kind":"point","x":1,"y":1},"to":{"kind":"point","x":9,"y":9}}""",
        )) assertTrue(s, run(s).startsWith("permission"))
        assertTrue(run("""{"id":"a","type":"move","target":{"kind":"point","x":10,"y":10}}""").startsWith("unsupported"))
        if (Build.VERSION.SDK_INT >= 33) {
            shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
            assertTrue(run("""{"id":"a","type":"notify","title":"x"}""").startsWith("permission"))
            assertTrue(run("""{"id":"a","type":"confirm","message":"x"}""").startsWith("permission"))
        }
    }

    @Test
    fun `typing without a focused field and points off the screen fail clearly`() {
        val c = connectService()
        shadowOf(c.get()).setCanDispatchGestures(true)
        assertTrue(run("""{"id":"a","type":"type","text":"x"}""").startsWith("target"))
        assertTrue(run("""{"id":"a","type":"click","target":{"kind":"point","x":99999,"y":10}}""").startsWith("target"))
        assertTrue(run("""{"id":"a","type":"click","target":{"kind":"element","selector":{"text":"Send"}}}""").startsWith("target"))
        c.destroy()
        assertNull(AutoFlowAccessibilityService.instance)
    }

    @Test
    fun `http steps read answers and refuse redirects`() {
        val server = ServerSocket(0, 5, InetAddress.getLoopbackAddress())
        val answers = ArrayDeque(listOf(
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
            "HTTP/1.1 302 Found\r\nLocation: http://10.0.0.1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ))
        val t = Thread {
            runCatching {
                while (answers.isNotEmpty()) server.accept().use { s ->
                    val r = s.getInputStream().bufferedReader()
                    while (!r.readLine().isNullOrEmpty()) Unit
                    s.getOutputStream().apply { write(answers.removeFirst().toByteArray()); flush() }
                }
            }
        }.apply { isDaemon = true; start() }
        val url = "http://127.0.0.1:${server.localPort}/x"
        assertEquals("", run("""{"id":"a","type":"http","url":"$url","resultVar":"r"}""", """{"id":"b","type":"file","op":"write","path":"http.txt","content":"{{r}}"}"""))
        assertEquals("hello", File(app.getExternalFilesDir(null), "AutoFlow/http.txt").readText())
        assertTrue(run("""{"id":"a","type":"http","url":"$url"}""").contains("redirect"))
        assertTrue(run("""{"id":"a","type":"http","url":"$url"}""").contains("404"))
        t.join(2000)
        server.close()
        assertTrue(run("""{"id":"a","type":"http","url":"$url"}""").startsWith("environment"))
    }

    @Test
    fun `a dry run touches nothing`() {
        shadowOf(app).clearNextStartedActivities()
        val before = nm.size()
        assertEquals("", run(
            """{"id":"a","type":"click","target":{"kind":"point","x":1,"y":1}}""", """{"id":"b","type":"openUrl","url":"https://example.com"}""",
            """{"id":"c","type":"file","op":"write","path":"dry.txt","content":"x"}""", """{"id":"d","type":"notify","title":"dry"}""",
            """{"id":"e","type":"ocr","region":{"x":0,"y":0,"w":10,"h":10},"resultVar":"t"}""", dry = true,
        ))
        assertFalse(File(app.getExternalFilesDir(null), "AutoFlow/dry.txt").exists())
        assertNull(shadowOf(app).nextStartedActivity)
        assertEquals(before, nm.size())
    }

    @Test
    fun `the run notification follows the run and its buttons work`() {
        val id = start("my", """{"id":"w","type":"wait","ms":60000}""")
        val intent = shadowOf(app).nextStartedService
        assertNotNull("foreground service", intent)
        val c = Robolectric.buildService(RunService::class.java, intent).create().startCommand(0, 1)
        val n = shadowOf(c.get()).lastForegroundNotification
        assertEquals(app.getString(R.string.run_notification_one, "my"), title(n))
        assertEquals(listOf(app.getString(R.string.action_stop), app.getString(R.string.action_pause)), n.actions.map { it.title.toString() })
        val pause = shadowOf(n.actions[1].actionIntent).savedIntent
        assertTrue(idleUntil { RunManager.active().single().state == RunState.RUNNING })
        c.withIntent(pause).startCommand(0, 2)
        assertTrue(idleUntil { !RunManager.keepsScreenOn() })
        assertTrue("shows Paused with Resume", idleUntil { advance(50); note(Notifications.ID_RUN_SERVICE)?.actions?.get(1)?.title == app.getString(R.string.action_resume) })
        c.withIntent(shadowOf(n.actions[0].actionIntent).savedIntent).startCommand(0, 3)
        assertTrue(idleUntil { results.containsKey(id) })
        assertTrue("ends with the run", idleUntil { shadowOf(app).nextStoppedService != null || shadowOf(c.get()).isStoppedBySelf })
        c.destroy()
    }

    @Test
    fun `a confirm step asks in a notification when the service is off`() {
        for (yes in listOf(true, false)) {
            val id = start("c", """{"id":"q","type":"confirm","message":"Go on?","resultVar":"ok"}""", """{"id":"f","type":"file","op":"write","path":"answer.txt","content":"{{ok}}"}""")
            assertTrue(idleUntil { nm.allNotifications.any { it.channelId == Notifications.CHANNEL_CONFIRM } })
            val n = nm.allNotifications.first { it.channelId == Notifications.CHANNEL_CONFIRM }
            val answer = shadowOf((if (yes) n.actions[0].actionIntent else n.deleteIntent)).savedIntent
            ConfirmBroker.AnswerReceiver().onReceive(app, answer)
            assertTrue(idleUntil { results.containsKey(id) })
            assertEquals("$yes", File(app.getExternalFilesDir(null), "AutoFlow/answer.txt").readText())
            assertTrue(nm.allNotifications.none { it.channelId == Notifications.CHANNEL_CONFIRM })
        }
    }

    @Test
    fun `a trigger-started run that cannot work says so once`() {
        val f = flow("later", """{"id":"a","type":"click","target":{"kind":"point","x":10,"y":10}}""")
        repeat(2) {
            assertNotNull(RunManager.startFromTrigger(app, f, "schedule"))
            assertTrue(idleUntil { !RunManager.hasActiveRuns() })
        }
        assertTrue(idleUntil { nm.allNotifications.any { title(it) == app.getString(R.string.run_failed_title, "later") } })
        assertEquals(1, nm.allNotifications.count { title(it) == app.getString(R.string.run_failed_title, "later") })
        assertNull("a trigger never repeats an unapproved risky flow", results.values.firstOrNull { it["status"].toString() == "\"completed\"" })
    }

    @Test
    fun `template images are stored, found on screen and refused when broken`() {
        val bmp = Bitmap.createBitmap(24, 24, Bitmap.Config.ARGB_8888)
        for (y in 0 until 24) for (x in 0 until 24) bmp.setPixel(x, y, if ((x / 6 + y / 6) % 2 == 0) Color.WHITE else Color.RED)
        val png = ByteArrayOutputStream().also { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
        fun url(b: ByteArray) = "data:image/png;base64," + Base64.encodeToString(b, Base64.NO_WRAP)
        TemplateImages.save(app, "button", url(png))
        assertEquals(listOf("button"), TemplateImages.list(app))
        for ((ref, data) in listOf("../x" to url(png), "con" to url(png), "half" to url(png.copyOf(png.size - 20)), "txt" to url("hello world".toByteArray()), "web" to "https://a.b/c.png")) {
            assertTrue(ref, runCatching { TemplateImages.save(app, ref, data) }.isFailure)
        }
        assertEquals("nothing half-written", 1, TemplateImages.dir(app).listFiles()!!.size)

        val tpl = ImageMatch.loadTemplate(File(TemplateImages.dir(app), "button.png"))
        val w = 200
        val h = 120
        val rgba = ByteArray(w * h * 4) { 40 }
        for (y in 0 until 24) for (x in 0 until 24) {
            val c = bmp.getPixel(x, y)
            val o = ((y + 61) * w + x + 97) * 4
            rgba[o] = Color.red(c).toByte(); rgba[o + 1] = Color.green(c).toByte(); rgba[o + 2] = Color.blue(c).toByte()
        }
        val m = ImageMatch.findTemplate(ImageMatch.fromCapture(ScreenCapture.Capture(0, 0, w, h, rgba)), tpl) { false }!!
        assertEquals(97 to 61, m.x to m.y)
        assertTrue(m.score > 0.99f)
        assertTrue(runCatching { ImageMatch.findTemplate(ImageMatch.fromCapture(ScreenCapture.Capture(0, 0, w, h, rgba)), tpl) { true } }.exceptionOrNull() is ImageMatch.Stopped)
        TemplateImages.delete(app, "button")
        assertTrue(TemplateImages.list(app).isEmpty())
    }

    @Test
    fun `the capture service never stays without a session`() {
        CaptureService.start(app, android.app.Activity.RESULT_CANCELED, Intent())
        val i = shadowOf(app).nextStartedService
        val c = Robolectric.buildService(CaptureService::class.java, i).create()
        for (intent in listOf(null, Intent(), i.setAction("com.projectteamforyou.autoflow.action.CAPTURE_STOP"))) {
            c.withIntent(intent).startCommand(0, 1)
            assertNotNull("foreground first, or Android ends the app", shadowOf(c.get()).lastForegroundNotification)
            assertTrue(shadowOf(c.get()).isStoppedBySelf || !ScreenCapture.isActive)
        }
        c.destroy()
        assertFalse(ScreenCapture.isActive)
    }
}
