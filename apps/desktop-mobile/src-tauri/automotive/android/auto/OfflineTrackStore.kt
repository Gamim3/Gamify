package dev.emify.client.auto

import org.json.JSONObject
import java.io.File

/**
 * Reads locally downloaded tracks written by Emify's native `offlineFs` bridge
 * (`<app_data_dir>/offline_tracks/index.json` + audio files) so Android Auto can:
 * 1. Prefer local `file://` URIs over remote Subsonic streams (zero buffering / zero cellular data).
 * 2. Browse, search, and play downloaded music seamlessly when the phone has zero signal.
 */
class OfflineTrackStore(
    private val primaryDir: File,
    private val fallbackDir: File? = null
) {
    private data class IndexedEntry(
        val id: String,
        val file: File,
        val title: String,
        val artist: String,
        val album: String,
        val durationSec: Int
    )

    private fun resolveOfflineDir(): File? {
        val candidates = buildList {
            add(File(primaryDir, OFFLINE_DIR_NAME))
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(File(fallbackDir, OFFLINE_DIR_NAME))
            }
        }
        return candidates.firstOrNull { File(it, INDEX_FILE_NAME).exists() }
    }

    private fun loadEntries(): Map<String, IndexedEntry> {
        val dir = resolveOfflineDir() ?: return emptyMap()
        val indexFile = File(dir, INDEX_FILE_NAME)
        if (!indexFile.exists()) return emptyMap()
        return try {
            val root = JSONObject(indexFile.readText())
            val out = LinkedHashMap<String, IndexedEntry>()
            val keys = root.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val obj = root.optJSONObject(key) ?: continue
                val id = obj.optString("id", key).trim()
                val fileName = obj.optString("fileName", "").trim()
                if (id.isEmpty() || fileName.isEmpty()) continue
                val audioFile = File(dir, fileName)
                if (!audioFile.exists() || audioFile.length() <= 0L) continue
                out[id] = IndexedEntry(
                    id = id,
                    file = audioFile,
                    title = obj.optString("title", "").ifBlank { "Offline Track $id" },
                    artist = obj.optString("artist", "").ifBlank { "Downloaded" },
                    album = obj.optString("album", ""),
                    durationSec = obj.optInt("durationSecs", 0).coerceAtLeast(0)
                )
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    /**
     * Returns a `file://...` URI if `trackId` is downloaded on disk and non-empty; null otherwise.
     */
    fun getLocalFileUri(trackId: String): String? {
        if (trackId.isBlank()) return null
        val entry = loadEntries()[trackId] ?: return null
        return entry.file.toURI().toString()
    }

    fun hasOfflineTracks(): Boolean = loadEntries().isNotEmpty()

    fun listOfflineSongs(): List<AutoSong> {
        return loadEntries().values.map { e ->
            AutoSong(
                id = e.id,
                title = e.title,
                artist = e.artist,
                album = e.album,
                coverArt = e.id,
                durationSec = e.durationSec
            )
        }
    }

    fun searchOfflineSongs(query: String): List<AutoSong> {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return listOfflineSongs()
        return listOfflineSongs().filter { s ->
            s.title.lowercase().contains(q) ||
                s.artist.lowercase().contains(q) ||
                s.album.lowercase().contains(q)
        }
    }

    companion object {
        const val OFFLINE_DIR_NAME = "offline_tracks"
        const val INDEX_FILE_NAME = "index.json"
    }
}
