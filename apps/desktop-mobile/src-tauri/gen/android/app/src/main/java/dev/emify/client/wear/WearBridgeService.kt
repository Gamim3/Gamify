package dev.emify.client.wear

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import android.view.KeyEvent
import androidx.media3.common.util.UnstableApi
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import dev.emify.client.GamifyMediaLibraryService
import dev.emify.client.systemui.SystemUiActions
import dev.emify.client.widget.ServiceCommandDispatcher
import org.json.JSONArray
import org.json.JSONObject

/**
 * Wear OS Companion Bridge (v2.4.0).
 *
 * Bridges Wear OS Data Layer messages (`/gamify/cmd/...`) to `GamifyMediaLibraryService`
 * and serializes compact Now Playing + Queue + Volume snapshots (`/gamify/state`)
 * suitable for Bluetooth/Wi-Fi Wearable DataClient sync.
 */
@UnstableApi
object WearBridgeContract {
    const val TAG = "GamifyWearBridge"
    const val PATH_STATE = "/gamify/state"
    const val PATH_CMD_PLAY = "/gamify/cmd/play"
    const val PATH_CMD_PAUSE = "/gamify/cmd/pause"
    const val PATH_CMD_TOGGLE = "/gamify/cmd/toggle"
    const val PATH_CMD_NEXT = "/gamify/cmd/next"
    const val PATH_CMD_PREV = "/gamify/cmd/prev"
    const val PATH_CMD_FAVORITE = "/gamify/cmd/favorite"
    const val PATH_CMD_VOLUME = "/gamify/cmd/volume"
    const val PATH_CMD_JUMP_QUEUE = "/gamify/cmd/jump_queue"
    const val PATH_CMD_REQUEST_STATE = "/gamify/cmd/request_state"

    data class WearQueueEntry(
        val index: Int,
        val trackId: String,
        val title: String,
        val artist: String
    )

    data class WearPlaybackPayload(
        val trackId: String?,
        val title: String,
        val artist: String,
        val album: String,
        val isPlaying: Boolean,
        val isFavorite: Boolean,
        val volumePct: Int,
        val positionMs: Long,
        val durationMs: Long,
        val queue: List<WearQueueEntry>,
        val updatedAtMs: Long = System.currentTimeMillis()
    ) {
        fun toJsonBytes(): ByteArray {
            val qArr = JSONArray()
            for (item in queue.take(25)) {
                qArr.put(
                    JSONObject().apply {
                        put("index", item.index)
                        put("trackId", item.trackId)
                        put("title", item.title)
                        put("artist", item.artist)
                    }
                )
            }
            val obj = JSONObject().apply {
                put("trackId", trackId ?: JSONObject.NULL)
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("isPlaying", isPlaying)
                put("isFavorite", isFavorite)
                put("volumePct", volumePct.coerceIn(0, 100))
                put("positionMs", positionMs.coerceAtLeast(0L))
                put("durationMs", durationMs.coerceAtLeast(0L))
                put("queue", qArr)
                put("updatedAtMs", updatedAtMs)
            }
            return obj.toString().toByteArray(Charsets.UTF_8)
        }
    }

    /**
     * Dispatches an incoming Wear OS command path + optional UTF-8 payload
     * directly into `GamifyMediaLibraryService`.
     */
    fun dispatchWearCommand(context: Context, path: String, payloadBytes: ByteArray?): Boolean {
        val appCtx = context.applicationContext
        return when (path) {
            PATH_CMD_TOGGLE -> {
                ServiceCommandDispatcher.sendPlaybackAction(appCtx, SystemUiActions.ACTION_PLAY_PAUSE)
                true
            }
            PATH_CMD_PLAY -> {
                ServiceCommandDispatcher.sendPlaybackAction(appCtx, SystemUiActions.ACTION_RESUME_LAST)
                true
            }
            PATH_CMD_PAUSE -> {
                val intent = Intent(Intent.ACTION_MEDIA_BUTTON).apply {
                    component = ComponentName(appCtx, GamifyMediaLibraryService::class.java)
                    putExtra(
                        Intent.EXTRA_KEY_EVENT,
                        KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PAUSE)
                    )
                }
                try {
                    appCtx.startService(intent)
                    true
                } catch (err: Throwable) {
                    Log.d(TAG, "Wear pause ignored (service not running): ${err.message}")
                    true
                }
            }
            PATH_CMD_NEXT -> {
                ServiceCommandDispatcher.sendPlaybackAction(appCtx, SystemUiActions.ACTION_SKIP_NEXT)
                true
            }
            PATH_CMD_PREV -> {
                ServiceCommandDispatcher.sendPlaybackAction(appCtx, SystemUiActions.ACTION_SKIP_PREV)
                true
            }
            PATH_CMD_FAVORITE -> {
                ServiceCommandDispatcher.sendPlaybackAction(appCtx, SystemUiActions.ACTION_TOGGLE_FAVORITE)
                true
            }
            PATH_CMD_VOLUME, PATH_CMD_JUMP_QUEUE, PATH_CMD_REQUEST_STATE -> {
                val raw = payloadBytes?.toString(Charsets.UTF_8)?.trim().orEmpty()
                val intent = Intent(appCtx, GamifyMediaLibraryService::class.java).apply {
                    action = path
                    putExtra("wear_payload", raw)
                }
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        appCtx.startForegroundService(intent)
                    } else {
                        appCtx.startService(intent)
                    }
                    true
                } catch (err: Throwable) {
                    Log.w(TAG, "Failed to forward wear command $path", err)
                    false
                }
            }
            else -> false
        }
    }
}

/**
 * Publishes live Now Playing / Queue / Volume snapshots from the phone to paired Wear OS watches
 * via Google Play Services `Wearable.getDataClient`. Safely no-ops on devices without GMS.
 */
@UnstableApi
object WearDataPublisher {
    fun publishState(context: Context, payload: WearBridgeContract.WearPlaybackPayload) {
        runCatching {
            val req = PutDataRequest.create(WearBridgeContract.PATH_STATE)
                .setData(payload.toJsonBytes())
                .setUrgent()
            Wearable.getDataClient(context.applicationContext)
                .putDataItem(req)
                .addOnFailureListener { err ->
                    Log.d(WearBridgeContract.TAG, "Wear DataClient publish skipped: ${err.message}")
                }
        }.onFailure { err ->
            Log.d(WearBridgeContract.TAG, "Wear DataClient unavailable: ${err.message}")
        }
    }
}

/**
 * Phone-side `WearableListenerService` registered in `AndroidManifest.xml` to receive
 * `/gamify/cmd/...` playback, volume, queue-jump, and state-sync messages from Wear OS.
 */
@UnstableApi
class GamifyWearListenerService : WearableListenerService() {
    override fun onMessageReceived(messageEvent: MessageEvent) {
        val handled = WearBridgeContract.dispatchWearCommand(
            applicationContext,
            messageEvent.path,
            messageEvent.data
        )
        if (!handled) {
            super.onMessageReceived(messageEvent)
        }
    }
}
