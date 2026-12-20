package dev.emify.client.auto

import androidx.media3.common.util.UnstableApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@UnstableApi
class AutoBrowseTreeTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var server: MockSubsonicServer
    private lateinit var client: SubsonicAutoClient
    private lateinit var store: PlaybackStateStore
    private lateinit var tree: AutoBrowseTree
    private lateinit var creds: NavCreds

    @Before
    fun setUp() {
        server = MockSubsonicServer().apply { start() }
        client = SubsonicAutoClient()
        store = PlaybackStateStore(tempFolder.newFolder("auto_browse"))
        tree = AutoBrowseTree(client, store, "dev.emify.client")
        creds = NavCreds(server.baseUrl, "driver", "pw")
    }

    @After
    fun tearDown() {
        server.stop()
    }

    @Test
    fun rootAndTopLevelTabs_exposeSpotifyParityMetadataAndIcons() {
        val root = tree.buildRootBrowseItem(isRecent = false)
        assertEquals(AutoBrowseTree.ROOT_ID, root.mediaId)
        assertTrue(root.contentStyleSupported)
        assertTrue(root.searchSupported)
        assertTrue(root.isBrowsable)
        assertFalse(root.isPlayable)

        val tabs = tree.getChildrenModels(AutoBrowseTree.ROOT_ID, creds)
        assertEquals(4, tabs.size)
        assertEquals(
            listOf(
                AutoBrowseTree.TAB_HOME,
                AutoBrowseTree.TAB_PLAYLISTS,
                AutoBrowseTree.TAB_FAVORITES,
                AutoBrowseTree.TAB_LIBRARY
            ),
            tabs.map { it.mediaId }
        )
        // Every tab must have a monochrome vector drawable resource icon URI for Android Auto top bar
        tabs.forEach { tab ->
            val art = tab.artworkUri.orEmpty()
            assertTrue(
                "Tab ${tab.mediaId} missing icon: $art",
                art.startsWith("android.resource://dev.emify.client/drawable/ic_auto_")
            )
            assertTrue(tab.isBrowsable)
            assertFalse(tab.isPlayable)
        }
    }

    @Test
    fun homeTab_containsGroupedQuickMixesRecentFrequentAndNewest() {
        val home = tree.getChildrenModels(AutoBrowseTree.TAB_HOME, creds)
        val groups = home.mapNotNull { it.groupTitle }.distinct()

        assertEquals(
            listOf("Quick Mixes", "Recently Played", "Heavy Rotation", "Recently Added"),
            groups
        )
        assertTrue(home.any { it.mediaId == AutoBrowseTree.ACTION_SHUFFLE_FAVORITES && it.isPlayable })
        assertTrue(home.any { it.mediaId == AutoBrowseTree.ACTION_DISCOVER_MIX && it.isPlayable })
    }

    @Test
    fun signedOutState_returnsClearSignInPrompt() {
        val items = tree.getChildrenModels(AutoBrowseTree.TAB_HOME, null)
        assertEquals(1, items.size)
        assertEquals("signin_prompt", items[0].mediaId)
        assertEquals("Sign in on Gamify", items[0].title)
    }

    @Test
    fun libraryHubAndDrillDowns_supportArtistsAlbumsGenresAndContextQueues() {
        val hub = tree.getChildrenModels(AutoBrowseTree.TAB_LIBRARY, creds)
        assertEquals(6, hub.size)
        assertEquals(AutoBrowseTree.LIB_DOWNLOADS, hub[0].mediaId)

        // Artists -> Artist Detail -> Top Songs action + Albums
        val artists = tree.getChildrenModels(AutoBrowseTree.LIB_ARTISTS, creds)
        assertEquals(2, artists.size)
        val artistDetail = tree.getChildrenModels("${AutoBrowseTree.PREFIX_ARTIST}ar1", creds)
        assertEquals("${AutoBrowseTree.ACTION_ARTIST_TOP}ar1", artistDetail[0].mediaId)
        assertEquals(3, artistDetail.size) // 1 action + 2 albums

        // Album -> Shuffle Album + tracks with rich metadata & context queue
        val albumItems = tree.getChildrenModels("${AutoBrowseTree.PREFIX_ALBUM}alb_disc", creds)
        assertEquals("${AutoBrowseTree.ACTION_SHUFFLE_ALBUM}alb_disc", albumItems[0].mediaId)
        assertEquals(4, albumItems.size) // 1 shuffle action + 3 tracks
        val firstTrack = albumItems[1]
        assertEquals("${AutoBrowseTree.PREFIX_TRACK}s1", firstTrack.mediaId)
        assertEquals(320, firstTrack.durationSec)
        assertEquals(1, firstTrack.trackNumber)
        assertEquals(2001, firstTrack.releaseYear)
        assertEquals("Electronic", firstTrack.genre)
        assertTrue(firstTrack.isPlayable)
        assertNotNull(firstTrack.streamUri)

        val ctxQueue = tree.getBrowseContextQueueForTrack("${AutoBrowseTree.PREFIX_TRACK}s2")
        assertNotNull(ctxQueue)
        assertEquals(3, ctxQueue!!.size)

        // Genres -> Genre tracks
        val genres = tree.getChildrenModels(AutoBrowseTree.LIB_GENRES, creds)
        assertEquals(3, genres.size)
        val genreTracks = tree.getChildrenModels("${AutoBrowseTree.PREFIX_GENRE}Electronic", creds)
        assertEquals("${AutoBrowseTree.ACTION_SHUFFLE_GENRE}Electronic", genreTracks[0].mediaId)
        assertEquals(3, genreTracks.size)
    }

    @Test
    fun favoritesAndPlaylists_exposeShuffleActionsAndStarredSync() {
        val favs = tree.getChildrenModels(AutoBrowseTree.TAB_FAVORITES, creds)
        assertEquals(AutoBrowseTree.ACTION_SHUFFLE_FAVORITES, favs[0].mediaId)
        assertTrue(store.isStarred("s1"))
        assertTrue(store.isStarred("s2"))
        // Includes Starred Albums section too
        assertTrue(favs.any { it.mediaId == "${AutoBrowseTree.PREFIX_ALBUM}alb_star_1" })

        val playlists = tree.getChildrenModels(AutoBrowseTree.TAB_PLAYLISTS, creds)
        assertEquals(2, playlists.size)
        val plTracks = tree.getChildrenModels("${AutoBrowseTree.PREFIX_PLAYLIST}pl1", creds)
        assertEquals("${AutoBrowseTree.ACTION_SHUFFLE_PLAYLIST}pl1", plTracks[0].mediaId)
        assertEquals(3, plTracks.size)
    }

    @Test
    fun search_returnsGroupedSongsAlbumsArtistsAndPlaylists() {
        val daftResults = tree.searchModels(creds, "Daft Punk")
        val groups = daftResults.mapNotNull { it.groupTitle }.distinct()
        assertEquals(listOf("Songs", "Albums", "Artists"), groups)

        val chillResults = tree.searchModels(creds, "Chill")
        assertTrue(chillResults.any { it.mediaId == "${AutoBrowseTree.PREFIX_PLAYLIST}pl1" })
    }

    @Test
    fun resolvePlayableActions_returnsPlayableQueuesForAllMixesAndShuffles() {
        val actions = listOf(
            AutoBrowseTree.ACTION_SHUFFLE_FAVORITES,
            AutoBrowseTree.ACTION_DISCOVER_MIX,
            AutoBrowseTree.ACTION_RANDOM_MIX,
            "${AutoBrowseTree.ACTION_SHUFFLE_ALBUM}alb_disc",
            "${AutoBrowseTree.ACTION_SHUFFLE_PLAYLIST}pl1",
            "${AutoBrowseTree.ACTION_ARTIST_TOP}ar1",
            "${AutoBrowseTree.ACTION_SHUFFLE_GENRE}Electronic"
        )
        for (action in actions) {
            val resolved = tree.resolvePlayableActionModels(creds, action)
            assertNotNull("Expected non-null queue for $action", resolved)
            assertTrue("Expected non-empty queue for $action", resolved!!.items.isNotEmpty())
            assertTrue("Expected playable stream URI for $action", resolved.items.all { !it.streamUri.isNullOrBlank() })
        }
    }

    @Test
    fun recentRoot_returnsLastPlayedTrackForAndroidAutoResumptionCard() {
        store.saveResumeSnapshot(
            ResumeSnapshot(
                tracks = listOf(
                    ResumeTrackEntry("s10", "Midnight City", "M83", "Hurry Up", "cov_s10", 243)
                ),
                currentIndex = 0,
                positionMs = 60_000L,
                shuffleEnabled = false,
                repeatMode = 0,
                updatedAtMs = System.currentTimeMillis()
            )
        )
        val recentRoot = tree.buildRootBrowseItem(isRecent = true)
        assertEquals(AutoBrowseTree.RECENT_ROOT_ID, recentRoot.mediaId)

        val children = tree.getChildrenModels(AutoBrowseTree.RECENT_ROOT_ID, creds)
        assertEquals(1, children.size)
        assertEquals("${AutoBrowseTree.PREFIX_TRACK}s10", children[0].mediaId)
        assertEquals("Midnight City", children[0].title)

        val suggestedRoot = tree.buildRootBrowseItem(isRecent = false, isSuggested = true)
        assertEquals(AutoBrowseTree.SUGGESTED_ROOT_ID, suggestedRoot.mediaId)
        val suggestedItems = tree.getChildrenModels(AutoBrowseTree.SUGGESTED_ROOT_ID, creds)
        assertTrue(suggestedItems.isNotEmpty())
        assertTrue(suggestedItems.size <= 10)
    }

    @Test
    fun paginate_handlesAllBoundaryConditionsSafely() {
        val list = (1..10).toList()
        assertEquals(listOf(1, 2, 3), AutoBrowseTree.paginate(list, 0, 3))
        assertEquals(listOf(4, 5, 6), AutoBrowseTree.paginate(list, 1, 3))
        assertEquals(listOf(10), AutoBrowseTree.paginate(list, 3, 3))
        assertEquals(emptyList<Int>(), AutoBrowseTree.paginate(list, 4, 3))
        assertEquals(emptyList<Int>(), AutoBrowseTree.paginate(list, -1, 3))
        assertEquals(list, AutoBrowseTree.paginate(list, 0, Int.MAX_VALUE))
        assertEquals(emptyList<Int>(), AutoBrowseTree.paginate(list, 1, Int.MAX_VALUE))
    }
}
