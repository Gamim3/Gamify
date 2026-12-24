package dev.emify.client

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import android.media.audiofx.Visualizer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.FileObserver
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import dev.emify.client.auto.AdaptiveSyncScheduler
import dev.emify.client.auto.AutoBrowseTree
import dev.emify.client.auto.AutoSong
import dev.emify.client.auto.GamifyArtworkContentProvider
import dev.emify.client.auto.NavCreds
import dev.emify.client.auto.OfflineSyncWorker
import dev.emify.client.auto.OfflineTrackStore
import dev.emify.client.auto.PlaybackStateStore
import dev.emify.client.auto.PlayerStateSnapshot
import dev.emify.client.auto.ResumeSnapshot
import dev.emify.client.auto.ResumeTrackEntry
import dev.emify.client.auto.ScrobbleTracker
import dev.emify.client.auto.SubsonicAutoClient
import dev.emify.client.auto.VoiceSearchResolver
import dev.emify.client.systemui.ArtworkDiskCache
import dev.emify.client.systemui.ExtractedPalette
import dev.emify.client.systemui.GamifyNotificationProvider
import dev.emify.client.systemui.QuickLaunchAlbum
import dev.emify.client.systemui.SystemUiActions
import dev.emify.client.systemui.SystemUiStateDispatcher
import dev.emify.client.systemui.UpNextItem
import dev.emify.client.systemui.WidgetSnapshot
import dev.emify.client.wear.WearBridgeContract
import dev.emify.client.wear.WearDataPublisher
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@UnstableApi
class GamifyMediaLibraryService : MediaLibraryService() {
    companion object {
        const val CMD_TOGGLE_FAVORITE = "dev.emify.client.TOGGLE_FAVORITE"
        const val CMD_TOGGLE_SHUFFLE = "dev.emify.client.TOGGLE_SHUFFLE"
        const val CMD_CYCLE_REPEAT = "dev.emify.client.CYCLE_REPEAT"
        const val CMD_START_RADIO = "dev.emify.client.START_RADIO"

        private val TRUSTED_CONTROLLER_PACKAGES = setOf(
            "com.android.systemui",
            "com.google.android.projection.gearhead",
            "com.google.android.gms",
            "com.google.android.googlequicksearchbox",
            "com.google.android.wearable.app",
            "com.android.bluetooth",
            "com.google.android.bluetooth",
            "com.android.car.media",
            "com.android.car.ui.sharedlibrary"
        )

        private const val MAX_ERROR_RETRIES = 3
        private const val INFINITE_QUEUE_THRESHOLD = 2
        private const val CROSSFADE_TICK_MS = 40L
        private const val CROSSFADE_PRELOAD_LEAD_MS = 4_000L

        @Volatile
        private var latestFftCsv: String = ""

        @Volatile
        private var latestFftUpdatedMs: Long = 0L

        fun getLatestFftCsv(): String {
            val ageMs = SystemClock.elapsedRealtime() - latestFftUpdatedMs
            return if (ageMs in 0..500) latestFftCsv else ""
        }
    }

    private var player: ExoPlayer? = null
    private var standbyPlayer: ExoPlayer? = null
    private var mediaLibrarySession: MediaLibrarySession? = null
    private var androidEqualizer: Equalizer? = null
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private var androidVisualizer: Visualizer? = null
    private var attachedAudioSessionId: Int = C.AUDIO_SESSION_ID_UNSET
    private var lastDspPayload: JSONObject? = null
    private var baseTargetVolume: Float = 1.0f

    // Dual-deck equal-power crossfade / AutoMix / Smart Skip state
    private var crossfadeSec: Float = 0f
    private var infiniteQueueOverride: Boolean? = null
    private var smartSkipEnabled: Boolean = true
    private var dynamicSkipDurationMs: Long = 2_500L
    private var queueClickMixEnabled: Boolean = true
    private var multiSkipMixEnabled: Boolean = true
    private var pendingSkipDelta: Int = 0
    private var pendingSkipRunnable: Runnable? = null
    private var crossfadeActive: Boolean = false
    private var crossfadeTargetIndex: Int = C.INDEX_UNSET
    private var crossfadeStartElapsedMs: Long = 0L
    private var crossfadeDurationMs: Long = 0L
    private var crossfadeScheduled: Boolean = false
    private var crossfadePreparedTrackKey: String? = null

    private lateinit var subsonicClient: SubsonicAutoClient
    private lateinit var stateStore: PlaybackStateStore
    private lateinit var offlineStore: OfflineTrackStore
    private lateinit var browseTree: AutoBrowseTree
    private lateinit var voiceResolver: VoiceSearchResolver
    private lateinit var artworkCache: ArtworkDiskCache
    private lateinit var systemUiDispatcher: SystemUiStateDispatcher
    private val scrobbleTracker = ScrobbleTracker()
    private val recentAlbumsCache = ArrayList<QuickLaunchAlbum>(WidgetSnapshot.MAX_RECENT_ALBUMS)

    private val ioExecutor = MoreExecutors.listeningDecorator(Executors.newFixedThreadPool(3))
    private val mainHandler = Handler(Looper.getMainLooper())
    private val searchCache = ConcurrentHashMap<String, List<MediaItem>>()
    private val infiniteQueueFetching = AtomicBoolean(false)

    private var syncRunning: Boolean = false
    private var syncScheduled: Boolean = false
    private var lastActivityElapsedMs: Long = 0L
    private var cmdFileObserver: FileObserver? = null
    private var consecutiveErrorRetries: Int = 0
    private var lastErrorMessage: String? = null
    private var lastCredsScope: String? = null
    private var pendingRetryRunnable: Runnable? = null

    private val bridgeCommandListener: (JSONObject) -> Unit = { obj ->
        mainHandler.post {
            if (!syncRunning) return@post
            val seq = obj.optLong("seq", 0L)
            if (seq > 0L) {
                stateStore.markCommandSeqProcessed(seq)
            }
            val exo = player ?: return@post
            lastActivityElapsedMs = SystemClock.elapsedRealtime()
            try {
                handlePhoneCommand(exo, obj)
            } catch (_: Exception) {
                // ignore transient command errors
            }
            writePlayerStateSnapshot()
            wakeSyncLoop()
        }
    }

    private val crossfadeTickRunnable = object : Runnable {
        override fun run() {
            crossfadeScheduled = false
            if (!syncRunning) return
            val exo = player ?: return
            val standby = standbyPlayer ?: return
            if (!crossfadeActive) return

            if (!exo.isPlaying && exo.playbackState != Player.STATE_ENDED) {
                cancelCrossfade(resetPrimaryVolume = true)
                return
            }

            val elapsed = (SystemClock.elapsedRealtime() - crossfadeStartElapsedMs).coerceAtLeast(0L)
            val duration = crossfadeDurationMs.coerceAtLeast(300L)
            val t = (elapsed.toFloat() / duration.toFloat()).coerceIn(0f, 1f)
            val angle = t * (Math.PI / 2.0)
            val outGain = (kotlin.math.cos(angle).toFloat() * baseTargetVolume).coerceIn(0f, 1f)
            val inGain = (kotlin.math.sin(angle).toFloat() * baseTargetVolume).coerceIn(0f, 1f)

            exo.volume = outGain
            standby.volume = inGain

            if (t >= 1f || exo.playbackState == Player.STATE_ENDED) {
                completeCrossfade(exo, standby)
            } else {
                crossfadeScheduled = true
                mainHandler.postDelayed(this, CROSSFADE_TICK_MS)
            }
        }
    }

    private val syncRunnable = object : Runnable {
        override fun run() {
            syncScheduled = false
            if (!syncRunning) return
            pollPhoneCommand()
            checkScrobbleProgress()
            maybePreloadOrStartCrossfade()
            writePlayerStateSnapshot()

            val exo = player
            val isPlaying = exo?.isPlaying == true
            val isBuffering = exo?.playbackState == Player.STATE_BUFFERING
            val idleMs = (SystemClock.elapsedRealtime() - lastActivityElapsedMs).coerceAtLeast(0L)
            val nextDelay = AdaptiveSyncScheduler.nextDelayMs(isPlaying, isBuffering, idleMs)
            if (nextDelay != null) {
                syncScheduled = true
                mainHandler.postDelayed(this, nextDelay)
            }
        }
    }

    private fun wakeSyncLoop() {
        lastActivityElapsedMs = SystemClock.elapsedRealtime()
        if (!syncRunning) return
        if (!syncScheduled) {
            syncScheduled = true
            mainHandler.post(syncRunnable)
        }
    }

