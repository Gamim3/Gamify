package dev.emify.client.systemui

import dev.emify.client.BuildConfig
import org.json.JSONArray
import org.json.JSONObject

/**
 * Flavor-safe action and deep-link contracts shared across Home Screen Widgets,
 * Quick Settings Tile, App Shortcuts, Picture-in-Picture RemoteActions, and
 * GamifyMediaLibraryService.
 *
 * All action strings derive from [BuildConfig.APPLICATION_ID] so Gamify Full
 * (`dev.emify.client`) and Gamify Lite (`dev.emify.lite`) never collide.
 */
object SystemUiActions {
    private val prefix: String
        get() = BuildConfig.APPLICATION_ID

    val ACTION_PLAY_PAUSE: String get() = "$prefix.action.SYSTEM_PLAY_PAUSE"
    val ACTION_SKIP_NEXT: String get() = "$prefix.action.SYSTEM_SKIP_NEXT"
    val ACTION_SKIP_PREV: String get() = "$prefix.action.SYSTEM_SKIP_PREV"
    val ACTION_TOGGLE_FAVORITE: String get() = "$prefix.action.SYSTEM_TOGGLE_FAVORITE"
    val ACTION_TOGGLE_SHUFFLE: String get() = "$prefix.action.SYSTEM_TOGGLE_SHUFFLE"
    val ACTION_CYCLE_REPEAT: String get() = "$prefix.action.SYSTEM_CYCLE_REPEAT"
    val ACTION_PLAY_QUEUE_INDEX: String get() = "$prefix.action.SYSTEM_PLAY_QUEUE_INDEX"
    val ACTION_PLAY_OFFLINE_MIX: String get() = "$prefix.action.SYSTEM_PLAY_OFFLINE_MIX"
    val ACTION_START_RADIO: String get() = "$prefix.action.SYSTEM_START_RADIO"
    val ACTION_RESUME_LAST: String get() = "$prefix.action.SYSTEM_RESUME_LAST"
    val ACTION_PLAY_ALBUM: String get() = "$prefix.action.SYSTEM_PLAY_ALBUM"

    const val EXTRA_QUEUE_INDEX = "extra_queue_index"
    const val EXTRA_ALBUM_ID = "extra_album_id"
    const val EXTRA_DEEP_LINK = "extra_deep_link"
}

/**
 * Canonical `gamify://` deep-link contract shared between Android system entry points
 * (Widgets, Shortcuts, QS Tile, Share Sheet) and `apps/web/src/lib/router.ts`.
 */
object DeepLinkContract {
    const val SCHEME = "gamify"

    const val ROUTE_NOW_PLAYING = "gamify://now-playing"
    const val ROUTE_SEARCH = "gamify://search"
    const val ROUTE_FAVORITES = "gamify://favorites"
    const val ROUTE_QUEUE = "gamify://queue"
    const val ROUTE_OFFLINE = "gamify://offline"
    const val ROUTE_ACTION_RESUME = "gamify://action/resume"
    const val ROUTE_ACTION_OFFLINE_MIX = "gamify://action/offline-mix"
    const val ROUTE_ACTION_RADIO = "gamify://action/radio"

    fun albumRoute(albumId: String): String = "$SCHEME://album/${encodeSegment(albumId)}"
    fun playlistRoute(playlistId: String): String = "$SCHEME://playlist/${encodeSegment(playlistId)}"
    fun ingestRoute(url: String): String = "$SCHEME://ingest?url=${encodeQueryValue(url)}"

    /**
     * Parses and normalizes an incoming URI string. Returns `null` if the scheme
     * is unsupported or the route is malformed.
     */
    fun normalizeDeepLink(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        if (!trimmed.startsWith("$SCHEME://", ignoreCase = true)) return null
        val path = trimmed.substring(SCHEME.length + 3).trimStart('/')
        if (path.isEmpty()) return ROUTE_NOW_PLAYING
        return "$SCHEME://$path"
    }

    /**
     * Extracts the first HTTP(S) URL from Android `ACTION_SEND` shared text
     * (e.g. YouTube, Bandcamp, SoundCloud share text) for Yubal ingest.
     */
    fun extractSharedHttpUrl(sharedText: String?): String? {
        val text = sharedText?.trim().orEmpty()
        if (text.isEmpty()) return null
        val regex = Regex("""https?://[^\s<>"']+""", RegexOption.IGNORE_CASE)
        val match = regex.find(text)?.value ?: return null
        return match.trimEnd('.', ',', ')', ']', ';', '!', '?')
    }

    private fun encodeSegment(value: String): String =
        java.net.URLEncoder.encode(value.trim(), "UTF-8").replace("+", "%20")

    private fun encodeQueryValue(value: String): String =
        java.net.URLEncoder.encode(value.trim(), "UTF-8")
}

data class ExtractedPalette(
    val backgroundArgb: Int = DEFAULT_BG_ARGB,
    val surfaceArgb: Int = DEFAULT_SURFACE_ARGB,
    val accentArgb: Int = DEFAULT_ACCENT_ARGB,
    val onBackgroundArgb: Int = DEFAULT_ON_BG_ARGB
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("bg", backgroundArgb)
        put("surface", surfaceArgb)
        put("accent", accentArgb)
        put("onBg", onBackgroundArgb)
    }

    companion object {
        // Gamify signature dark-slate + cool-violet fallback
        const val DEFAULT_BG_ARGB: Int = 0xFF0F172A.toInt()
        const val DEFAULT_SURFACE_ARGB: Int = 0xFF1E293B.toInt()
        const val DEFAULT_ACCENT_ARGB: Int = 0xFF8B5CF6.toInt()
        const val DEFAULT_ON_BG_ARGB: Int = 0xFFF8FAFC.toInt()

        fun fromJson(obj: JSONObject?): ExtractedPalette {
            if (obj == null) return ExtractedPalette()
            return ExtractedPalette(
                backgroundArgb = obj.optInt("bg", DEFAULT_BG_ARGB),
                surfaceArgb = obj.optInt("surface", DEFAULT_SURFACE_ARGB),
                accentArgb = obj.optInt("accent", DEFAULT_ACCENT_ARGB),
                onBackgroundArgb = obj.optInt("onBg", DEFAULT_ON_BG_ARGB)
            )
        }
    }
}

