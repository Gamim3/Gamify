package dev.emify.client.auto

/**
 * Immutable domain models for the Emify / Gamify Android Auto subsystem.
 */
data class NavCreds(
    val baseUrl: String,
    val username: String,
    val password: String,
    val maxBitRate: Int = 0,
    val streamFormat: String = "",
    val infiniteQueue: Boolean = true,
    val scrobbleEnabled: Boolean = true
) {
    val cacheScope: String
        get() = "${baseUrl.trimEnd('/')}::${username.lowercase()}::$maxBitRate::$streamFormat"
}

data class AutoSong(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val albumId: String = "",
    val artistId: String = "",
    val coverArt: String = id,
    val durationSec: Int = 0,
    val trackNumber: Int = 0,
    val discNumber: Int = 0,
    val year: Int = 0,
    val genre: String = "",
    val starred: Boolean = false
)

data class AutoAlbum(
    val id: String,
    val name: String,
    val artist: String,
    val artistId: String = "",
    val coverArt: String = id,
    val year: Int = 0,
    val songCount: Int = 0,
    val genre: String = ""
)

data class AutoArtist(
    val id: String,
    val name: String,
    val albumCount: Int = 0,
    val coverArt: String = id
)

data class AutoPlaylist(
    val id: String,
    val name: String,
    val songCount: Int = 0,
    val durationSec: Int = 0,
    val coverArt: String = id
)

data class AutoGenre(
    val name: String,
    val songCount: Int = 0,
    val albumCount: Int = 0
)

data class AutoSearchResults(
    val songs: List<AutoSong> = emptyList(),
    val albums: List<AutoAlbum> = emptyList(),
    val artists: List<AutoArtist> = emptyList(),
    val playlists: List<AutoPlaylist> = emptyList()
) {
    val isEmpty: Boolean
        get() = songs.isEmpty() && albums.isEmpty() && artists.isEmpty() && playlists.isEmpty()
}

data class ResumeTrackEntry(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val coverArt: String,
    val durationSec: Int = 0
)

data class ResumeSnapshot(
    val tracks: List<ResumeTrackEntry>,
    val currentIndex: Int,
    val positionMs: Long,
    val shuffleEnabled: Boolean,
    val repeatMode: Int,
    val updatedAtMs: Long
)

data class PlayerStateSnapshot(
    val trackId: String,
    val title: String,
    val artist: String,
    val album: String,
    val coverUrl: String,
    val isPlaying: Boolean,
    val positionSec: Double,
    val durationSec: Double,
    val queueIndex: Int,
    val queueSize: Int,
    val shuffle: Boolean,
    val repeatMode: String,
    val isStarred: Boolean,
    val queueTrackIds: List<String> = emptyList(),
    val errorMessage: String? = null,
    val updatedAtMs: Long = System.currentTimeMillis()
)

/**
 * Pure Kotlin representation of a browsable or playable Android Auto item.
 * Decoupled from Android's Parcel/Bundle/Uri runtime so the entire browse tree
 * and voice search engine can be unit-tested on any JVM without Robolectric.
 */
data class AutoBrowseItem(
    val mediaId: String,
    val title: String,
    val subtitle: String? = null,
    val artist: String? = null,
    val album: String? = null,
    val artworkUri: String? = null,
    val streamUri: String? = null,
    val isBrowsable: Boolean,
    val isPlayable: Boolean,
    val mediaType: Int = 0,
    val durationSec: Int = 0,
    val trackNumber: Int = 0,
    val discNumber: Int = 0,
    val releaseYear: Int = 0,
    val genre: String? = null,
    val groupTitle: String? = null,
    val browsableStyle: Int? = null,
    val playableStyle: Int? = null,
    val contentStyleSupported: Boolean = false,
    val searchSupported: Boolean = false,
    val coverArtId: String? = null,
    val isStarred: Boolean = false
)

data class ResolvedBrowseQueue(
    val items: List<AutoBrowseItem>,
    val startIndex: Int = 0,
    val startPositionMs: Long = 0L,
    val enableShuffle: Boolean? = null
)

data class AutoVoiceRequest(
    val query: String = "",
    val focus: String = "",
    val artist: String = "",
    val album: String = "",
    val title: String = "",
    val genre: String = "",
    val playlist: String = ""
) {
    val isEmpty: Boolean
        get() = query.isBlank() &&
            artist.isBlank() &&
            album.isBlank() &&
            title.isBlank() &&
            genre.isBlank() &&
            playlist.isBlank()
}
