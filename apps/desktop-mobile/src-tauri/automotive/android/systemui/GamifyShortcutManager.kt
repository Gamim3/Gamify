package dev.emify.client.systemui

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import androidx.media3.common.util.UnstableApi
import dev.emify.client.MainActivity
import dev.emify.client.R
import java.io.File

/**
 * Manages Dynamic App Shortcuts alongside static `res/xml/shortcuts.xml`.
 *
 * Pushes a dynamic "Play [Last Album]" shortcut with cached cover art whenever
 * playback transitions to a new album.
 */
@UnstableApi
object GamifyShortcutManager {
    const val SHORTCUT_ID_LAST_ALBUM = "dynamic_last_album"

    fun updateLastPlayedShortcut(
        context: Context,
        albumTitle: String,
        artistName: String,
        artworkPath: String?
    ) {
        val cleanAlbum = albumTitle.trim()
        if (cleanAlbum.isEmpty()) return

        val icon = artworkPath
            ?.takeIf { File(it).exists() }
            ?.let { runCatching { BitmapFactory.decodeFile(it) }.getOrNull() }
            ?.let { IconCompat.createWithAdaptiveBitmap(it) }
            ?: IconCompat.createWithResource(context, R.drawable.ic_stat_gamify)

        val intent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(DeepLinkContract.ROUTE_ACTION_RESUME)
            putExtra(SystemUiActions.EXTRA_DEEP_LINK, DeepLinkContract.ROUTE_ACTION_RESUME)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

        val longLabel = if (artistName.isNotBlank()) {
            "Play $cleanAlbum • $artistName"
        } else {
            "Play $cleanAlbum"
        }

        val shortcut = ShortcutInfoCompat.Builder(context, SHORTCUT_ID_LAST_ALBUM)
            .setShortLabel(cleanAlbum.take(24))
            .setLongLabel(longLabel.take(48))
            .setIcon(icon)
            .setIntent(intent)
            .setRank(0)
            .build()

        runCatching {
            ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)
        }
    }

    fun clearDynamicShortcuts(context: Context) {
        runCatching {
            ShortcutManagerCompat.removeDynamicShortcuts(context, listOf(SHORTCUT_ID_LAST_ALBUM))
        }
    }
}
