package dev.emify.client.systemui

import android.content.Context
import java.io.File

/**
 * Atomic file-backed store for [WidgetSnapshot] so Glance widgets, Quick Settings Tile,
 * and cold-start system entry points can read the latest playback state without
 * starting the Tauri WebView or MediaLibraryService.
 */
class WidgetSnapshotStore(private val dir: File) {
    constructor(context: Context) : this(context.filesDir)

    fun save(snapshot: WidgetSnapshot) {
        try {
            if (!dir.exists()) dir.mkdirs()
            val target = File(dir, FILE_SNAPSHOT)
            val tmp = File(dir, "$FILE_SNAPSHOT.tmp")
            tmp.writeText(snapshot.toJsonString())
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        } catch (_: Exception) {
            // ignore transient IO error
        }
    }

    fun load(): WidgetSnapshot {
        val file = File(dir, FILE_SNAPSHOT)
        if (!file.exists()) return WidgetSnapshot()
        return try {
            WidgetSnapshot.fromJsonString(file.readText())
        } catch (_: Exception) {
            WidgetSnapshot()
        }
    }

    fun clear() {
        runCatching { File(dir, FILE_SNAPSHOT).delete() }
    }

    companion object {
        const val FILE_SNAPSHOT = "gamify_widget_snapshot.json"
    }
}
