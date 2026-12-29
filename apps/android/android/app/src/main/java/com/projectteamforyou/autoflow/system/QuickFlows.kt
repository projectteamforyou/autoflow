package com.projectteamforyou.autoflow.system

import android.content.Context
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.util.Log
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.engine.BackendException
import com.projectteamforyou.autoflow.engine.ErrorCategory
import com.projectteamforyou.autoflow.engine.FlowParser
import com.projectteamforyou.autoflow.run.RunRequests
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The flows offered outside the app (`quick_sync`): the launcher's shortcuts and the Quick Settings tile. Kept in the app's
 * private storage, for the tile is asked while no page is there. Everything here runs in the background, one after the other.
 */
object QuickFlows {
    private const val TAG = "AutoFlowQuick"
    private const val PREFS = "autoflow.quick"
    private const val KEY_FLOWS = "flows"
    private const val MAX = 10
    private const val MAX_NAME = 60

    data class Item(val id: String, val name: String)

    private val disk = Dispatchers.IO.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + disk)

    /** What of [json] can be offered: valid ids, each once, in the given order. */
    internal fun itemsOf(json: JsonElement?): List<Item> = (json as? JsonArray).orEmpty().mapNotNull { e ->
        fun text(k: String) = ((e as? JsonObject)?.get(k) as? JsonPrimitive)?.takeIf { it.isString }?.content
        text("id")?.takeIf(RunRequests::isFlowId)?.let { Item(it, shortName(text("name").orEmpty())) }
    }.distinctBy { it.id }.take(MAX)

    /** On one line and never so long that Android refuses it. */
    internal fun shortName(name: String): String {
        val one = name.replace(Regex("\\s+"), " ").trim()
        if (one.length <= MAX_NAME) return one
        return one.take(MAX_NAME - 1).let { if (it.last().isHighSurrogate()) it.dropLast(1) else it } + "…"
    }

    /** Takes the place of the flows offered so far. In the order of the calls, so the newest list stays. */
    fun sync(context: Context, flows: List<Item>): Deferred<Unit> {
        val app = context.applicationContext ?: context
        return scope.async {
            val json = buildJsonArray { flows.forEach { add(buildJsonObject { put("id", it.id); put("name", it.name) }) } }.toString()
            app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_FLOWS, json).commit()
            shortcuts("offered") { publish(app, flows) }
        }
    }

    /** Every flow there is ([ids], from `triggers_sync`): shortcuts on the home screen of the others say that they are gone. */
    fun known(context: Context, ids: Set<String>): Deferred<Unit> {
        val app = context.applicationContext ?: context
        return scope.async { shortcuts("checked") { retire(app, ids + stored(app).map { it.id }) } }
    }

    /** What the tile runs; null when nothing is offered. */
    suspend fun first(context: Context): Item? = withContext(disk) { stored(context).firstOrNull() }

    /** `flow_shortcut`: the launcher asks the user whether to put it on the home screen. */
    suspend fun pin(context: Context, item: Item) = withContext(disk) {
        val sm = manager(context)
        if (sm?.isRequestPinShortcutSupported != true) throw noPins()
        val asked = try {
            // One that was disabled (its flow deleted and restored) is refused otherwise.
            sm.enableShortcuts(listOf(item.id))
            sm.requestPinShortcut(shortcut(context, item, 0), null)
        } catch (e: RuntimeException) {
            Log.w(TAG, "not pinned: ${e.javaClass.simpleName}: ${e.message}")
            throw BackendException("the shortcut could not be added: ${e.message ?: e.javaClass.simpleName}", ErrorCategory.ENVIRONMENT)
        }
        if (!asked) throw noPins()
    }

    private fun noPins() = BackendException("this phone's home screen does not let apps add shortcuts", ErrorCategory.UNSUPPORTED)

    private fun manager(context: Context): ShortcutManager? = context.getSystemService(ShortcutManager::class.java)

    private fun stored(context: Context): List<Item> = try {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_FLOWS, null)?.let { itemsOf(FlowParser.json.parseToJsonElement(it)) }.orEmpty()
    } catch (e: Exception) {
        Log.w(TAG, "offered flows unreadable: ${e.javaClass.simpleName}")
        emptyList()
    }

    /** The launcher's part is an extra: a phone whose launcher refuses it still has the tile and the app. */
    private fun shortcuts(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "shortcuts not $what: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private fun publish(context: Context, flows: List<Item>) {
        val sm = manager(context) ?: return
        val fit = flows.take(sm.maxShortcutCountPerActivity)
        val now = sm.dynamicShortcuts.sortedBy { it.rank }
        // Android counts how often they are set: not again for nothing.
        if (now.map { it.id to it.shortLabel?.toString() } == fit.map { it.id to label(context, it) }) return
        // One that says "deleted" cannot be offered again as it is.
        sm.pinnedShortcuts.filter { p -> !p.isEnabled && fit.any { it.id == p.id } }.map { it.id }.takeIf { it.isNotEmpty() }?.let(sm::enableShortcuts)
        if (!sm.setDynamicShortcuts(fit.mapIndexed { i, f -> shortcut(context, f, i) })) Log.w(TAG, "shortcuts not set: too often")
    }

    private fun retire(context: Context, ids: Set<String>) {
        val sm = manager(context) ?: return
        val (there, gone) = sm.pinnedShortcuts.partition { it.id in ids }
        there.filter { !it.isEnabled }.map { it.id }.takeIf { it.isNotEmpty() }?.let(sm::enableShortcuts)
        gone.filter { it.isEnabled }.map { it.id }.takeIf { it.isNotEmpty() }?.let { sm.disableShortcuts(it, context.getString(R.string.shortcut_gone)) }
        sm.dynamicShortcuts.map { it.id }.filter { it !in ids }.takeIf { it.isNotEmpty() }?.let(sm::removeDynamicShortcuts)
    }

    private fun label(context: Context, item: Item) = item.name.ifEmpty { context.getString(R.string.app_name) }

    private fun shortcut(context: Context, item: Item, rank: Int): ShortcutInfo = ShortcutInfo.Builder(context, item.id)
        .setShortLabel(label(context, item))
        .setLongLabel(label(context, item))
        .setIcon(Icon.createWithResource(context, R.mipmap.ic_shortcut_run))
        .setIntent(RunRequests.intent(context, item.id))
        .setRank(rank)
        .build()
}
