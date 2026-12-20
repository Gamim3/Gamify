package dev.emify.client.auto

/**
 * Pure state machine implementing standard Subsonic / Last.fm scrobbling rules:
 * - Track must be at least 30 seconds long to qualify for a scrobble submission.
 * - Scrobble submits once per play session once playback reaches >= 50% of duration OR >= 240 seconds.
 */
class ScrobbleTracker {
    private var activeTrackId: String? = null
    private var playSessionSeq: Long = 0L
    private var nowPlayingSentForSession: Long = -1L
    private var submittedForSession: Long = -1L

    /**
     * Records that a new track play session started.
     * Returns true if a `nowPlaying` (`submission=false`) notification should be sent.
     */
    fun onTrackStarted(trackId: String): Boolean {
        if (trackId.isBlank()) return false
        activeTrackId = trackId
        playSessionSeq += 1L
        nowPlayingSentForSession = playSessionSeq
        return true
    }

    /**
     * Checks whether the active play session has crossed the scrobble threshold and
     * has not yet been submitted.
     */
    fun shouldSubmitScrobble(trackId: String, positionSec: Double, durationSec: Double): Boolean {
        if (trackId.isBlank() || trackId != activeTrackId) return false
        if (submittedForSession == playSessionSeq) return false
        if (!durationSec.isFinite() || !positionSec.isFinite()) return false
        if (durationSec < MIN_SCROBBLE_DURATION_SEC) return false
        val threshold = minOf(durationSec * 0.5, MAX_SCROBBLE_THRESHOLD_SEC)
        return positionSec >= threshold
    }

    /**
     * Marks the active play session as submitted so it won't scrobble twice.
     */
    fun markSubmitted(trackId: String) {
        if (trackId == activeTrackId) {
            submittedForSession = playSessionSeq
        }
    }

    fun reset() {
        activeTrackId = null
        nowPlayingSentForSession = -1L
        submittedForSession = -1L
    }

    companion object {
        const val MIN_SCROBBLE_DURATION_SEC = 30.0
        const val MAX_SCROBBLE_THRESHOLD_SEC = 240.0
    }
}
