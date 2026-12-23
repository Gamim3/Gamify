package dev.emify.client.auto

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * Non-exported local [ContentProvider] that proxies Subsonic cover art to trusted
 * Media3 / Android Auto / SystemUI controllers via `content://<applicationId>.artwork/cover/<id>`
 * without ever exposing `?u=&t=&s=` Subsonic credentials in `MediaMetadata.artworkUri`.
 */
class GamifyArtworkContentProvider : ContentProvider() {

    private val subsonicClient = SubsonicAutoClient()

    override fun onCreate(): Boolean = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") {
            throw SecurityException("GamifyArtworkContentProvider is read-only")
        }
        val ctx = context ?: throw FileNotFoundException("Provider context unavailable")
        val segments = uri.pathSegments
        if (segments.size != 2 || segments[0] != "cover") {
            throw FileNotFoundException("Unsupported artwork URI path")
        }
        val coverArtId = runCatching { URLDecoder.decode(segments[1], "UTF-8") }
            .getOrDefault(segments[1])
            .trim()
        if (coverArtId.isEmpty() || coverArtId.length > 256 || coverArtId.contains("..") || coverArtId.contains('\u0000')) {
            throw FileNotFoundException("Invalid cover art id")
        }
        val size = uri.getQueryParameter("size")?.toIntOrNull()?.coerceIn(64, 1024) ?: DEFAULT_SIZE

        val store = PlaybackStateStore(ctx.filesDir, ctx.cacheDir)
        val creds = store.loadCredentials()
            ?: throw FileNotFoundException("No Subsonic credentials configured")

        val cacheDir = File(ctx.cacheDir, CACHE_DIR_NAME).apply {
            if (!exists()) mkdirs()
        }
        val cacheKey = sha256Hex("${creds.cacheScope}:$coverArtId:$size").take(24)
        val cachedFile = File(cacheDir, "$cacheKey.img")

        if (!cachedFile.exists() || cachedFile.length() == 0L) {
            fetchAndCache(creds, coverArtId, size, cachedFile, cacheDir)
        }
        if (!cachedFile.exists() || cachedFile.length() == 0L) {
            throw FileNotFoundException("Cover art unavailable for $coverArtId")
        }
        return ParcelFileDescriptor.open(cachedFile, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun fetchAndCache(
        creds: NavCreds,
        coverArtId: String,
        size: Int,
        target: File,
        cacheDir: File
    ) {
        val urlStr = subsonicClient.buildCoverArtUrl(creds, coverArtId, size)
        var conn: HttpURLConnection? = null
        val tmp = File(cacheDir, "${target.name}.tmp")
        try {
            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                connectTimeout = 5_000
                readTimeout = 8_000
                requestMethod = "GET"
                instanceFollowRedirects = true
            }
            if (conn.responseCode !in 200..299) {
                throw FileNotFoundException("Cover art upstream HTTP ${conn.responseCode}")
            }
            val bytes = conn.inputStream.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_ARTWORK_BYTES) {
                        throw FileNotFoundException("Cover art exceeds size limit")
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
            if (!isAllowedImageMagic(bytes)) {
                throw FileNotFoundException("Unsupported cover art image format")
            }
            FileOutputStream(tmp).use { it.write(bytes) }
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            pruneCacheIfNeeded(cacheDir)
        } catch (e: FileNotFoundException) {
            tmp.delete()
            throw e
        } catch (e: Exception) {
            tmp.delete()
            throw FileNotFoundException("Failed to fetch cover art: ${e.message}")
        } finally {
            conn?.disconnect()
        }
    }

    private fun pruneCacheIfNeeded(cacheDir: File) {
        val files = cacheDir.listFiles() ?: return
        if (files.size <= MAX_CACHED_FILES) return
        files.sortedBy { it.lastModified() }
            .take(files.size - MAX_CACHED_FILES)
            .forEach { runCatching { it.delete() } }
    }

    override fun getType(uri: Uri): String = "image/jpeg"

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?
    ): Cursor? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? =
        throw UnsupportedOperationException("Read-only provider")

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException("Read-only provider")

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?
    ): Int = throw UnsupportedOperationException("Read-only provider")

    companion object {
        private const val CACHE_DIR_NAME = "gamify_auto_artwork"
        private const val DEFAULT_SIZE = 512
        private const val MAX_ARTWORK_BYTES = 5 * 1024 * 1024
        private const val MAX_CACHED_FILES = 200

        /**
         * Builds a credential-free `content://<packageName>.artwork/cover/<id>?size=<size>` URI.
         * Uses [URLEncoder] instead of `android.net.Uri.encode` so callers remain JVM-testable.
         */
        fun buildUri(packageName: String, coverArtId: String, size: Int = DEFAULT_SIZE): String? {
            val cleanId = coverArtId.trim()
            if (cleanId.isEmpty()) return null
            val encodedId = URLEncoder.encode(cleanId, "UTF-8").replace("+", "%20")
            val clampedSize = size.coerceIn(64, 1024)
            return "content://$packageName.artwork/cover/$encodedId?size=$clampedSize"
        }

        fun containsSubsonicCredentials(rawUrl: String?): Boolean {
            if (rawUrl.isNullOrBlank()) return false
            val lower = rawUrl.lowercase()
            return (lower.startsWith("http://") || lower.startsWith("https://")) &&
                lower.contains("u=") &&
                (lower.contains("&t=") || lower.contains("?t=") || lower.contains("&p=") || lower.contains("?p="))
        }

        private fun isAllowedImageMagic(bytes: ByteArray): Boolean {
            if (bytes.size < 4) return false
            // JPEG
            if (bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()) return true
            // PNG
            if (bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() && bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte()) return true
            // GIF
            if (bytes[0] == 0x47.toByte() && bytes[1] == 0x49.toByte() && bytes[2] == 0x46.toByte() && bytes[3] == 0x38.toByte()) return true
            // WEBP (RIFF....WEBP)
            if (bytes.size >= 12 &&
                bytes[0] == 0x52.toByte() && bytes[1] == 0x49.toByte() && bytes[2] == 0x46.toByte() && bytes[3] == 0x46.toByte() &&
                bytes[8] == 0x57.toByte() && bytes[9] == 0x45.toByte() && bytes[10] == 0x42.toByte() && bytes[11] == 0x50.toByte()
            ) return true
            return false
        }

        private fun sha256Hex(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
