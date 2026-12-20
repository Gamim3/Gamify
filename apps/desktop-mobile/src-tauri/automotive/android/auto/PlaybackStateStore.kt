package dev.emify.client.auto

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Atomic file-based persistence & IPC store shared between the Tauri webview layer
 * and the native Android Auto MediaLibraryService.
 */
class PlaybackStateStore(
    private val primaryDir: File,
    private val fallbackDir: File? = null
) {
    private val starredTrackIds: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap())
    @Volatile
    private var lastProcessedCmdSeq: Long = 0L

    fun loadCredentials(): NavCreds? {
        val candidates = buildList {
            add(File(primaryDir, FILE_CONFIG))
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(File(fallbackDir, FILE_CONFIG))
            }
        }
        val file = candidates.firstOrNull { it.exists() } ?: return null
        return try {
            val obj = JSONObject(file.readText())
            val url = obj.optString("navidromeUrl", "").trim().trimEnd('/')
            val user = obj.optString("username", "").trim()
            val pass = obj.optString("password", "")
            if (url.isEmpty() || user.isEmpty() || pass.isEmpty()) {
                null
            } else {
                NavCreds(
                    baseUrl = url,
                    username = user,
                    password = pass,
                    maxBitRate = obj.optInt("maxBitRate", 0).coerceAtLeast(0),
                    streamFormat = obj.optString("streamFormat", "").trim(),
                    infiniteQueue = obj.optBoolean("infiniteQueue", true),
                    scrobbleEnabled = obj.optBoolean("scrobbleEnabled", true)
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    fun clearSessionFiles() {
        starredTrackIds.clear()
        listOf(FILE_CONFIG, FILE_RESUME, FILE_STATE, FILE_CMD).forEach { name ->
            runCatching { File(primaryDir, name).delete() }
            if (fallbackDir != null && fallbackDir != primaryDir) {
                runCatching { File(fallbackDir, name).delete() }
            }
        }
    }

    fun writePlayerState(snapshot: PlayerStateSnapshot) {
        try {
            val obj = JSONObject().apply {
                put("trackId", snapshot.trackId)
                put("title", snapshot.title)
                put("artist", snapshot.artist)
                put("album", snapshot.album)
                put("coverUrl", snapshot.coverUrl)
                put("isPlaying", snapshot.isPlaying)
                put("positionSec", snapshot.positionSec)
                put("durationSec", snapshot.durationSec)
                put("queueIndex", snapshot.queueIndex)
                put("queueSize", snapshot.queueSize)
                put("shuffle", snapshot.shuffle)
                put("repeatMode", snapshot.repeatMode)
                put("isStarred", snapshot.isStarred)
                put("queueTrackIds", JSONArray(snapshot.queueTrackIds))
                if (snapshot.errorMessage != null) {
                    put("errorMessage", snapshot.errorMessage)
                }
                put("updatedAtMs", snapshot.updatedAtMs)
            }
            atomicWrite(File(primaryDir, FILE_STATE), obj.toString())
            if (fallbackDir != null && fallbackDir != primaryDir) {
                atomicWrite(File(fallbackDir, FILE_STATE), obj.toString())
            }
        } catch (_: Exception) {
            // ignore transient write errors
        }
    }

    fun saveResumeSnapshot(snapshot: ResumeSnapshot) {
        if (snapshot.tracks.isEmpty()) return
        try {
            val capped = snapshot.tracks.take(MAX_RESUME_TRACKS)
            val tracksArr = JSONArray()
            for (t in capped) {
                tracksArr.put(
                    JSONObject().apply {
                        put("id", t.id)
                        put("title", t.title)
                        put("artist", t.artist)
                        put("album", t.album)
                        put("coverArt", t.coverArt)
                        put("durationSec", t.durationSec)
                    }
                )
            }
            val obj = JSONObject().apply {
                put("tracks", tracksArr)
                put("currentIndex", snapshot.currentIndex.coerceIn(0, (capped.size - 1).coerceAtLeast(0)))
                put("positionMs", snapshot.positionMs.coerceAtLeast(0L))
                put("shuffleEnabled", snapshot.shuffleEnabled)
                put("repeatMode", snapshot.repeatMode)
                put("updatedAtMs", snapshot.updatedAtMs)
            }
            atomicWrite(File(primaryDir, FILE_RESUME), obj.toString())
        } catch (_: Exception) {
            // ignore write errors
        }
    }

    fun loadResumeSnapshot(): ResumeSnapshot? {
        val candidates = buildList {
            add(File(primaryDir, FILE_RESUME))
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(File(fallbackDir, FILE_RESUME))
            }
        }
        val file = candidates.firstOrNull { it.exists() } ?: return null
        return try {
            val obj = JSONObject(file.readText())
            val arr = obj.optJSONArray("tracks") ?: return null
            val tracks = ArrayList<ResumeTrackEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val t = arr.optJSONObject(i) ?: continue
                val id = t.optString("id", "").trim()
                if (id.isEmpty()) continue
                tracks.add(
                    ResumeTrackEntry(
                        id = id,
                        title = t.optString("title", "Unknown Track"),
                        artist = t.optString("artist", "Unknown Artist"),
                        album = t.optString("album", ""),
                        coverArt = t.optString("coverArt", id).ifBlank { id },
                        durationSec = t.optInt("durationSec", 0).coerceAtLeast(0)
                    )
                )
            }
            if (tracks.isEmpty()) return null
            ResumeSnapshot(
                tracks = tracks,
                currentIndex = obj.optInt("currentIndex", 0).coerceIn(0, tracks.size - 1),
                positionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L),
                shuffleEnabled = obj.optBoolean("shuffleEnabled", false),
                repeatMode = obj.optInt("repeatMode", 0),
                updatedAtMs = obj.optLong("updatedAtMs", 0L)
            )
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Reads the next unprocessed phone command JSON if its monotonic `seq` is newer
     * than the last processed command.
     */
    fun pollNextCommand(): JSONObject? {
        val candidates = buildList {
            add(File(primaryDir, FILE_CMD))
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(File(fallbackDir, FILE_CMD))
            }
        }.filter { it.exists() }
        if (candidates.isEmpty()) return null
        var bestObj: JSONObject? = null
        var bestSeq = lastProcessedCmdSeq
        for (cmdFile in candidates) {
            try {
                val raw = cmdFile.readText()
                if (raw.isBlank()) continue
                val obj = JSONObject(raw)
                val seq = obj.optLong("seq", 0L)
                if (seq > bestSeq) {
                    bestSeq = seq
                    bestObj = obj
                }
            } catch (_: Exception) {
                // ignore malformed/partial read
            }
        }
        if (bestObj != null) {
            lastProcessedCmdSeq = bestSeq
        }
        return bestObj
    }

    fun isStarred(trackId: String): Boolean = starredTrackIds.contains(trackId)

    fun setStarred(trackId: String, starred: Boolean) {
        if (trackId.isBlank()) return
        if (starred) {
            starredTrackIds.add(trackId)
        } else {
            starredTrackIds.remove(trackId)
        }
    }

    fun replaceStarredIds(ids: Collection<String>) {
        starredTrackIds.clear()
        ids.filter { it.isNotBlank() }.forEach { starredTrackIds.add(it) }
    }

    fun getStarredIdsSnapshot(): Set<String> = starredTrackIds.toSet()

    private fun atomicWrite(dst: File, content: String) {
        dst.parentFile?.mkdirs()
        val tmp = File(dst.parentFile, "${dst.name}.tmp")
        tmp.writeText(content)
        if (!tmp.renameTo(dst)) {
            dst.writeText(content)
            tmp.delete()
        }
    }

    companion object {
        const val FILE_CONFIG = "gamify_auto_config.json"
        const val FILE_RESUME = "gamify_auto_resume.json"
        const val FILE_STATE = "gamify_auto_state.json"
        const val FILE_CMD = "gamify_auto_cmd.json"
        const val MAX_RESUME_TRACKS = 50
    }
}
