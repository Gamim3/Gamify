package dev.emify.client.auto

import android.content.Context
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Background-safe Android WorkManager worker for offline track/playlist sync (v2.4.2).
 * Downloads tracks directly into `<filesDir>/offline_tracks/` and updates `index.json`
 * so downloads survive WebView suspension or app termination.
 */
class OfflineSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    override fun doWork(): Result {
        val rawTracks = inputData.getString(KEY_TRACKS_JSON).orEmpty()
        if (rawTracks.isBlank()) return Result.success()
        val syncOrigin = inputData.getString(KEY_ORIGIN).orEmpty().ifBlank { "manual" }
        val maxQuotaBytes = inputData.getLong(KEY_MAX_QUOTA_BYTES, 0L)

        val tracksArr = runCatching { JSONArray(rawTracks) }.getOrNull() ?: return Result.failure()
        if (tracksArr.length() == 0) return Result.success()

        val offlineDir = File(applicationContext.filesDir, OfflineTrackStore.OFFLINE_DIR_NAME)
        if (!offlineDir.exists()) offlineDir.mkdirs()
        val indexFile = File(offlineDir, OfflineTrackStore.INDEX_FILE_NAME)
        val indexRoot = runCatching {
            if (indexFile.exists()) JSONObject(indexFile.readText()) else JSONObject()
        }.getOrElse { JSONObject() }

        var anyFailure = false
        for (i in 0 until tracksArr.length()) {
            if (isStopped) break
            val item = tracksArr.optJSONObject(i) ?: continue
            val id = item.optString("id", "").trim()
            val url = item.optString("url", "").trim()
            if (id.isEmpty() || url.isEmpty()) continue

            val safeId = id.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            val ext = item.optString("suffix", "bin").trim().ifBlank { "bin" }
                .replace(Regex("[^a-zA-Z0-9]"), "")
                .ifBlank { "bin" }
            val fileName = "$safeId.$ext"
            val destFile = File(offlineDir, fileName)

            if (destFile.exists() && destFile.length() > 0L && indexRoot.has(id)) {
                // If user manually downloads a track that was previously auto-precached, pin it as manual
                if (syncOrigin == "manual") {
                    indexRoot.optJSONObject(id)?.let { existingMeta ->
                        if (existingMeta.optString("origin", "precache") != "manual") {
                            existingMeta.put("origin", "manual")
                            indexRoot.put(id, existingMeta)
                            writeIndexAtomically(indexFile, indexRoot)
                        }
                    }
                }
                continue
            }

            val ok = downloadToFile(url, destFile)
            if (ok && destFile.exists() && destFile.length() > 0L) {
                val meta = JSONObject().apply {
                    put("id", id)
                    put("fileName", fileName)
                    put("title", item.optString("title", "Offline Track"))
                    put("artist", item.optString("artist", "Unknown Artist"))
                    put("album", item.optString("album", ""))
                    put("durationSecs", item.optInt("durationSecs", 0))
                    put("bytes", destFile.length())
                    put("origin", syncOrigin)
                    put("cachedAt", System.currentTimeMillis())
                }
                indexRoot.put(id, meta)
                if (syncOrigin == "precache" && maxQuotaBytes > 0L) {
                    prunePrecacheEntriesIfOverQuota(offlineDir, indexRoot, maxQuotaBytes, keepId = id)
                }
                writeIndexAtomically(indexFile, indexRoot)
            } else {
                anyFailure = true
            }
        }

        return if (anyFailure && runAttemptCount < 2) Result.retry() else Result.success()
    }

    private fun downloadToFile(urlStr: String, destFile: File): Boolean {
        var conn: HttpURLConnection? = null
        val tmpFile = File(destFile.parentFile, "${destFile.name}.part")
        return try {
            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 45_000
                requestMethod = "GET"
                instanceFollowRedirects = true
            }
            if (conn.responseCode !in 200..299) {
                return false
            }
            conn.inputStream.use { input ->
                FileOutputStream(tmpFile).use { output ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        if (isStopped) return false
                        val n = input.read(buf)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                    }
                    output.flush()
                }
            }
            if (destFile.exists()) destFile.delete()
            tmpFile.renameTo(destFile)
        } catch (_: Exception) {
            runCatching { tmpFile.delete() }
            false
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * Evicts oldest `"precache"` entries when rolling cache exceeds `maxQuotaBytes`.
     * Explicitly downloaded `"manual"` tracks are NEVER auto-removed.
     */
    private fun prunePrecacheEntriesIfOverQuota(
        offlineDir: File,
        indexRoot: JSONObject,
        maxQuotaBytes: Long,
        keepId: String
    ) {
        data class Entry(val id: String, val fileName: String, val bytes: Long, val cachedAt: Long)
        val precacheEntries = mutableListOf<Entry>()
        var precacheBytes = 0L
        val keys = indexRoot.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val obj = indexRoot.optJSONObject(k) ?: continue
            if (obj.optString("origin", "manual") == "manual") continue
            val bytes = obj.optLong("bytes", 0L).coerceAtLeast(0L)
            precacheBytes += bytes
            if (k != keepId) {
                precacheEntries.add(
                    Entry(
                        id = k,
                        fileName = obj.optString("fileName", ""),
                        bytes = bytes,
                        cachedAt = obj.optLong("cachedAt", 0L)
                    )
                )
            }
        }
        if (precacheBytes <= maxQuotaBytes) return
        precacheEntries.sortBy { it.cachedAt }
        for (victim in precacheEntries) {
            if (precacheBytes <= maxQuotaBytes) break
            if (victim.fileName.isNotBlank()) {
                runCatching { File(offlineDir, victim.fileName).delete() }
            }
            indexRoot.remove(victim.id)
            precacheBytes -= victim.bytes
        }
    }

    private fun writeIndexAtomically(indexFile: File, root: JSONObject) {
        val tmp = File(indexFile.parentFile, "${indexFile.name}.tmp")
        runCatching {
            tmp.writeText(root.toString())
            if (indexFile.exists()) indexFile.delete()
            tmp.renameTo(indexFile)
        }
    }

    companion object {
        const val KEY_TRACKS_JSON = "tracks_json"
        const val KEY_ORIGIN = "origin"
        const val KEY_MAX_QUOTA_BYTES = "max_quota_bytes"
        private const val UNIQUE_WORK_NAME = "gamify_offline_sync_v1"

        fun enqueue(
            context: Context,
            tracksJson: String,
            wifiOnly: Boolean = true,
            origin: String = "manual",
            maxQuotaBytes: Long = 0L
        ) {
            if (tracksJson.isBlank()) return
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .build()
            val input = Data.Builder()
                .putString(KEY_TRACKS_JSON, tracksJson)
                .putString(KEY_ORIGIN, origin)
                .putLong(KEY_MAX_QUOTA_BYTES, maxQuotaBytes)
                .build()
            val req = OneTimeWorkRequestBuilder<OfflineSyncWorker>()
                .setConstraints(constraints)
                .setInputData(input)
                .build()
            WorkManager.getInstance(context.applicationContext)
                .enqueueUniqueWork(UNIQUE_WORK_NAME, ExistingWorkPolicy.APPEND_OR_REPLACE, req)
        }
    }
}
