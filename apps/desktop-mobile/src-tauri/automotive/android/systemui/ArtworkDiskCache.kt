package dev.emify.client.systemui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.Build
import androidx.core.graphics.ColorUtils
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import androidx.palette.graphics.Palette
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.ListeningExecutorService
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/**
 * Disk-backed cover art cache & Palette extractor shared by Glance widgets,
 * Media3 SystemUI notifications, and Dynamic App Shortcuts.
 *
 * Guarantees widget bitmaps are downscaled to <= 256px so RemoteViews Binder IPC
 * stays well under Android's 1MB TransactionTooLargeException limit.
 */
@UnstableApi
class ArtworkDiskCache(
    private val cacheDir: File,
    private val ioExecutor: ListeningExecutorService,
    private val appContext: Context? = null
) : BitmapLoader {

    constructor(context: Context, ioExecutor: ListeningExecutorService) : this(
        File(context.cacheDir, "gamify_artwork_cache"),
        ioExecutor,
        context.applicationContext
    )

    private val paletteCache = ConcurrentHashMap<String, ExtractedPalette>()

    init {
        if (!cacheDir.exists()) {
            cacheDir.mkdirs()
        }
    }

    data class CachedArtwork(
        val filePath: String,
        val palette: ExtractedPalette
    )

    fun resolveCachedArtwork(key: String, artworkUri: String?): CachedArtwork? {
        if (key.isBlank() || artworkUri.isNullOrBlank()) return null
        val safeKey = hashKey(key)
        val file = File(cacheDir, "$safeKey.webp")

        if (file.exists() && file.length() > 0L) {
            val cachedPalette = paletteCache[safeKey] ?: run {
                val bmp = BitmapFactory.decodeFile(file.absolutePath)
                val pal = if (bmp != null) extractPalette(bmp).also { bmp.recycle() } else ExtractedPalette()
                paletteCache[safeKey] = pal
                pal
            }
            return CachedArtwork(file.absolutePath, cachedPalette)
        }

        val bitmap = fetchBitmap(artworkUri, MAX_WIDGET_DIM_PX) ?: return null
        return try {
            val palette = extractPalette(bitmap)
            paletteCache[safeKey] = palette
            saveCompressed(bitmap, file)
            pruneCacheIfNeeded()
            CachedArtwork(file.absolutePath, palette)
        } finally {
            bitmap.recycle()
        }
    }

    fun decodeWidgetBitmap(filePath: String?, maxDimPx: Int = MAX_WIDGET_DIM_PX): Bitmap? {
        if (filePath.isNullOrBlank()) return null
        val file = File(filePath)
        if (!file.exists()) return null
        return decodeSampledFromFile(file, maxDimPx)
    }

    override fun supportsMimeType(mimeType: String): Boolean {
        return mimeType.startsWith("image/", ignoreCase = true)
    }

    override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> {
        return ioExecutor.submit<Bitmap> {
            decodeSampledFromBytes(data, MAX_NOTIFICATION_DIM_PX)
                ?: throw IllegalArgumentException("Failed to decode artwork bytes")
        }
    }

    override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
        return ioExecutor.submit<Bitmap> {
            val uriStr = uri.toString()
            val safeKey = hashKey("notif_$uriStr")
            val cachedFile = File(cacheDir, "$safeKey.webp")
            if (cachedFile.exists() && cachedFile.length() > 0L) {
                BitmapFactory.decodeFile(cachedFile.absolutePath)?.let { return@submit it }
            }
            val bmp = fetchBitmap(uriStr, MAX_NOTIFICATION_DIM_PX)
                ?: throw IllegalStateException("Unable to load artwork from $uriStr")
            saveCompressed(bmp, cachedFile)
            pruneCacheIfNeeded()
            bmp
        }
    }

    private fun fetchBitmap(uriStr: String, maxDimPx: Int): Bitmap? {
        return try {
            if (uriStr.startsWith("content://")) {
                val bytes = appContext?.contentResolver?.openInputStream(Uri.parse(uriStr))?.use {
                    it.readBytes()
                } ?: return null
                decodeSampledFromBytes(bytes, maxDimPx)
            } else if (uriStr.startsWith("file://")) {
                val path = Uri.parse(uriStr).path ?: return null
                decodeSampledFromFile(File(path), maxDimPx)
            } else if (uriStr.startsWith("http://") || uriStr.startsWith("https://")) {
                val conn = (URL(uriStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4_000
                    readTimeout = 5_000
                    instanceFollowRedirects = true
                }
                try {
                    if (conn.responseCode !in 200..299) return null
                    val bytes = conn.inputStream.use { it.readBytes() }
                    decodeSampledFromBytes(bytes, maxDimPx)
                } finally {
                    conn.disconnect()
                }
            } else {
                val file = File(uriStr)
                if (file.exists()) decodeSampledFromFile(file, maxDimPx) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun saveCompressed(bitmap: Bitmap, target: File) {
        val tmp = File(target.parentFile, "${target.name}.tmp")
        val format = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Bitmap.CompressFormat.WEBP_LOSSY
        } else {
            @Suppress("DEPRECATION")
            Bitmap.CompressFormat.WEBP
        }
        runCatching {
            FileOutputStream(tmp).use { out ->
                bitmap.compress(format, 82, out)
            }
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }.onFailure {
            tmp.delete()
        }
    }

    private fun pruneCacheIfNeeded() {
        val files = cacheDir.listFiles() ?: return
        if (files.size <= MAX_CACHED_FILES) return
        files.sortedBy { it.lastModified() }
            .take(files.size - MAX_CACHED_FILES)
            .forEach { runCatching { it.delete() } }
    }

    companion object {
        const val MAX_WIDGET_DIM_PX = 256
        const val MAX_NOTIFICATION_DIM_PX = 512
        private const val MAX_CACHED_FILES = 64

        fun extractPalette(bitmap: Bitmap): ExtractedPalette {
            return try {
                val palette = Palette.from(bitmap).maximumColorCount(12).generate()
                val rawBg = palette.getDarkMutedColor(
                    palette.getDarkVibrantColor(ExtractedPalette.DEFAULT_BG_ARGB)
                )
                // Darken slightly so white text always meets WCAG AA contrast
                val bg = ColorUtils.blendARGB(rawBg, Color.BLACK, 0.35f)
                val surface = ColorUtils.blendARGB(rawBg, Color.WHITE, 0.10f)
                val accent = palette.getVibrantColor(
                    palette.getLightVibrantColor(ExtractedPalette.DEFAULT_ACCENT_ARGB)
                )
                val onBg = if (ColorUtils.calculateLuminance(bg) > 0.45) {
                    0xFF0F172A.toInt()
                } else {
                    0xFFF8FAFC.toInt()
                }
                ExtractedPalette(
                    backgroundArgb = bg,
                    surfaceArgb = surface,
                    accentArgb = accent,
                    onBackgroundArgb = onBg
                )
            } catch (_: Exception) {
                ExtractedPalette()
            }
        }

        fun calculateInSampleSize(width: Int, height: Int, maxDim: Int): Int {
            var inSampleSize = 1
            if (width > maxDim || height > maxDim) {
                val halfW = width / 2
                val halfH = height / 2
                while ((halfW / inSampleSize) >= maxDim && (halfH / inSampleSize) >= maxDim) {
                    inSampleSize *= 2
                }
            }
            return inSampleSize.coerceAtLeast(1)
        }

        private fun decodeSampledFromBytes(bytes: ByteArray, maxDim: Int): Bitmap? {
            if (bytes.isEmpty()) return null
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            if (opts.outWidth <= 0 || opts.outHeight <= 0) return null
            opts.inSampleSize = calculateInSampleSize(opts.outWidth, opts.outHeight, maxDim)
            opts.inJustDecodeBounds = false
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
            return downscaleIfNeeded(decoded, maxDim)
        }

        private fun decodeSampledFromFile(file: File, maxDim: Int): Bitmap? {
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, opts)
            if (opts.outWidth <= 0 || opts.outHeight <= 0) return null
            opts.inSampleSize = calculateInSampleSize(opts.outWidth, opts.outHeight, maxDim)
            opts.inJustDecodeBounds = false
            val decoded = BitmapFactory.decodeFile(file.absolutePath, opts) ?: return null
            return downscaleIfNeeded(decoded, maxDim)
        }

        private fun downscaleIfNeeded(src: Bitmap, maxDim: Int): Bitmap {
            val maxSide = maxOf(src.width, src.height)
            if (maxSide <= maxDim) return src
            val scale = maxDim.toFloat() / maxSide.toFloat()
            val targetW = (src.width * scale).toInt().coerceAtLeast(1)
            val targetH = (src.height * scale).toInt().coerceAtLeast(1)
            val scaled = Bitmap.createScaledBitmap(src, targetW, targetH, true)
            if (scaled != src) src.recycle()
            return scaled
        }

        private fun hashKey(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray())
            return digest.take(12).joinToString("") { "%02x".format(it) }
        }
    }
}
