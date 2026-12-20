package dev.emify.client.systemui

import android.content.ComponentName
import android.content.Context
import android.graphics.drawable.Icon
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.annotation.RequiresApi
import androidx.media3.common.util.UnstableApi
import dev.emify.client.R
import dev.emify.client.widget.ServiceCommandDispatcher

/**
 * Android Quick Settings Tile for instant Play/Pause from the notification shade.
 *
 * - Tap: toggles Play/Pause (resumes last session or starts Offline Mix if empty).
 * - Subtitle (API 29+): active track title / artist or "Tap to resume".
 * - Long-press: handled via `ACTION_QS_TILE_PREFERENCES` on MainActivity → Now Playing.
 */
@UnstableApi
@RequiresApi(Build.VERSION_CODES.N)
class GamifyQuickSettingsTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val snapshot = WidgetSnapshotStore(applicationContext).load()
        val action = if (snapshot.hasActiveTrack) {
            SystemUiActions.ACTION_PLAY_PAUSE
        } else {
            SystemUiActions.ACTION_RESUME_LAST
        }
        ServiceCommandDispatcher.sendPlaybackAction(applicationContext, action)

        // Optimistically toggle tile visual state for snappy shade feedback
        qsTile?.let { tile ->
            tile.state = if (tile.state == Tile.STATE_ACTIVE) Tile.STATE_INACTIVE else Tile.STATE_ACTIVE
            tile.updateTile()
        }
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val snapshot = WidgetSnapshotStore(applicationContext).load()
        tile.label = getString(R.string.qs_tile_label)
        tile.icon = Icon.createWithResource(
            this,
            if (snapshot.isPlaying) R.drawable.ic_widget_pause else R.drawable.ic_stat_gamify
        )
        tile.state = if (snapshot.isPlaying) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = when {
                snapshot.hasActiveTrack && snapshot.artist.isNotBlank() ->
                    "${snapshot.title} • ${snapshot.artist}"
                snapshot.hasActiveTrack -> snapshot.title
                else -> getString(R.string.qs_tile_subtitle_idle)
            }
        }
        tile.updateTile()
    }

    companion object {
        fun requestRefresh(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                runCatching {
                    requestListeningState(
                        context,
                        ComponentName(context, GamifyQuickSettingsTileService::class.java)
                    )
                }
            }
        }
    }
}
