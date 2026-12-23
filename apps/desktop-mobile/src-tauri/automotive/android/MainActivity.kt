package dev.emify.client

import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.app.SearchManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.service.quicksettings.TileService
import android.util.Rational
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import dev.emify.client.systemui.DeepLinkContract
import dev.emify.client.systemui.MaterialYouTokenBridge
import dev.emify.client.systemui.SystemUiActions
import dev.emify.client.widget.ServiceCommandDispatcher
import org.json.JSONObject

@UnstableApi
class MainActivity : TauriActivity() {
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var activeController: MediaController? = null
    private var webViewRef: WebView? = null

    private var pendingVoiceIntent: Intent? = null
    @Volatile
    private var pendingDeepLink: String? = null
    @Volatile
    private var pipAutoEnterEnabled: Boolean = true
    private var isCurrentlyPlaying: Boolean = false

    private val pipActionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val action = intent?.action ?: return
            ServiceCommandDispatcher.sendPlaybackAction(applicationContext, action)
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            isCurrentlyPlaying = isPlaying
            updatePipParamsIfSupported()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT)
        )
        super.onCreate(savedInstanceState)

        captureIncomingIntent(intent)

        // Predictive Back: let apps/web close overlays/modals/history before exiting
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    val wv = webViewRef
                    if (wv != null) {
                        wv.evaluateJavascript(
                            "(function(){ if (window.__GAMIFY_HANDLE_BACK__) { return window.__GAMIFY_HANDLE_BACK__(); } return false; })()"
                        ) { result ->
                            if (result != "true") {
                                if (wv.canGoBack()) {
                                    wv.goBack()
                                } else {
                                    isEnabled = false
                                    onBackPressedDispatcher.onBackPressed()
                                    isEnabled = true
                                }
                            }
                        }
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        )
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webViewRef = webView
        // Prevent Chromium WebView from auto-acquiring Android Audio Focus and silencing
        // GamifyMediaLibraryService's ExoPlayer when the phone app is opened while driving.
        webView.settings.mediaPlaybackRequiresUserGesture = true
        webView.addJavascriptInterface(AndroidSystemJsBridge(), "GamifyAndroidSystem")
        dispatchPendingDeepLinkToWeb()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureIncomingIntent(intent)
        dispatchPendingVoiceSearchIfReady()
        dispatchPendingDeepLinkToWeb()
    }

    override fun onStart() {
        super.onStart()
        registerPipReceiver()
        // Keep GamifyMediaLibraryService bound so phone UI, Widgets, PiP, and Android Auto
        // share one unified ExoPlayer session.
        val token = SessionToken(this, ComponentName(this, GamifyMediaLibraryService::class.java))
        val future = MediaController.Builder(this, token).buildAsync()
        controllerFuture = future
        future.addListener(
            {
                val controller = runCatching { future.get() }.getOrNull()
                activeController = controller
                if (controller != null) {
                    isCurrentlyPlaying = controller.isPlaying
                    controller.addListener(playerListener)
                    updatePipParamsIfSupported()
                }
                dispatchPendingVoiceSearchIfReady()
            },
            ContextCompat.getMainExecutor(this)
        )
    }

    override fun onStop() {
        activeController?.removeListener(playerListener)
        activeController = null
        controllerFuture?.let { MediaController.releaseFuture(it) }
        controllerFuture = null
        unregisterPipReceiver()
        super.onStop()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT in Build.VERSION_CODES.O until Build.VERSION_CODES.S) {
            if (pipAutoEnterEnabled && isCurrentlyPlaying) {
                enterPipModeInternal()
            }
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        val js = "window.dispatchEvent(new CustomEvent('gamify:pip', { detail: { active: $isInPictureInPictureMode } }));"
        webViewRef?.post {
            webViewRef?.evaluateJavascript(js, null)
        }
    }

    private fun captureIncomingIntent(intent: Intent?) {
        if (intent == null) return
        when (intent.action) {
            MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH -> {
                pendingVoiceIntent = intent
            }
            TileService.ACTION_QS_TILE_PREFERENCES -> {
                pendingDeepLink = DeepLinkContract.ROUTE_NOW_PLAYING
            }
            Intent.ACTION_SEND -> {
                if (intent.type?.startsWith("text/") == true) {
                    val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)
                    val extractedUrl = DeepLinkContract.extractSharedHttpUrl(sharedText)
                    if (extractedUrl != null) {
                        pendingDeepLink = DeepLinkContract.ingestRoute(extractedUrl)
                    }
                }
            }
            else -> {
                val rawLink = intent.getStringExtra(SystemUiActions.EXTRA_DEEP_LINK)
                    ?: intent.dataString
                val normalized = DeepLinkContract.normalizeDeepLink(rawLink)
                if (normalized != null) {
                    if (handleImmediatePlaybackDeepLink(normalized)) {
                        pendingDeepLink = DeepLinkContract.ROUTE_NOW_PLAYING
                    } else {
                        pendingDeepLink = normalized
                    }
                }
            }
        }
    }

    private fun handleImmediatePlaybackDeepLink(route: String): Boolean {
        return when (route) {
            DeepLinkContract.ROUTE_ACTION_RESUME -> {
                ServiceCommandDispatcher.sendPlaybackAction(this, SystemUiActions.ACTION_RESUME_LAST)
                true
            }
            DeepLinkContract.ROUTE_ACTION_OFFLINE_MIX -> {
                ServiceCommandDispatcher.sendPlaybackAction(this, SystemUiActions.ACTION_PLAY_OFFLINE_MIX)
                true
            }
            DeepLinkContract.ROUTE_ACTION_RADIO -> {
                ServiceCommandDispatcher.sendPlaybackAction(this, SystemUiActions.ACTION_START_RADIO)
                true
            }
            else -> false
        }
    }

    private fun dispatchPendingDeepLinkToWeb() {
        val route = pendingDeepLink ?: return
        val wv = webViewRef ?: return
        val quoted = JSONObject.quote(route)
        val js = """
            (function() {
                window.__GAMIFY_PENDING_DEEP_LINK__ = $quoted;
                window.dispatchEvent(new CustomEvent('gamify:deeplink', { detail: { route: $quoted } }));
            })();
        """.trimIndent()
        wv.post { wv.evaluateJavascript(js, null) }
    }

    private fun dispatchPendingVoiceSearchIfReady() {
        val voiceIntent = pendingVoiceIntent ?: return
        val future = controllerFuture ?: return
        if (!future.isDone) return
        val controller = runCatching { future.get() }.getOrNull() ?: return
        pendingVoiceIntent = null

        val query = voiceIntent.getStringExtra(SearchManager.QUERY).orEmpty()
        val allowedKeys = setOf(
            SearchManager.QUERY,
            MediaStore.EXTRA_MEDIA_FOCUS,
            MediaStore.EXTRA_MEDIA_TITLE,
            MediaStore.EXTRA_MEDIA_ARTIST,
            MediaStore.EXTRA_MEDIA_ALBUM,
            MediaStore.EXTRA_MEDIA_GENRE,
            MediaStore.EXTRA_MEDIA_PLAYLIST,
            MediaStore.EXTRA_MEDIA_RADIO_CHANNEL,
        )
        val filteredExtras = Bundle()
        voiceIntent.extras?.let { rawExtras ->
            for (key in allowedKeys) {
                val value = rawExtras.getString(key)
                if (!value.isNullOrBlank()) {
                    filteredExtras.putString(key, value)
                }
            }
        }
        val requestMetadata = MediaItem.RequestMetadata.Builder()
            .setSearchQuery(query)
            .setExtras(filteredExtras)
            .build()
        val voiceItem = MediaItem.Builder()
            .setRequestMetadata(requestMetadata)
            .build()

        controller.setMediaItem(voiceItem)
        controller.prepare()
        controller.play()
    }

    private fun buildPipParams(): PictureInPictureParams? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        val prevAction = buildPipRemoteAction(
            requestCode = 101,
            iconRes = R.drawable.ic_widget_prev,
            title = getString(R.string.pip_action_prev),
            action = SystemUiActions.ACTION_SKIP_PREV
        )
        val playPauseAction = buildPipRemoteAction(
            requestCode = 102,
            iconRes = if (isCurrentlyPlaying) R.drawable.ic_widget_pause else R.drawable.ic_widget_play,
            title = getString(if (isCurrentlyPlaying) R.string.pip_action_pause else R.string.pip_action_play),
            action = SystemUiActions.ACTION_PLAY_PAUSE
        )
        val nextAction = buildPipRemoteAction(
            requestCode = 103,
            iconRes = R.drawable.ic_widget_next,
            title = getString(R.string.pip_action_next),
            action = SystemUiActions.ACTION_SKIP_NEXT
        )

        val builder = PictureInPictureParams.Builder()
            .setAspectRatio(Rational(16, 10))
            .setActions(listOf(prevAction, playPauseAction, nextAction))

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(pipAutoEnterEnabled && isCurrentlyPlaying)
            builder.setSeamlessResizeEnabled(true)
        }
        return builder.build()
    }

    private fun buildPipRemoteAction(
        requestCode: Int,
        iconRes: Int,
        title: String,
        action: String
    ): RemoteAction {
        val intent = Intent(action).setPackage(packageName)
        val pi = PendingIntent.getBroadcast(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return RemoteAction(Icon.createWithResource(this, iconRes), title, title, pi)
    }

    private fun updatePipParamsIfSupported() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            runCatching {
                buildPipParams()?.let { setPictureInPictureParams(it) }
            }
        }
    }

    private fun enterPipModeInternal(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        return runCatching {
            val params = buildPipParams() ?: return false
            enterPictureInPictureMode(params)
        }.getOrDefault(false)
    }

    private fun registerPipReceiver() {
        val filter = IntentFilter().apply {
            addAction(SystemUiActions.ACTION_SKIP_PREV)
            addAction(SystemUiActions.ACTION_PLAY_PAUSE)
            addAction(SystemUiActions.ACTION_SKIP_NEXT)
        }
        ContextCompat.registerReceiver(
            this,
            pipActionReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
    }

    private fun unregisterPipReceiver() {
        runCatching { unregisterReceiver(pipActionReceiver) }
    }

    /**
     * Native Android system bridge exposed as `window.GamifyAndroidSystem`.
     */
    inner class AndroidSystemJsBridge {
        @JavascriptInterface
        fun consumePendingDeepLink(): String {
            val route = pendingDeepLink
            pendingDeepLink = null
            return route.orEmpty()
        }

        @JavascriptInterface
        fun getMaterialYouTokens(): String {
            return MaterialYouTokenBridge.extractTokensJson(applicationContext)
        }

        @JavascriptInterface
        fun shareContent(title: String, text: String, url: String) {
            val body = listOf(text.trim(), url.trim()).filter { it.isNotEmpty() }.joinToString("\n")
            if (body.isEmpty()) return
            runOnUiThread {
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    if (title.isNotBlank()) putExtra(Intent.EXTRA_SUBJECT, title)
                    putExtra(Intent.EXTRA_TEXT, body)
                }
                startActivity(Intent.createChooser(sendIntent, title.ifBlank { "Share from Gamify" }))
            }
        }

        @JavascriptInterface
        fun enterPipMode(): Boolean {
            if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
                return enterPipModeInternal()
            }
            var ok = false
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread {
                try {
                    ok = enterPipModeInternal()
                } finally {
                    latch.countDown()
                }
            }
            try {
                latch.await(2, java.util.concurrent.TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            return ok
        }

        @JavascriptInterface
        fun setPipAutoEnter(enabled: Boolean) {
            pipAutoEnterEnabled = enabled
            runOnUiThread { updatePipParamsIfSupported() }
        }

        @JavascriptInterface
        fun setSystemBarAppearance(isDark: Boolean) {
            runOnUiThread {
                val style = if (isDark) {
                    SystemBarStyle.dark(Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                }
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            }
        }
    }
}
