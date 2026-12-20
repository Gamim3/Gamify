package dev.emify.client.systemui

import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.media3.common.util.UnstableApi
import dev.emify.client.widget.NowPlayingGlanceWidget
import dev.emify.client.widget.QuickLaunchGlanceWidget
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Event-driven fan-out dispatcher invoked by [dev.emify.client.GamifyMediaLibraryService]
 * on discrete playback transitions (track change, play/pause, favorite, shuffle, repeat,
 * queue update). Never called on a 1Hz timer.
 */
@UnstableApi
class SystemUiStateDispatcher(private val context: Context) {
    private val appContext = context.applicationContext
    private val snapshotStore = WidgetSnapshotStore(appContext)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var lastAlbumKey: String = ""

    fun publish(snapshot: WidgetSnapshot, refreshQuickLaunch: Boolean = false) {
        snapshotStore.save(snapshot)
        GamifyQuickSettingsTileService.requestRefresh(appContext)

        val albumKey = "${snapshot.album}|${snapshot.artist}"
        if (snapshot.album.isNotBlank() && albumKey != lastAlbumKey) {
            lastAlbumKey = albumKey
            GamifyShortcutManager.updateLastPlayedShortcut(
                context = appContext,
                albumTitle = snapshot.album,
                artistName = snapshot.artist,
                artworkPath = snapshot.artworkPath
            )
        }

        scope.launch {
            runCatching { NowPlayingGlanceWidget().updateAll(appContext) }
            if (refreshQuickLaunch) {
                runCatching { QuickLaunchGlanceWidget().updateAll(appContext) }
            }
        }
    }

    fun clearAll() {
        lastAlbumKey = ""
        snapshotStore.clear()
        GamifyShortcutManager.clearDynamicShortcuts(appContext)
        GamifyQuickSettingsTileService.requestRefresh(appContext)
        scope.launch {
            runCatching { NowPlayingGlanceWidget().updateAll(appContext) }
            runCatching { QuickLaunchGlanceWidget().updateAll(appContext) }
        }
    }
}
