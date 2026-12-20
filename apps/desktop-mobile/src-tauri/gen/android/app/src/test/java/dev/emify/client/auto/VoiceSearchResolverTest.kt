package dev.emify.client.auto

import androidx.media3.common.util.UnstableApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@UnstableApi
class VoiceSearchResolverTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var server: MockSubsonicServer
    private lateinit var client: SubsonicAutoClient
    private lateinit var store: PlaybackStateStore
    private lateinit var tree: AutoBrowseTree
    private lateinit var resolver: VoiceSearchResolver
    private lateinit var creds: NavCreds

    @Before
    fun setUp() {
        server = MockSubsonicServer().apply { start() }
        client = SubsonicAutoClient()
        store = PlaybackStateStore(tempFolder.newFolder("voice_search"))
        tree = AutoBrowseTree(client, store, "dev.emify.client")
        resolver = VoiceSearchResolver(client, tree, store)
        creds = NavCreds(server.baseUrl, "driver", "pw")
    }

    @After
    fun tearDown() {
        server.stop()
    }

    @Test
    fun structuredPlaylistFocus_resolvesAndPlaysFullPlaylist() {
        val res = resolver.resolveRequest(
            creds,
            AutoVoiceRequest(
                query = "Chill Vibes",
                focus = VoiceSearchResolver.PLAYLIST_CONTENT_TYPE,
                playlist = "Chill Vibes"
            )
        )
        assertNotNull(res)
        assertEquals(2, res!!.items.size)
        assertEquals("Midnight City", res.items[0].title)
    }

    @Test
    fun structuredGenreFocus_resolvesAndShufflesGenreTracks() {
        val res = resolver.resolveRequest(
            creds,
            AutoVoiceRequest(
                query = "Electronic",
                focus = VoiceSearchResolver.GENRE_CONTENT_TYPE,
                genre = "Electronic"
            )
        )
        assertNotNull(res)
        assertEquals(2, res!!.items.size)
        assertEquals(true, res.enableShuffle)
    }

    @Test
    fun structuredArtistFocus_resolvesTopSongs() {
        val res = resolver.resolveRequest(
            creds,
            AutoVoiceRequest(
                query = "Daft Punk",
                focus = VoiceSearchResolver.ARTIST_CONTENT_TYPE,
                artist = "Daft Punk"
            )
        )
        assertNotNull(res)
        assertEquals(2, res!!.items.size)
        assertEquals("One More Time", res.items[0].title)
    }

    @Test
    fun structuredAlbumFocus_resolvesFullAlbumTracks() {
        val res = resolver.resolveRequest(
            creds,
            AutoVoiceRequest(
                query = "Discovery",
                focus = VoiceSearchResolver.ALBUM_CONTENT_TYPE,
                album = "Discovery",
                artist = "Daft Punk"
            )
        )
        assertNotNull(res)
        assertEquals(3, res!!.items.size)
        assertEquals("One More Time", res.items[0].title)
    }

    @Test
    fun structuredSongFocus_ranksBestMatchFirstAndAppendsSimilarSongs() {
        val res = resolver.resolveRequest(
            creds,
            AutoVoiceRequest(
                query = "One More Time by Daft Punk",
                focus = VoiceSearchResolver.AUDIO_CONTENT_TYPE,
                title = "One More Time",
                artist = "Daft Punk"
            )
        )
        assertNotNull(res)
        assertEquals("One More Time", res!!.items[0].title)
        // Appends similar songs so driving playback continues seamlessly
        assertTrue(res.items.size > 2)
    }

    @Test
    fun unstructuredQueries_routePlaylistArtistSongAndGenreIntelligently() {
        // "my Chill Vibes playlist"
        val pl = resolver.resolveRequest(creds, AutoVoiceRequest(query = "my Chill Vibes playlist"))
        assertNotNull(pl)
        assertEquals("Midnight City", pl!!.items[0].title)

        // Exact artist name
        val artist = resolver.resolveRequest(creds, AutoVoiceRequest(query = "Daft Punk"))
        assertNotNull(artist)
        assertEquals("One More Time", artist!!.items[0].title)

        // Genre name
        val genre = resolver.resolveRequest(creds, AutoVoiceRequest(query = "Jazz"))
        assertNotNull(genre)
        assertTrue(genre!!.items.isNotEmpty())
    }

    @Test
    fun emptyQuery_resumesLastPlaybackFirstThenFallsBackToFavorites() {
        // Without resume snapshot -> falls back to shuffled Favorites
        val favFallback = resolver.resolveRequest(creds, AutoVoiceRequest())
        assertNotNull(favFallback)
        assertEquals(2, favFallback!!.items.size)
        assertEquals(true, favFallback.enableShuffle)

        // With resume snapshot -> restores exact saved track & position
        store.saveResumeSnapshot(
            ResumeSnapshot(
                tracks = listOf(
                    ResumeTrackEntry("s10", "Midnight City", "M83", "Hurry Up", "cov_s10", 243),
                    ResumeTrackEntry("s11", "Wait", "M83", "Hurry Up", "cov_s11", 343)
                ),
                currentIndex = 1,
                positionMs = 95_000L,
                shuffleEnabled = false,
                repeatMode = 0,
                updatedAtMs = System.currentTimeMillis()
            )
        )
        val resumed = resolver.resolveRequest(creds, AutoVoiceRequest())
        assertNotNull(resumed)
        assertEquals(1, resumed!!.startIndex)
        assertEquals(95_000L, resumed.startPositionMs)
        assertEquals("${AutoBrowseTree.PREFIX_TRACK}s11", resumed.items[1].mediaId)
    }
}
