package com.projectteamforyou.autoflow.system

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.run.RunRequests
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** Quick Settings tile: runs the first of the offered flows ([QuickFlows]) through the app, or opens the app without one. */
class FlowTileService : TileService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onStartListening() {
        super.onStartListening()
        scope.launch { show(QuickFlows.first(applicationContext)) }
    }

    override fun onClick() {
        super.onClick()
        // Over the lock screen nobody would see what starts.
        if (isLocked) unlockAndRun(::open) else open()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun show(flow: QuickFlows.Item?) {
        val tile = qsTile ?: return
        val app = getString(R.string.app_name)
        val name = flow?.name?.ifEmpty { null }
        tile.label = name ?: app
        tile.contentDescription = name?.let { getString(R.string.tile_run, it) } ?: app
        if (Build.VERSION.SDK_INT >= 29) tile.subtitle = if (name != null) app else null
        tile.state = Tile.STATE_INACTIVE
        try {
            tile.updateTile()
        } catch (e: RuntimeException) {
            Log.w(TAG, "tile not updated: ${e.javaClass.simpleName}") // the panel was closed meanwhile
        }
    }

    @SuppressLint("StartActivityAndCollapseDeprecated")
    private fun open() {
        scope.launch {
            // Asked anew: the flow may have changed since the panel was opened.
            val flow = QuickFlows.first(applicationContext)
            try {
                if (Build.VERSION.SDK_INT < 34) {
                    @Suppress("DEPRECATION")
                    startActivityAndCollapse(flow?.let { RunRequests.intent(applicationContext, it.id) } ?: Intents.launchIntent(applicationContext))
                } else {
                    startActivityAndCollapse(
                        if (flow == null) Intents.openApp(applicationContext)
                        else PendingIntent.getActivity(applicationContext, 4, RunRequests.intent(applicationContext, flow.id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
                    )
                }
            } catch (e: RuntimeException) {
                Log.w(TAG, "tile: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    private companion object {
        const val TAG = "AutoFlowTile"
    }
}
