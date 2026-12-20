package dev.emify.client.auto

import android.os.Bundle
import android.provider.MediaStore
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi

/**
 * Resolves Google Assistant / Android Auto voice search requests
 * ("Hey Google, play [song / artist / album / playlist / genre / music] on Gamify")
 * into ready-to-play queues.
 */
@UnstableApi
class VoiceSearchResolver(
    private val client: SubsonicAutoClient,
    private val browseTree: AutoBrowseTree,
    private val store: PlaybackStateStore,
    private val offlineStore: OfflineTrackStore? = null
) {
    /**
     * Resolves a Media3 `MediaItem.RequestMetadata` voice command into a Media3 [ResolvedQueue].
     */
    fun resolve(creds: NavCreds, requestMetadata: MediaItem.RequestMetadata): ResolvedQueue? {
        val extras = requestMetadata.extras
        val request = extractRequest(requestMetadata.searchQuery, extras)
        return resolveRequest(creds, request)?.let(browseTree::toResolvedQueue)
    }

    fun extractRequest(rawQuery: String?, extras: Bundle?): AutoVoiceRequest {
        return AutoVoiceRequest(
            query = rawQuery?.trim().orEmpty(),
            focus = extras?.getString(MediaStore.EXTRA_MEDIA_FOCUS)?.trim().orEmpty(),
            artist = extras?.getString(MediaStore.EXTRA_MEDIA_ARTIST)?.trim().orEmpty(),
            album = extras?.getString(MediaStore.EXTRA_MEDIA_ALBUM)?.trim().orEmpty(),
            title = extras?.getString(MediaStore.EXTRA_MEDIA_TITLE)?.trim().orEmpty(),
            genre = extras?.getString(MediaStore.EXTRA_MEDIA_GENRE)?.trim().orEmpty(),
            playlist = extras?.getString(EXTRA_MEDIA_PLAYLIST)?.trim().orEmpty()
        )
    }

    /**
     * Pure Kotlin voice resolution engine — testable on any JVM without Android framework stubs.
     */
    fun resolveRequest(creds: NavCreds, req: AutoVoiceRequest): ResolvedBrowseQueue? {
        val query = req.query.trim()
        val focus = req.focus.trim()
        val artistHint = req.artist.trim()
        val albumHint = req.album.trim()
        val titleHint = req.title.trim()
        val genreHint = req.genre.trim()
        val playlistHint = req.playlist.trim()

        // 1. Empty voice query ("Hey Google, play music on Gamify") -> resume or mix
        if (req.isEmpty) {
            return resolveEmptyQueryFallback(creds)
        }

        // 2. Structured focus routing
        when (focus) {
            PLAYLIST_CONTENT_TYPE -> {
                val target = playlistHint.ifBlank { query }
                resolvePlaylist(creds, target)?.let { return it }
            }
            GENRE_CONTENT_TYPE -> {
                val target = genreHint.ifBlank { query }
                resolveGenre(creds, target)?.let { return it }
            }
            ARTIST_CONTENT_TYPE -> {
                val target = artistHint.ifBlank { query }
                resolveArtist(creds, target)?.let { return it }
            }
            ALBUM_CONTENT_TYPE -> {
                val target = albumHint.ifBlank { query }
                resolveAlbum(creds, target, artistHint)?.let { return it }
            }
            AUDIO_CONTENT_TYPE -> {
                val targetTitle = titleHint.ifBlank { query }
                resolveSong(creds, targetTitle, artistHint, albumHint)?.let { return it }
            }
        }

        // 3. Unstructured / fallback multi-entity smart resolution
        val effectiveQuery = query.ifBlank {
            listOf(titleHint, playlistHint, albumHint, artistHint, genreHint)
                .firstOrNull { it.isNotBlank() }
                .orEmpty()
        }
        if (effectiveQuery.isEmpty()) return resolveEmptyQueryFallback(creds)

        // Check playlist match first if query mentions "playlist" or matches a playlist name exactly
        val strippedPlaylistQuery = effectiveQuery
            .replace(Regex("(?i)\\b(my\\s+)?playlist\\b"), "")
            .trim()
        if (strippedPlaylistQuery.isNotEmpty() && strippedPlaylistQuery != effectiveQuery) {
            resolvePlaylist(creds, strippedPlaylistQuery)?.let { return it }
        }
        resolvePlaylist(creds, effectiveQuery, exactOnly = true)?.let { return it }

        val search = client.search(creds, effectiveQuery, songCount = 15, albumCount = 8, artistCount = 6)

        // Exact artist match -> play artist top songs
        val qLower = effectiveQuery.lowercase()
        val exactArtist = search.artists.firstOrNull { it.name.lowercase() == qLower }
        if (exactArtist != null) {
            resolveArtistById(creds, exactArtist)?.let { return it }
        }

        // Exact album match -> play full album
        val exactAlbum = search.albums.firstOrNull { it.name.lowercase() == qLower }
        if (exactAlbum != null) {
            val albumSongs = client.getAlbumSongs(creds, exactAlbum.id)
            if (albumSongs.isNotEmpty()) {
                return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, albumSongs), startIndex = 0)
            }
        }

        // Best song match (with similar songs appended for continuous driving playback)
        if (search.songs.isNotEmpty()) {
            val ranked = rankSongs(search.songs, titleHint.ifBlank { effectiveQuery }, artistHint, albumHint)
            return buildSongQueueWithSimilar(creds, ranked)
        }

        // Partial album match
        if (search.albums.isNotEmpty()) {
            val albumSongs = client.getAlbumSongs(creds, search.albums.first().id)
            if (albumSongs.isNotEmpty()) {
                return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, albumSongs), startIndex = 0)
            }
        }

        // Partial artist match
        if (search.artists.isNotEmpty()) {
            resolveArtistById(creds, search.artists.first())?.let { return it }
        }

        // Partial playlist match
        if (search.playlists.isNotEmpty()) {
            val plSongs = client.getPlaylistSongs(creds, search.playlists.first().id)
            if (plSongs.isNotEmpty()) {
                return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, plSongs), startIndex = 0)
            }
        }

        // Genre match fallback (e.g. "play jazz", "play rock")
        resolveGenre(creds, effectiveQuery)?.let { return it }

        // Zero-signal offline downloads search fallback
        if (offlineStore != null) {
            val offlineHits = offlineStore.searchOfflineSongs(effectiveQuery)
            if (offlineHits.isNotEmpty()) {
                return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, offlineHits), startIndex = 0)
            }
        }

        // Final fallback: play random mix or offline downloads so driver isn't left in silence
        return resolveEmptyQueryFallback(creds)
    }

    private fun resolveEmptyQueryFallback(creds: NavCreds): ResolvedBrowseQueue? {
        val resume = store.loadResumeSnapshot()
        if (resume != null && resume.tracks.isNotEmpty()) {
            val items = resume.tracks.map { browseTree.resumeEntryToBrowseItem(creds, it) }
            return ResolvedBrowseQueue(
                items = items,
                startIndex = resume.currentIndex.coerceIn(0, items.size - 1),
                startPositionMs = resume.positionMs,
                enableShuffle = resume.shuffleEnabled
            )
        }
        val (starred, _) = client.getStarred(creds)
        if (starred.isNotEmpty()) {
            return ResolvedBrowseQueue(
                items = browseTree.songsToBrowseItems(creds, starred.shuffled()),
                startIndex = 0,
                enableShuffle = true
            )
        }
        val random = client.getRandomSongs(creds, 25)
        if (random.isNotEmpty()) {
            return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, random), startIndex = 0)
        }
        val offline = offlineStore?.listOfflineSongs().orEmpty()
        return if (offline.isNotEmpty()) {
            ResolvedBrowseQueue(
                items = browseTree.songsToBrowseItems(creds, offline.shuffled()),
                startIndex = 0,
                enableShuffle = true
            )
        } else {
            null
        }
    }

    private fun resolvePlaylist(
        creds: NavCreds,
        query: String,
        exactOnly: Boolean = false
    ): ResolvedBrowseQueue? {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return null
        val playlists = client.getPlaylists(creds)
        val matched = playlists.firstOrNull { it.name.lowercase() == q }
            ?: if (!exactOnly) {
                playlists.firstOrNull { it.name.lowercase().contains(q) || q.contains(it.name.lowercase()) }
            } else null
        if (matched == null) return null
        val songs = client.getPlaylistSongs(creds, matched.id)
        if (songs.isEmpty()) return null
        return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, songs), startIndex = 0)
    }

    private fun resolveGenre(creds: NavCreds, query: String): ResolvedBrowseQueue? {
        val q = query.trim()
        if (q.isEmpty()) return null
        val genres = client.getGenres(creds)
        val matchedGenre = genres.firstOrNull { it.name.equals(q, ignoreCase = true) }?.name
            ?: genres.firstOrNull { it.name.contains(q, ignoreCase = true) }?.name
            ?: q
        var songs = client.getSongsByGenre(creds, matchedGenre, count = 40)
        if (songs.isEmpty()) {
            songs = client.getRandomSongs(creds, size = 25, genre = matchedGenre)
        }
        if (songs.isEmpty()) return null
        return ResolvedBrowseQueue(
            items = browseTree.songsToBrowseItems(creds, songs.shuffled()),
            startIndex = 0,
            enableShuffle = true
        )
    }

    private fun resolveArtist(creds: NavCreds, artistQuery: String): ResolvedBrowseQueue? {
        val q = artistQuery.trim()
        if (q.isEmpty()) return null
        val search = client.search(creds, q, songCount = 15, albumCount = 4, artistCount = 5)
        val matched = search.artists.firstOrNull { it.name.equals(q, ignoreCase = true) }
            ?: search.artists.firstOrNull()
        if (matched != null) {
            resolveArtistById(creds, matched)?.let { return it }
        }
        if (search.songs.isNotEmpty()) {
            return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, search.songs), startIndex = 0)
        }
        return null
    }

    private fun resolveArtistById(creds: NavCreds, artist: AutoArtist): ResolvedBrowseQueue? {
        var songs = client.getTopSongs(creds, artist.name, 25)
        if (songs.isEmpty()) {
            val (_, albums) = client.getArtistAlbums(creds, artist.id)
            val collected = ArrayList<AutoSong>()
            for (alb in albums.take(4)) {
                collected.addAll(client.getAlbumSongs(creds, alb.id))
                if (collected.size >= 25) break
            }
            songs = collected
        }
        if (songs.isEmpty()) return null
        return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, songs), startIndex = 0)
    }

    private fun resolveAlbum(creds: NavCreds, albumQuery: String, artistHint: String): ResolvedBrowseQueue? {
        val q = albumQuery.trim()
        if (q.isEmpty()) return null
        val search = client.search(creds, q, songCount = 5, albumCount = 10, artistCount = 0)
        val matched = search.albums.firstOrNull {
            it.name.equals(q, ignoreCase = true) &&
                (artistHint.isBlank() || it.artist.contains(artistHint, ignoreCase = true))
        } ?: search.albums.firstOrNull {
            artistHint.isNotBlank() && it.artist.contains(artistHint, ignoreCase = true)
        } ?: search.albums.firstOrNull()
        if (matched == null) return null
        val songs = client.getAlbumSongs(creds, matched.id)
        if (songs.isEmpty()) return null
        return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, songs), startIndex = 0)
    }

    private fun resolveSong(
        creds: NavCreds,
        titleQuery: String,
        artistHint: String,
        albumHint: String
    ): ResolvedBrowseQueue? {
        val combined = listOf(titleQuery, artistHint).filter { it.isNotBlank() }.joinToString(" ").trim()
        if (combined.isEmpty()) return null
        var songs = client.search(creds, combined, songCount = 15, albumCount = 0, artistCount = 0).songs
        if (songs.isEmpty() && titleQuery.isNotBlank() && titleQuery != combined) {
            songs = client.search(creds, titleQuery, songCount = 15, albumCount = 0, artistCount = 0).songs
        }
        if (songs.isEmpty()) return null
        val ranked = rankSongs(songs, titleQuery, artistHint, albumHint)
        return buildSongQueueWithSimilar(creds, ranked)
    }

    private fun buildSongQueueWithSimilar(creds: NavCreds, rankedSongs: List<AutoSong>): ResolvedBrowseQueue {
        val lead = rankedSongs.first()
        val seen = LinkedHashSet<String>()
        val queue = ArrayList<AutoSong>()
        for (s in rankedSongs) {
            if (seen.add(s.id)) queue.add(s)
        }
        if (queue.size < 8) {
            val similar = client.getSimilarSongs(creds, lead.id, 15)
            for (s in similar) {
                if (seen.add(s.id)) queue.add(s)
            }
        }
        return ResolvedBrowseQueue(browseTree.songsToBrowseItems(creds, queue), startIndex = 0)
    }

    private fun rankSongs(
        songs: List<AutoSong>,
        titleHint: String,
        artistHint: String,
        albumHint: String
    ): List<AutoSong> {
        val tLow = titleHint.lowercase()
        val aLow = artistHint.lowercase()
        val albLow = albumHint.lowercase()
        return songs.sortedByDescending { s ->
            var score = 0
            val st = s.title.lowercase()
            val sa = s.artist.lowercase()
            val salb = s.album.lowercase()
            if (tLow.isNotEmpty()) {
                if (st == tLow) score += 100
                else if (st.startsWith(tLow)) score += 60
                else if (st.contains(tLow)) score += 35
            }
            if (aLow.isNotEmpty()) {
                if (sa == aLow) score += 80
                else if (sa.contains(aLow)) score += 45
            }
            if (albLow.isNotEmpty() && salb.contains(albLow)) {
                score += 25
            }
            score
        }
    }

    companion object {
        const val EXTRA_MEDIA_PLAYLIST = "android.intent.extra.playlist"
        const val PLAYLIST_CONTENT_TYPE = "vnd.android.cursor.item/playlist"
        const val GENRE_CONTENT_TYPE = "vnd.android.cursor.item/genre"
        const val ARTIST_CONTENT_TYPE = "vnd.android.cursor.item/artist"
        const val ALBUM_CONTENT_TYPE = "vnd.android.cursor.item/album"
        const val AUDIO_CONTENT_TYPE = "vnd.android.cursor.item/audio"
    }
}