    @Suppress("DEPRECATION")
    private fun startCommandFileObserver() {
        val dir = applicationContext.dataDir ?: return
        val mask = FileObserver.CLOSE_WRITE or FileObserver.MOVED_TO
        val observer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            object : FileObserver(dir, mask) {
                override fun onEvent(event: Int, path: String?) {
                    if (path == PlaybackStateStore.FILE_CMD ||
                        path == PlaybackStateStore.FILE_CMD_QUEUE ||
                        path == PlaybackStateStore.FILE_CONFIG
                    ) {
                        mainHandler.post { wakeSyncLoop() }
                    }
                }
            }
        } else {
            object : FileObserver(dir.absolutePath, mask) {
                override fun onEvent(event: Int, path: String?) {
                    if (path == PlaybackStateStore.FILE_CMD ||
                        path == PlaybackStateStore.FILE_CMD_QUEUE ||
                        path == PlaybackStateStore.FILE_CONFIG
                    ) {
                        mainHandler.post { wakeSyncLoop() }
                    }
                }
            }
        }
        runCatching { observer.startWatching() }
        cmdFileObserver = observer
    }

    override fun onCreate() {
        super.onCreate()
        subsonicClient = SubsonicAutoClient()
        stateStore = PlaybackStateStore(applicationContext.dataDir, applicationContext.filesDir)
        offlineStore = OfflineTrackStore(applicationContext.dataDir, applicationContext.filesDir)
        browseTree = AutoBrowseTree(subsonicClient, stateStore, packageName, offlineStore)
        voiceResolver = VoiceSearchResolver(subsonicClient, browseTree, stateStore, offlineStore)
        artworkCache = ArtworkDiskCache(applicationContext, ioExecutor)
        systemUiDispatcher = SystemUiStateDispatcher(applicationContext)
        setMediaNotificationProvider(GamifyNotificationProvider(this))

        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        // Car-friendly buffer profile: 30s min / 60s max buffer absorbs cellular dead zones & tunnels
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                30_000,
                60_000,
                2_000,
                4_000
            )
            .build()

        val exo = ExoPlayer.Builder(this)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttrs, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        player = exo

        // Standby deck for smooth equal-power crossfade / AutoMix transitions.
        // Does NOT request audio focus so it never ducks or pauses the primary deck.
        val standbyLoadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                10_000,
                30_000,
                1_000,
                2_000
            )
            .build()
        standbyPlayer = ExoPlayer.Builder(this)
            .setLoadControl(standbyLoadControl)
            .setAudioAttributes(audioAttrs, false)
            .setHandleAudioBecomingNoisy(false)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build().apply {
                volume = 0f
            }

        crossfadeSec = stateStore.loadCrossfadeSec()

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val sessionPendingIntent = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val sessionExtras = Bundle().apply {
            putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_PREV, true)
            putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_NEXT, true)
        }

        val sessionPlayer = object : ForwardingPlayer(exo) {
            override fun seekToNext() {
                skipNextOrExtendQueue(exo, instant = true)
            }

            override fun seekToNextMediaItem() {
                skipNextOrExtendQueue(exo, instant = true)
            }

            override fun seekToPrevious() {
                skipPrevSmart(exo, instant = true)
            }

            override fun seekToPreviousMediaItem() {
                skipPrevSmart(exo, instant = true)
            }
        }

        mediaLibrarySession = MediaLibrarySession.Builder(this, sessionPlayer, LibraryCallback())
            .setSessionActivity(sessionPendingIntent)
            .setExtras(sessionExtras)
            .setCustomLayout(buildCustomLayout(exo))
            .setBitmapLoader(artworkCache)
            .build()

        exo.addListener(object : Player.Listener {
            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                consecutiveErrorRetries = 0
                lastErrorMessage = null
                cancelPendingRetry()
                if (!crossfadeActive) {
                    crossfadePreparedTrackKey = null
                }
                wakeSyncLoop()
                val trackId = mediaItem?.mediaId?.removePrefix(AutoBrowseTree.PREFIX_TRACK).orEmpty()
                if (trackId.isNotEmpty() && scrobbleTracker.onTrackStarted(trackId)) {
                    submitNowPlayingAsync(trackId)
                }
                refreshCustomLayout()
                persistResumeSnapshot()
                writePlayerStateSnapshot()
                dispatchSystemUiSnapshot(refreshQuickLaunch = true)
                maybeExtendInfiniteQueue()
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                wakeSyncLoop()
                if (isPlaying) {
                    consecutiveErrorRetries = 0
                    lastErrorMessage = null
                    lastDspPayload?.let { applyAndroidDsp(exo, it) }
                    if (androidVisualizer == null && exo.audioSessionId != C.AUDIO_SESSION_ID_UNSET && exo.audioSessionId != 0) {
                        attachAndroidVisualizer(exo.audioSessionId)
                    }
                } else {
                    persistResumeSnapshot()
                }
                writePlayerStateSnapshot()
                dispatchSystemUiSnapshot()
            }

            override fun onAudioSessionIdChanged(audioSessionId: Int) {
                if (audioSessionId != C.AUDIO_SESSION_ID_UNSET && audioSessionId != 0) {
                    runCatching { androidVisualizer?.release() }
                    androidVisualizer = null
                    attachAndroidVisualizer(audioSessionId)
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                wakeSyncLoop()
                if (playbackState == Player.STATE_READY) {
                    consecutiveErrorRetries = 0
                    lastErrorMessage = null
                    lastDspPayload?.let { applyAndroidDsp(exo, it) }
                }
                writePlayerStateSnapshot()
            }

            override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
                refreshCustomLayout()
                persistResumeSnapshot()
                writePlayerStateSnapshot()
                dispatchSystemUiSnapshot()
            }

            override fun onRepeatModeChanged(repeatMode: Int) {
                refreshCustomLayout()
                persistResumeSnapshot()
                writePlayerStateSnapshot()
                dispatchSystemUiSnapshot()
            }

            override fun onPlayerError(error: PlaybackException) {
                handlePlaybackError(error)
            }
        })

        // Warm starred IDs in background so heart icon matches server state right away
        hydrateStarredIdsAsync()

        syncRunning = true
        GamifyAutoBridge.registerListener(bridgeCommandListener)
        startCommandFileObserver()
        wakeSyncLoop()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? {
        return mediaLibrarySession
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (!action.isNullOrBlank()) {
            handleSystemUiIntent(action, intent)
        }
        return super.onStartCommand(intent, flags, startId)
    }

    private fun handleSystemUiIntent(action: String, intent: Intent) {
        val exo = player ?: return
        wakeSyncLoop()
        when (action) {
            SystemUiActions.ACTION_PLAY_PAUSE -> {
                if (exo.mediaItemCount == 0) {
                    resumeLastOrOfflineAsync()
                } else if (exo.isPlaying) {
                    exo.pause()
                } else {
                    if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
                        exo.prepare()
                    }
                    exo.play()
                }
            }
            SystemUiActions.ACTION_SKIP_NEXT -> {
                skipNextOrExtendQueue(exo)
            }
            SystemUiActions.ACTION_SKIP_PREV -> {
                skipPrevSmart(exo)
            }
            SystemUiActions.ACTION_TOGGLE_FAVORITE -> {
                val trackId = exo.currentMediaItem?.mediaId
                    ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
                    .orEmpty()
                if (trackId.isNotEmpty()) {
                    val nextStarred = !stateStore.isStarred(trackId)
                    stateStore.setStarred(trackId, nextStarred)
                    refreshCustomLayout()
                    writePlayerStateSnapshot()
                    dispatchSystemUiSnapshot()
                    dispatchSystemUiSnapshot()
                    ioExecutor.execute {
                        val creds = loadCredentialsAndDetectChange() ?: return@execute
                        if (!subsonicClient.setStarred(creds, trackId, nextStarred)) {
                            stateStore.setStarred(trackId, !nextStarred)
                            mainHandler.post {
                                refreshCustomLayout()
                                writePlayerStateSnapshot()
                                dispatchSystemUiSnapshot()
                            }
                        }
                    }
                }
            }
            SystemUiActions.ACTION_TOGGLE_SHUFFLE -> {
                exo.shuffleModeEnabled = !exo.shuffleModeEnabled
            }
            SystemUiActions.ACTION_CYCLE_REPEAT -> {
                exo.repeatMode = when (exo.repeatMode) {
                    Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
                    Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                    else -> Player.REPEAT_MODE_OFF
                }
            }
            SystemUiActions.ACTION_PLAY_QUEUE_INDEX -> {
                val idx = intent.getIntExtra(SystemUiActions.EXTRA_QUEUE_INDEX, -1)
                if (idx in 0 until exo.mediaItemCount) {
                    exo.seekTo(idx, 0L)
                    exo.prepare()
                    exo.play()
                }
            }
            SystemUiActions.ACTION_RESUME_LAST -> {
                if (exo.mediaItemCount > 0) {
                    if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
                        exo.prepare()
                    }
                    exo.play()
                } else {
                    resumeLastOrOfflineAsync()
                }
            }
            SystemUiActions.ACTION_PLAY_OFFLINE_MIX -> {
                playOfflineMixAsync()
            }
            SystemUiActions.ACTION_START_RADIO -> {
                if (exo.mediaItemCount > 0) {
                    startRadioForCurrentTrack()
                } else {
                    resumeLastOrOfflineAsync()
                }
            }
            WearBridgeContract.PATH_CMD_VOLUME -> {
                val pct = intent.getStringExtra("wear_payload")?.trim()?.toIntOrNull()
                if (pct != null) {
                    runCatching {
                        val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                        if (audioManager != null) {
                            val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                            val target = ((pct.coerceIn(0, 100) / 100f) * maxVol).toInt().coerceIn(0, maxVol)
                            audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
                        }
                    }
                    dispatchSystemUiSnapshot()
                }
            }
            WearBridgeContract.PATH_CMD_JUMP_QUEUE -> {
                val idx = intent.getStringExtra("wear_payload")?.trim()?.toIntOrNull()
                if (idx != null && idx in 0 until exo.mediaItemCount) {
                    exo.seekTo(idx, 0L)
                    exo.prepare()
                    exo.play()
                    dispatchSystemUiSnapshot()
                }
            }
            WearBridgeContract.PATH_CMD_REQUEST_STATE -> {
                dispatchSystemUiSnapshot()
            }
            SystemUiActions.ACTION_PLAY_ALBUM -> {
                val albumId = intent.getStringExtra(SystemUiActions.EXTRA_ALBUM_ID).orEmpty()
                if (albumId.isNotBlank()) {
                    playAlbumByIdAsync(albumId)
                }
            }
        }
    }

    private fun resumeLastOrOfflineAsync() {
        ioExecutor.execute {
            val creds = loadCredentialsAndDetectChange()
            val snap = stateStore.loadResumeSnapshot()
            if (snap != null && snap.tracks.isNotEmpty()) {
                val items = snap.tracks.mapNotNull { entry ->
                    if (creds == null && offlineStore.getLocalFileUri(entry.id) == null) {
                        null
                    } else {
                        browseTree.resumeEntryToMediaItem(creds, entry)
                    }
                }
                if (items.isNotEmpty()) {
                    val safeIdx = snap.currentIndex.coerceIn(0, items.size - 1)
                    mainHandler.post {
                        val exo = player ?: return@post
                        exo.shuffleModeEnabled = snap.shuffleEnabled
                        exo.repeatMode = snap.repeatMode
                        exo.setMediaItems(items, safeIdx, snap.positionMs)
                        exo.prepare()
                        exo.play()
                    }
                    return@execute
                }
            }
            playOfflineMixNow(creds)
        }
    }

    private fun playOfflineMixAsync() {
        ioExecutor.execute {
            val creds = loadCredentialsAndDetectChange()
            playOfflineMixNow(creds)
        }
    }

    private fun playOfflineMixNow(creds: NavCreds?) {
        val offlineSongs = offlineStore.listOfflineSongs().shuffled()
        val items = if (offlineSongs.isNotEmpty()) {
            browseTree.songsToMediaItems(creds, offlineSongs)
        } else if (creds != null) {
            val fallback = browseTree.resolvePlayableAction(creds, AutoBrowseTree.ACTION_SHUFFLE_FAVORITES)
                ?: browseTree.resolvePlayableAction(creds, AutoBrowseTree.ACTION_DISCOVER_MIX)
            fallback?.items.orEmpty()
        } else {
            emptyList()
        }
        if (items.isNotEmpty()) {
            mainHandler.post {
                val exo = player ?: return@post
                exo.setMediaItems(items, 0, 0L)
                exo.prepare()
                exo.play()
            }
        }
    }

    private fun playAlbumByIdAsync(albumId: String) {
        ioExecutor.execute {
            val creds = loadCredentialsAndDetectChange() ?: return@execute
            val items = browseTree.getChildren("${AutoBrowseTree.PREFIX_ALBUM}$albumId", creds)
            if (items.isNotEmpty()) {
                mainHandler.post {
                    val exo = player ?: return@post
                    exo.setMediaItems(items, 0, 0L)
                    exo.prepare()
                    exo.play()
                }
            }
        }
    }

    private fun dispatchSystemUiSnapshot(refreshQuickLaunch: Boolean = false) {
        val exo = player ?: return
        val current = exo.currentMediaItem
        val meta = current?.mediaMetadata
        val trackId = current?.mediaId?.removePrefix(AutoBrowseTree.PREFIX_TRACK).orEmpty()
        val title = meta?.title?.toString().orEmpty()
        val artist = meta?.artist?.toString().orEmpty()
        val album = meta?.albumTitle?.toString().orEmpty()
        val artworkUriObj = meta?.artworkUri
        if (artworkUriObj != null && artworkUriObj.scheme == "content") {
            grantArtworkUriReadPermissions(artworkUriObj)
        }
        val artworkUri = artworkUriObj?.toString()
        val isPlaying = exo.isPlaying
        val isStarred = trackId.isNotEmpty() && stateStore.isStarred(trackId)
        val shuffleEnabled = exo.shuffleModeEnabled
        val repeatMode = exo.repeatMode
        val isOffline = current?.localConfiguration?.uri?.scheme == "file"

        val currentIdx = exo.currentMediaItemIndex
        val upNext = buildList {
            if (currentIdx >= 0 && exo.mediaItemCount > currentIdx + 1) {
                val end = minOf(exo.mediaItemCount, currentIdx + 1 + WidgetSnapshot.MAX_UP_NEXT)
                for (i in (currentIdx + 1) until end) {
                    val item = exo.getMediaItemAt(i)
                    val m = item.mediaMetadata
                    add(
                        UpNextItem(
                            queueIndex = i,
                            trackId = item.mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK),
                            title = m.title?.toString().orEmpty().ifBlank { "Track ${i + 1}" },
                            artist = m.artist?.toString().orEmpty()
                        )
                    )
                }
            }
        }

        // Publish compact live snapshot to paired Wear OS watches via DataClient
        val wearQueue = buildList {
            val total = minOf(exo.mediaItemCount, 25)
            for (i in 0 until total) {
                val item = exo.getMediaItemAt(i)
                val m = item.mediaMetadata
                add(
                    WearBridgeContract.WearQueueEntry(
                        index = i,
                        trackId = item.mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK),
                        title = m.title?.toString().orEmpty().ifBlank { "Track ${i + 1}" },
                        artist = m.artist?.toString().orEmpty()
                    )
                )
            }
        }
        val volumePct = runCatching {
            val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            val max = am?.getStreamMaxVolume(AudioManager.STREAM_MUSIC) ?: 0
            val cur = am?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 0
            if (max > 0) ((cur * 100f) / max).toInt().coerceIn(0, 100) else 80
        }.getOrDefault(80)
        WearDataPublisher.publishState(
            applicationContext,
            WearBridgeContract.WearPlaybackPayload(
                trackId = trackId.ifBlank { null },
                title = title.ifBlank { "Not Playing" },
                artist = artist.ifBlank { "Open Gamify on phone" },
                album = album,
                isPlaying = isPlaying,
                isFavorite = isStarred,
                volumePct = volumePct,
                positionMs = exo.currentPosition.coerceAtLeast(0L),
                durationMs = exo.duration.coerceAtLeast(0L),
                queue = wearQueue
            )
        )

        ioExecutor.execute {
            val cachedArt = if (trackId.isNotEmpty() && !artworkUri.isNullOrBlank()) {
                artworkCache.resolveCachedArtwork(trackId, artworkUri)
            } else {
                null
            }

            if (album.isNotBlank()) {
                synchronized(recentAlbumsCache) {
                    val albumKey = "$album|$artist"
                    recentAlbumsCache.removeAll { "${it.title}|${it.artist}" == albumKey }
                    recentAlbumsCache.add(
                        0,
                        QuickLaunchAlbum(
                            albumId = albumKey,
                            title = album,
                            artist = artist,
                            artworkPath = cachedArt?.filePath
                        )
                    )
                    while (recentAlbumsCache.size > WidgetSnapshot.MAX_RECENT_ALBUMS) {
                        recentAlbumsCache.removeAt(recentAlbumsCache.lastIndex)
                    }
                }
            }

            val recentsCopy = synchronized(recentAlbumsCache) { recentAlbumsCache.toList() }
            val snapshot = WidgetSnapshot(
                trackId = trackId,
                title = title,
                artist = artist,
                album = album,
                isPlaying = isPlaying,
                isStarred = isStarred,
                shuffleEnabled = shuffleEnabled,
                repeatMode = repeatMode,
                artworkPath = cachedArt?.filePath,
                palette = cachedArt?.palette ?: ExtractedPalette(),
                upNext = upNext,
                recentAlbums = recentsCopy,
                isOffline = isOffline,
                updatedAtMs = System.currentTimeMillis()
            )
            systemUiDispatcher.publish(snapshot, refreshQuickLaunch = refreshQuickLaunch)
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        persistResumeSnapshot()
        val exo = player
        if (exo == null || !exo.playWhenReady || exo.mediaItemCount == 0) {
            stopSelf()
        }
    }

    override fun onDestroy() {
        syncRunning = false
        syncScheduled = false
        GamifyAutoBridge.unregisterListener(bridgeCommandListener)
        runCatching { cmdFileObserver?.stopWatching() }
        cmdFileObserver = null
        cancelPendingRetry()
        cancelCrossfade(resetPrimaryVolume = false)
        mainHandler.removeCallbacks(syncRunnable)
        persistResumeSnapshot()
        runCatching { androidEqualizer?.release() }
        runCatching { loudnessEnhancer?.release() }
        runCatching { androidVisualizer?.release() }
        androidEqualizer = null
        loudnessEnhancer = null
        androidVisualizer = null
        latestFftCsv = ""
        mediaLibrarySession?.release()
        standbyPlayer?.release()
        player?.release()
        mediaLibrarySession = null
        standbyPlayer = null
        player = null
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun buildCustomLayout(exo: ExoPlayer): ImmutableList<CommandButton> {
        val currentTrackId = exo.currentMediaItem?.mediaId
            ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
            .orEmpty()
        val isFav = currentTrackId.isNotEmpty() && stateStore.isStarred(currentTrackId)

        val favBtn = CommandButton.Builder(
            if (isFav) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED
        )
            .setDisplayName(if (isFav) "Unfavorite" else "Favorite")
            .setSessionCommand(SessionCommand(CMD_TOGGLE_FAVORITE, Bundle.EMPTY))
            .build()

        val shuffleOn = exo.shuffleModeEnabled
        val shuffleBtn = CommandButton.Builder(
            if (shuffleOn) CommandButton.ICON_SHUFFLE_ON else CommandButton.ICON_SHUFFLE_OFF
        )
            .setDisplayName(if (shuffleOn) "Shuffle On" else "Shuffle")
            .setSessionCommand(SessionCommand(CMD_TOGGLE_SHUFFLE, Bundle.EMPTY))
            .build()

        val repeatIcon = when (exo.repeatMode) {
            Player.REPEAT_MODE_ONE -> CommandButton.ICON_REPEAT_ONE
            Player.REPEAT_MODE_ALL -> CommandButton.ICON_REPEAT_ALL
            else -> CommandButton.ICON_REPEAT_OFF
        }
        val repeatLabel = when (exo.repeatMode) {
            Player.REPEAT_MODE_ONE -> "Repeat One"
            Player.REPEAT_MODE_ALL -> "Repeat All"
            else -> "Repeat Off"
        }
        val repeatBtn = CommandButton.Builder(repeatIcon)
            .setDisplayName(repeatLabel)
            .setSessionCommand(SessionCommand(CMD_CYCLE_REPEAT, Bundle.EMPTY))
            .build()

        val radioBtn = CommandButton.Builder(CommandButton.ICON_RADIO)
            .setDisplayName("MuseAI Radio")
            .setSessionCommand(SessionCommand(CMD_START_RADIO, Bundle.EMPTY))
            .build()

        return ImmutableList.of(favBtn, shuffleBtn, repeatBtn, radioBtn)
    }

    private fun refreshCustomLayout() {
        val exo = player ?: return
        val session = mediaLibrarySession ?: return
        session.setCustomLayout(buildCustomLayout(exo))
    }

    private fun handlePlaybackError(error: PlaybackException) {
        val exo = player ?: return
        cancelCrossfade(resetPrimaryVolume = true)
        lastErrorMessage = error.localizedMessage ?: "Playback interrupted"
        writePlayerStateSnapshot()

        if (consecutiveErrorRetries < MAX_ERROR_RETRIES && exo.mediaItemCount > 0) {
            consecutiveErrorRetries += 1
            val delayMs = 1_500L * (1L shl (consecutiveErrorRetries - 1))
            cancelPendingRetry()
            val retry = Runnable {
                val p = player ?: return@Runnable
                if (p.mediaItemCount > 0) {
                    p.prepare()
                    p.play()
                }
            }
            pendingRetryRunnable = retry
            mainHandler.postDelayed(retry, delayMs)
        } else if (exo.hasNextMediaItem()) {
            // Skip broken/unplayable track so the driver isn't left in silence
            consecutiveErrorRetries = 0
            exo.seekToNextMediaItem()
            exo.prepare()
            exo.play()
        }
    }

    private fun cancelPendingRetry() {
        pendingRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingRetryRunnable = null
    }

    private fun hydrateStarredIdsAsync() {
        ioExecutor.execute {
            val creds = loadCredentialsAndDetectChange() ?: return@execute
            val (starred, _) = subsonicClient.getStarred(creds)
            if (starred.isNotEmpty()) {
                stateStore.replaceStarredIds(starred.map { it.id })
                mainHandler.post { refreshCustomLayout() }
            }
        }
    }

    private fun submitNowPlayingAsync(trackId: String) {
        ioExecutor.execute {
            val creds = stateStore.loadCredentials() ?: return@execute
            if (!creds.scrobbleEnabled) return@execute
            subsonicClient.scrobble(creds, trackId, submission = false)
        }
    }

    private fun checkScrobbleProgress() {
        val exo = player ?: return
        if (!exo.isPlaying) return
        val trackId = exo.currentMediaItem?.mediaId?.removePrefix(AutoBrowseTree.PREFIX_TRACK).orEmpty()
        if (trackId.isEmpty()) return
        val durSec = if (exo.duration > 0L) exo.duration / 1000.0 else 0.0
        val posSec = exo.currentPosition.coerceAtLeast(0L) / 1000.0
        if (scrobbleTracker.shouldSubmitScrobble(trackId, posSec, durSec)) {
            scrobbleTracker.markSubmitted(trackId)
            ioExecutor.execute {
                val creds = stateStore.loadCredentials() ?: return@execute
                if (!creds.scrobbleEnabled) return@execute
                subsonicClient.scrobble(creds, trackId, submission = true)
            }
        }
    }

    private fun maybeExtendInfiniteQueue() {
        val exo = player ?: return
        if (exo.repeatMode != Player.REPEAT_MODE_OFF) return
        val remaining = exo.mediaItemCount - 1 - exo.currentMediaItemIndex
        if (exo.mediaItemCount == 0 || remaining > INFINITE_QUEUE_THRESHOLD) return
        val currentTrackId = exo.currentMediaItem?.mediaId
            ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
            .orEmpty()
        if (currentTrackId.isEmpty()) return
        if (!infiniteQueueFetching.compareAndSet(false, true)) return

        val existingIds = HashSet<String>(exo.mediaItemCount)
        for (i in 0 until exo.mediaItemCount) {
            existingIds.add(exo.getMediaItemAt(i).mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK))
        }

        ioExecutor.execute {
            try {
                val creds = stateStore.loadCredentials()
                val infiniteEnabled = infiniteQueueOverride ?: (creds?.infiniteQueue ?: true)
                if (!infiniteEnabled) return@execute
                var candidates = if (creds != null) {
                    subsonicClient.getSimilarSongs(creds, currentTrackId, count = 16)
                        .ifEmpty { subsonicClient.getRandomSongs(creds, size = 16) }
                } else {
                    emptyList()
                }
                if (candidates.isEmpty()) {
                    candidates = offlineStore.listOfflineSongs().shuffled()
                }
                val fresh = candidates.filter { !existingIds.contains(it.id) }.take(12)
                if (fresh.isNotEmpty()) {
                    val items = browseTree.songsToMediaItems(creds, fresh)
                    mainHandler.post {
                        player?.addMediaItems(items)
                        persistResumeSnapshot()
                    }
                }
            } finally {
                infiniteQueueFetching.set(false)
            }
        }
    }

    private fun loadCredentialsAndDetectChange(): NavCreds? {
        val creds = stateStore.loadCredentials()
        val scope = creds?.cacheScope
        if (scope != lastCredsScope) {
            lastCredsScope = scope
            subsonicClient.clearCache()
            browseTree.clearCaches()
            searchCache.clear()
        }
        return creds
    }

    private fun clearPendingSmartSkip() {
        pendingSkipRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingSkipRunnable = null
        pendingSkipDelta = 0
    }

    private fun resolveTargetIndexForDelta(exo: ExoPlayer, delta: Int): Int {
        if (exo.mediaItemCount == 0 || delta == 0) return C.INDEX_UNSET
        // When skipping while a dual-deck crossfade is already active, advance relative to
        // crossfadeTargetIndex (the incoming song) so skipping never replays the mixed-in song!
        val baseIndex = if (crossfadeActive && crossfadeTargetIndex in 0 until exo.mediaItemCount) {
            crossfadeTargetIndex
        } else {
            exo.currentMediaItemIndex.coerceAtLeast(0)
        }
        if (!crossfadeActive && delta == 1 && exo.hasNextMediaItem()) {
            val next = exo.nextMediaItemIndex
            if (next in 0 until exo.mediaItemCount) return next
        }
        if (!crossfadeActive && delta == -1 && exo.hasPreviousMediaItem()) {
            val prev = exo.previousMediaItemIndex
            if (prev in 0 until exo.mediaItemCount) return prev
        }
        val raw = baseIndex + delta
        return when {
            raw in 0 until exo.mediaItemCount -> raw
            exo.repeatMode == Player.REPEAT_MODE_ALL ->
                ((raw % exo.mediaItemCount) + exo.mediaItemCount) % exo.mediaItemCount
            raw >= exo.mediaItemCount -> C.INDEX_UNSET
            else -> 0
        }
    }

    private fun startSmoothCrossfadeToIndex(
        exo: ExoPlayer,
        targetIndex: Int,
        fadeMs: Long,
        startOffsetMs: Long = 0L
    ): Boolean {
        val standby = standbyPlayer ?: return false
        if (targetIndex !in 0 until exo.mediaItemCount) return false
        val targetItem = exo.getMediaItemAt(targetIndex)
        val clampedFadeMs = fadeMs.coerceIn(400L, 12_000L)

        // Cancel any previous standby ramp without resetting primary volume mid-fade
        mainHandler.removeCallbacks(crossfadeTickRunnable)
        crossfadeScheduled = false
        runCatching {
            standby.pause()
            standby.stop()
            standby.clearMediaItems()
            standby.setMediaItem(targetItem, startOffsetMs.coerceAtLeast(0L))
            standby.volume = 0f
            standby.prepare()
            standby.play()
        }.onFailure {
            return false
        }

        crossfadePreparedTrackKey = "$targetIndex:${targetItem.mediaId}"
        crossfadeActive = true
        crossfadeTargetIndex = targetIndex
        crossfadeStartElapsedMs = SystemClock.elapsedRealtime()
        crossfadeDurationMs = clampedFadeMs
        crossfadeScheduled = true
        mainHandler.postDelayed(crossfadeTickRunnable, CROSSFADE_TICK_MS)
        return true
    }

    private fun executeSmartSkip(exo: ExoPlayer, delta: Int, instant: Boolean = false) {
        val wasMidMix = crossfadeActive
        val targetIndex = resolveTargetIndexForDelta(exo, delta)
        if (targetIndex == C.INDEX_UNSET) {
            if (delta > 0) {
                cancelCrossfade(resetPrimaryVolume = true)
                extendInfiniteQueueOnEnd(exo)
            }
            return
        }

        if (!instant && smartSkipEnabled && exo.isPlaying && targetIndex != exo.currentMediaItemIndex) {
            // If interrupting an active mix, cue slightly past quiet intros (~4.5s) with a snappy 1.4s fade
            val cueOffsetMs = if (wasMidMix) 4_500L else 0L
            val fadeMs = if (wasMidMix) minOf(dynamicSkipDurationMs, 1_400L) else dynamicSkipDurationMs
            if (startSmoothCrossfadeToIndex(exo, targetIndex, fadeMs, cueOffsetMs)) {
                return
            }
        }

        cancelCrossfade(resetPrimaryVolume = true)
        exo.seekTo(targetIndex, 0L)
        if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
            exo.prepare()
        }
        exo.play()
        persistResumeSnapshot()
        writePlayerStateSnapshot()
        dispatchSystemUiSnapshot()
    }

    private fun scheduleDebouncedSmartSkip(exo: ExoPlayer, step: Int, instant: Boolean = false) {
        if (!instant && smartSkipEnabled && multiSkipMixEnabled && exo.isPlaying && exo.mediaItemCount > 1) {
            pendingSkipDelta += step
            pendingSkipRunnable?.let { mainHandler.removeCallbacks(it) }
            val task = Runnable {
                val delta = pendingSkipDelta
                pendingSkipDelta = 0
                pendingSkipRunnable = null
                if (delta != 0) {
                    executeSmartSkip(exo, delta, instant = false)
                }
            }
            pendingSkipRunnable = task
            mainHandler.postDelayed(task, 240L)
            return
        }
        clearPendingSmartSkip()
        executeSmartSkip(exo, step, instant = instant)
    }

    private fun skipPrevSmart(exo: ExoPlayer, instant: Boolean = false) {
        if (exo.mediaItemCount == 0) {
            resumeLastOrOfflineAsync()
            return
        }
        if (exo.currentPosition > 3_000L || !exo.hasPreviousMediaItem()) {
            clearPendingSmartSkip()
            cancelCrossfade(resetPrimaryVolume = true)
            exo.seekTo(0L)
            writePlayerStateSnapshot()
            dispatchSystemUiSnapshot()
            return
        }
        scheduleDebouncedSmartSkip(exo, -1, instant = instant)
    }

    private fun skipNextOrExtendQueue(exo: ExoPlayer, instant: Boolean = false) {
        if (exo.mediaItemCount == 0) {
            resumeLastOrOfflineAsync()
            return
        }
        if (exo.hasNextMediaItem() || exo.repeatMode == Player.REPEAT_MODE_ALL) {
            scheduleDebouncedSmartSkip(exo, +1, instant = instant)
            return
        }
        clearPendingSmartSkip()
        cancelCrossfade(resetPrimaryVolume = true)
        extendInfiniteQueueOnEnd(exo)
    }

    private fun instantCompletePendingSkip(exo: ExoPlayer) {
        val pendingDelta = pendingSkipDelta
        clearPendingSmartSkip()
        if (crossfadeActive && crossfadeTargetIndex in 0 until exo.mediaItemCount) {
            val targetIdx = crossfadeTargetIndex
            val standbyPosMs = standbyPlayer?.currentPosition?.coerceAtLeast(0L) ?: 0L
            cancelCrossfade(resetPrimaryVolume = true)
            // Preserve the standby deck's live playback position instead of resetting to 0L
            // so interrupting/completing a mix never replays the incoming song from the start.
            exo.seekTo(targetIdx, standbyPosMs)
            if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
                exo.prepare()
            }
            exo.play()
            persistResumeSnapshot()
            writePlayerStateSnapshot()
            dispatchSystemUiSnapshot()
            return
        }
        if (pendingDelta != 0) {
            executeSmartSkip(exo, pendingDelta, instant = true)
        }
    }

    private fun extendInfiniteQueueOnEnd(exo: ExoPlayer) {
        // End-of-queue Next: when Repeat is OFF and Infinite Queue is enabled, fetch similar/random tracks and advance cleanly
        if (exo.repeatMode != Player.REPEAT_MODE_OFF) return
        val currentTrackId = exo.currentMediaItem?.mediaId
            ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
            .orEmpty()
        val existingIds = HashSet<String>(exo.mediaItemCount)
        for (i in 0 until exo.mediaItemCount) {
            existingIds.add(exo.getMediaItemAt(i).mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK))
        }
        val expectedInsertIndex = exo.mediaItemCount
        if (!infiniteQueueFetching.compareAndSet(false, true)) return

        ioExecutor.execute {
            try {
                val creds = loadCredentialsAndDetectChange()
                val infiniteEnabled = infiniteQueueOverride ?: (creds?.infiniteQueue ?: true)
                if (!infiniteEnabled) return@execute
                var candidates = if (creds != null) {
                    if (currentTrackId.isNotEmpty()) {
                        subsonicClient.getSimilarSongs(creds, currentTrackId, count = 16)
                            .ifEmpty { subsonicClient.getRandomSongs(creds, size = 16) }
                    } else {
                        subsonicClient.getRandomSongs(creds, size = 16)
                    }
                } else {
                    emptyList()
                }
                if (candidates.isEmpty()) {
                    candidates = offlineStore.listOfflineSongs().shuffled()
                }
                val fresh = candidates.filter { !existingIds.contains(it.id) }.take(12)
                    .ifEmpty { candidates.take(12) }
                if (fresh.isNotEmpty()) {
                    val items = browseTree.songsToMediaItems(creds, fresh)
                    mainHandler.post {
                        val p = player ?: return@post
                        val insertIdx = p.mediaItemCount.coerceAtLeast(expectedInsertIndex).coerceAtMost(p.mediaItemCount)
                        p.addMediaItems(items)
                        if (insertIdx in 0 until p.mediaItemCount) {
                            p.seekTo(insertIdx, 0L)
                            p.prepare()
                            p.play()
                        } else if (p.hasNextMediaItem()) {
                            p.seekToNextMediaItem()
                            p.prepare()
                            p.play()
                        }
                        persistResumeSnapshot()
                        writePlayerStateSnapshot()
                        dispatchSystemUiSnapshot()
                    }
                }
            } finally {
                infiniteQueueFetching.set(false)
            }
        }
    }

    private fun maybePreloadOrStartCrossfade() {
        val exo = player ?: return
        val standby = standbyPlayer ?: return
        if (crossfadeSec < 0.5f || crossfadeActive) return
        if (!exo.isPlaying || exo.repeatMode == Player.REPEAT_MODE_ONE) return
        val durationMs = exo.duration
        if (durationMs <= 1_500L) return
        val nextIndex = exo.nextMediaItemIndex
        if (nextIndex == C.INDEX_UNSET || nextIndex !in 0 until exo.mediaItemCount) return

        val remainingMs = durationMs - exo.currentPosition
        if (remainingMs <= 0L) return

        val effectiveFadeMs = minOf(
            (crossfadeSec * 1000f).toLong(),
            (durationMs / 3L).coerceAtLeast(500L)
        )
        val nextItem = exo.getMediaItemAt(nextIndex)
        val nextKey = "$nextIndex:${nextItem.mediaId}"

        // Pre-buffer next track on standby deck ahead of the crossfade window
        if (remainingMs <= effectiveFadeMs + CROSSFADE_PRELOAD_LEAD_MS && crossfadePreparedTrackKey != nextKey) {
            crossfadePreparedTrackKey = nextKey
            standby.stop()
            standby.clearMediaItems()
            standby.setMediaItem(nextItem, 0L)
            standby.volume = 0f
            standby.playWhenReady = false
            standby.prepare()
        }

        // Trigger equal-power crossfade once inside the fade window
        if (remainingMs in 300L..effectiveFadeMs) {
            if (crossfadePreparedTrackKey != nextKey) {
                crossfadePreparedTrackKey = nextKey
                standby.stop()
                standby.clearMediaItems()
                standby.setMediaItem(nextItem, 0L)
                standby.prepare()
            }
            standby.volume = 0f
            standby.seekTo(0L)
            standby.play()
            crossfadeActive = true
            crossfadeTargetIndex = nextIndex
            crossfadeStartElapsedMs = SystemClock.elapsedRealtime()
            crossfadeDurationMs = remainingMs.coerceIn(300L, effectiveFadeMs)
            if (!crossfadeScheduled) {
                crossfadeScheduled = true
                mainHandler.postDelayed(crossfadeTickRunnable, CROSSFADE_TICK_MS)
            }
        }
    }

    private fun completeCrossfade(exo: ExoPlayer, standby: ExoPlayer) {
        val targetIndex = crossfadeTargetIndex
        val standbyPosMs = standby.currentPosition.coerceAtLeast(0L)
        mainHandler.removeCallbacks(crossfadeTickRunnable)
        crossfadeScheduled = false
        crossfadeActive = false
        crossfadeTargetIndex = C.INDEX_UNSET
        crossfadePreparedTrackKey = null

        runCatching {
            standby.pause()
            standby.stop()
            standby.clearMediaItems()
            standby.volume = 0f
        }

        if (targetIndex in 0 until exo.mediaItemCount) {
            exo.seekTo(targetIndex, standbyPosMs)
            if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
                exo.prepare()
            }
            exo.play()
        }
        exo.volume = baseTargetVolume
        lastDspPayload?.let { applyAndroidDsp(exo, it) }
        writePlayerStateSnapshot()
    }

    private fun cancelCrossfade(resetPrimaryVolume: Boolean) {
        mainHandler.removeCallbacks(crossfadeTickRunnable)
        crossfadeScheduled = false
        val wasActive = crossfadeActive
        crossfadeActive = false
        crossfadeTargetIndex = C.INDEX_UNSET
        crossfadePreparedTrackKey = null
        standbyPlayer?.let { standby ->
            runCatching {
                standby.pause()
                standby.stop()
                standby.clearMediaItems()
                standby.volume = 0f
            }
        }
        if (resetPrimaryVolume && wasActive) {
            player?.volume = baseTargetVolume
        }
    }

    private fun pollPhoneCommand() {
        val exo = player ?: return
        val commands = stateStore.drainPendingCommands()
        if (commands.isEmpty()) return
        lastActivityElapsedMs = SystemClock.elapsedRealtime()
        for (obj in commands) {
            try {
                handlePhoneCommand(exo, obj)
            } catch (_: Exception) {
                // ignore transient command errors
            }
        }
        writePlayerStateSnapshot()
    }

    private fun handlePhoneCommand(exo: ExoPlayer, obj: JSONObject) {
        when (obj.optString("action")) {
            "play_queue" -> {
                cancelCrossfade(resetPrimaryVolume = true)
                applyQueueCommand(exo, obj, autoPlay = true)
            }
            "sync_queue" -> {
                // Only skip sync_queue if ExoPlayer is actively playing audio; if paused/idle,
                // always adopt Gamify's latest active queue, track index, and playback position.
                if (obj.optBoolean("onlyIfIdle", false) && exo.isPlaying) {
                    return
                }
                cancelCrossfade(resetPrimaryVolume = true)
                applyQueueCommand(exo, obj, autoPlay = false)
            }
            "play" -> {
                // Cold-Start Play: if queue is empty, load resume snapshot + credentials instead of no-op
                if (exo.mediaItemCount == 0) {
                    resumeLastOrOfflineAsync()
                } else {
                    if (exo.playbackState == Player.STATE_IDLE || exo.playbackState == Player.STATE_ENDED) {
                        exo.prepare()
                    }
                    exo.play()
                }
            }
            "pause" -> {
                cancelCrossfade(resetPrimaryVolume = true)
                exo.pause()
            }
            "next" -> {
                skipNextOrExtendQueue(exo, instant = obj.optBoolean("instant", false))
            }
            "prev" -> {
                skipPrevSmart(exo, instant = obj.optBoolean("instant", false))
            }
            "instant_skip" -> {
                instantCompletePendingSkip(exo)
            }
            "seek" -> {
                cancelCrossfade(resetPrimaryVolume = true)
                val posMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L)
                exo.seekTo(posMs)
            }
            "shuffle" -> {
                exo.shuffleModeEnabled = obj.optBoolean("enabled", false)
                refreshCustomLayout()
            }
            "repeat" -> {
                exo.repeatMode = parseRepeatMode(obj.optString("mode", "off"))
                refreshCustomLayout()
            }
            "set_automix" -> {
                crossfadeSec = obj.optDouble("crossfadeSec", 0.0).toFloat().coerceIn(0f, 30f)
                if (obj.has("infiniteQueue")) {
                    infiniteQueueOverride = obj.optBoolean("infiniteQueue", true)
                }
                if (obj.has("smartSkipEnabled")) {
                    smartSkipEnabled = obj.optBoolean("smartSkipEnabled", true)
                }
                if (obj.has("dynamicSkipDurationSec")) {
                    val sec = obj.optDouble("dynamicSkipDurationSec", 2.5).coerceIn(0.5, 10.0)
                    dynamicSkipDurationMs = (sec * 1000.0).toLong()
                }
                if (obj.has("queueClickMixEnabled")) {
                    queueClickMixEnabled = obj.optBoolean("queueClickMixEnabled", true)
                }
                if (obj.has("multiSkipMixEnabled")) {
                    multiSkipMixEnabled = obj.optBoolean("multiSkipMixEnabled", true)
                }
                if (crossfadeSec < 0.5f && !smartSkipEnabled) {
                    cancelCrossfade(resetPrimaryVolume = true)
                }
            }
            "toggle_favorite" -> {
                val trackId = obj.optString("trackId", "").ifBlank {
                    exo.currentMediaItem?.mediaId?.removePrefix(AutoBrowseTree.PREFIX_TRACK).orEmpty()
                }
                if (trackId.isNotEmpty()) {
                    val starred = if (obj.has("starred")) {
                        obj.optBoolean("starred", true)
                    } else {
                        !stateStore.isStarred(trackId)
                    }
                    stateStore.setStarred(trackId, starred)
                    refreshCustomLayout()
                }
            }
            "sync_starred" -> {
                val arr = obj.optJSONArray("trackIds")
                if (arr != null) {
                    val ids = ArrayList<String>(arr.length())
                    for (i in 0 until arr.length()) {
                        val id = arr.optString(i, "")
                        if (id.isNotBlank()) ids.add(id)
                    }
                    stateStore.replaceStarredIds(ids)
                    refreshCustomLayout()
                }
            }
            "queue_jump" -> {
                clearPendingSmartSkip()
                val index = obj.optInt("index", -1)
                if (index in 0 until exo.mediaItemCount) {
                    if (queueClickMixEnabled && exo.isPlaying && index != exo.currentMediaItemIndex) {
                        if (startSmoothCrossfadeToIndex(exo, index, dynamicSkipDurationMs, 0L)) {
                            return
                        }
                    }
                    cancelCrossfade(resetPrimaryVolume = true)
                    exo.seekTo(index, 0L)
                    exo.prepare()
                    exo.play()
                }
            }
            "start_radio" -> {
                startRadioForCurrentTrack()
            }
            "set_dsp" -> {
                applyAndroidDsp(exo, obj)
            }
            "enqueue_offline_sync" -> {
                val tracksArr = obj.optJSONArray("tracks")
                val wifiOnly = obj.optBoolean("wifiOnly", true)
                val origin = obj.optString("origin", "manual").ifBlank { "manual" }
                val maxQuotaBytes = obj.optLong("maxQuotaBytes", 0L)
                if (tracksArr != null && tracksArr.length() > 0) {
                    OfflineSyncWorker.enqueue(
                        applicationContext,
                        tracksArr.toString(),
                        wifiOnly,
                        origin,
                        maxQuotaBytes
                    )
                }
            }
            "clear_session" -> {
                cancelCrossfade(resetPrimaryVolume = false)
                exo.stop()
                exo.clearMediaItems()
                scrobbleTracker.reset()
                subsonicClient.clearCache()
                browseTree.clearCaches()
                searchCache.clear()
                stateStore.clearSessionFiles()
                refreshCustomLayout()
            }
        }
    }

    private fun applyQueueCommand(exo: ExoPlayer, obj: JSONObject, autoPlay: Boolean) {
        val arr = obj.optJSONArray("tracks") ?: return
        val startIndex = obj.optInt("startIndex", 0)
        val positionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L)
        val creds = loadCredentialsAndDetectChange()
        val mediaItems = ArrayList<MediaItem>(arr.length())
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            val id = t.optString("id")
            if (id.isEmpty()) continue
            val title = t.optString("title", "Unknown Track")
            val artist = t.optString("artist", "Unknown Artist")
            val album = t.optString("album", "")
            val durationSec = t.optInt("durationSecs", 0).coerceAtLeast(0)
            val starred = t.optBoolean("starred", false)
            if (starred) stateStore.setStarred(id, true)
            // Prefer locally downloaded offline audio file over remote stream URL
            var streamUrl = offlineStore.getLocalFileUri(id) ?: t.optString("streamUrl", "")
            var coverUrl = t.optString("coverUrl", "")
            if (streamUrl.isEmpty() && creds != null) {
                streamUrl = subsonicClient.buildStreamUrl(creds, id)
            }
            if (coverUrl.isEmpty() || GamifyArtworkContentProvider.containsSubsonicCredentials(coverUrl)) {
                coverUrl = if (creds != null) {
                    GamifyArtworkContentProvider.buildUri(packageName, id, 512).orEmpty()
                } else {
                    ""
                }
            }
            if (streamUrl.isEmpty()) continue
            val extras = Bundle().apply {
                putString(AutoBrowseTree.EXTRA_COVER_ART_ID, id)
                putInt(AutoBrowseTree.EXTRA_DURATION_SEC, durationSec)
                putBoolean(AutoBrowseTree.EXTRA_IS_STARRED, starred || stateStore.isStarred(id))
            }
            val metaBuilder = MediaMetadata.Builder()
                .setTitle(title)
                .setArtist(artist)
                .setAlbumTitle(album)
                .setIsBrowsable(false)
                .setIsPlayable(true)
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                .setExtras(extras)
            if (durationSec > 0) {
                metaBuilder.setDurationMs(durationSec * 1000L)
            }
            val resolvedArtworkUri = resolveAutoArtworkUri(coverUrl, id)
            if (resolvedArtworkUri != null) {
                metaBuilder.setArtworkUri(resolvedArtworkUri)
                grantArtworkUriReadPermissions(resolvedArtworkUri)
            }
            val cachedArt = if (id.isNotEmpty() && resolvedArtworkUri != null) {
                artworkCache.resolveCachedArtwork(id, resolvedArtworkUri.toString())
            } else {
                null
            }
            val cachedFile = cachedArt?.filePath?.let { java.io.File(it) }
            if (cachedFile != null && cachedFile.exists() && cachedFile.length() in 128L..(512L * 1024L)) {
                runCatching {
                    metaBuilder.setArtworkData(
                        cachedFile.readBytes(),
                        MediaMetadata.PICTURE_TYPE_FRONT_COVER
                    )
                }
            }
            val mediaId = "${AutoBrowseTree.PREFIX_TRACK}$id"
            val mi = MediaItem.Builder()
                .setMediaId(mediaId)
                .setUri(Uri.parse(streamUrl))
                .setMediaMetadata(metaBuilder.build())
                .build()
            mediaItems.add(mi)
        }
        if (obj.has("shuffle")) {
            exo.shuffleModeEnabled = obj.optBoolean("shuffle", false)
        }
        if (obj.has("repeatMode")) {
            exo.repeatMode = parseRepeatMode(obj.optString("repeatMode", "off"))
        }
        if (mediaItems.isNotEmpty()) {
            val safeIdx = startIndex.coerceIn(0, mediaItems.size - 1)
            exo.setMediaItems(mediaItems, safeIdx, positionMs)
            exo.prepare()
            if (autoPlay) {
                exo.play()
            }
            persistResumeSnapshot()
            refreshCustomLayout()
        }
    }

    private fun captureLivePlayerQueueOnMain(
        pollPendingFirst: Boolean = false
    ): MediaSession.MediaItemsWithStartPosition? {
        var result: MediaSession.MediaItemsWithStartPosition? = null
        val latch = CountDownLatch(1)
        val task = Runnable {
            try {
                if (pollPendingFirst) {
                    pollPhoneCommand()
                }
                val exo = player
                if (exo != null && exo.mediaItemCount > 0) {
                    val items = ArrayList<MediaItem>(exo.mediaItemCount)
                    for (i in 0 until exo.mediaItemCount) {
                        items.add(exo.getMediaItemAt(i))
                    }
                    val idx = exo.currentMediaItemIndex.coerceIn(0, items.size - 1)
                    val pos = exo.currentPosition.coerceAtLeast(0L)
                    result = MediaSession.MediaItemsWithStartPosition(items, idx, pos)
                }
            } finally {
                latch.countDown()
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run()
        } else {
            mainHandler.post(task)
            runCatching { latch.await(500, TimeUnit.MILLISECONDS) }
        }
        return result
    }

    private fun applyAndroidDsp(exo: ExoPlayer, obj: JSONObject) {
        lastDspPayload = obj
        val speed = obj.optDouble("playbackSpeed", 1.0).toFloat().coerceIn(0.5f, 2.0f)
        runCatching { exo.setPlaybackSpeed(speed) }
        runCatching { standbyPlayer?.setPlaybackSpeed(speed) }

        val eqEnabled = obj.optBoolean("enabled", false)
        val preampDb = obj.optDouble("preampDb", 0.0).toFloat().coerceIn(-12f, 12f)
        val bandsArr = obj.optJSONArray("bands")
        val tenBandDb = FloatArray(10) { i ->
            if (bandsArr != null && i < bandsArr.length()) {
                bandsArr.optDouble(i, 0.0).toFloat().coerceIn(-12f, 12f)
            } else {
                0f
            }
        }

        val sessionId = exo.audioSessionId
        if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) {
            return
        }

        if (attachedAudioSessionId != sessionId) {
            runCatching { androidEqualizer?.release() }
            runCatching { loudnessEnhancer?.release() }
            runCatching { androidVisualizer?.release() }
            androidEqualizer = null
            loudnessEnhancer = null
            androidVisualizer = null
            attachedAudioSessionId = sessionId
            attachAndroidVisualizer(sessionId)
        }

        // Apply native Android hardware-accelerated Equalizer mapped from Gamify's 10-band EQ
        runCatching {
            val eq = androidEqualizer ?: Equalizer(0, sessionId).also { androidEqualizer = it }
            eq.enabled = eqEnabled
            if (eqEnabled) {
                val range = eq.bandLevelRange
                val minMb = range[0].toInt()
                val maxMb = range[1].toInt()
                val gamifyHz = intArrayOf(32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000)
                val bandCount = eq.numberOfBands.toInt()
                for (b in 0 until bandCount) {
                    val centerHz = eq.getCenterFreq(b.toShort()) / 1000
                    var bestIdx = 0
                    var bestDist = Int.MAX_VALUE
                    for (g in gamifyHz.indices) {
                        val dist = kotlin.math.abs(gamifyHz[g] - centerHz)
                        if (dist < bestDist) {
                            bestDist = dist
                            bestIdx = g
                        }
                    }
                    val targetMb = (tenBandDb[bestIdx] * 100f).toInt().coerceIn(minMb, maxMb)
                    eq.setBandLevel(b.toShort(), targetMb.toShort())
                }
            }
        }

        // Combine Preamp + ReplayGain (with peak clipping prevention) into LoudnessEnhancer / ExoPlayer volume
        runCatching {
            val rgDb = obj.optDouble("replayGainDb", 0.0).toFloat().coerceIn(-18f, 12f)
            val rgPeak = obj.optDouble("replayGainPeak", 0.0).toFloat()
            val eqPreamp = if (eqEnabled) preampDb else 0f
            var combinedDb = eqPreamp + rgDb
            if (rgPeak > 0f) {
                val maxLinear = (0.99f / rgPeak).coerceAtLeast(0.05f)
                val maxDb = (20.0 * kotlin.math.log10(maxLinear.toDouble())).toFloat()
                if (combinedDb > maxDb) {
                    combinedDb = maxDb
                }
            }
            if (combinedDb > 0.1f) {
                val enhancer = loudnessEnhancer ?: LoudnessEnhancer(sessionId).also { loudnessEnhancer = it }
                enhancer.setTargetGain((combinedDb * 100f).toInt().coerceIn(0, 1200))
                enhancer.enabled = true
                baseTargetVolume = 1.0f
                if (!crossfadeActive) {
                    exo.volume = baseTargetVolume
                }
            } else {
                loudnessEnhancer?.enabled = false
                if (combinedDb < -0.1f) {
                    val linear = Math.pow(10.0, (combinedDb / 20.0)).toFloat().coerceIn(0.12f, 1.0f)
                    baseTargetVolume = linear
                } else {
                    baseTargetVolume = 1.0f
                }
                if (!crossfadeActive) {
                    exo.volume = baseTargetVolume
                }
            }
        }
    }

    /**
     * Attaches Android's hardware `Visualizer` API to ExoPlayer's audio session to stream
     * real 32-band logarithmic FFT spectrum frames to the WebView visualizer.
     * Gracefully no-ops if RECORD_AUDIO permission is not granted.
     */
    private fun attachAndroidVisualizer(sessionId: Int) {
        if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) return
        runCatching {
            val vis = Visualizer(sessionId)
            val range = Visualizer.getCaptureSizeRange()
            val captureSize = 256.coerceIn(range[0], range[1])
            vis.captureSize = captureSize
            val maxRate = Visualizer.getMaxCaptureRate()
            val targetRate = (maxRate / 2).coerceIn(10_000, maxRate)
            val bandCount = 32
            val smoothed = FloatArray(bandCount)
            vis.setDataCaptureListener(
                object : Visualizer.OnDataCaptureListener {
                    override fun onWaveFormDataCapture(
                        visualizer: Visualizer?,
                        waveform: ByteArray?,
                        samplingRate: Int
                    ) = Unit

                    override fun onFftDataCapture(
                        visualizer: Visualizer?,
                        fft: ByteArray?,
                        samplingRate: Int
                    ) {
                        if (fft == null || fft.size < 4) return
                        val numBins = fft.size / 2
                        val maxBin = (numBins - 1).coerceAtLeast(1).toDouble()
                        val sb = StringBuilder(128)
                        for (b in 0 until bandCount) {
                            val t0 = b.toDouble() / bandCount
                            val t1 = (b + 1).toDouble() / bandCount
                            val b0 = Math.pow(maxBin, t0).toInt().coerceIn(1, numBins - 1)
                            val b1 = Math.pow(maxBin, t1).toInt().coerceIn(b0, numBins - 1)
                            var peak = 0.0
                            for (k in b0..b1) {
                                val re = fft[k * 2].toDouble()
                                val im = fft[k * 2 + 1].toDouble()
                                val mag = kotlin.math.hypot(re, im) / 128.0
                                if (mag > peak) peak = mag
                            }
                            val db = 20.0 * kotlin.math.log10(peak.coerceAtLeast(1e-5))
                            val norm = ((db + 58.0) / 54.0).toFloat().coerceIn(0f, 1f)
                            val prev = smoothed[b]
                            val next = if (norm > prev) prev * 0.25f + norm * 0.75f else prev * 0.68f + norm * 0.32f
                            smoothed[b] = next
                            val u8 = (next * 255f).toInt().coerceIn(0, 255)
                            if (b > 0) sb.append(',')
                            sb.append(u8)
                        }
                        latestFftCsv = sb.toString()
                        latestFftUpdatedMs = SystemClock.elapsedRealtime()
                    }
                },
                targetRate,
                false,
                true
            )
            vis.enabled = true
            androidVisualizer = vis
        }
    }

    private fun startRadioForCurrentTrack() {
        val exo = player ?: return
        val currentTrackId = exo.currentMediaItem?.mediaId
            ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
            .orEmpty()
        if (currentTrackId.isEmpty()) return

        val existingIds = HashSet<String>(exo.mediaItemCount)
        for (i in 0 until exo.mediaItemCount) {
            existingIds.add(exo.getMediaItemAt(i).mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK))
        }

        ioExecutor.execute {
            val creds = loadCredentialsAndDetectChange()
            var similar = if (creds != null) {
                subsonicClient.getSimilarSongs(creds, currentTrackId, count = 20)
                    .ifEmpty { subsonicClient.getRandomSongs(creds, size = 20) }
            } else {
                emptyList()
            }
            if (similar.isEmpty()) {
                similar = offlineStore.listOfflineSongs().shuffled()
            }
            val fresh = similar.filter { !existingIds.contains(it.id) }
            if (fresh.isNotEmpty()) {
                val items = browseTree.songsToMediaItems(creds, fresh)
                mainHandler.post {
                    player?.addMediaItems(items)
                    persistResumeSnapshot()
                }
            }
        }
    }

    private fun persistResumeSnapshot() {
        val exo = player ?: return
        val count = exo.mediaItemCount
        if (count <= 0) return
        val currentIndex = exo.currentMediaItemIndex.coerceIn(0, count - 1)
        val start = (currentIndex - 10).coerceAtLeast(0)
        val end = (start + PlaybackStateStore.MAX_RESUME_TRACKS).coerceAtMost(count)
        val entries = ArrayList<ResumeTrackEntry>(end - start)
        for (i in start until end) {
            val mi = exo.getMediaItemAt(i)
            val meta = mi.mediaMetadata
            val id = mi.mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK)
            if (id.isBlank()) continue
            val coverArt = meta.extras?.getString(AutoBrowseTree.EXTRA_COVER_ART_ID) ?: id
            val durationSec = meta.extras?.getInt(AutoBrowseTree.EXTRA_DURATION_SEC, 0) ?: 0
            entries.add(
                ResumeTrackEntry(
                    id = id,
                    title = meta.title?.toString() ?: "Unknown Track",
                    artist = meta.artist?.toString() ?: "Unknown Artist",
                    album = meta.albumTitle?.toString() ?: "",
                    coverArt = coverArt,
                    durationSec = durationSec
                )
            )
        }
        if (entries.isEmpty()) return
        stateStore.saveResumeSnapshot(
            ResumeSnapshot(
                tracks = entries,
                currentIndex = (currentIndex - start).coerceIn(0, entries.size - 1),
                positionMs = exo.currentPosition.coerceAtLeast(0L),
                shuffleEnabled = exo.shuffleModeEnabled,
                repeatMode = exo.repeatMode,
                updatedAtMs = System.currentTimeMillis()
            )
        )
    }

    private fun writePlayerStateSnapshot() {
        val exo = player ?: return
        val current = exo.currentMediaItem ?: return
        val meta = current.mediaMetadata
        val trackId = current.mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK)
        val durMs = exo.duration
        val posMs = exo.currentPosition.coerceAtLeast(0L)
        val queueIds = ArrayList<String>(minOf(exo.mediaItemCount, 50))
        for (i in 0 until minOf(exo.mediaItemCount, 50)) {
            queueIds.add(exo.getMediaItemAt(i).mediaId.removePrefix(AutoBrowseTree.PREFIX_TRACK))
        }
        val snapshot = PlayerStateSnapshot(
            trackId = trackId,
            title = meta.title?.toString() ?: "",
            artist = meta.artist?.toString() ?: "",
            album = meta.albumTitle?.toString() ?: "",
            coverUrl = meta.artworkUri?.toString() ?: "",
            isPlaying = exo.isPlaying,
            positionSec = posMs / 1000.0,
            durationSec = if (durMs > 0L) durMs / 1000.0 else 0.0,
            queueIndex = exo.currentMediaItemIndex,
            queueSize = exo.mediaItemCount,
            shuffle = exo.shuffleModeEnabled,
            repeatMode = formatRepeatMode(exo.repeatMode),
            isStarred = stateStore.isStarred(trackId),
            queueTrackIds = queueIds,
            errorMessage = lastErrorMessage,
            updatedAtMs = System.currentTimeMillis()
        )
        stateStore.writePlayerState(snapshot)
        runCatching {
            val stateObj = JSONObject().apply {
                put("trackId", snapshot.trackId)
                put("title", snapshot.title)
                put("artist", snapshot.artist)
                put("album", snapshot.album)
                put("coverUrl", snapshot.coverUrl)
                put("isPlaying", snapshot.isPlaying)
                put("positionSec", snapshot.positionSec)
                put("durationSec", snapshot.durationSec)
                put("queueIndex", snapshot.queueIndex)
                put("queueSize", snapshot.queueSize)
                put("shuffle", snapshot.shuffle)
                put("repeatMode", snapshot.repeatMode)
                put("isStarred", snapshot.isStarred)
                put("queueTrackIds", JSONArray(snapshot.queueTrackIds))
                if (snapshot.errorMessage != null) {
                    put("errorMessage", snapshot.errorMessage)
                }
                put("updatedAtMs", snapshot.updatedAtMs)
            }
            GamifyAutoBridge.emitState(stateObj.toString())
        }
    }

    private fun parseRepeatMode(mode: String): Int = when (mode.lowercase()) {
        "one" -> Player.REPEAT_MODE_ONE
        "all" -> Player.REPEAT_MODE_ALL
        else -> Player.REPEAT_MODE_OFF
    }

    private fun formatRepeatMode(mode: Int): String = when (mode) {
        Player.REPEAT_MODE_ONE -> "one"
        Player.REPEAT_MODE_ALL -> "all"
        else -> "off"
    }

    private fun resolveAutoArtworkUri(rawCoverUrl: String, fallbackTrackId: String): Uri? {
        val trimmed = rawCoverUrl.trim()
        if (trimmed.startsWith("content://")) {
            return runCatching { Uri.parse(trimmed) }.getOrNull()
        }
        if (trimmed.isNotEmpty()) {
            // Rewrite Subsonic getCoverArt URLs to our local ContentProvider URI so Android Auto
            // never hits cleartext HTTP blocks or credential leaks.
            val parsed = runCatching { Uri.parse(trimmed) }.getOrNull()
            val coverId = parsed?.getQueryParameter("id")?.trim().orEmpty()
            if (coverId.isNotEmpty()) {
                val proxy = GamifyArtworkContentProvider.buildUri(packageName, coverId)
                if (!proxy.isNullOrBlank()) {
                    return runCatching { Uri.parse(proxy) }.getOrNull()
                }
            }
            if (parsed != null && !GamifyArtworkContentProvider.containsSubsonicCredentials(trimmed)) {
                return parsed
            }
        }
        if (fallbackTrackId.isNotBlank()) {
            val proxy = GamifyArtworkContentProvider.buildUri(packageName, fallbackTrackId)
            if (!proxy.isNullOrBlank()) {
                return runCatching { Uri.parse(proxy) }.getOrNull()
            }
        }
        return null
    }

    private fun grantArtworkUriReadPermissions(uri: Uri) {
        if (uri.scheme != "content") return
        val targets = linkedSetOf(
            "com.google.android.projection.gearhead",
            "com.google.android.gms",
            "com.android.systemui"
        )
        targets.addAll(TRUSTED_CONTROLLER_PACKAGES)
        for (pkg in targets) {
            if (pkg.isBlank() || pkg == packageName) continue
            runCatching {
                grantUriPermission(pkg, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
    }

    private fun isTrustedMediaController(controller: MediaSession.ControllerInfo): Boolean {
        val pkg = controller.packageName
        if (pkg == packageName) return true
        if (controller.isTrusted) return true
        return pkg in TRUSTED_CONTROLLER_PACKAGES
    }

    private inner class LibraryCallback : MediaLibrarySession.Callback {

        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo
        ): MediaSession.ConnectionResult {
            if (!isTrustedMediaController(controller)) {
                return MediaSession.ConnectionResult.reject()
            }
            val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS
                .buildUpon()
                .add(SessionCommand(CMD_TOGGLE_FAVORITE, Bundle.EMPTY))
                .add(SessionCommand(CMD_TOGGLE_SHUFFLE, Bundle.EMPTY))
                .add(SessionCommand(CMD_CYCLE_REPEAT, Bundle.EMPTY))
                .add(SessionCommand(CMD_START_RADIO, Bundle.EMPTY))
                .build()

            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(sessionCommands)
                .setAvailablePlayerCommands(MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS)
                .setCustomLayout(player?.let { buildCustomLayout(it) } ?: ImmutableList.of())
                .build()
        }

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?
        ): ListenableFuture<LibraryResult<MediaItem>> {
            val isRecent = params?.isRecent == true
            val isSuggested = !isRecent && params?.isSuggested == true
            val root = browseTree.buildRootItem(isRecent = isRecent, isSuggested = isSuggested)
            val resultParams = LibraryParams.Builder()
                .setRecent(isRecent)
                .setSuggested(isSuggested)
                .setExtras(root.mediaMetadata.extras ?: Bundle.EMPTY)
                .build()
            return Futures.immediateFuture(LibraryResult.ofItem(root, resultParams))
        }

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            if (parentId == AutoBrowseTree.ROOT_ID) {
                val tabs = AutoBrowseTree.paginate(browseTree.getTopLevelTabs(), page, pageSize)
                return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(tabs), params))
            }

            return ioExecutor.submit<LibraryResult<ImmutableList<MediaItem>>> {
                val creds = loadCredentialsAndDetectChange()
                val items = browseTree.getChildren(parentId, creds)
                val paged = AutoBrowseTree.paginate(items, page, pageSize)
                LibraryResult.ofItemList(ImmutableList.copyOf(paged), params)
            }
        }

        override fun onGetItem(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            mediaId: String
        ): ListenableFuture<LibraryResult<MediaItem>> {
            return ioExecutor.submit<LibraryResult<MediaItem>> {
                val creds = loadCredentialsAndDetectChange()
                val item = browseTree.getItem(mediaId, creds)
                if (item != null) {
                    LibraryResult.ofItem(item, null)
                } else {
                    LibraryResult.ofError(SessionResult.RESULT_ERROR_BAD_VALUE)
                }
            }
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?
        ): ListenableFuture<LibraryResult<Void>> {
            return ioExecutor.submit<LibraryResult<Void>> {
                val creds = loadCredentialsAndDetectChange()
                val results = browseTree.search(creds, query)
                searchCache[query] = results
                session.notifySearchResultChanged(browser, query, results.size, params)
                LibraryResult.ofVoid(params)
            }
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            val all = searchCache[query].orEmpty()
            val paged = AutoBrowseTree.paginate(all, page, pageSize)
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(paged), params))
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>
        ): ListenableFuture<MutableList<MediaItem>> {
            // Handle Google Assistant voice command passed via RequestMetadata
            if (mediaItems.size == 1 && isVoiceSearchRequest(mediaItems[0])) {
                val req = mediaItems[0].requestMetadata
                return ioExecutor.submit<MutableList<MediaItem>> {
                    val creds = loadCredentialsAndDetectChange() ?: return@submit mutableListOf()
                    val resolved = voiceResolver.resolve(creds, req)
                    resolved?.items?.toMutableList() ?: mutableListOf()
                }
            }
            val resolved = mediaItems.map { item ->
                browseTree.getCachedItem(item.mediaId) ?: item
            }.toMutableList()
            return Futures.immediateFuture(resolved)
        }

        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            // 1. Google Assistant voice search ("Hey Google, play X on Gamify")
            if (mediaItems.size == 1 && isVoiceSearchRequest(mediaItems[0])) {
                val req = mediaItems[0].requestMetadata
                return ioExecutor.submit<MediaSession.MediaItemsWithStartPosition> {
                    val creds = loadCredentialsAndDetectChange()
                        ?: return@submit MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                    val resolved = voiceResolver.resolve(creds, req)
                        ?: return@submit MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                    resolved.enableShuffle?.let { shuf ->
                        mainHandler.post { player?.shuffleModeEnabled = shuf }
                    }
                    MediaSession.MediaItemsWithStartPosition(
                        resolved.items,
                        resolved.startIndex,
                        resolved.startPositionMs
                    )
                }
            }

            // 2. Instant-play action items (Shuffle Favorites, Discover Mix, Shuffle Album/Playlist/Genre, Artist Top Songs)
            if (mediaItems.size == 1 && mediaItems[0].mediaId.startsWith("action:")) {
                val actionId = mediaItems[0].mediaId
                return ioExecutor.submit<MediaSession.MediaItemsWithStartPosition> {
                    val creds = loadCredentialsAndDetectChange()
                        ?: return@submit MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                    val resolved = browseTree.resolvePlayableAction(creds, actionId)
                        ?: return@submit MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                    resolved.enableShuffle?.let { shuf ->
                        mainHandler.post { player?.shuffleModeEnabled = shuf }
                    }
                    MediaSession.MediaItemsWithStartPosition(
                        resolved.items,
                        resolved.startIndex,
                        resolved.startPositionMs
                    )
                }
            }

            // 3. Single song tapped inside Album / Playlist / Favorites / Genre / Search -> load full context queue
            if (mediaItems.size == 1) {
                val requestedId = mediaItems[0].mediaId
                val contextList = browseTree.getContextQueueForTrack(requestedId)
                if (!contextList.isNullOrEmpty()) {
                    val idx = contextList.indexOfFirst { it.mediaId == requestedId }.coerceAtLeast(0)
                    return Futures.immediateFuture(
                        MediaSession.MediaItemsWithStartPosition(contextList, idx, startPositionMs)
                    )
                }
                // Preserve live queue or resume snapshot if user tapped the Continue Listening / Resume item
                val liveQueue = captureLivePlayerQueueOnMain(pollPendingFirst = true)
                if (liveQueue != null) {
                    val liveIdx = liveQueue.mediaItems.indexOfFirst { it.mediaId == requestedId }
                    if (liveIdx >= 0) {
                        val pos = if (startPositionMs != C.TIME_UNSET && startPositionMs > 0L) {
                            startPositionMs
                        } else if (liveIdx == liveQueue.startIndex) {
                            liveQueue.startPositionMs
                        } else {
                            0L
                        }
                        return Futures.immediateFuture(
                            MediaSession.MediaItemsWithStartPosition(liveQueue.mediaItems, liveIdx, pos)
                        )
                    }
                }
            }

            // 4. General resolution from item cache
            val resolved = mediaItems.map { item ->
                browseTree.getCachedItem(item.mediaId) ?: item
            }
            val safeStart = if (startIndex in resolved.indices) startIndex else 0
            return Futures.immediateFuture(
                MediaSession.MediaItemsWithStartPosition(resolved, safeStart, startPositionMs)
            )
        }

        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            return ioExecutor.submit<MediaSession.MediaItemsWithStartPosition> {
                // First preserve any queue already loaded or playing on the phone (or pending phone sync command)
                val live = captureLivePlayerQueueOnMain(pollPendingFirst = true)
                if (live != null && live.mediaItems.isNotEmpty()) {
                    return@submit live
                }

                val creds = loadCredentialsAndDetectChange()
                    ?: return@submit MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
                val snap = stateStore.loadResumeSnapshot()
                if (snap != null && snap.tracks.isNotEmpty()) {
                    val items = snap.tracks.map { browseTree.resumeEntryToMediaItem(creds, it) }
                    val safeIndex = snap.currentIndex.coerceIn(0, items.size - 1)
                    val safePosMs = snap.positionMs.coerceAtLeast(0L)
                    mainHandler.post {
                        player?.shuffleModeEnabled = snap.shuffleEnabled
                        player?.repeatMode = snap.repeatMode
                        refreshCustomLayout()
                    }
                    return@submit MediaSession.MediaItemsWithStartPosition(
                        items,
                        safeIndex,
                        safePosMs
                    )
                }
                // Never hijack playback with shuffled favorites when no active queue exists
                MediaSession.MediaItemsWithStartPosition(emptyList(), 0, 0L)
            }
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle
        ): ListenableFuture<SessionResult> {
            val exo = player ?: return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_UNKNOWN))
            return when (customCommand.customAction) {
                CMD_TOGGLE_SHUFFLE -> {
                    exo.shuffleModeEnabled = !exo.shuffleModeEnabled
                    refreshCustomLayout()
                    writePlayerStateSnapshot()
                    Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
                CMD_CYCLE_REPEAT -> {
                    exo.repeatMode = when (exo.repeatMode) {
                        Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
                        Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                        else -> Player.REPEAT_MODE_OFF
                    }
                    refreshCustomLayout()
                    writePlayerStateSnapshot()
                    Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
                CMD_TOGGLE_FAVORITE -> {
                    val trackId = exo.currentMediaItem?.mediaId
                        ?.removePrefix(AutoBrowseTree.PREFIX_TRACK)
                        .orEmpty()
                    if (trackId.isEmpty()) {
                        return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                    }
                    val nextStarred = !stateStore.isStarred(trackId)
                    stateStore.setStarred(trackId, nextStarred)
                    refreshCustomLayout()
                    writePlayerStateSnapshot()
                    dispatchSystemUiSnapshot()
                    ioExecutor.submit<SessionResult> {
                        val creds = loadCredentialsAndDetectChange()
                            ?: return@submit SessionResult(SessionResult.RESULT_ERROR_SESSION_AUTHENTICATION_EXPIRED)
                        val ok = subsonicClient.setStarred(creds, trackId, nextStarred)
                        if (!ok) {
                            // Revert optimistic toggle if server call failed
                            stateStore.setStarred(trackId, !nextStarred)
                            mainHandler.post {
                                refreshCustomLayout()
                                writePlayerStateSnapshot()
                            }
                            SessionResult(SessionResult.RESULT_ERROR_IO)
                        } else {
                            mediaLibrarySession?.notifyChildrenChanged(AutoBrowseTree.TAB_FAVORITES, 0, null)
                            SessionResult(SessionResult.RESULT_SUCCESS)
                        }
                    }
                }
                CMD_START_RADIO -> {
                    startRadioForCurrentTrack()
                    Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
                else -> Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_NOT_SUPPORTED))
            }
        }

        private fun isVoiceSearchRequest(item: MediaItem): Boolean {
            if (item.mediaId.isNotBlank() && item.localConfiguration != null) return false
            val req = item.requestMetadata
            return !req.searchQuery.isNullOrBlank() ||
                (req.extras != null && !req.extras!!.isEmpty) ||
                (item.mediaId.isBlank() && item.localConfiguration == null)
        }
    }
}
