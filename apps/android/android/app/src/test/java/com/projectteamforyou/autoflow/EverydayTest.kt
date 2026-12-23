package com.projectteamforyou.autoflow

import android.app.KeyguardManager
import android.app.Notification
import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.projectteamforyou.autoflow.a11y.AutoFlowAccessibilityService
import com.projectteamforyou.autoflow.bridge.BridgeEvents
import com.projectteamforyou.autoflow.run.RunManager
import com.projectteamforyou.autoflow.support.*
import com.projectteamforyou.autoflow.triggers.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.*
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowNotificationManager
import org.robolectric.shadows.AudioDeviceInfoBuilder
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.nio.charset.Charset
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
/** Things that happen on a real phone every day: updates of one notification, one headset, the lock screen, full storage. */
@Suppress("DEPRECATION")
class EverydayTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val starts = CopyOnWriteArrayList<String>()
    private val results = java.util.concurrent.ConcurrentHashMap<String, JsonObject>()
    private lateinit var un: () -> Unit

    @Before fun setUp() {
        newProcess()
        un = BridgeEvents.subscribe { e ->
            val k = (e["kind"] as? JsonPrimitive)?.content
            if (k == "triggerRun") starts.add((e["flowId"] as JsonPrimitive).content + ":" + (e["source"] as JsonPrimitive).content)
            if (k == "runEnded") results[(e["runId"] as JsonPrimitive).content] = e["result"]!!.jsonObject
        }
    }
    @After fun tearDown() { RunManager.haltAll("t"); idleUntil(40_000) { !RunManager.hasActiveRuns() }; TriggerEngine.sync(app, JsonArray(emptyList()), null); un() }
    private fun sync(vararg f: String) = TriggerEngine.sync(app, Json.parseToJsonElement(f.joinToString(",", "[", "]")) as JsonArray, null)
    private fun start(vararg steps: String) = RunManager.start(app, RunManager.StartRequest(flow("f", steps.joinToString(",")), approvedRisk = true, approvedScreenChange = false))
    private val QUICK = """{"id":"l","type":"log","message":"x"}"""

    @Test fun `http large`() {
        val body = "[" + "\"가나다라마바사\",".repeat(60_000) + "1]"
        val b = body.toByteArray()
        val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        Thread { try { while (true) { val s = server.accept(); s.getInputStream().read(ByteArray(4096)); s.getOutputStream().apply { write("HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${b.size}\r\nConnection: close\r\n\r\n".toByteArray()); write(b); flush() }; s.close() } } catch (_: Exception) {} }.apply { isDaemon = true }.start()
        val id = start("""{"id":"a","type":"http","url":"http://127.0.0.1:${server.localPort}/x","resultVar":"r"}""", """{"id":"b","type":"file","op":"write","path":"big.txt","content":"{{r}}"}""")
        idleUntil(20_000) { results[id] != null }
        val got = File(app.getExternalFilesDir(null), "AutoFlow/big.txt").readText()
        assertTrue("whole answer: ${got.length} of ${body.length}", got == body)
        server.close()
    }

    @Test fun `bluetooth twice`() {
        sync(flowJson("bt", steps = QUICK, trigger = """{"type":"deviceEvent","event":"bluetoothConnected"}"""))
        val cb = ReflectionHelpers.getField<AudioDeviceCallback>(DeviceEventMonitor, "audio")
        fun dev(t: Int): AudioDeviceInfo = AudioDeviceInfoBuilder.newBuilder().setType(t).build().also { d -> val port = ReflectionHelpers.getField<Any>(d, "mPort"); ReflectionHelpers.setField(port, "mRole", 2) }
        cb.onAudioDevicesAdded(arrayOf())
        cb.onAudioDevicesAdded(arrayOf(dev(AudioDeviceInfo.TYPE_BLUETOOTH_SCO)))
        idleUntil(400) { false }
        cb.onAudioDevicesAdded(arrayOf(dev(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)))
        idleUntil(400) { false }
        assertEquals(listOf("bt:deviceEvent"), starts.toList())
    }

    @Test fun `notification repost`() {
        sync(flowJson("n", steps = QUICK, trigger = """{"type":"notification","app":"com.dl","contains":"Downloading"}"""))
        val svc = Robolectric.buildService(NotificationTriggerService::class.java).create().get()
        for (i in 1..5) {
            val n = Notification.Builder(app, "x").setContentTitle("Downloading file.zip").setProgress(100, i * 10, false).setOnlyAlertOnce(true).build()
            val sbn = android.service.notification.StatusBarNotification("com.dl", "com.dl", 1, null, 1000, 1, 0, n, android.os.Process.myUserHandle(), 0L)
            svc.onNotificationPosted(sbn)
            idleUntil(200) { false }
        }
        assertEquals(1, starts.size)
    }

    @Test fun `lock and unlock`() {
        sync(flowJson("opened", steps = QUICK, trigger = """{"type":"appEvent","app":"com.shop","event":"launched"}"""), flowJson("closed", steps = QUICK, trigger = """{"type":"appEvent","app":"com.shop","event":"closed"}"""))
        val c = connectService(); val svc = c.get()
        val km = shadowOf(app.getSystemService(KeyguardManager::class.java))
        fun win(pkg: String, cls: String) { svc.onAccessibilityEvent(AccessibilityEvent.obtain(AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED).apply { packageName = pkg; className = cls }); idleUntil(200) { false } }
        win("com.shop", "com.shop.Main"); assertEquals(listOf("opened:appEvent"), starts.toList()); starts.clear()
        km.setKeyguardLocked(true); win("com.android.systemui", "android.widget.FrameLayout")
        km.setKeyguardLocked(false); win("com.shop", "com.shop.Main")
        assertEquals("locking and unlocking is neither closing nor opening", emptyList<String>(), starts.toList())
        win("com.other", "com.other.Main")
        assertEquals(listOf("closed:appEvent"), starts.toList())
        c.destroy()
    }

    @Test fun `ctrl a then type`() {
        val c = connectService(); val svc = c.get()
        val edit = android.widget.EditText(svc).apply { setText("old text"); setSelection(0, 8) }
        val node = AccessibilityNodeInfo.obtain(edit).apply { isEditable = true; isFocused = true; text = "old text"; setTextSelection(0, 8) }
        var set: String? = null
        shadowOf(node).setOnPerformActionListener { a, b: Bundle? -> if (a == AccessibilityNodeInfo.ACTION_SET_TEXT) set = b!!.getCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE).toString(); true }
        val t = svc.text
        t.insert(node, "new text")
        assertEquals("new text", set)
        node.setTextSelection(3, 0)
        t.insert(node, "b")
        assertEquals("b text", set)
        node.setTextSelection(4, 4)
        t.insert(node, "!")
        assertEquals("old text!", set)
        c.destroy()
    }

    @Test fun `workmanager with an unusable database`() {
        val dir = File(app.noBackupFilesDir, "androidx.work.workdb"); dir.deleteRecursively(); listOf("-wal", "-shm", "-journal").forEach { File(dir.path + it).delete() }
        dir.mkdirs(); File(dir, "x").writeText("x") // the database cannot be opened, as with a full disk
        val crashed = CopyOnWriteArrayList<String>()
        val old = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e -> crashed.add("${t.name}: ${e.javaClass.simpleName}: ${e.message} <- ${e.cause?.javaClass?.simpleName}") }
        try {
            androidx.work.impl.WorkManagerImpl.setDelegate(null)
            // Not initialized by hand: the app's own configuration has to be the one that is used.
            androidx.work.WorkManager.getInstance(app)
            idleUntil(6000) { crashed.isNotEmpty() }
            assertEquals(emptyList<String>(), crashed.toList())
        } finally { Thread.setDefaultUncaughtExceptionHandler(old); dir.deleteRecursively() }
    }

    @Test fun `a chat with one more message is news, its repeat is not`() {
        val seen = SeenNotifications(max = 2)
        fun chat(vararg times: Long) = Notification().apply { flags = Notification.FLAG_ONLY_ALERT_ONCE; extras = Bundle().apply { putParcelableArray(Notification.EXTRA_MESSAGES, times.map { t -> Bundle().apply { putLong("time", t) } }.toTypedArray()) } }
        assertTrue(seen.isNews("a", "Kim\nok", chat(1)))
        assertFalse(seen.isNews("a", "Kim\nok", chat(1)))
        assertTrue("the same word again is a new message", seen.isNews("a", "Kim\nok", chat(1, 2)))
        assertTrue(seen.isNews("a", "Kim\nbye", null))
        seen.forget("a")
        assertTrue("shown again after it was removed", seen.isNews("a", "Kim\nbye", null))
        assertTrue(seen.isNews("b", "x", null) && seen.isNews("c", "x", null))
        fun plain(at: Long, more: Notification.() -> Unit = {}) = Notification().apply { `when` = at; more() }
        assertTrue(seen.isNews("m", "Motion detected", plain(1)))
        assertFalse(seen.isNews("m", "Motion detected", plain(1)))
        assertTrue("the same words posted anew", seen.isNews("m", "Motion detected", plain(2)))
        val progress: Notification.() -> Unit = { extras.putInt(Notification.EXTRA_PROGRESS_MAX, 100) }
        assertTrue(seen.isNews("d", "Downloading", plain(1, progress)))
        assertFalse("a download posts its progress", seen.isNews("d", "Downloading", plain(2, progress)))
        assertTrue("old entries are dropped", seen.isNews("a", "Kim\nbye", null))
    }

    @Test fun `answers are read in the charset they name`() {
        val wide = "뷁 똠방".toByteArray(Charset.forName("x-windows-949"))
        assertEquals("뷁 똠방", com.projectteamforyou.autoflow.run.decodeBody(wide, "text/html; charset=euc-kr"))
        assertEquals("“a”", com.projectteamforyou.autoflow.run.decodeBody(byteArrayOf(0x93.toByte(), 0x61, 0x94.toByte()), "text/html; charset=ISO-8859-1"))
        assertEquals("a", com.projectteamforyou.autoflow.run.decodeBody(byteArrayOf(0xFF.toByte(), 0xFE.toByte(), 0x61, 0), null))
        val kr = "안녕".toByteArray(Charset.forName("EUC-KR"))
        assertEquals("안녕", com.projectteamforyou.autoflow.run.decodeBody(kr, "text/html; charset=\"euc-kr\""))
        assertEquals("안녕", com.projectteamforyou.autoflow.run.decodeBody("\uFEFF안녕".toByteArray(), "application/json"))
        assertEquals("안녕", com.projectteamforyou.autoflow.run.decodeBody("안녕".toByteArray(), "text/plain; charset=no-such-thing"))
    }
}
