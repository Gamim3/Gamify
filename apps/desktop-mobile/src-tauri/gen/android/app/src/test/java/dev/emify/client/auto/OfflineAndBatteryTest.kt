package dev.emify.client.auto

import androidx.media3.common.util.UnstableApi
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

@UnstableApi
class OfflineAndBatteryTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var server: MockSubsonicServer
    private lateinit var dataDir: File
    private lateinit var client: SubsonicAutoClient
    private lateinit var stateStore: PlaybackStateStore
    private lateinit var offlineStore: OfflineTrackStore
    private lateinit var tree: AutoBrowseTree
    private lateinit var voiceResolver: VoiceSearchResolver
    private lateinit var creds: NavCreds

    @Before
    fun setUp() {
        server = MockSubsonicServer().apply { start() }
        dataDir = tempFolder.newFolder("offline_auto")
        client = SubsonicAutoClient()
        stateStore = PlaybackStateStore(dataDir)
        offlineStore = OfflineTrackStore(dataDir)
        tree = AutoBrowseTree(client, stateStore, "dev.emify.client", offlineStore)
        voiceResolver = VoiceSearchResolver(client, tree, stateStore, offlineStore)
        creds = NavCreds(server.baseUrl, "driver", "pw")

        seedOfflineTrack("s1", "s1.mp3", "One More Time", "Daft Punk", "Discovery", 320)
        seedOfflineTrack("off_99", "off_99.ogg", "Tunnel Vision", "Offline Band", "No Signal LP", 215)
    }

    @After
    fun tearDown() {
        server.stop()
    }

    private fun seedOfflineTrack(
        id: String,
        fileName: String,
        title: String,
        artist: String,
        album: String,
        durationSecs: Int
    ) {
        val dir = File(dataDir, OfflineTrackStore.OFFLINE_DIR_NAME).apply { mkdirs() }
        File(dir, fileName).writeBytes(byteArrayOf(0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02))
        val indexFile = File(dir, OfflineTrackStore.INDEX_FILE_NAME)
        val json = if (indexFile.exists()) org.json.JSONObject(indexFile.readText()) else org.json.JSONObject()
        json.put(
            id,
            org.json.JSONObject().apply {
                put("id", id)
                put("fileName", fileName)
                put("mimeType", "audio/mpeg")
                put("sizeBytes", 7)
                put("title", title)
                put("artist", artist)
                put("album", album)
                put("durationSecs", durationSecs)
            }
        )
        indexFile.writeText(json.toString())
    }

    @Test
    fun offlineStore_prefersLocalFileUriEvenWhenOnlineAndIgnoresMissingFiles() {
        val localUri = offlineStore.getLocalFileUri("s1")
        assertNotNull(localUri)
        assertTrue(localUri!!.startsWith("file:"))
        assertNull(offlineStore.getLocalFileUri("nonexistent"))

        // When browsing an online album, downloaded track s1 must use file:// while s2 uses http://
        val albumItems = tree.getChildrenModels("${AutoBrowseTree.PREFIX_ALBUM}alb_disc", creds)
        val s1 = albumItems.first { it.mediaId == "${AutoBrowseTree.PREFIX_TRACK}s1" }
        val s2 = albumItems.first { it.mediaId == "${AutoBrowseTree.PREFIX_TRACK}s2" }
        assertTrue("Expected s1 to use local file:// URI, got ${s1.streamUri}", s1.streamUri!!.startsWith("file:"))
        assertTrue("Expected s2 to use remote http:// URI, got ${s2.streamUri}", s2.streamUri!!.startsWith("http://"))
    }

    @Test
    fun zeroSignal_browseSearchAndVoiceFallBackToOfflineDownloads() {
        // Simulate complete loss of cellular signal / unreachable server
        server.failNextRequests = true
        client.clearCache()

        // 1. Home tab automatically surfaces Offline Downloads section
        val home = tree.getChildrenModels(AutoBrowseTree.TAB_HOME, creds)
        assertTrue(home.any { it.mediaId == AutoBrowseTree.ACTION_SHUFFLE_DOWNLOADS })
        assertTrue(home.any { it.mediaId == "${AutoBrowseTree.PREFIX_TRACK}off_99" && it.streamUri!!.startsWith("file:") })

        // 2. Library -> Downloads lists all local tracks with file:// URIs
        val downloads = tree.getChildrenModels(AutoBrowseTree.LIB_DOWNLOADS, creds)
        assertEquals(AutoBrowseTree.ACTION_SHUFFLE_DOWNLOADS, downloads[0].mediaId)
        assertEquals(3, downloads.size) // 1 shuffle action + 2 offline tracks

        // 3. Search falls back to local offline tracks
        val search = tree.searchModels(creds, "Tunnel Vision")
        assertEquals(1, search.size)
        assertEquals("Tunnel Vision", search[0].title)
        assertTrue(search[0].streamUri!!.startsWith("file:"))

        // 4. Shuffle Downloads & Shuffle Favorites fall back to local files
        val shuffled = tree.resolvePlayableActionModels(creds, AutoBrowseTree.ACTION_SHUFFLE_DOWNLOADS)
        assertNotNull(shuffled)
        assertEquals(2, shuffled!!.items.size)
        assertTrue(shuffled.items.all { it.streamUri!!.startsWith("file:") })

        // 5. Voice search ("Hey Google, play Tunnel Vision") works with zero signal!
        val voice = voiceResolver.resolveRequest(creds, AutoVoiceRequest(query = "Tunnel Vision"))
        assertNotNull(voice)
        assertEquals("Tunnel Vision", voice!!.items[0].title)
        assertTrue(voice.items[0].streamUri!!.startsWith("file:"))

        // 6. Empty voice query ("Hey Google, play music") falls back to shuffled offline tracks
        val emptyVoice = voiceResolver.resolveRequest(creds, AutoVoiceRequest())
        assertNotNull(emptyVoice)
        assertEquals(2, emptyVoice!!.items.size)
        assertTrue(emptyVoice.items.all { it.streamUri!!.startsWith("file:") })
    }

    @Test
    fun adaptiveSyncScheduler_stopsPollingWhenParkedToSaveBattery() {
        // Playing -> 350ms
        assertEquals(
            AdaptiveSyncScheduler.ACTIVE_PLAYBACK_INTERVAL_MS,
            AdaptiveSyncScheduler.nextDelayMs(isPlaying = true, isBuffering = false, msSinceLastActivity = 60_000L)
        )
        // Buffering -> 350ms
        assertEquals(
            AdaptiveSyncScheduler.ACTIVE_PLAYBACK_INTERVAL_MS,
            AdaptiveSyncScheduler.nextDelayMs(isPlaying = false, isBuffering = true, msSinceLastActivity = 60_000L)
        )
        // Recently paused (< 15s) -> 1000ms
        assertEquals(
            AdaptiveSyncScheduler.RECENT_IDLE_INTERVAL_MS,
            AdaptiveSyncScheduler.nextDelayMs(isPlaying = false, isBuffering = false, msSinceLastActivity = 5_000L)
        )
        // Parked / idle (>= 15s) -> null (stop polling completely!)
        assertNull(
            AdaptiveSyncScheduler.nextDelayMs(isPlaying = false, isBuffering = false, msSinceLastActivity = 15_000L)
        )
        assertNull(
            AdaptiveSyncScheduler.nextDelayMs(isPlaying = false, isBuffering = false, msSinceLastActivity = 120_000L)
        )
    }
}
