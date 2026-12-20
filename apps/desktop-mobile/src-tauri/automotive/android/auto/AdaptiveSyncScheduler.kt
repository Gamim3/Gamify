package dev.emify.client.auto

/**
 * Battery-aware polling interval calculator for [dev.emify.client.GamifyMediaLibraryService].
 *
 * - While playing or buffering: 350ms for smooth progress bar sync and accurate scrobbling.
 * - While paused/idle with recent activity (< 15s): 1000ms for snappy handoff.
 * - While paused/idle and parked (>= 15s): returns null (stops polling completely; 0% idle CPU,
 *   woken immediately by kernel FileObserver or ExoPlayer/MediaSession callbacks).
 */
object AdaptiveSyncScheduler {
    const val ACTIVE_PLAYBACK_INTERVAL_MS = 350L
    const val RECENT_IDLE_INTERVAL_MS = 1_000L
    const val IDLE_SHUTOFF_WINDOW_MS = 15_000L

    fun nextDelayMs(
        isPlaying: Boolean,
        isBuffering: Boolean,
        msSinceLastActivity: Long
    ): Long? {
        if (isPlaying || isBuffering) {
            return ACTIVE_PLAYBACK_INTERVAL_MS
        }
        return if (msSinceLastActivity < IDLE_SHUTOFF_WINDOW_MS) {
            RECENT_IDLE_INTERVAL_MS
        } else {
            null
        }
    }
}
