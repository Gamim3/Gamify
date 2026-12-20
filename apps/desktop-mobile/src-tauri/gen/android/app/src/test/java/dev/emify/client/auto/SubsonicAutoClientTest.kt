package dev.emify.client.auto

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.atomic.AtomicLong

class SubsonicAutoClientTest {
    private lateinit var server: MockSubsonicServer
    private lateinit var creds: NavCreds
    private val clock = AtomicLong(1_000_000L)

    @Before
    fun setUp() {
        server = MockSubsonicServer().apply { start() }
        creds = NavCreds(
            baseUrl = server.baseUrl,
            username = "alice",
            password = "secret-password",
            maxBitRate = 192,
            streamFormat = "opus"
        )
    }

    @After
    fun tearDown() {
        server.stop()
    }

    @Test
    fun buildSubsonicUrl_generatesValidMd5AuthAndTranscodingParams() {
        val client = SubsonicAutoClient(saltGenerator = { "fixedsalt1" })
        val streamUrl = client.buildStreamUrl(creds, "track-42")
        val expectedToken = client.md5Hex("secret-passwordfixedsalt1")

        assertTrue(streamUrl.startsWith("${server.baseUrl}/rest/stream.view?"))
        assertTrue(streamUrl.contains("u=alice"))
        assertTrue(streamUrl.contains("s=fixedsalt1"))
        assertTrue(streamUrl.contains("t=$expectedToken"))
        assertTrue(streamUrl.contains("id=track-42"))
        assertTrue(streamUrl.contains("maxBitRate=192"))
        assertTrue(streamUrl.contains("format=opus"))
    }

    @Test
    fun buildStreamUrl_omitsTranscodingWhenOriginalRaw() {
        val client = SubsonicAutoClient(saltGenerator = { "salt" })
        val originalCreds = creds.copy(maxBitRate = 0, streamFormat = "raw")
        val streamUrl = client.buildStreamUrl(originalCreds, "t1")

        assertFalse(streamUrl.contains("maxBitRate="))
        assertFalse(streamUrl.contains("format="))
    }

    @Test
    fun allBrowseEndpoints_parseCorrectlyIncludingSingleObjectArrays() {
        val client = SubsonicAutoClient(clockMs = { clock.get() })

        val albums = client.getAlbumList(creds, "recent", size = 8)
        assertEquals(2, albums.size)
        assertEquals("alb_recent_1", albums[0].id)
        assertEquals(2013, albums[0].year)

        val albumSongs = client.getAlbumSongs(creds, "alb_disc")
        assertEquals(3, albumSongs.size)
        assertEquals("One More Time", albumSongs[0].title)
        assertEquals(320, albumSongs[0].durationSec)
        assertTrue(albumSongs[0].starred)
        assertFalse(albumSongs[1].starred)

        // getArtists includes both JSONArray ("D") and single JSONObject ("M")!
        val artists = client.getArtists(creds)
        assertEquals(2, artists.size)
        assertEquals("Daft Punk", artists[0].name)
        assertEquals("M83", artists[1].name)

        val (artist, artistAlbums) = client.getArtistAlbums(creds, "ar1")
        assertEquals("Daft Punk", artist?.name)
        assertEquals(2, artistAlbums.size)

        val playlists = client.getPlaylists(creds)
        assertEquals(2, playlists.size)
        assertEquals("Chill Vibes", playlists[0].name)

        val plSongs = client.getPlaylistSongs(creds, "pl1")
        assertEquals(2, plSongs.size)
        assertEquals("Midnight City", plSongs[0].title)

        // Genres sorted descending by songCount
        val genres = client.getGenres(creds)
        assertEquals(3, genres.size)
        assertEquals("Rock", genres[0].name)
        assertEquals("Electronic", genres[1].name)
        assertEquals("Jazz", genres[2].name)

        val genreSongs = client.getSongsByGenre(creds, "Electronic")
        assertEquals(2, genreSongs.size)
    }

    @Test
    fun cache_servesHitsWithinTtlAndInvalidatesOnStarAndTtlExpiry() {
        val client = SubsonicAutoClient(cacheTtlMs = 30_000L, clockMs = { clock.get() })

        // First call hits HTTP
        val first = client.getStarred(creds)
        assertEquals(2, first.first.size)
        assertEquals(1, server.requests.count { it.path == "getStarred2.view" })

        // Second call within TTL uses cache
        clock.addAndGet(10_000L)
        val second = client.getStarred(creds)
        assertEquals(2, second.first.size)
        assertEquals(1, server.requests.count { it.path == "getStarred2.view" })

        // Starring invalidates favorites cache immediately
        assertTrue(client.setStarred(creds, "s99", true))
        val afterStar = client.getStarred(creds)
        assertEquals(3, afterStar.first.size)
        assertEquals(2, server.requests.count { it.path == "getStarred2.view" })

        // Advancing past TTL triggers fresh HTTP fetch
        clock.addAndGet(35_000L)
        client.getStarred(creds)
        assertEquals(3, server.requests.count { it.path == "getStarred2.view" })
    }

    @Test
    fun search_combinesSubsonicSearch3WithLocalPlaylistMatching() {
        val client = SubsonicAutoClient()
        val res = client.search(creds, "Chill")
        assertEquals(1, res.playlists.size)
        assertEquals("Chill Vibes", res.playlists[0].name)

        val daft = client.search(creds, "Daft Punk")
        assertEquals(2, daft.songs.size)
        assertEquals(1, daft.albums.size)
        assertEquals(1, daft.artists.size)
    }

    @Test
    fun scrobble_andNetworkErrorResilience() {
        val client = SubsonicAutoClient()
        assertTrue(client.scrobble(creds, "s1", submission = false))
        assertTrue(client.scrobble(creds, "s1", submission = true))

        val scrobbleReqs = server.requests.filter { it.path == "scrobble.view" }
        assertEquals(2, scrobbleReqs.size)
        assertEquals("false", scrobbleReqs[0].params["submission"])
        assertEquals("true", scrobbleReqs[1].params["submission"])

        // When server returns 503, client gracefully returns empty/false instead of throwing
        server.failNextRequests = true
        assertFalse(client.scrobble(creds, "s1", submission = true))
        assertTrue(client.getRandomSongs(creds, 10).isEmpty())
    }
}
