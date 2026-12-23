package dev.emify.client.auto

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaConstants
import java.util.concurrent.ConcurrentHashMap

/**
 * Result of resolving a playable action, voice search, or context track selection into Media3 items.
 */
data class ResolvedQueue(
    val items: List<MediaItem>,
    val startIndex: Int = 0,
    val startPositionMs: Long = 0L,
    val enableShuffle: Boolean? = null
)

/**
 * Builds the Android Auto browse tree, handles pagination,
 * grouped Home & Search sections, context queue caching, and instant-play Mix/Shuffle actions.
 *
 * Core logic operates on pure Kotlin [AutoBrowseItem] models so it can be unit-tested on any JVM,
 * while thin adapter methods convert to Media3 [MediaItem] for [dev.emify.client.GamifyMediaLibraryService].
 */
@UnstableApi
class AutoBrowseTree(
    private val client: SubsonicAutoClient,
    private val store: PlaybackStateStore,
    private val packageName: String = "dev.emify.client",
    private val offlineStore: OfflineTrackStore? = null
) {
    private val browseItemCache = ConcurrentHashMap<String, AutoBrowseItem>()
    private val trackToBrowseContext = ConcurrentHashMap<String, List<AutoBrowseItem>>()
    private val artistNameById = ConcurrentHashMap<String, String>()

    fun clearCaches() {
        browseItemCache.clear()
        trackToBrowseContext.clear()
        artistNameById.clear()
    }

    fun getCachedBrowseItem(mediaId: String): AutoBrowseItem? = browseItemCache[mediaId]

    fun getCachedItem(mediaId: String): MediaItem? = browseItemCache[mediaId]?.let(::toMediaItem)

    fun getBrowseContextQueueForTrack(mediaId: String): List<AutoBrowseItem>? = trackToBrowseContext[mediaId]

    fun getContextQueueForTrack(mediaId: String): List<MediaItem>? =
        trackToBrowseContext[mediaId]?.map(::toMediaItem)

    fun buildRootBrowseItem(isRecent: Boolean = false, isSuggested: Boolean = false): AutoBrowseItem {
        val rootId = when {
            isRecent -> RECENT_ROOT_ID
            isSuggested -> SUGGESTED_ROOT_ID
            else -> ROOT_ID
        }
        val title = when {
            isRecent -> "Recently Played"
            isSuggested -> "Suggested"
            else -> "Gamify"
        }
        return AutoBrowseItem(
            mediaId = rootId,
            title = title,
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_FOLDER_MIXED,
            browsableStyle = STYLE_GRID,
            playableStyle = STYLE_LIST,
            contentStyleSupported = true,
            searchSupported = true
        )
    }

    fun buildRootItem(isRecent: Boolean = false, isSuggested: Boolean = false): MediaItem =
        toMediaItem(buildRootBrowseItem(isRecent, isSuggested))

    fun getTopLevelTabModels(): List<AutoBrowseItem> = listOf(
        browsableTab(
            id = TAB_HOME,
            title = "Home",
            iconResName = "ic_auto_home",
            browsableStyle = STYLE_GRID,
            playableStyle = STYLE_LIST
        ),
        browsableTab(
            id = TAB_PLAYLISTS,
            title = "Playlists",
            iconResName = "ic_auto_playlists",
            browsableStyle = STYLE_LIST,
            playableStyle = STYLE_LIST
        ),
        browsableTab(
            id = TAB_FAVORITES,
            title = "Favorites",
            iconResName = "ic_auto_favorites",
            browsableStyle = STYLE_GRID,
            playableStyle = STYLE_LIST
        ),
        browsableTab(
            id = TAB_LIBRARY,
            title = "Library",
            iconResName = "ic_auto_library",
            browsableStyle = STYLE_CATEGORY_LIST,
            playableStyle = STYLE_LIST
        )
    )

    fun getTopLevelTabs(): List<MediaItem> = getTopLevelTabModels().map(::toMediaItem)

    fun getChildrenModels(parentId: String, creds: NavCreds?): List<AutoBrowseItem> {
        if (parentId == ROOT_ID) return getTopLevelTabModels()

        if (parentId == RECENT_ROOT_ID) {
            return buildRecentResumptionItems(creds)
        }

        if (parentId == SUGGESTED_ROOT_ID) {
            return if (creds == null) emptyList() else buildHomeItems(creds).take(10)
        }

        if (parentId == LIB_DOWNLOADS) {
            return buildDownloadsItems(creds)
        }

        if (parentId == LIB_DRIVE_RADIO) {
            return if (creds != null || offlineStore?.hasOfflineTracks() == true) {
                buildDriveRadioItems()
            } else {
                listOf(
                    infoPlaceholder(
                        id = "signin_prompt",
                        title = "Sign in on Gamify",
                        subtitle = "Open Gamify on your phone to connect your Navidrome library"
                    )
                )
            }
        }

        if (creds == null) {
            if (parentId == TAB_LIBRARY && offlineStore?.hasOfflineTracks() == true) {
                return buildLibraryHubItems()
            }
            if (parentId == TAB_HOME && offlineStore?.hasOfflineTracks() == true) {
                return buildDownloadsItems(null)
            }
            return listOf(
                infoPlaceholder(
                    id = "signin_prompt",
                    title = "Sign in on Gamify",
                    subtitle = "Open Gamify on your phone to connect your Navidrome library"
                )
            )
        }

        return when {
            parentId == TAB_HOME -> buildHomeItems(creds)
            parentId == TAB_PLAYLISTS -> buildPlaylistsItems(creds)
            parentId == TAB_FAVORITES -> buildFavoritesItems(creds)
            parentId == TAB_LIBRARY -> buildLibraryHubItems()
            parentId == LIB_ARTISTS -> buildArtistsItems(creds)
            parentId == LIB_ALBUMS -> buildAlbumsItems(creds, "alphabeticalByName", 60)
            parentId == LIB_GENRES -> buildGenresItems(creds)
            parentId == LIB_NEWEST -> buildAlbumsItems(creds, "newest", 40)
            parentId == LIB_FREQUENT -> buildAlbumsItems(creds, "frequent", 40)
            parentId == LIB_DOWNLOADS -> buildDownloadsItems(creds)
            parentId == LIB_DRIVE_RADIO -> buildDriveRadioItems()
            parentId.startsWith(PREFIX_ALBUM) -> buildAlbumTracksItems(creds, parentId.removePrefix(PREFIX_ALBUM))
            parentId.startsWith(PREFIX_PLAYLIST) -> buildPlaylistTracksItems(creds, parentId.removePrefix(PREFIX_PLAYLIST))
            parentId.startsWith(PREFIX_ARTIST) -> buildArtistDetailItems(creds, parentId.removePrefix(PREFIX_ARTIST))
            parentId.startsWith(PREFIX_GENRE) -> buildGenreTracksItems(creds, parentId.removePrefix(PREFIX_GENRE))
            else -> emptyList()
        }
    }

    fun getChildren(parentId: String, creds: NavCreds?): List<MediaItem> =
        getChildrenModels(parentId, creds).map(::toMediaItem)

    fun getItemModel(mediaId: String, creds: NavCreds?): AutoBrowseItem? {
        if (mediaId == ROOT_ID) return buildRootBrowseItem(false)
        if (mediaId == RECENT_ROOT_ID) return buildRootBrowseItem(true)
        if (mediaId == LIB_DRIVE_RADIO) return buildDriveRadioCategoryItem()
        getTopLevelTabModels().firstOrNull { it.mediaId == mediaId }?.let { return it }
        browseItemCache[mediaId]?.let { return it }

        if (creds == null) return null
        if (mediaId.startsWith(PREFIX_ALBUM)) {
            val id = mediaId.removePrefix(PREFIX_ALBUM)
            val songs = client.getAlbumSongs(creds, id)
            if (songs.isNotEmpty()) {
                val first = songs.first()
                return albumToBrowseItem(
                    creds,
                    AutoAlbum(
                        id = id,
                        name = first.album.ifBlank { "Album" },
                        artist = first.artist,
                        coverArt = first.coverArt
                    )
                )
            }
        }
        return null
    }

    fun getItem(mediaId: String, creds: NavCreds?): MediaItem? =
        getItemModel(mediaId, creds)?.let(::toMediaItem)

    fun searchModels(creds: NavCreds?, query: String): List<AutoBrowseItem> {
        if (query.isBlank()) return emptyList()
        val out = ArrayList<AutoBrowseItem>()
        if (creds != null) {
            val res = client.search(creds, query, songCount = 15, albumCount = 8, artistCount = 6)
            if (res.songs.isNotEmpty()) {
                out.addAll(songsToBrowseItems(creds, res.songs, groupTitle = "Songs"))
            }
            if (res.albums.isNotEmpty()) {
                res.albums.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Albums")) }
            }
            if (res.artists.isNotEmpty()) {
                res.artists.forEach { out.add(artistToBrowseItem(creds, it, groupTitle = "Artists")) }
            }
            if (res.playlists.isNotEmpty()) {
                res.playlists.forEach { out.add(playlistToBrowseItem(creds, it, groupTitle = "Playlists")) }
            }
        }
        // Zero-signal fallback: search locally downloaded tracks
        if (out.isEmpty() && offlineStore != null) {
            val offlineMatches = offlineStore.searchOfflineSongs(query)
            if (offlineMatches.isNotEmpty()) {
                out.addAll(songsToBrowseItems(creds, offlineMatches, groupTitle = "Offline Downloads"))
            }
        }
        return out
    }

    fun search(creds: NavCreds?, query: String): List<MediaItem> =
        searchModels(creds, query).map(::toMediaItem)

    fun resolvePlayableActionModels(creds: NavCreds?, mediaId: String): ResolvedBrowseQueue? {
        if (mediaId == ACTION_SHUFFLE_DOWNLOADS) {
            val offline = offlineStore?.listOfflineSongs().orEmpty().shuffled()
            return if (offline.isEmpty()) null
            else ResolvedBrowseQueue(songsToBrowseItems(creds, offline), startIndex = 0, enableShuffle = true)
        }
        if (creds == null) {
            val offline = offlineStore?.listOfflineSongs().orEmpty().shuffled()
            return if (offline.isEmpty()) null
            else ResolvedBrowseQueue(songsToBrowseItems(null, offline), startIndex = 0, enableShuffle = true)
        }
        return when {
            mediaId == ACTION_SHUFFLE_FAVORITES -> {
                val (starred, _) = client.getStarred(creds)
                val songs = when {
                    starred.isNotEmpty() -> starred.shuffled()
                    else -> client.getRandomSongs(creds, 25).ifEmpty {
                        offlineStore?.listOfflineSongs().orEmpty().shuffled()
                    }
                }
                if (songs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, songs), startIndex = 0, enableShuffle = true)
            }
            mediaId == ACTION_DISCOVER_MIX -> {
                val randomSongs = client.getRandomSongs(creds, 30).ifEmpty {
                    offlineStore?.listOfflineSongs().orEmpty().shuffled()
                }
                if (randomSongs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, randomSongs), startIndex = 0, enableShuffle = false)
            }
            mediaId == ACTION_RANDOM_MIX -> {
                val randomSongs = client.getRandomSongs(creds, 30).ifEmpty {
                    offlineStore?.listOfflineSongs().orEmpty()
                }.shuffled()
                if (randomSongs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, randomSongs), startIndex = 0, enableShuffle = true)
            }
            mediaId == ACTION_DRIVE_COMMUTE -> {
                val (starred, _) = client.getStarred(creds)
                val fill = client.getRandomSongs(creds, 25)
                val combined = spaceDriveSongsByArtist(
                    (starred.shuffled() + fill).distinctBy { it.id }.ifEmpty {
                        offlineStore?.listOfflineSongs().orEmpty().shuffled()
                    },
                    limit = 25
                )
                if (combined.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, combined), startIndex = 0, enableShuffle = false)
            }
            mediaId == ACTION_DRIVE_HIGHWAY -> {
                val pool = client.getRandomSongs(creds, 40).ifEmpty {
                    offlineStore?.listOfflineSongs().orEmpty().shuffled()
                }
                val spaced = spaceDriveSongsByArtist(pool, limit = 35)
                if (spaced.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, spaced), startIndex = 0, enableShuffle = false)
            }
            mediaId == ACTION_DRIVE_LATE_NIGHT -> {
                val pool = client.getRandomSongs(creds, 45).ifEmpty {
                    offlineStore?.listOfflineSongs().orEmpty().shuffled()
                }
                val calmFirst = pool.sortedByDescending { song ->
                    val g = song.genre.lowercase()
                    when {
                        g.contains("ambient") || g.contains("chill") || g.contains("acoustic") ||
                            g.contains("lo-fi") || g.contains("lofi") || g.contains("jazz") ||
                            g.contains("classical") || g.contains("folk") || g.contains("piano") -> 2
                        g.contains("metal") || g.contains("hardcore") || g.contains("punk") ||
                            g.contains("dubstep") || g.contains("hardstyle") -> 0
                        else -> 1
                    }
                }
                val spaced = spaceDriveSongsByArtist(calmFirst, limit = 30)
                if (spaced.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, spaced), startIndex = 0, enableShuffle = false)
            }
            mediaId == ACTION_DRIVE_ROAD_TRIP -> {
                val (starred, _) = client.getStarred(creds)
                val discovery = client.getRandomSongs(creds, 35)
                val anchors = starred.shuffled()
                val fresh = discovery.filter { s -> anchors.none { it.id == s.id } }
                val interleaved = ArrayList<AutoSong>(40)
                val maxLen = maxOf(anchors.size, fresh.size)
                for (i in 0 until maxLen) {
                    if (i < anchors.size) interleaved.add(anchors[i])
                    if (i < fresh.size) interleaved.add(fresh[i])
                    if (interleaved.size >= 50) break
                }
                val source = interleaved.ifEmpty {
                    offlineStore?.listOfflineSongs().orEmpty().shuffled()
                }
                val spaced = spaceDriveSongsByArtist(source, limit = 40)
                if (spaced.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, spaced), startIndex = 0, enableShuffle = false)
            }
            mediaId.startsWith(ACTION_SHUFFLE_ALBUM) -> {
                val albumId = mediaId.removePrefix(ACTION_SHUFFLE_ALBUM)
                val songs = client.getAlbumSongs(creds, albumId).shuffled()
                if (songs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, songs), startIndex = 0, enableShuffle = true)
            }
            mediaId.startsWith(ACTION_SHUFFLE_PLAYLIST) -> {
                val playlistId = mediaId.removePrefix(ACTION_SHUFFLE_PLAYLIST)
                val songs = client.getPlaylistSongs(creds, playlistId).shuffled()
                if (songs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, songs), startIndex = 0, enableShuffle = true)
            }
            mediaId.startsWith(ACTION_ARTIST_TOP) -> {
                val artistId = mediaId.removePrefix(ACTION_ARTIST_TOP)
                val (artist, albums) = client.getArtistAlbums(creds, artistId)
                val artistName = artist?.name ?: artistNameById[artistId] ?: ""
                // Collect ALL songs across the artist's albums (not just top 25)
                val collected = ArrayList<AutoSong>()
                val seenIds = HashSet<String>()
                for (alb in albums) {
                    for (s in client.getAlbumSongs(creds, alb.id)) {
                        if (seenIds.add(s.id)) {
                            collected.add(s)
                        }
                    }
                    if (collected.size >= 150) break
                }
                val songs = if (collected.isNotEmpty()) {
                    collected
                } else if (artistName.isNotBlank()) {
                    client.getTopSongs(creds, artistName, 50)
                } else {
                    emptyList()
                }
                if (songs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, songs), startIndex = 0)
            }
            mediaId.startsWith(ACTION_SHUFFLE_GENRE) -> {
                val genre = mediaId.removePrefix(ACTION_SHUFFLE_GENRE)
                var songs = client.getSongsByGenre(creds, genre, 40)
                if (songs.isEmpty()) songs = client.getRandomSongs(creds, 25, genre)
                if (songs.isEmpty()) null
                else ResolvedBrowseQueue(songsToBrowseItems(creds, songs.shuffled()), startIndex = 0, enableShuffle = true)
            }
            else -> null
        }
    }

    fun resolvePlayableAction(creds: NavCreds?, mediaId: String): ResolvedQueue? {
        return resolvePlayableActionModels(creds, mediaId)?.let(::toResolvedQueue)
    }

    fun songToBrowseItem(creds: NavCreds?, song: AutoSong, groupTitle: String? = null): AutoBrowseItem {
        // Always prefer locally downloaded offline audio file when available (zero signal & zero cellular data)
        val localUri = offlineStore?.getLocalFileUri(song.id)
        val streamUrl = localUri ?: creds?.let { client.buildStreamUrl(it, song.id) }
        val coverUrl = creds?.let { GamifyArtworkContentProvider.buildUri(packageName, song.coverArt, size = 512) }
            ?: resourceUriString("ic_auto_download")
        val mediaId = "$PREFIX_TRACK${song.id}"
        val item = AutoBrowseItem(
            mediaId = mediaId,
            title = song.title,
            subtitle = if (song.album.isNotBlank()) "${song.artist} • ${song.album}" else song.artist,
            artist = song.artist,
            album = song.album,
            artworkUri = coverUrl,
            streamUri = streamUrl,
            isBrowsable = false,
            isPlayable = true,
            mediaType = MediaMetadata.MEDIA_TYPE_MUSIC,
            durationSec = song.durationSec,
            trackNumber = song.trackNumber,
            discNumber = song.discNumber,
            releaseYear = song.year,
            genre = song.genre.ifBlank { null },
            groupTitle = groupTitle,
            coverArtId = song.coverArt,
            isStarred = song.starred || store.isStarred(song.id)
        )
        browseItemCache[mediaId] = item
        if (song.starred) {
            store.setStarred(song.id, true)
        }
        return item
    }

    fun songsToBrowseItems(
        creds: NavCreds?,
        songs: List<AutoSong>,
        groupTitle: String? = null
    ): List<AutoBrowseItem> {
        val out = songs.map { songToBrowseItem(creds, it, groupTitle) }
        if (out.size > 1) {
            val snapshot = out.toList()
            for (item in snapshot) {
                trackToBrowseContext[item.mediaId] = snapshot
            }
        }
        return out
    }

    fun songsToMediaItems(
        creds: NavCreds?,
        songs: List<AutoSong>,
        groupTitle: String? = null
    ): List<MediaItem> = songsToBrowseItems(creds, songs, groupTitle).map(::toMediaItem)

    fun resumeEntryToBrowseItem(creds: NavCreds?, entry: ResumeTrackEntry): AutoBrowseItem {
        return songToBrowseItem(
            creds,
            AutoSong(
                id = entry.id,
                title = entry.title,
                artist = entry.artist,
                album = entry.album,
                coverArt = entry.coverArt,
                durationSec = entry.durationSec,
                starred = store.isStarred(entry.id)
            )
        )
    }

    fun resumeEntryToMediaItem(creds: NavCreds?, entry: ResumeTrackEntry): MediaItem =
        toMediaItem(resumeEntryToBrowseItem(creds, entry))

    fun toResolvedQueue(queue: ResolvedBrowseQueue): ResolvedQueue {
        return ResolvedQueue(
            items = queue.items.map(::toMediaItem),
            startIndex = queue.startIndex,
            startPositionMs = queue.startPositionMs,
            enableShuffle = queue.enableShuffle
        )
    }

    fun toMediaItem(item: AutoBrowseItem): MediaItem {
        val extras = Bundle().apply {
            if (item.contentStyleSupported) {
                putBoolean(CONTENT_STYLE_SUPPORTED, true)
            }
            if (item.searchSupported) {
                putBoolean(SEARCH_SUPPORTED, true)
            }
            item.browsableStyle?.let {
                putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, it)
            }
            item.playableStyle?.let {
                putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, it)
            }
            if (!item.groupTitle.isNullOrBlank()) {
                putString(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_GROUP_TITLE, item.groupTitle)
            }
            if (!item.coverArtId.isNullOrBlank()) {
                putString(EXTRA_COVER_ART_ID, item.coverArtId)
            }
            if (item.durationSec > 0) {
                putInt(EXTRA_DURATION_SEC, item.durationSec)
            }
            if (item.isPlayable) {
                putBoolean(EXTRA_IS_STARRED, item.isStarred)
            }
        }

        val metaBuilder = MediaMetadata.Builder()
            .setTitle(item.title)
            .setIsBrowsable(item.isBrowsable)
            .setIsPlayable(item.isPlayable)
            .setMediaType(item.mediaType)
            .setExtras(extras)

        item.subtitle?.let { metaBuilder.setSubtitle(it) }
        item.artist?.let { metaBuilder.setArtist(it) }
        item.album?.let { metaBuilder.setAlbumTitle(it) }
        item.artworkUri?.let { metaBuilder.setArtworkUri(Uri.parse(it)) }
        if (item.durationSec > 0) metaBuilder.setDurationMs(item.durationSec * 1000L)
        if (item.trackNumber > 0) metaBuilder.setTrackNumber(item.trackNumber)
        if (item.discNumber > 0) metaBuilder.setDiscNumber(item.discNumber)
        if (item.releaseYear > 0) metaBuilder.setReleaseYear(item.releaseYear)
        item.genre?.let { metaBuilder.setGenre(it) }

        val builder = MediaItem.Builder()
            .setMediaId(item.mediaId)
            .setMediaMetadata(metaBuilder.build())
        if (!item.streamUri.isNullOrBlank()) {
            builder.setUri(Uri.parse(item.streamUri))
        }
        return builder.build()
    }

    private fun buildHomeItems(creds: NavCreds): List<AutoBrowseItem> {
        val out = ArrayList<AutoBrowseItem>()

        // 1. Quick Mixes
        out.add(
            playableActionItem(
                id = ACTION_SHUFFLE_FAVORITES,
                title = "Shuffle Favorites",
                subtitle = "Play your liked songs",
                iconResName = "ic_auto_shuffle",
                groupTitle = "Quick Mixes"
            )
        )
        out.add(
            playableActionItem(
                id = ACTION_DISCOVER_MIX,
                title = "Discover Mix",
                subtitle = "Fresh tracks from your library",
                iconResName = "ic_auto_radio",
                groupTitle = "Quick Mixes"
            )
        )
        out.add(buildDriveRadioCategoryItem(groupTitle = "Quick Mixes"))

        // 2. Recently Played
        val recent = client.getAlbumList(creds, "recent", size = 8)
        recent.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Recently Played")) }

        // 3. Heavy Rotation (Most Played)
        val frequent = client.getAlbumList(creds, "frequent", size = 8)
        frequent.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Heavy Rotation")) }

        // 4. Recently Added
        val newest = client.getAlbumList(creds, "newest", size = 8)
        newest.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Recently Added")) }

        // 5. Zero-signal fallback: if server returned no albums, surface local offline downloads
        if (recent.isEmpty() && frequent.isEmpty() && newest.isEmpty() && offlineStore != null) {
            val offlineSongs = offlineStore.listOfflineSongs()
            if (offlineSongs.isNotEmpty()) {
                out.add(
                    playableActionItem(
                        id = ACTION_SHUFFLE_DOWNLOADS,
                        title = "Shuffle Offline Downloads",
                        subtitle = "${offlineSongs.size} tracks ready offline",
                        iconResName = "ic_auto_download",
                        groupTitle = "Offline Downloads"
                    )
                )
                out.addAll(songsToBrowseItems(creds, offlineSongs, groupTitle = "Offline Downloads"))
            }
        }

        return out
    }

    private fun buildPlaylistsItems(creds: NavCreds): List<AutoBrowseItem> {
        val playlists = client.getPlaylists(creds)
        if (playlists.isEmpty()) {
            return listOf(
                infoPlaceholder(
                    id = "empty_playlists",
                    title = "No Playlists Yet",
                    subtitle = "Create a playlist in Gamify or Navidrome"
                )
            )
        }
        return playlists.map { playlistToBrowseItem(creds, it) }
    }

    private fun buildFavoritesItems(creds: NavCreds): List<AutoBrowseItem> {
        val (songs, albums) = client.getStarred(creds)
        store.replaceStarredIds(songs.map { it.id })

        if (songs.isEmpty() && albums.isEmpty()) {
            val offline = offlineStore?.listOfflineSongs().orEmpty()
            if (offline.isNotEmpty()) {
                return buildDownloadsItems(creds)
            }
            return listOf(
                infoPlaceholder(
                    id = "empty_favorites",
                    title = "No Favorites Yet",
                    subtitle = "Tap the heart button while playing to save tracks"
                )
            )
        }

        val out = ArrayList<AutoBrowseItem>()
        if (songs.isNotEmpty()) {
            out.add(
                playableActionItem(
                    id = ACTION_SHUFFLE_FAVORITES,
                    title = "Shuffle Liked Songs",
                    subtitle = "${songs.size} tracks",
                    iconResName = "ic_auto_shuffle",
                    groupTitle = "Liked Songs"
                )
            )
            out.addAll(songsToBrowseItems(creds, songs, groupTitle = "Liked Songs"))
        }
        if (albums.isNotEmpty()) {
            albums.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Starred Albums")) }
        }
        return out
    }

    private fun buildDriveRadioCategoryItem(groupTitle: String? = null): AutoBrowseItem =
        browsableCategoryItem(
            id = LIB_DRIVE_RADIO,
            title = "Drive Radio",
            subtitle = "Trip-aware mixes for the road",
            iconResName = "ic_auto_radio",
            childBrowsableStyle = STYLE_LIST,
            groupTitle = groupTitle
        )

    private fun buildDriveRadioItems(): List<AutoBrowseItem> = listOf(
        playableActionItem(
            id = ACTION_DRIVE_COMMUTE,
            title = "Quick Commute",
            subtitle = "15–30 min • High-familiarity hits",
            iconResName = "ic_auto_radio",
            groupTitle = "Drive Radio"
        ),
        playableActionItem(
            id = ACTION_DRIVE_HIGHWAY,
            title = "Highway Cruise",
            subtitle = "45–90 min • Smooth energy arc & harmonic flow",
            iconResName = "ic_auto_radio",
            groupTitle = "Drive Radio"
        ),
        playableActionItem(
            id = ACTION_DRIVE_LATE_NIGHT,
            title = "Late-Night Drive",
            subtitle = "Calm, even loudness for night driving",
            iconResName = "ic_auto_radio",
            groupTitle = "Drive Radio"
        ),
        playableActionItem(
            id = ACTION_DRIVE_ROAD_TRIP,
            title = "Road Trip Mix",
            subtitle = "Balanced discovery & sing-along anchors",
            iconResName = "ic_auto_radio",
            groupTitle = "Drive Radio"
        )
    )

    private fun spaceDriveSongsByArtist(songs: List<AutoSong>, limit: Int, spacing: Int = 3): List<AutoSong> {
        if (songs.isEmpty()) return emptyList()
        val remaining = songs.distinctBy { it.id }.toMutableList()
        val out = ArrayList<AutoSong>(minOf(limit, remaining.size))
        val recentArtists = ArrayList<String>()
        while (out.size < limit && remaining.isNotEmpty()) {
            var chosenIdx = -1
            for (win in minOf(spacing, recentArtists.size) downTo 0) {
                val blocked = if (win > 0) recentArtists.takeLast(win).toSet() else emptySet()
                val idx = remaining.indexOfFirst { s ->
                    val key = s.artist.trim().lowercase()
                    win == 0 || key.isBlank() || key !in blocked
                }
                if (idx >= 0) {
                    chosenIdx = idx
                    break
                }
            }
            val picked = remaining.removeAt(if (chosenIdx >= 0) chosenIdx else 0)
            out.add(picked)
            val key = picked.artist.trim().lowercase()
            if (key.isNotBlank()) recentArtists.add(key)
        }
        return out
    }

    private fun buildLibraryHubItems(): List<AutoBrowseItem> = listOf(
        browsableCategoryItem(LIB_DOWNLOADS, "Downloads", "Available offline", "ic_auto_download", STYLE_LIST),
        browsableCategoryItem(LIB_ARTISTS, "Artists", "Browse by artist", "ic_auto_artist", STYLE_LIST),
        browsableCategoryItem(LIB_ALBUMS, "Albums", "All albums A–Z", "ic_auto_album", STYLE_GRID),
        browsableCategoryItem(LIB_GENRES, "Genres", "Browse by genre", "ic_auto_genre", STYLE_LIST),
        browsableCategoryItem(LIB_NEWEST, "Recently Added", "Latest additions", "ic_auto_recent", STYLE_GRID),
        browsableCategoryItem(LIB_FREQUENT, "Most Played", "Your top albums", "ic_auto_trending", STYLE_GRID)
    )

    private fun buildDownloadsItems(creds: NavCreds?): List<AutoBrowseItem> {
        val offline = offlineStore?.listOfflineSongs().orEmpty()
        if (offline.isEmpty()) {
            return listOf(
                infoPlaceholder(
                    id = "empty_downloads",
                    title = "No Offline Downloads",
                    subtitle = "Download tracks in Gamify on your phone for offline car playback"
                )
            )
        }
        val out = ArrayList<AutoBrowseItem>(offline.size + 1)
        out.add(
            playableActionItem(
                id = ACTION_SHUFFLE_DOWNLOADS,
                title = "Shuffle Downloads",
                subtitle = "${offline.size} tracks offline",
                iconResName = "ic_auto_shuffle",
                groupTitle = "Offline Downloads"
            )
        )
        out.addAll(songsToBrowseItems(creds, offline, groupTitle = "Offline Downloads"))
        return out
    }

    private fun buildArtistsItems(creds: NavCreds): List<AutoBrowseItem> {
        val artists = client.getArtists(creds)
        if (artists.isEmpty()) {
            return listOf(infoPlaceholder("empty_artists", "No Artists Found", "Check your Navidrome library"))
        }
        return artists.map { artistToBrowseItem(creds, it) }
    }

    private fun buildAlbumsItems(creds: NavCreds, type: String, size: Int): List<AutoBrowseItem> {
        val albums = client.getAlbumList(creds, type, size = size)
        if (albums.isEmpty()) {
            return listOf(infoPlaceholder("empty_albums_$type", "No Albums Found", "Check your Navidrome library"))
        }
        return albums.map { albumToBrowseItem(creds, it) }
    }

    private fun buildGenresItems(creds: NavCreds): List<AutoBrowseItem> {
        val genres = client.getGenres(creds)
        if (genres.isEmpty()) {
            return listOf(infoPlaceholder("empty_genres", "No Genres Found", "No genre tags in your library"))
        }
        return genres.map { genreToBrowseItem(it) }
    }

    private fun buildAlbumTracksItems(creds: NavCreds, albumId: String): List<AutoBrowseItem> {
        val songs = client.getAlbumSongs(creds, albumId)
        if (songs.isEmpty()) return emptyList()
        val out = ArrayList<AutoBrowseItem>(songs.size + 1)
        if (songs.size > 1) {
            out.add(
                playableActionItem(
                    id = "$ACTION_SHUFFLE_ALBUM$albumId",
                    title = "Shuffle Album",
                    subtitle = "${songs.size} tracks",
                    iconResName = "ic_auto_shuffle"
                )
            )
        }
        out.addAll(songsToBrowseItems(creds, songs))
        return out
    }

    private fun buildPlaylistTracksItems(creds: NavCreds, playlistId: String): List<AutoBrowseItem> {
        val songs = client.getPlaylistSongs(creds, playlistId)
        if (songs.isEmpty()) return emptyList()
        val out = ArrayList<AutoBrowseItem>(songs.size + 1)
        if (songs.size > 1) {
            out.add(
                playableActionItem(
                    id = "$ACTION_SHUFFLE_PLAYLIST$playlistId",
                    title = "Shuffle Playlist",
                    subtitle = "${songs.size} tracks",
                    iconResName = "ic_auto_shuffle"
                )
            )
        }
        out.addAll(songsToBrowseItems(creds, songs))
        return out
    }

    private fun buildArtistDetailItems(creds: NavCreds, artistId: String): List<AutoBrowseItem> {
        val (artist, albums) = client.getArtistAlbums(creds, artistId)
        if (artist != null) {
            artistNameById[artistId] = artist.name
        }
        val out = ArrayList<AutoBrowseItem>()
        out.add(
            playableActionItem(
                id = "$ACTION_ARTIST_TOP$artistId",
                title = "Play Top Songs",
                subtitle = artist?.name ?: "Popular tracks",
                iconResName = "ic_auto_radio",
                groupTitle = "Top Songs"
            )
        )
        albums.forEach { out.add(albumToBrowseItem(creds, it, groupTitle = "Albums")) }
        return out
    }

    private fun buildGenreTracksItems(creds: NavCreds, genreName: String): List<AutoBrowseItem> {
        val songs = client.getSongsByGenre(creds, genreName, count = 50)
        if (songs.isEmpty()) return emptyList()
        val out = ArrayList<AutoBrowseItem>(songs.size + 1)
        out.add(
            playableActionItem(
                id = "$ACTION_SHUFFLE_GENRE$genreName",
                title = "Shuffle $genreName",
                subtitle = "${songs.size} tracks",
                iconResName = "ic_auto_shuffle"
            )
        )
        out.addAll(songsToBrowseItems(creds, songs))
        return out
    }

    private fun buildRecentResumptionItems(creds: NavCreds?): List<AutoBrowseItem> {
        if (creds == null) return emptyList()
        val snap = store.loadResumeSnapshot() ?: return emptyList()
        val current = snap.tracks.getOrNull(snap.currentIndex) ?: snap.tracks.firstOrNull() ?: return emptyList()
        return listOf(resumeEntryToBrowseItem(creds, current))
    }

    private fun albumToBrowseItem(
        creds: NavCreds,
        album: AutoAlbum,
        groupTitle: String? = null
    ): AutoBrowseItem {
        val coverUrl = GamifyArtworkContentProvider.buildUri(packageName, album.coverArt, size = 512)
        val subtitle = if (album.year > 0) "${album.artist} • ${album.year}" else album.artist
        val mediaId = "$PREFIX_ALBUM${album.id}"
        val item = AutoBrowseItem(
            mediaId = mediaId,
            title = album.name,
            subtitle = subtitle,
            artist = album.artist,
            artworkUri = coverUrl,
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_ALBUM,
            playableStyle = STYLE_LIST,
            groupTitle = groupTitle,
            coverArtId = album.coverArt
        )
        browseItemCache[mediaId] = item
        return item
    }

    private fun artistToBrowseItem(
        creds: NavCreds,
        artist: AutoArtist,
        groupTitle: String? = null
    ): AutoBrowseItem {
        artistNameById[artist.id] = artist.name
        val coverUrl = GamifyArtworkContentProvider.buildUri(packageName, artist.coverArt, size = 512)
        val subtitle = if (artist.albumCount == 1) "1 album" else "${artist.albumCount} albums"
        val mediaId = "$PREFIX_ARTIST${artist.id}"
        val item = AutoBrowseItem(
            mediaId = mediaId,
            title = artist.name,
            subtitle = subtitle,
            artworkUri = coverUrl,
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_ARTIST,
            browsableStyle = STYLE_GRID,
            groupTitle = groupTitle,
            coverArtId = artist.coverArt
        )
        browseItemCache[mediaId] = item
        return item
    }

    private fun playlistToBrowseItem(
        creds: NavCreds,
        playlist: AutoPlaylist,
        groupTitle: String? = null
    ): AutoBrowseItem {
        val coverUrl = GamifyArtworkContentProvider.buildUri(packageName, playlist.coverArt, size = 512)
        val subtitle = buildString {
            append(if (playlist.songCount == 1) "1 track" else "${playlist.songCount} tracks")
            if (playlist.durationSec >= 60) {
                val mins = playlist.durationSec / 60
                append(" • ${mins} min")
            }
        }
        val mediaId = "$PREFIX_PLAYLIST${playlist.id}"
        val item = AutoBrowseItem(
            mediaId = mediaId,
            title = playlist.name,
            subtitle = subtitle,
            artworkUri = coverUrl,
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_PLAYLIST,
            playableStyle = STYLE_LIST,
            groupTitle = groupTitle,
            coverArtId = playlist.coverArt
        )
        browseItemCache[mediaId] = item
        return item
    }

    private fun genreToBrowseItem(genre: AutoGenre): AutoBrowseItem {
        val subtitle = if (genre.songCount == 1) "1 track" else "${genre.songCount} tracks"
        val mediaId = "$PREFIX_GENRE${genre.name}"
        val item = AutoBrowseItem(
            mediaId = mediaId,
            title = genre.name,
            subtitle = subtitle,
            artworkUri = resourceUriString("ic_auto_genre"),
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_GENRE
        )
        browseItemCache[mediaId] = item
        return item
    }

    private fun playableActionItem(
        id: String,
        title: String,
        subtitle: String,
        iconResName: String,
        groupTitle: String? = null
    ): AutoBrowseItem {
        val item = AutoBrowseItem(
            mediaId = id,
            title = title,
            subtitle = subtitle,
            artworkUri = resourceUriString(iconResName),
            isBrowsable = false,
            isPlayable = true,
            mediaType = MediaMetadata.MEDIA_TYPE_MUSIC,
            groupTitle = groupTitle
        )
        browseItemCache[id] = item
        return item
    }

    private fun browsableTab(
        id: String,
        title: String,
        iconResName: String,
        browsableStyle: Int,
        playableStyle: Int
    ): AutoBrowseItem = AutoBrowseItem(
        mediaId = id,
        title = title,
        artworkUri = resourceUriString(iconResName),
        isBrowsable = true,
        isPlayable = false,
        mediaType = MediaMetadata.MEDIA_TYPE_FOLDER_MIXED,
        browsableStyle = browsableStyle,
        playableStyle = playableStyle
    )

    private fun browsableCategoryItem(
        id: String,
        title: String,
        subtitle: String,
        iconResName: String,
        childBrowsableStyle: Int,
        groupTitle: String? = null
    ): AutoBrowseItem {
        val item = AutoBrowseItem(
            mediaId = id,
            title = title,
            subtitle = subtitle,
            artworkUri = resourceUriString(iconResName),
            isBrowsable = true,
            isPlayable = false,
            mediaType = MediaMetadata.MEDIA_TYPE_FOLDER_MIXED,
            browsableStyle = childBrowsableStyle,
            playableStyle = STYLE_LIST,
            groupTitle = groupTitle
        )
        browseItemCache[id] = item
        return item
    }

    private fun infoPlaceholder(id: String, title: String, subtitle: String): AutoBrowseItem =
        AutoBrowseItem(
            mediaId = id,
            title = title,
            subtitle = subtitle,
            isBrowsable = false,
            isPlayable = false
        )

    private fun resourceUriString(drawableName: String): String =
        "android.resource://$packageName/drawable/$drawableName"

    companion object {
        const val ROOT_ID = "gamify_root"
        const val RECENT_ROOT_ID = "gamify_recent_root"
        const val SUGGESTED_ROOT_ID = "gamify_suggested_root"

        const val TAB_HOME = "gamify_home"
        const val TAB_PLAYLISTS = "gamify_playlists"
        const val TAB_FAVORITES = "gamify_favorites"
        const val TAB_LIBRARY = "gamify_library"

        const val LIB_DOWNLOADS = "library_downloads"
        const val LIB_ARTISTS = "library_artists"
        const val LIB_ALBUMS = "library_albums"
        const val LIB_GENRES = "library_genres"
        const val LIB_NEWEST = "library_newest"
        const val LIB_FREQUENT = "library_frequent"
        const val LIB_DRIVE_RADIO = "library_drive_radio"

        const val PREFIX_ALBUM = "album:"
        const val PREFIX_PLAYLIST = "playlist:"
        const val PREFIX_ARTIST = "artist:"
        const val PREFIX_GENRE = "genre:"
        const val PREFIX_TRACK = "track:"

        const val ACTION_SHUFFLE_FAVORITES = "action:shuffle_favorites"
        const val ACTION_SHUFFLE_DOWNLOADS = "action:shuffle_downloads"
        const val ACTION_DISCOVER_MIX = "action:discover_mix"
        const val ACTION_RANDOM_MIX = "action:random_mix"
        const val ACTION_SHUFFLE_ALBUM = "action:shuffle_album:"
        const val ACTION_SHUFFLE_PLAYLIST = "action:shuffle_playlist:"
        const val ACTION_ARTIST_TOP = "action:artist_top:"
        const val ACTION_SHUFFLE_GENRE = "action:shuffle_genre:"
        const val ACTION_DRIVE_COMMUTE = "action:drive_commute"
        const val ACTION_DRIVE_HIGHWAY = "action:drive_highway"
        const val ACTION_DRIVE_LATE_NIGHT = "action:drive_late_night"
        const val ACTION_DRIVE_ROAD_TRIP = "action:drive_road_trip"

        const val EXTRA_COVER_ART_ID = "dev.emify.client.EXTRA_COVER_ART_ID"
        const val EXTRA_DURATION_SEC = "dev.emify.client.EXTRA_DURATION_SEC"
        const val EXTRA_IS_STARRED = "dev.emify.client.EXTRA_IS_STARRED"

        const val STYLE_LIST = MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM
        const val STYLE_GRID = MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM
        const val STYLE_CATEGORY_LIST = MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_CATEGORY_LIST_ITEM

        private const val CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED"
        private const val SEARCH_SUPPORTED = "android.media.browse.SEARCH_SUPPORTED"

        /**
         * Paginates a list according to Media3 `page` (0-indexed) and `pageSize` parameters,
         * preventing Binder TransactionTooLargeException on large libraries.
         */
        fun <T> paginate(items: List<T>, page: Int, pageSize: Int): List<T> {
            if (items.isEmpty()) return emptyList()
            if (page < 0) return emptyList()
            if (pageSize <= 0 || pageSize == Int.MAX_VALUE) {
                return if (page == 0) items else emptyList()
            }
            val start = page.toLong() * pageSize.toLong()
            if (start >= items.size) return emptyList()
            val end = minOf(start + pageSize.toLong(), items.size.toLong()).toInt()
            return items.subList(start.toInt(), end)
        }
    }
}
