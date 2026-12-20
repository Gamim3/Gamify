package dev.emify.client.widget

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.ContextCompat
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import androidx.media3.common.util.UnstableApi
import dev.emify.client.GamifyMediaLibraryService
import dev.emify.client.MainActivity
import dev.emify.client.systemui.DeepLinkContract
import dev.emify.client.systemui.SystemUiActions

/**
 * Cold-start safe dispatcher for Media3 service playback commands from Widgets,
 * Quick Settings Tile, and Picture-in-Picture RemoteActions.
 */
@UnstableApi
object ServiceCommandDispatcher {
    fun sendPlaybackAction(
        context: Context,
        action: String,
        queueIndex: Int? = null,
        albumId: String? = null
    ) {
        val intent = Intent(context, GamifyMediaLibraryService::class.java).apply {
            this.action = action
            if (queueIndex != null) putExtra(SystemUiActions.EXTRA_QUEUE_INDEX, queueIndex)
            if (!albumId.isNullOrBlank()) putExtra(SystemUiActions.EXTRA_ALBUM_ID, albumId)
        }
        runCatching {
            ContextCompat.startForegroundService(context, intent)
        }.onFailure {
            runCatching { context.startService(intent) }
        }
    }

    fun openDeepLink(context: Context, route: String) {
        val normalized = DeepLinkContract.normalizeDeepLink(route) ?: DeepLinkContract.ROUTE_NOW_PLAYING
        val intent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(normalized)
            putExtra(SystemUiActions.EXTRA_DEEP_LINK, normalized)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        context.startActivity(intent)
    }
}

object WidgetActionKeys {
    val ACTION_NAME = ActionParameters.Key<String>("action_name")
    val QUEUE_INDEX = ActionParameters.Key<Int>("queue_index")
    val ALBUM_ID = ActionParameters.Key<String>("album_id")
    val DEEP_LINK = ActionParameters.Key<String>("deep_link")
}

@UnstableApi
class PlaybackActionCallback : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        val action = parameters[WidgetActionKeys.ACTION_NAME] ?: return
        val queueIndex = parameters[WidgetActionKeys.QUEUE_INDEX]
        val albumId = parameters[WidgetActionKeys.ALBUM_ID]
        ServiceCommandDispatcher.sendPlaybackAction(context, action, queueIndex, albumId)
    }
}

@UnstableApi
class DeepLinkActionCallback : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        val route = parameters[WidgetActionKeys.DEEP_LINK] ?: DeepLinkContract.ROUTE_NOW_PLAYING
        ServiceCommandDispatcher.openDeepLink(context, route)
    }
}
