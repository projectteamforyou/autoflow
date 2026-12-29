package com.projectteamforyou.autoflow.system

import android.app.PendingIntent
import android.service.quicksettings.TileService
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.pm.ShortcutManager
import com.projectteamforyou.autoflow.MainActivity
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.run.RunRequests
import com.projectteamforyou.autoflow.support.idleUntil
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowTileService
import org.robolectric.util.ReflectionHelpers

/** The flows offered in the launcher and in Quick Settings. */
@RunWith(RobolectricTestRunner::class)
class QuickFlowsTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val sm get() = app.getSystemService(ShortcutManager::class.java)

    private fun items(json: String) = QuickFlows.itemsOf(FlowParser.json.parseToJsonElement(json))
    private fun sync(vararg flows: Pair<String, String>) = runBlocking { QuickFlows.sync(app, flows.map { QuickFlows.Item(it.first, it.second) }).await() }
    private fun known(vararg ids: String) = runBlocking { QuickFlows.known(app, ids.toSet()).await() }
    private fun disabled(): Map<String, android.content.pm.ShortcutInfo> = ReflectionHelpers.getStaticField(org.robolectric.shadows.ShadowShortcutManager::class.java, "disabledPinnedShortcuts")
    private fun offered() = sm.dynamicShortcuts.sortedBy { it.rank }.map { it.id to it.shortLabel.toString() }

    @Test
    fun `only valid flows are taken, each once, ten at most`() {
        assertEquals(emptyList<Any>(), items("null") + items("{}") + items("[]") + items("""[null,1,"a",{},{"id":7},{"id":"a b","name":"x"}]"""))
        assertEquals(listOf(QuickFlows.Item("a", "Two lines"), QuickFlows.Item("b", "")), items("""[{"id":"a","name":" Two\n lines "},{"id":"b"},{"id":"a","name":"again"}]"""))
        assertEquals(10, items((0..30).joinToString(",", "[", "]") { """{"id":"f$it","name":"n"}""" }).size)
        val long = QuickFlows.shortName("😀".repeat(5000))
        assertTrue(long.length <= 60 && long.endsWith("😀…"))
    }

    @Test
    fun `shortcuts in the given order, renamed and gone with their flows`() {
        sync("b" to "Second", "a" to "First", "c" to "")
        assertEquals(listOf("b" to "Second", "a" to "First", "c" to "AutoFlow"), offered())
        val i = sm.dynamicShortcuts.first { it.id == "a" }.intent!!
        assertEquals("a", RunRequests.flowOf(i))
        assertEquals(MainActivity::class.java.name, i.component!!.className)
        sync("a" to "Renamed")
        assertEquals(listOf("a" to "Renamed"), offered())
        assertEquals(QuickFlows.Item("a", "Renamed"), runBlocking { QuickFlows.first(app) })
        sync()
        assertEquals(emptyList<Any>(), offered())
        assertNull(runBlocking { QuickFlows.first(app) })
    }

    @Test
    fun `as many as the launcher takes`() {
        shadowOf(sm).setMaxShortcutCountPerActivity(2)
        sync("a" to "A", "b" to "B", "c" to "C")
        assertEquals(listOf("a" to "A", "b" to "B"), offered())
    }

    @Test
    fun `the last of many lists stays`() {
        val all = (0..50).map { QuickFlows.sync(app, listOf(QuickFlows.Item("f$it", "n$it"))) }
        runBlocking { all.forEach { it.await() } }
        assertEquals(listOf("f50" to "n50"), offered())
        assertEquals("f50", runBlocking { QuickFlows.first(app) }!!.id)
    }

    @Test
    fun `a shortcut on the home screen says when its flow was deleted, and works again when it is back`() {
        shadowOf(sm).setIsRequestPinShortcutSupported(true)
        runBlocking { QuickFlows.pin(app, QuickFlows.Item("p", "Pinned")) }
        assertEquals(listOf("p"), sm.pinnedShortcuts.map { it.id })
        known("a", "p")
        assertTrue(sm.pinnedShortcuts.single().isEnabled)
        runBlocking { QuickFlows.sync(app, listOf(QuickFlows.Item("p", "Pinned"))).await() }
        known("a") // the page tells the triggers first, the offered flows a moment later
        assertEquals(setOf("p"), disabled().keys)
        disabled().values.forEach { ReflectionHelpers.callInstanceMethod<Any?>(it, "addFlags", ReflectionHelpers.ClassParameter.from(Int::class.java, 1 shl 6)) } // as Android marks it
        known("a", "p")
        assertEquals(emptySet<String>(), disabled().keys)
    }

    @Test
    fun `a home screen that takes no shortcuts is said so`() {
        shadowOf(sm).setIsRequestPinShortcutSupported(false)
        try {
            runBlocking { QuickFlows.pin(app, QuickFlows.Item("p", "Pinned")) }
            fail()
        } catch (e: BackendException) {
            assertEquals("unsupported", e.category.json)
        }
    }

    @Test
    fun `damaged storage offers nothing`() {
        for (bad in listOf("", "{", "7", "[[]]")) {
            app.getSharedPreferences("autoflow.quick", Context.MODE_PRIVATE).edit().putString("flows", bad).commit()
            assertNull(runBlocking { QuickFlows.first(app) })
        }
    }

    /** Robolectric's has only the call for Android 13 and older. */
    @Implements(TileService::class)
    class ShadowTile : ShadowTileService() {
        @Implementation(minSdk = 34)
        fun startActivityAndCollapse(intent: PendingIntent) = intent.send()
    }

    @Test
    @Config(shadows = [ShadowTile::class])
    fun `the tile names the first flow and opens the app with it`() {
        val info = app.packageManager.getServiceInfo(android.content.ComponentName(app, FlowTileService::class.java), PackageManager.GET_META_DATA)
        assertEquals("android.permission.BIND_QUICK_SETTINGS_TILE", info.permission)
        assertTrue(info.exported && info.flags and ServiceInfo.FLAG_SINGLE_USER == 0)
        val tile = Robolectric.buildService(FlowTileService::class.java).create().get()
        fun label(): String { tile.onStartListening(); idleUntil(100) { false }; return tile.qsTile.label.toString() }
        fun opened(): Intent? { tile.onClick(); idleUntil(1000) { shadowOf(RuntimeEnvironment.getApplication()).peekNextStartedActivity() != null }; return shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity }
        assertNotNull(tile.qsTile)
        assertEquals("AutoFlow", label())
        opened()!!.let { assertEquals(MainActivity::class.java.name, it.component!!.className); assertNull(RunRequests.flowOf(it)) }
        sync("a" to "Water plants", "b" to "B")
        assertEquals("Water plants", label())
        assertEquals(app.getString(R.string.tile_run, "Water plants"), tile.qsTile.contentDescription)
        assertEquals("a", RunRequests.flowOf(opened()))
        sync("b" to "B")
        assertEquals("changed since the panel was opened", "b", RunRequests.flowOf(opened()))
    }
}
