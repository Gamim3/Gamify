package dev.emify.client.systemui

import dev.emify.client.widget.WidgetCornerStyle
import dev.emify.client.widget.WidgetOpacity
import dev.emify.client.widget.WidgetThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SystemUiAndWidgetTest {

    @Test
    fun deepLinkContractNormalizesValidRoutesAndRejectsInvalidSchemes() {
        assertEquals("gamify://now-playing", DeepLinkContract.normalizeDeepLink("gamify://now-playing"))
        assertEquals("gamify://now-playing", DeepLinkContract.normalizeDeepLink("gamify://"))
        assertEquals("gamify://search", DeepLinkContract.normalizeDeepLink("  GAMIFY:///search  "))
        assertNull(DeepLinkContract.normalizeDeepLink("https://example.com"))
        assertNull(DeepLinkContract.normalizeDeepLink(""))
        assertNull(DeepLinkContract.normalizeDeepLink(null))
    }

    @Test
    fun deepLinkContractExtractsSharedHttpUrlFromText() {
        val shared = "Check out this track! https://music.youtube.com/watch?v=abc123_XYZ."
        assertEquals(
            "https://music.youtube.com/watch?v=abc123_XYZ",
            DeepLinkContract.extractSharedHttpUrl(shared)
        )
        assertNull(DeepLinkContract.extractSharedHttpUrl("No links here"))
        assertNull(DeepLinkContract.extractSharedHttpUrl(null))
    }

    @Test
    fun deepLinkContractBuildsEncodedIngestAndAlbumRoutes() {
        val ingest = DeepLinkContract.ingestRoute("https://youtu.be/dQw4w9WgXcQ?t=42")
        assertTrue(ingest.startsWith("gamify://ingest?url="))
        assertTrue(ingest.contains("youtu.be"))
        assertEquals("gamify://album/alb-42", DeepLinkContract.albumRoute("alb-42"))
    }

    @Test
    fun widgetSnapshotRoundTripPreservesFieldsAndCapsLists() {
        val upNext = (1..8).map { idx ->
            UpNextItem(queueIndex = idx, trackId = "t$idx", title = "Song $idx", artist = "Artist $idx")
        }
        val recents = (1..6).map { idx ->
            QuickLaunchAlbum(albumId = "a$idx", title = "Album $idx", artist = "Artist $idx", artworkPath = "/tmp/a$idx.webp")
        }
        val palette = ExtractedPalette(
            backgroundArgb = 0xFF112233.toInt(),
            surfaceArgb = 0xFF223344.toInt(),
            accentArgb = 0xFFAA88FF.toInt(),
            onBackgroundArgb = 0xFFFFFFFF.toInt()
        )
        val original = WidgetSnapshot(
            trackId = "track-99",
            title = "Midnight City",
            artist = "M83",
            album = "Hurry Up, We're Dreaming",
            isPlaying = true,
            isStarred = true,
            shuffleEnabled = true,
            repeatMode = 2,
            artworkPath = "/cache/track-99.webp",
            palette = palette,
            upNext = upNext,
            recentAlbums = recents,
            isOffline = true,
            updatedAtMs = 123456789L
        )

        val restored = WidgetSnapshot.fromJsonString(original.toJsonString())
        assertTrue(restored.hasActiveTrack)
        assertEquals("track-99", restored.trackId)
        assertEquals("Midnight City", restored.title)
        assertEquals("M83", restored.artist)
        assertTrue(restored.isPlaying)
        assertTrue(restored.isStarred)
        assertTrue(restored.shuffleEnabled)
        assertEquals(2, restored.repeatMode)
        assertEquals("/cache/track-99.webp", restored.artworkPath)
        assertEquals(palette, restored.palette)
        assertEquals(WidgetSnapshot.MAX_UP_NEXT, restored.upNext.size)
        assertEquals(WidgetSnapshot.MAX_RECENT_ALBUMS, restored.recentAlbums.size)
        assertTrue(restored.isOffline)
    }

    @Test
    fun widgetSnapshotStoreAtomicSaveLoadAndClear() {
        val tempDir: File = Files.createTempDirectory("gamify-widget-store-test").toFile()
        try {
            val store = WidgetSnapshotStore(tempDir)
            assertFalse(store.load().hasActiveTrack)

            val snap = WidgetSnapshot(
                trackId = "id-1",
                title = "Resonance",
                artist = "HOME",
                isPlaying = true
            )
            store.save(snap)
            val loaded = store.load()
            assertEquals("id-1", loaded.trackId)
            assertEquals("Resonance", loaded.title)
            assertTrue(loaded.isPlaying)

            store.clear()
            assertFalse(store.load().hasActiveTrack)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun artworkInSampleSizeCapsLargeBitmapsSafely() {
        assertEquals(1, ArtworkDiskCache.calculateInSampleSize(256, 256, 256))
        assertEquals(8, ArtworkDiskCache.calculateInSampleSize(2048, 2048, 256))
        assertEquals(4, ArtworkDiskCache.calculateInSampleSize(1024, 1024, 256))
    }

    @Test
    fun materialYouCssHexFormattingDropsAlphaChannel() {
        assertEquals("#8B5CF6", MaterialYouTokenBridge.toCssHex(0xFF8B5CF6.toInt()))
        assertEquals("#0F172A", MaterialYouTokenBridge.toCssHex(0x800F172A.toInt()))
    }

    @Test
    fun widgetConfigEnumsParseWireValuesWithSafeFallbacks() {
        assertEquals(WidgetThemeMode.MATERIAL_YOU, WidgetThemeMode.fromWire("material_you"))
        assertEquals(WidgetThemeMode.ALBUM_ART, WidgetThemeMode.fromWire("unknown"))
        assertEquals(WidgetOpacity.FROSTED, WidgetOpacity.fromWire("frosted"))
        assertEquals(WidgetOpacity.TRANSLUCENT, WidgetOpacity.fromWire(null))
        assertEquals(WidgetCornerStyle.COMPACT, WidgetCornerStyle.fromWire("compact"))
        assertEquals(WidgetCornerStyle.SYSTEM_ROUNDED, WidgetCornerStyle.fromWire("bad"))
    }
}