data class UpNextItem(
    val queueIndex: Int,
    val trackId: String,
    val title: String,
    val artist: String
)

data class QuickLaunchAlbum(
    val albumId: String,
    val title: String,
    val artist: String,
    val artworkPath: String? = null
)

/**
 * Compact, immutable snapshot pushed on discrete Media3 playback transitions
 * (never polled at 1Hz) to power Glance widgets, Quick Settings Tile, and
 * Dynamic App Shortcuts.
 */
data class WidgetSnapshot(
    val trackId: String = "",
    val title: String = "",
    val artist: String = "",
    val album: String = "",
    val isPlaying: Boolean = false,
    val isStarred: Boolean = false,
    val shuffleEnabled: Boolean = false,
    val repeatMode: Int = 0,
    val artworkPath: String? = null,
    val palette: ExtractedPalette = ExtractedPalette(),
    val upNext: List<UpNextItem> = emptyList(),
    val recentAlbums: List<QuickLaunchAlbum> = emptyList(),
    val isOffline: Boolean = false,
    val updatedAtMs: Long = 0L
) {
    val hasActiveTrack: Boolean
        get() = trackId.isNotBlank() && title.isNotBlank()

    fun toJsonString(): String {
        val upNextArr = JSONArray()
        upNext.take(MAX_UP_NEXT).forEach { item ->
            upNextArr.put(
                JSONObject().apply {
                    put("queueIndex", item.queueIndex)
                    put("trackId", item.trackId)
                    put("title", item.title)
                    put("artist", item.artist)
                }
            )
        }
        val recentArr = JSONArray()
        recentAlbums.take(MAX_RECENT_ALBUMS).forEach { album ->
            recentArr.put(
                JSONObject().apply {
                    put("albumId", album.albumId)
                    put("title", album.title)
                    put("artist", album.artist)
                    if (!album.artworkPath.isNullOrBlank()) {
                        put("artworkPath", album.artworkPath)
                    }
                }
            )
        }
        return JSONObject().apply {
            put("trackId", trackId)
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("isPlaying", isPlaying)
            put("isStarred", isStarred)
            put("shuffleEnabled", shuffleEnabled)
            put("repeatMode", repeatMode)
            if (!artworkPath.isNullOrBlank()) {
                put("artworkPath", artworkPath)
            }
            put("palette", palette.toJson())
            put("upNext", upNextArr)
            put("recentAlbums", recentArr)
            put("isOffline", isOffline)
            put("updatedAtMs", updatedAtMs)
        }.toString()
    }

    companion object {
        const val MAX_UP_NEXT = 4
        const val MAX_RECENT_ALBUMS = 4

        fun fromJsonString(raw: String?): WidgetSnapshot {
            if (raw.isNullOrBlank()) return WidgetSnapshot()
            return try {
                val obj = JSONObject(raw)
                val upNextArr = obj.optJSONArray("upNext")
                val upNext = buildList {
                    if (upNextArr != null) {
                        val count = minOf(upNextArr.length(), MAX_UP_NEXT)
                        for (i in 0 until count) {
                            val item = upNextArr.optJSONObject(i) ?: continue
                            add(
                                UpNextItem(
                                    queueIndex = item.optInt("queueIndex", i),
                                    trackId = item.optString("trackId", ""),
                                    title = item.optString("title", "Unknown Track"),
                                    artist = item.optString("artist", "")
                                )
                            )
                        }
                    }
                }
                val recentArr = obj.optJSONArray("recentAlbums")
                val recents = buildList {
                    if (recentArr != null) {
                        val count = minOf(recentArr.length(), MAX_RECENT_ALBUMS)
                        for (i in 0 until count) {
                            val item = recentArr.optJSONObject(i) ?: continue
                            val id = item.optString("albumId", "")
                            if (id.isBlank()) continue
                            add(
                                QuickLaunchAlbum(
                                    albumId = id,
                                    title = item.optString("title", "Album"),
                                    artist = item.optString("artist", ""),
                                    artworkPath = item.optString("artworkPath", "").ifBlank { null }
                                )
                            )
                        }
                    }
                }
                WidgetSnapshot(
                    trackId = obj.optString("trackId", ""),
                    title = obj.optString("title", ""),
                    artist = obj.optString("artist", ""),
                    album = obj.optString("album", ""),
                    isPlaying = obj.optBoolean("isPlaying", false),
                    isStarred = obj.optBoolean("isStarred", false),
                    shuffleEnabled = obj.optBoolean("shuffleEnabled", false),
                    repeatMode = obj.optInt("repeatMode", 0),
                    artworkPath = obj.optString("artworkPath", "").ifBlank { null },
                    palette = ExtractedPalette.fromJson(obj.optJSONObject("palette")),
                    upNext = upNext,
                    recentAlbums = recents,
                    isOffline = obj.optBoolean("isOffline", false),
                    updatedAtMs = obj.optLong("updatedAtMs", 0L)
                )
            } catch (_: Exception) {
                WidgetSnapshot()
            }
        }
    }
}
