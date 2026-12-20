package dev.emify.client.auto

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure Kotlin Subsonic / OpenSubsonic REST client designed for Android Auto.
 * Includes short-TTL response caching, transcoding parameter support, and safe JSON parsing.
 */
class SubsonicAutoClient(
    private val cacheTtlMs: Long = DEFAULT_CACHE_TTL_MS,
    private val connectTimeoutMs: Int = 6_000,
    private val readTimeoutMs: Int = 10_000,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val saltGenerator: () -> String = { UUID.randomUUID().toString().replace("-", "").take(10) }
) {
    private data class CacheEntry(val value: Any, val expiresAtMs: Long)

    private val cache = ConcurrentHashMap<String, CacheEntry>()
    @Volatile
    private var lastCacheScope: String? = null

    fun clearCache() {
        cache.clear()
    }

    fun invalidateFavoritesCache() {
        cache.keys.filter { it.contains("getStarred2") || it.contains("albumList2:starred") }
            .forEach { cache.remove(it) }
    }

    private fun ensureScope(creds: NavCreds) {
        val scope = creds.cacheScope
        if (lastCacheScope != scope) {
            cache.clear()
            lastCacheScope = scope
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T : Any> cached(creds: NavCreds, key: String, loader: () -> T?): T? {
        ensureScope(creds)
        val now = clockMs()
        val existing = cache[key]
        if (existing != null && existing.expiresAtMs > now) {
            return existing.value as? T
        }
        val fresh = loader() ?: return null
        if (cacheTtlMs > 0L) {
            cache[key] = CacheEntry(fresh, now + cacheTtlMs)
        }
        return fresh
    }

    fun md5Hex(input: String): String {
        val digest = MessageDigest.getInstance("MD5").digest(input.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun buildSubsonicUrl(
        creds: NavCreds,
        endpoint: String,
        params: Map<String, String> = emptyMap()
    ): String {
        val salt = saltGenerator()
        val token = md5Hex(creds.password + salt)
        val sb = StringBuilder()
        sb.append(creds.baseUrl.trimEnd('/')).append("/rest/").append(endpoint)
        sb.append("?u=").append(URLEncoder.encode(creds.username, "UTF-8"))
        sb.append("&t=").append(token)
        sb.append("&s=").append(salt)
        sb.append("&v=1.16.1&c=GamifyAuto&f=json")
        for ((k, v) in params) {
            sb.append("&").append(URLEncoder.encode(k, "UTF-8"))
            sb.append("=").append(URLEncoder.encode(v, "UTF-8"))
        }
        return sb.toString()
    }

    fun buildStreamUrl(creds: NavCreds, trackId: String): String {
        val params = LinkedHashMap<String, String>()
        params["id"] = trackId
        if (creds.maxBitRate > 0) {
            params["maxBitRate"] = creds.maxBitRate.toString()
        }
        if (creds.streamFormat.isNotBlank() && creds.streamFormat != "raw") {
            params["format"] = creds.streamFormat
        }
        return buildSubsonicUrl(creds, "stream.view", params)
    }

    fun buildCoverArtUrl(creds: NavCreds, coverArtId: String, size: Int = 512): String {
        return buildSubsonicUrl(
            creds,
            "getCoverArt.view",
            mapOf("id" to coverArtId, "size" to size.toString())
        )
    }

    fun subsonicGet(
        creds: NavCreds,
        endpoint: String,
        params: Map<String, String> = emptyMap()
    ): JSONObject? {
        var conn: HttpURLConnection? = null
        return try {
            val url = URL(buildSubsonicUrl(creds, endpoint, params))
            conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                requestMethod = "GET"
                setRequestProperty("Accept", "application/json")
            }
            if (conn.responseCode !in 200..299) return null
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val root = JSONObject(body).optJSONObject("subsonic-response")
            if (root?.optString("status") == "ok") root else null
        } catch (_: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    fun getAlbumList(
        creds: NavCreds,
        type: String,
        size: Int = 24,
        offset: Int = 0
    ): List<AutoAlbum> {
        val key = "albumList2:$type:$size:$offset"
        return cached(creds, key) {
            val resp = subsonicGet(
                creds,
                "getAlbumList2.view",
                mapOf("type" to type, "size" to size.toString(), "offset" to offset.toString())
            ) ?: return@cached null
            val listObj = resp.optJSONObject("albumList2")
            parseAlbums(listObj?.opt("album"))
        }.orEmpty()
    }

    fun getAlbumSongs(creds: NavCreds, albumId: String): List<AutoSong> {
        val key = "album:$albumId"
        return cached(creds, key) {
            val resp = subsonicGet(creds, "getAlbum.view", mapOf("id" to albumId)) ?: return@cached null
            parseSongs(resp.optJSONObject("album")?.opt("song"))
        }.orEmpty()
    }

    fun getArtists(creds: NavCreds): List<AutoArtist> {
        return cached(creds, "artists") {
            val resp = subsonicGet(creds, "getArtists.view") ?: return@cached null
            val indices = asJsonArray(resp.optJSONObject("artists")?.opt("index"))
            val out = ArrayList<AutoArtist>()
            for (i in 0 until indices.length()) {
                val idxObj = indices.optJSONObject(i) ?: continue
                val artistsArr = asJsonArray(idxObj.opt("artist"))
                for (j in 0 until artistsArr.length()) {
                    artistsArr.optJSONObject(j)?.let { out.add(parseArtist(it)) }
                }
            }
            out
        }.orEmpty()
    }

    fun getArtistAlbums(creds: NavCreds, artistId: String): Pair<AutoArtist?, List<AutoAlbum>> {
        val key = "artist:$artistId"
        return cached(creds, key) {
            val resp = subsonicGet(creds, "getArtist.view", mapOf("id" to artistId)) ?: return@cached null
            val artistObj = resp.optJSONObject("artist") ?: return@cached null
            val artist = parseArtist(artistObj)
            val albums = parseAlbums(artistObj.opt("album"))
            Pair(artist, albums)
        } ?: Pair(null, emptyList())
    }

    fun getTopSongs(creds: NavCreds, artistName: String, count: Int = 25): List<AutoSong> {
        val key = "topSongs:${artistName.lowercase()}:$count"
        return cached(creds, key) {
            val resp = subsonicGet(
                creds,
                "getTopSongs.view",
                mapOf("artist" to artistName, "count" to count.toString())
            ) ?: return@cached null
            parseSongs(resp.optJSONObject("topSongs")?.opt("song"))
        }.orEmpty()
    }

    fun getPlaylists(creds: NavCreds): List<AutoPlaylist> {
        return cached(creds, "playlists") {
            val resp = subsonicGet(creds, "getPlaylists.view") ?: return@cached null
            parsePlaylists(resp.optJSONObject("playlists")?.opt("playlist"))
        }.orEmpty()
    }

    fun getPlaylistSongs(creds: NavCreds, playlistId: String): List<AutoSong> {
        val key = "playlist:$playlistId"
        return cached(creds, key) {
            val resp = subsonicGet(creds, "getPlaylist.view", mapOf("id" to playlistId)) ?: return@cached null
            parseSongs(resp.optJSONObject("playlist")?.opt("entry"))
        }.orEmpty()
    }

    fun getStarred(creds: NavCreds): Pair<List<AutoSong>, List<AutoAlbum>> {
        return cached(creds, "getStarred2") {
            val resp = subsonicGet(creds, "getStarred2.view") ?: return@cached null
            val starred = resp.optJSONObject("starred2")
            val songs = parseSongs(starred?.opt("song"), forceStarred = true)
            val albums = parseAlbums(starred?.opt("album"))
            Pair(songs, albums)
        } ?: Pair(emptyList(), emptyList())
    }

    fun getGenres(creds: NavCreds): List<AutoGenre> {
        return cached(creds, "genres") {
            val resp = subsonicGet(creds, "getGenres.view") ?: return@cached null
            val arr = asJsonArray(resp.optJSONObject("genres")?.opt("genre"))
            val out = ArrayList<AutoGenre>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val name = obj.optString("value", obj.optString("name", "")).trim()
                if (name.isEmpty()) continue
                out.add(
                    AutoGenre(
                        name = name,
                        songCount = obj.optInt("songCount", 0),
                        albumCount = obj.optInt("albumCount", 0)
                    )
                )
            }
            out.sortedByDescending { it.songCount }
        }.orEmpty()
    }

    fun getSongsByGenre(creds: NavCreds, genre: String, count: Int = 50): List<AutoSong> {
        val key = "genre:${genre.lowercase()}:$count"
        return cached(creds, key) {
            val resp = subsonicGet(
                creds,
                "getSongsByGenre.view",
                mapOf("genre" to genre, "count" to count.toString())
            ) ?: return@cached null
            parseSongs(resp.optJSONObject("songsByGenre")?.opt("song"))
        }.orEmpty()
    }

    fun getRandomSongs(creds: NavCreds, size: Int = 25, genre: String? = null): List<AutoSong> {
        val params = LinkedHashMap<String, String>()
        params["size"] = size.toString()
        if (!genre.isNullOrBlank()) params["genre"] = genre
        val resp = subsonicGet(creds, "getRandomSongs.view", params) ?: return emptyList()
        return parseSongs(resp.optJSONObject("randomSongs")?.opt("song"))
    }

    fun getSimilarSongs(creds: NavCreds, trackId: String, count: Int = 20): List<AutoSong> {
        val resp = subsonicGet(
            creds,
            "getSimilarSongs2.view",
            mapOf("id" to trackId, "count" to count.toString())
        ) ?: return emptyList()
        return parseSongs(resp.optJSONObject("similarSongs2")?.opt("song"))
    }

    fun search(
        creds: NavCreds,
        query: String,
        songCount: Int = 15,
        albumCount: Int = 10,
        artistCount: Int = 8
    ): AutoSearchResults {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return AutoSearchResults()
        val resp = subsonicGet(
            creds,
            "search3.view",
            mapOf(
                "query" to trimmed,
                "songCount" to songCount.toString(),
                "albumCount" to albumCount.toString(),
                "artistCount" to artistCount.toString()
            )
        )
        val sr = resp?.optJSONObject("searchResult3")
        val songs = parseSongs(sr?.opt("song"))
        val albums = parseAlbums(sr?.opt("album"))
        val artists = parseArtists(sr?.opt("artist"))

        // Also match user playlists by name (search3 doesn't return playlists)
        val qLower = trimmed.lowercase()
        val playlists = getPlaylists(creds).filter { pl ->
            pl.name.lowercase().contains(qLower)
        }
        return AutoSearchResults(
            songs = songs,
            albums = albums,
            artists = artists,
            playlists = playlists
        )
    }

    fun setStarred(creds: NavCreds, trackId: String, starred: Boolean): Boolean {
        val endpoint = if (starred) "star.view" else "unstar.view"
        val ok = subsonicGet(creds, endpoint, mapOf("id" to trackId)) != null
        if (ok) invalidateFavoritesCache()
        return ok
    }

    fun scrobble(creds: NavCreds, trackId: String, submission: Boolean): Boolean {
        val params = mapOf(
            "id" to trackId,
            "submission" to submission.toString(),
            "time" to clockMs().toString()
        )
        return subsonicGet(creds, "scrobble.view", params) != null
    }

    private fun asJsonArray(raw: Any?): JSONArray {
        return when (raw) {
            is JSONArray -> raw
            is JSONObject -> JSONArray().put(raw)
            else -> JSONArray()
        }
    }

    private fun parseSongs(raw: Any?, forceStarred: Boolean = false): List<AutoSong> {
        val arr = asJsonArray(raw)
        val out = ArrayList<AutoSong>(arr.length())
        for (i in 0 until arr.length()) {
            val s = arr.optJSONObject(i) ?: continue
            val id = s.optString("id", "").trim()
            if (id.isEmpty()) continue
            val coverArt = s.optString("coverArt", "").ifBlank { id }
            out.add(
                AutoSong(
                    id = id,
                    title = s.optString("title", "Unknown Track"),
                    artist = s.optString("artist", "Unknown Artist"),
                    album = s.optString("album", ""),
                    albumId = s.optString("albumId", ""),
                    artistId = s.optString("artistId", ""),
                    coverArt = coverArt,
                    durationSec = s.optInt("duration", 0).coerceAtLeast(0),
                    trackNumber = s.optInt("track", 0).coerceAtLeast(0),
                    discNumber = s.optInt("discNumber", 0).coerceAtLeast(0),
                    year = s.optInt("year", 0).coerceAtLeast(0),
                    genre = s.optString("genre", ""),
                    starred = forceStarred || s.has("starred")
                )
            )
        }
        return out
    }

    private fun parseAlbums(raw: Any?): List<AutoAlbum> {
        val arr = asJsonArray(raw)
        val out = ArrayList<AutoAlbum>(arr.length())
        for (i in 0 until arr.length()) {
            val a = arr.optJSONObject(i) ?: continue
            val id = a.optString("id", "").trim()
            if (id.isEmpty()) continue
            val name = a.optString("name", a.optString("title", "Unknown Album"))
            val coverArt = a.optString("coverArt", "").ifBlank { id }
            out.add(
                AutoAlbum(
                    id = id,
                    name = name,
                    artist = a.optString("artist", "Unknown Artist"),
                    artistId = a.optString("artistId", ""),
                    coverArt = coverArt,
                    year = a.optInt("year", 0).coerceAtLeast(0),
                    songCount = a.optInt("songCount", 0).coerceAtLeast(0),
                    genre = a.optString("genre", "")
                )
            )
        }
        return out
    }

    private fun parseArtists(raw: Any?): List<AutoArtist> {
        val arr = asJsonArray(raw)
        val out = ArrayList<AutoArtist>(arr.length())
        for (i in 0 until arr.length()) {
            arr.optJSONObject(i)?.let { out.add(parseArtist(it)) }
        }
        return out
    }

    private fun parseArtist(obj: JSONObject): AutoArtist {
        val id = obj.optString("id", "").trim()
        val coverArt = obj.optString("coverArt", "").ifBlank { id }
        return AutoArtist(
            id = id,
            name = obj.optString("name", "Unknown Artist"),
            albumCount = obj.optInt("albumCount", 0).coerceAtLeast(0),
            coverArt = coverArt
        )
    }

    private fun parsePlaylists(raw: Any?): List<AutoPlaylist> {
        val arr = asJsonArray(raw)
        val out = ArrayList<AutoPlaylist>(arr.length())
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id", "").trim()
            if (id.isEmpty()) continue
            val coverArt = p.optString("coverArt", "").ifBlank { id }
            out.add(
                AutoPlaylist(
                    id = id,
                    name = p.optString("name", "Playlist"),
                    songCount = p.optInt("songCount", 0).coerceAtLeast(0),
                    durationSec = p.optInt("duration", 0).coerceAtLeast(0),
                    coverArt = coverArt
                )
            )
        }
        return out
    }

    companion object {
        const val DEFAULT_CACHE_TTL_MS = 60_000L
    }
}
