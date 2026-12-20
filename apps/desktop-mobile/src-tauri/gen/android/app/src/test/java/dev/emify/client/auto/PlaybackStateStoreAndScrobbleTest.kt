package dev.emify.client.auto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class PlaybackStateStoreAndScrobbleTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun credentials_loadAndClearSecurely() {
        val dir = tempFolder.newFolder("data")
        val store = PlaybackStateStore(dir)
        assertNull(store.loadCredentials())

        File(dir, PlaybackStateStore.FILE_CONFIG).writeText(
            """
            {
              "navidromeUrl": "https://music.example.com/",
              "username": "driver",
              "password": "pw",
              "maxBitRate": 192,
              "streamFormat": "opus",
              "infiniteQueue": false,
              "scrobbleEnabled": true
            }
            """.trimIndent()
        )

        val creds = store.loadCredentials()
        assertNotNull(creds)
        assertEquals("https://music.example.com", creds!!.baseUrl)
        assertEquals("driver", creds.username)
        assertEquals(192, creds.maxBitRate)
        assertEquals("opus", creds.streamFormat)
        assertFalse(creds.infiniteQueue)
        assertTrue(creds.scrobbleEnabled)

        store.clearSessionFiles()
        assertNull(store.loadCredentials())
        assertFalse(File(dir, PlaybackStateStore.FILE_CONFIG).exists())
    }

    @Test
    fun resumeSnapshot_roundTripsAndCapsMaxTracks() {
        val dir = tempFolder.newFolder("resume")
        val store = PlaybackStateStore(dir)

        val tracks = (1..60).map { i ->
            ResumeTrackEntry(
                id = "t$i",
                title = "Track $i",
                artist = "Artist $i",
                album = "Album $i",
                coverArt = "cov$i",
                durationSec = 200 + i
            )
        }

        store.saveResumeSnapshot(
            ResumeSnapshot(
                tracks = tracks,
                currentIndex = 4,
                positionMs = 45_200L,
                shuffleEnabled = true,
                repeatMode = 2,
                updatedAtMs = 123456789L
            )
        )

        val loaded = store.loadResumeSnapshot()
        assertNotNull(loaded)
        assertEquals(PlaybackStateStore.MAX_RESUME_TRACKS, loaded!!.tracks.size)
        assertEquals(4, loaded.currentIndex)
        assertEquals(45_200L, loaded.positionMs)
        assertTrue(loaded.shuffleEnabled)
        assertEquals(2, loaded.repeatMode)
    }

    @Test
    fun pollNextCommand_deduplicatesByMonotonicSequence() {
        val dir = tempFolder.newFolder("cmd")
        val store = PlaybackStateStore(dir)
        val cmdFile = File(dir, PlaybackStateStore.FILE_CMD)

        cmdFile.writeText("""{"seq":100,"action":"pause"}""")
        val first = store.pollNextCommand()
        assertEquals("pause", first?.optString("action"))

        // Same seq should not re-process
        assertNull(store.pollNextCommand())

        // Older seq should be ignored
        cmdFile.writeText("""{"seq":99,"action":"play"}""")
        assertNull(store.pollNextCommand())

        // Newer seq should process
        cmdFile.writeText("""{"seq":101,"action":"shuffle","enabled":true}""")
        val next = store.pollNextCommand()
        assertEquals("shuffle", next?.optString("action"))
        assertTrue(next?.optBoolean("enabled") == true)
    }

    @Test
    fun scrobbleTracker_enforcesMinDurationHalfwayAnd240sCapWithoutDuplicates() {
        val tracker = ScrobbleTracker()

        // Track < 30s never scrobbles
        assertTrue(tracker.onTrackStarted("short"))
        assertFalse(tracker.shouldSubmitScrobble("short", 20.0, 25.0))

        // Standard 200s track scrobbles at >= 100s, once per session
        assertTrue(tracker.onTrackStarted("t1"))
        assertFalse(tracker.shouldSubmitScrobble("t1", 99.0, 200.0))
        assertTrue(tracker.shouldSubmitScrobble("t1", 100.0, 200.0))
        tracker.markSubmitted("t1")
        assertFalse(tracker.shouldSubmitScrobble("t1", 150.0, 200.0))

        // Long 900s (15 min) track scrobbles at 240s (4 min cap), not 450s
        assertTrue(tracker.onTrackStarted("long1"))
        assertFalse(tracker.shouldSubmitScrobble("long1", 239.0, 900.0))
        assertTrue(tracker.shouldSubmitScrobble("long1", 240.0, 900.0))

        // Replaying the same track starts a fresh play session
        tracker.markSubmitted("long1")
        assertFalse(tracker.shouldSubmitScrobble("long1", 250.0, 900.0))
        assertTrue(tracker.onTrackStarted("long1"))
        assertTrue(tracker.shouldSubmitScrobble("long1", 240.0, 900.0))
    }
}
