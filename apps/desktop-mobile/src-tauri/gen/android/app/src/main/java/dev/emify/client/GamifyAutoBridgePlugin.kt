package dev.emify.client

import android.app.Activity
import android.webkit.JavascriptInterface
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import dev.emify.client.auto.PlaybackStateStore
import org.json.JSONObject
import java.io.File

/**
 * Direct in-process singleton & callback dispatcher bridging the Tauri/WebView layer
 * and [GamifyMediaLibraryService] with 0ms latency when bound, falling back cleanly
 * to the durable FIFO queue (`gamify_auto_cmd_queue.jsonl`) when unbound.
 */
object GamifyAutoBridge {
    @Volatile
    private var commandListener: ((JSONObject) -> Unit)? = null

    @Volatile
    private var stateListener: ((String) -> Unit)? = null

    @Volatile
    private var latestStateJson: String? = null

    @Volatile
    private var fallbackStore: PlaybackStateStore? = null

    /**
     * Registers the active [GamifyMediaLibraryService] command callback.
     * Note: [cb] may be invoked from any caller thread; callers touching ExoPlayer
     * should dispatch to the main Looper.
     */
    fun registerListener(cb: (JSONObject) -> Unit) {
        commandListener = cb
    }

    /**
     * Unregisters the active command callback. If [cb] is provided, only clears
     * when it matches the currently registered callback to avoid clobbering a newer binding.
     */
    fun unregisterListener(cb: ((JSONObject) -> Unit)? = null) {
        if (cb == null || commandListener === cb) {
            commandListener = null
        }
    }

    /**
     * Registers an optional listener notified whenever [emitState] publishes a new
     * player state JSON snapshot.
     */
    fun registerStateListener(cb: (String) -> Unit) {
        stateListener = cb
    }

    fun unregisterStateListener(cb: ((String) -> Unit)? = null) {
        if (cb == null || stateListener === cb) {
            stateListener = null
        }
    }

    /**
     * Configures the fallback [PlaybackStateStore] directories used when [dispatchCommand]
     * is called while no [GamifyMediaLibraryService] listener is bound.
     */
    fun configureFallbackStore(primaryDir: File, fallbackDir: File? = null) {
        fallbackStore = PlaybackStateStore(primaryDir, fallbackDir)
    }

    fun isServiceBound(): Boolean = commandListener != null

    /**
     * Dispatches a JSON command directly in-memory to the bound [GamifyMediaLibraryService]
     * (0ms latency). Returns `true` if delivered in-memory, or `false` if the service is
     * unbound (in which case the command is appended to the FIFO queue if a fallback store
     * is configured).
     */
    fun dispatchCommand(json: String, store: PlaybackStateStore? = null): Boolean {
        val obj = try {
            JSONObject(json)
        } catch (_: Exception) {
            return false
        }
        return dispatchCommand(obj, store)
    }

    fun dispatchCommand(obj: JSONObject, store: PlaybackStateStore? = null): Boolean {
        val listener = commandListener
        if (listener != null) {
            return try {
                listener.invoke(obj)
                true
            } catch (_: Exception) {
                enqueueFallback(obj.toString(), store)
                false
            }
        }
        enqueueFallback(obj.toString(), store)
        return false
    }

    /**
     * Publishes the latest player state JSON snapshot in-memory and notifies any
     * registered state listener.
     */
    fun emitState(json: String) {
        latestStateJson = json
        val listener = stateListener ?: return
        runCatching { listener.invoke(json) }
    }

    fun getLatestState(): String? = latestStateJson

    private fun enqueueFallback(json: String, store: PlaybackStateStore?) {
        val target = store ?: fallbackStore ?: return
        target.enqueueCommand(json)
    }
}

@InvokeArg
class AutoBridgeCommandArgs {
    var commandJson: String = ""
}

/**
 * Tauri Android Plugin + WebView JS bridge wrapper for [GamifyAutoBridge].
 */
@TauriPlugin
class GamifyAutoBridgePlugin(private val activity: Activity) : Plugin(activity) {
    init {
        GamifyAutoBridge.configureFallbackStore(
            activity.applicationContext.dataDir,
            activity.applicationContext.filesDir
        )
    }

    @Command
    fun dispatchCommand(invoke: Invoke) {
        val args = invoke.parseArgs(AutoBridgeCommandArgs::class.java)
        val deliveredDirect = GamifyAutoBridge.dispatchCommand(args.commandJson)
        val ret = JSObject().apply {
            put("deliveredDirect", deliveredDirect)
        }
        invoke.resolve(ret)
    }

    @Command
    fun getState(invoke: Invoke) {
        val ret = JSObject().apply {
            put("stateJson", GamifyAutoBridge.getLatestState() ?: "")
        }
        invoke.resolve(ret)
    }

    /**
     * Optional direct WebView `JavascriptInterface` (`window.GamifyAutoBridge`)
     * for synchronous 0ms command dispatch and state reads.
     */
    class WebViewJsInterface(private val fallbackStore: PlaybackStateStore) {
        @JavascriptInterface
        fun dispatchCommand(commandJson: String): Boolean {
            return GamifyAutoBridge.dispatchCommand(commandJson, fallbackStore)
        }

        @JavascriptInterface
        fun getLatestState(): String {
            return GamifyAutoBridge.getLatestState().orEmpty()
        }
    }
}
