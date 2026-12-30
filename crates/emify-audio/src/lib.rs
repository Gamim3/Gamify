pub mod decoder;
pub mod dsp;
pub mod engine;
pub mod exclusive;
#[cfg(target_os = "linux")]
pub mod mpris_linux;
pub mod plugin;
pub mod rpc;

use emify_protocol::TransitionMode;
use serde::{Deserialize, Serialize};

/// Deck identifier in Emify's dual-deck audio engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeckId {
    A,
    B,
}

impl DeckId {
    pub fn opposite(self) -> Self {
        match self {
            Self::A => Self::B,
            Self::B => Self::A,
        }
    }
}

/// Acoustic / beat-grid metadata used for Apple Music-style AutoMix planning.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSonicProfile {
    pub bpm: Option<f32>,
    /// Detected intro end timestamp in seconds (where main energy begins).
    pub intro_secs: Option<f32>,
    /// Detected outro start timestamp in seconds (where energy begins tapering).
    pub outro_secs: Option<f32>,
    /// Normalized loudness/energy (0.0 .. 1.0).
    pub energy: Option<f32>,
}

impl TrackSonicProfile {
    /// Build a `TrackSonicProfile` populated with real Sweet Fades intro/outro knees.
    pub fn from_sweet_fade(
        bpm: Option<f32>,
        energy: Option<f32>,
        envelope: &dsp::SweetFadeEnvelope,
    ) -> Self {
        Self {
            bpm,
            intro_secs: Some(envelope.recommended_cue_in_sec),
            outro_secs: Some(envelope.recommended_outro_start_sec),
            energy,
        }
    }
}

/// AutoMix transition plan computed between outgoing & incoming tracks.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionPlan {
    pub mode: TransitionMode,
    pub crossfade_secs: f32,
    pub outgoing_bpm: Option<f32>,
    pub incoming_bpm: Option<f32>,
    /// Initial tempo stretch ratio applied to incoming deck (clamped to 0.94..1.06).
    pub target_stretch_ratio: f32,
    pub eq_sweep_enabled: bool,
    /// High-pass cutoff frequency (Hz) swept on the outgoing deck to avoid bass clash.
    pub outgoing_hpf_hz: f32,
    /// Low-pass opening frequency (Hz) swept on the incoming deck.
    pub incoming_lpf_start_hz: f32,
    /// Harmonic / tempo compatibility score (0..100).
    pub compatibility_score: u8,
}

impl TransitionPlan {
    /// Compute a transition plan given transition mode and optional BPM metadata.
    pub fn compute(mode: TransitionMode, outgoing_bpm: Option<f32>, incoming_bpm: Option<f32>) -> Self {
        Self::compute_from_profiles(
            mode,
            &TrackSonicProfile {
                bpm: outgoing_bpm,
                ..Default::default()
            },
            &TrackSonicProfile {
                bpm: incoming_bpm,
                ..Default::default()
            },
        )
    }

    /// Compute an energy & beat-grid aware Apple Music-style AutoMix plan.
    pub fn compute_from_profiles(
        mode: TransitionMode,
        outgoing: &TrackSonicProfile,
        incoming: &TrackSonicProfile,
    ) -> Self {
        match mode {
            TransitionMode::Off | TransitionMode::Gapless => Self {
                mode,
                crossfade_secs: 0.0,
                outgoing_bpm: outgoing.bpm,
                incoming_bpm: incoming.bpm,
                target_stretch_ratio: 1.0,
                eq_sweep_enabled: false,
                outgoing_hpf_hz: 20.0,
                incoming_lpf_start_hz: 20000.0,
                compatibility_score: 100,
            },
            TransitionMode::SmartCrossfade => Self {
                mode,
                crossfade_secs: 4.5,
                outgoing_bpm: outgoing.bpm,
                incoming_bpm: incoming.bpm,
                target_stretch_ratio: 1.0,
                eq_sweep_enabled: false,
                outgoing_hpf_hz: 20.0,
                incoming_lpf_start_hz: 20000.0,
                compatibility_score: 85,
            },
            TransitionMode::AutoMix => {
                let (ratio, bpm_diff) = match (outgoing.bpm, incoming.bpm) {
                    (Some(out_bpm), Some(in_bpm)) if out_bpm > 40.0 && in_bpm > 40.0 => {
                        let raw = out_bpm / in_bpm;
                        // Support half-time / double-time matching gracefully
                        let normalized = if raw > 1.7 {
                            raw / 2.0
                        } else if raw < 0.6 {
                            raw * 2.0
                        } else {
                            raw
                        };
                        let diff = (out_bpm - in_bpm).abs();
                        (normalized.clamp(0.94, 1.06), diff)
                    }
                    _ => (1.0, 6.0),
                };

                // Longer smooth blend when BPMs are close; tighter blend when tempos diverge
                let base_fade = if bpm_diff <= 4.0 {
                    9.0
                } else if bpm_diff <= 10.0 {
                    7.0
                } else {
                    5.0
                };

                let compatibility_score = (100.0 - (bpm_diff * 2.5)).clamp(45.0, 100.0) as u8;

                Self {
                    mode,
                    crossfade_secs: base_fade,
                    outgoing_bpm: outgoing.bpm,
                    incoming_bpm: incoming.bpm,
                    target_stretch_ratio: ratio,
                    eq_sweep_enabled: true,
                    outgoing_hpf_hz: 420.0,
                    incoming_lpf_start_hz: 900.0,
                    compatibility_score,
                }
            }
        }
    }

    /// Computes safe cue-in offset for the incoming track, enforcing the Sweet Fades
    /// `< 0.35s` cold-open guard so immediate vocals/downbeats are never clipped.
    pub fn compute_cue_in_sec(&self, incoming: &TrackSonicProfile) -> f32 {
        match incoming.intro_secs {
            Some(intro) if intro.is_finite() && intro >= dsp::SWEET_FADE_COLD_OPEN_GUARD_SEC => {
                intro.min(dsp::SWEET_FADE_HEAD_SCAN_SEC)
            }
            _ => 0.0,
        }
    }
}
