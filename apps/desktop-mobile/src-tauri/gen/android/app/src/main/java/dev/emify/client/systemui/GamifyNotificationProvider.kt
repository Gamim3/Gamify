package dev.emify.client.systemui

import android.content.Context
import android.os.Bundle
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.DefaultMediaNotificationProvider
import dev.emify.client.R

/**
 * Polished Media3 notification provider for Android 13-15 SystemUI Media Card
 * and Lock Screen playback controls.
 *
 * Uses a dedicated monochrome small icon (`ic_stat_gamify`) and clean channel
 * naming, while high-resolution artwork is supplied via [ArtworkDiskCache]
 * registered as the session's `BitmapLoader`.
 */
@UnstableApi
class GamifyNotificationProvider(context: Context) : DefaultMediaNotificationProvider(
    context,
    NotificationIdProvider { NOTIFICATION_ID },
    CHANNEL_ID,
    R.string.gamify_media_channel_name
) {
    init {
        setSmallIcon(R.drawable.ic_stat_gamify)
    }

    companion object {
        const val CHANNEL_ID = "gamify_media_playback"
        const val NOTIFICATION_ID = 4534
    }
}
