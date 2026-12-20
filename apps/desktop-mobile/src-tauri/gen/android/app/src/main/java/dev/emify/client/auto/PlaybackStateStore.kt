package dev.emify.client.auto

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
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
    private val cmdLock = Any()
    private val pendingCommands = ArrayDeque<JSONObject>()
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

    fun loadCrossfadeSec(): Float {
        val candidates = buildList {
            add(File(primaryDir, FILE_CONFIG))
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(File(fallbackDir, FILE_CONFIG))
            }
        }
        val file = candidates.firstOrNull { it.exists() } ?: return 0f
        return try {
            val obj = JSONObject(file.readText())
            obj.optDouble("crossfadeSec", 0.0).toFloat().coerceIn(0f, 30f)
        } catch (_: Exception) {
            0f
        }
    }

    fun clearSessionFiles() {
        starredTrackIds.clear()
        synchronized(cmdLock) {
            pendingCommands.clear()
        }
        listOf(FILE_CONFIG, FILE_RESUME, FILE_STATE, FILE_CMD, FILE_CMD_QUEUE).forEach { name ->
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
     * Appends a single JSON command to the ordered FIFO command queue (`gamify_auto_cmd_queue.jsonl`).
     * Enforces per-command (64 KB) and total queue (256 lines / 512 KB) bounds, trimming oldest entries.
     */
    fun enqueueCommand(commandJson: String): Boolean {
        if (commandJson.toByteArray(Charsets.UTF_8).size > MAX_CMD_BYTES) {
            return false
        }
        val singleLine = try {
            JSONObject(commandJson).toString()
        } catch (_: Exception) {
            return false
        }
        val lineBytes = singleLine.toByteArray(Charsets.UTF_8).size
        if (lineBytes > MAX_CMD_BYTES) {
            return false
        }
        synchronized(cmdLock) {
            return try {
                primaryDir.mkdirs()
                val queueFile = File(primaryDir, FILE_CMD_QUEUE)
                val lines = if (queueFile.exists()) {
                    readBoundedQueueLines(queueFile).toMutableList()
                } else {
                    mutableListOf()
                }
                lines.add(singleLine)
                while (lines.size > MAX_CMD_QUEUE_LINES) {
                    lines.removeAt(0)
                }
                var totalBytes = lines.sumOf { it.toByteArray(Charsets.UTF_8).size + 1 }
                while (totalBytes > MAX_CMD_QUEUE_BYTES && lines.size > 1) {
                    val dropped = lines.removeAt(0)
                    totalBytes -= (dropped.toByteArray(Charsets.UTF_8).size + 1)
                }
                atomicWrite(queueFile, lines.joinToString("\n", postfix = "\n"))
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    /**
     * Marks a command sequence number as processed (e.g. after direct in-process delivery
     * via `GamifyAutoBridge`) so it will not be re-executed if also present on disk.
     */
    fun markCommandSeqProcessed(seq: Long) {
        if (seq <= 0L) return
        synchronized(cmdLock) {
            if (seq > lastProcessedCmdSeq) {
                lastProcessedCmdSeq = seq
            }
        }
    }

    /**
     * Atomically drains all pending commands from the ordered FIFO queue
     * (`gamify_auto_cmd_queue.jsonl`) and any legacy single-slot `gamify_auto_cmd.json`
     * in strict monotonic `seq` / FIFO order so rapid multi-skips are never lost.
     */
    fun drainPendingCommands(): List<JSONObject> {
        synchronized(cmdLock) {
            val result = ArrayList<JSONObject>()
            while (pendingCommands.isNotEmpty()) {
                result.add(pendingCommands.removeFirst())
            }
            result.addAll(drainFromDiskLocked())
            return result
        }
    }

    /**
     * Backwards-compatible single-command poll. Drains the FIFO queue into an in-memory
     * buffer and returns one command per call in order, deduplicating by monotonic `seq`.
     */
    fun pollNextCommand(): JSONObject? {
        synchronized(cmdLock) {
            if (pendingCommands.isEmpty()) {
                val drained = drainFromDiskLocked()
                for (cmd in drained) {
                    if (pendingCommands.size >= MAX_CMD_QUEUE_LINES) {
                        pendingCommands.removeFirst()
                    }
                    pendingCommands.addLast(cmd)
                }
            }
            return if (pendingCommands.isEmpty()) null else pendingCommands.removeFirst()
        }
    }

    /**
     * Reads at most the trailing `MAX_CMD_QUEUE_BYTES` (512 KB) and at most `MAX_CMD_QUEUE_LINES`
     * (256 lines, each <= 64 KB) from a queue file without loading unbounded files into memory.
     */
    private fun readBoundedQueueLines(file: File): List<String> {
        val len = file.length()
        if (len <= 0L) return emptyList()
        val rawText = if (len > MAX_CMD_QUEUE_BYTES.toLong()) {
            RandomAccessFile(file, "r").use { raf ->
                val startOffset = len - MAX_CMD_QUEUE_BYTES.toLong()
                raf.seek(startOffset)
                val buf = ByteArray(MAX_CMD_QUEUE_BYTES)
                val read = raf.read(buf)
                if (read <= 0) return emptyList()
                val tail = String(buf, 0, read, Charsets.UTF_8)
                val firstNewline = tail.indexOf('\n')
                if (firstNewline >= 0 && firstNewline + 1 < tail.length) {
                    tail.substring(firstNewline + 1)
                } else {
                    tail
                }
            }
        } else {
            file.readText(Charsets.UTF_8)
        }
        val filtered = rawText
            .lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() && it.toByteArray(Charsets.UTF_8).size <= MAX_CMD_BYTES }
            .toList()
        return if (filtered.size > MAX_CMD_QUEUE_LINES) {
            filtered.takeLast(MAX_CMD_QUEUE_LINES)
        } else {
            filtered
        }
    }

    private fun drainFromDiskLocked(): List<JSONObject> {
        val dirs = buildList {
            add(primaryDir)
            if (fallbackDir != null && fallbackDir != primaryDir) {
                add(fallbackDir)
            }
        }
        val collected = ArrayList<Pair<Long, JSONObject>>()

        // 1. Atomically drain append-only FIFO JSONL queue files
        for (dir in dirs) {
            val queueFile = File(dir, FILE_CMD_QUEUE)
            if (!queueFile.exists()) continue
            val drainingFile = File(dir, "$FILE_CMD_QUEUE.draining.${System.nanoTime()}")
            val lines: List<String> = try {
                if (queueFile.renameTo(drainingFile)) {
                    try {
                        readBoundedQueueLines(drainingFile)
                    } finally {
                        runCatching { drainingFile.delete() }
                    }
                } else {
                    val content = readBoundedQueueLines(queueFile)
                    runCatching { queueFile.delete() }
                    content
                }
            } catch (_: Exception) {
                emptyList()
            }
            for (line in lines) {
                val trimmed = line.trim()
                if (trimmed.isEmpty()) continue
                try {
                    val obj = JSONObject(trimmed)
                    val seq = obj.optLong("seq", 0L)
                    if (seq == 0L || seq > lastProcessedCmdSeq) {
                        collected.add(seq to obj)
                    }
                } catch (_: Exception) {
                    // ignore malformed/partial line
                }
            }
        }

        // 2. Backwards compatibility: check legacy single-slot gamify_auto_cmd.json
        for (dir in dirs) {
            val cmdFile = File(dir, FILE_CMD)
            if (!cmdFile.exists() || cmdFile.length() > MAX_CMD_BYTES.toLong()) continue
            try {
                val raw = cmdFile.readText()
                if (raw.isBlank()) continue
                val obj = JSONObject(raw)
                val seq = obj.optLong("seq", 0L)
                if (seq > lastProcessedCmdSeq) {
                    collected.add(seq to obj)
                }
            } catch (_: Exception) {
                // ignore malformed/partial read
            }
        }

        if (collected.isEmpty()) return emptyList()

        // Preserve FIFO order for zero-seq items; sort positive-seq items ascending and deduplicate
        val seenSeqs = HashSet<Long>()
        val ordered = ArrayList<JSONObject>(collected.size)
        val positive = collected.filter { it.first > 0L }.sortedBy { it.first }
        var maxSeq = lastProcessedCmdSeq
        for ((seq, obj) in positive) {
            if (seq > lastProcessedCmdSeq && seenSeqs.add(seq)) {
                ordered.add(obj)
                if (seq > maxSeq) maxSeq = seq
            }
        }
        for ((seq, obj) in collected) {
            if (seq == 0L) {
                ordered.add(obj)
            }
        }
        lastProcessedCmdSeq = maxSeq
        return ordered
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
        const val FILE_CMD_QUEUE = "gamify_auto_cmd_queue.jsonl"
        const val MAX_RESUME_TRACKS = 50
        const val MAX_CMD_BYTES = 64 * 1024 // 64 KB per command
        const val MAX_CMD_QUEUE_LINES = 256
        const val MAX_CMD_QUEUE_BYTES = 512 * 1024 // 512 KB total FIFO queue cap
    }
}
