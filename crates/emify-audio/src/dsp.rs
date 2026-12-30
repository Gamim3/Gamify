use serde::{Deserialize, Deserializer, Serialize};
use std::f32::consts::PI;

/// Standard 10-band graphic EQ center frequencies (Hz), matching Web Audio UI.
pub const EQ_FREQUENCIES: [f32; 10] = [
    32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

#[inline]
fn sanitize_finite(v: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

fn default_true() -> bool {
    true
}

fn default_freq() -> f32 {
    1000.0
}

fn default_q() -> f32 {
    0.707
}

fn default_preset() -> String {
    "Flat".to_string()
}

fn deserialize_ten_bands<'de, D>(deserializer: D) -> Result<[f32; 10], D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<Vec<f32>>::deserialize(deserializer)?;
    let mut out = [0.0_f32; 10];
    if let Some(vec) = opt {
        for (dst, src) in out.iter_mut().zip(vec.into_iter()) {
            *dst = sanitize_finite(src, 0.0).clamp(-24.0, 24.0);
        }
    }
    Ok(out)
}

fn deserialize_f32_or_default<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<f32>::deserialize(deserializer)?;
    Ok(sanitize_finite(opt.unwrap_or(0.0), 0.0))
}

fn deserialize_bool_or_default<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<bool>::deserialize(deserializer)?;
    Ok(opt.unwrap_or(false))
}

fn deserialize_string_or_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_else(default_preset))
}

fn deserialize_eq_mode_or_default<'de, D>(deserializer: D) -> Result<EqMode, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<EqMode>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

fn deserialize_parametric_bands_or_default<'de, D>(
    deserializer: D,
) -> Result<Vec<ParametricBand>, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<Vec<ParametricBand>>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EqMode {
    #[default]
    Graphic,
    Parametric,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ParametricFilterType {
    #[default]
    #[serde(
        rename = "peaking",
        alias = "Peaking",
        alias = "PK",
        alias = "pk",
        alias = "PEAKING"
    )]
    Peaking,
    #[serde(
        rename = "lowshelf",
        alias = "LowShelf",
        alias = "low_shelf",
        alias = "low-shelf",
        alias = "LS",
        alias = "ls",
        alias = "LSC",
        alias = "LSQ",
        alias = "LOWSHELF"
    )]
    LowShelf,
    #[serde(
        rename = "highshelf",
        alias = "HighShelf",
        alias = "high_shelf",
        alias = "high-shelf",
        alias = "HS",
        alias = "hs",
        alias = "HSC",
        alias = "HSQ",
        alias = "HIGHSHELF"
    )]
    HighShelf,
    #[serde(
        rename = "highpass",
        alias = "HighPass",
        alias = "high_pass",
        alias = "high-pass",
        alias = "HP",
        alias = "hp",
        alias = "HPF",
        alias = "HPQ",
        alias = "HIGHPASS"
    )]
    HighPass,
    #[serde(
        rename = "lowpass",
        alias = "LowPass",
        alias = "low_pass",
        alias = "low-pass",
        alias = "LP",
        alias = "lp",
        alias = "LPF",
        alias = "LPQ",
        alias = "LOWPASS"
    )]
    LowPass,
    #[serde(
        rename = "notch",
        alias = "Notch",
        alias = "NO",
        alias = "no",
        alias = "NOTCH"
    )]
    Notch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParametricBand {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(
        rename = "type",
        alias = "filterType",
        alias = "filter_type",
        default
    )]
    pub filter_type: ParametricFilterType,
    #[serde(alias = "freq", alias = "frequency_hz", default = "default_freq")]
    pub frequency: f32,
    #[serde(alias = "gain_db", alias = "gain", default)]
    pub gain_db: f32,
    #[serde(default = "default_q")]
    pub q: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqConfig {
    #[serde(default, deserialize_with = "deserialize_bool_or_default")]
    pub enabled: bool,
    #[serde(
        default,
        alias = "preamp_db",
        deserialize_with = "deserialize_f32_or_default"
    )]
    pub preamp_db: f32,
    #[serde(default, deserialize_with = "deserialize_ten_bands")]
    pub bands: [f32; 10],
    #[serde(default = "default_preset", deserialize_with = "deserialize_string_or_default")]
    pub preset: String,
    #[serde(default, deserialize_with = "deserialize_eq_mode_or_default")]
    pub mode: EqMode,
    #[serde(
        default,
        alias = "parametric_bands",
        deserialize_with = "deserialize_parametric_bands_or_default"
    )]
    pub parametric_bands: Vec<ParametricBand>,
    #[serde(default, deserialize_with = "deserialize_f32_or_default")]
    pub crossfeed: f32,
    #[serde(
        default,
        alias = "stereo_balance",
        deserialize_with = "deserialize_f32_or_default"
    )]
    pub stereo_balance: f32,
    #[serde(
        default,
        alias = "mono_downmix",
        deserialize_with = "deserialize_bool_or_default"
    )]
    pub mono_downmix: bool,
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            preamp_db: 0.0,
            bands: [0.0; 10],
            preset: "Flat".to_string(),
            mode: EqMode::Graphic,
            parametric_bands: Vec::new(),
            crossfeed: 0.0,
            stereo_balance: 0.0,
            mono_downmix: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ReplayGainMode {
    #[default]
    Off,
    Track,
    Album,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackReplayGain {
    pub track_db: Option<f32>,
    pub album_db: Option<f32>,
    pub track_peak: Option<f32>,
    pub album_peak: Option<f32>,
    #[serde(default)]
    pub integrated_lufs: Option<f32>,
    #[serde(default)]
    pub loudness_range_lu: Option<f32>,
    #[serde(default)]
    pub true_peak_linear: Option<f32>,
}

pub const MATCHED_LOUDNESS_TARGET_LUFS: f32 = -16.0;
pub const MATCHED_LOUDNESS_MIN_GAIN_DB: f32 = -14.0;
pub const MATCHED_LOUDNESS_MAX_GAIN_DB: f32 = 12.0;
pub const MATCHED_LOUDNESS_TRANSIENT_HEADROOM_DB: f32 = 4.0;
pub const MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU: f32 = 1.5;
pub const MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU: f32 = 1.0;
pub const MATCHED_LOUDNESS_COLD_FALLBACK_DB: f32 = -3.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedLoudnessResult {
    pub mode: ReplayGainMode,
    pub applied_db: f32,
    pub linear_gain: f32,
    pub target_lufs: f32,
    pub perceived_lufs: Option<f32>,
    pub effective_lufs: Option<f32>,
    pub peak: Option<f32>,
    pub loudness_range_lu: Option<f32>,
    pub clipping_prevented: bool,
    pub continuity_clamped: bool,
    pub has_measurement: bool,
}

impl Default for MatchedLoudnessResult {
    fn default() -> Self {
        Self {
            mode: ReplayGainMode::Off,
            applied_db: 0.0,
            linear_gain: 1.0,
            target_lufs: MATCHED_LOUDNESS_TARGET_LUFS,
            perceived_lufs: None,
            effective_lufs: None,
            peak: None,
            loudness_range_lu: None,
            clipping_prevented: false,
            continuity_clamped: false,
            has_measurement: false,
        }
    }
}

/// Bidirectional `-16.0 LUFS` perceived loudness solver with `[-14, +12 dB]` range,
/// LRA dynamic-contour term (`I + 0.25 * max(0, lra - 8)`), `+4.0 dB` transient limiter
/// headroom (`max_linear = 1.585 / peak` caught by the `0.98` soft-knee tanh limiter),
/// and `±1.5 LU` song-to-song continuity anchor.
pub fn resolve_matched_deck_loudness(
    meta: Option<&TrackReplayGain>,
    prev_effective_lufs: Option<f32>,
    mode: ReplayGainMode,
    offset_db: f32,
) -> MatchedLoudnessResult {
    let safe_offset = sanitize_finite(offset_db, 0.0).clamp(-6.0, 6.0);
    let base_target_lufs = MATCHED_LOUDNESS_TARGET_LUFS + safe_offset;

    if mode == ReplayGainMode::Off {
        return MatchedLoudnessResult {
            mode,
            target_lufs: base_target_lufs,
            ..Default::default()
        };
    }

    let Some(meta) = meta else {
        let applied_db = (MATCHED_LOUDNESS_COLD_FALLBACK_DB + safe_offset)
            .clamp(MATCHED_LOUDNESS_MIN_GAIN_DB, MATCHED_LOUDNESS_MAX_GAIN_DB);
        return MatchedLoudnessResult {
            mode,
            applied_db,
            linear_gain: 10.0_f32.powf(applied_db / 20.0),
            target_lufs: base_target_lufs,
            perceived_lufs: None,
            effective_lufs: None,
            peak: None,
            loudness_range_lu: None,
            clipping_prevented: false,
            continuity_clamped: false,
            has_measurement: false,
        };
    };

    let (rg_db, rg_peak) = match mode {
        ReplayGainMode::Track => {
            if let Some(d) = meta.track_db.filter(|v| v.is_finite()) {
                (
                    Some(d),
                    meta.track_peak
                        .filter(|v| v.is_finite() && *v > 0.0)
                        .or_else(|| meta.album_peak.filter(|v| v.is_finite() && *v > 0.0)),
                )
            } else {
                (
                    meta.album_db.filter(|v| v.is_finite()),
                    meta.album_peak
                        .filter(|v| v.is_finite() && *v > 0.0)
                        .or_else(|| meta.track_peak.filter(|v| v.is_finite() && *v > 0.0)),
                )
            }
        }
        ReplayGainMode::Album => {
            if let Some(d) = meta.album_db.filter(|v| v.is_finite()) {
                (
                    Some(d),
                    meta.album_peak
                        .filter(|v| v.is_finite() && *v > 0.0)
                        .or_else(|| meta.track_peak.filter(|v| v.is_finite() && *v > 0.0)),
                )
            } else {
                (
                    meta.track_db.filter(|v| v.is_finite()),
                    meta.track_peak
                        .filter(|v| v.is_finite() && *v > 0.0)
                        .or_else(|| meta.album_peak.filter(|v| v.is_finite() && *v > 0.0)),
                )
            }
        }
        ReplayGainMode::Off => (None, None),
    };

    let measured_lufs = meta
        .integrated_lufs
        .filter(|v| v.is_finite() && *v > -70.0 && *v < 10.0);
    let lra = meta
        .loudness_range_lu
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0);
    let peak = rg_peak.or_else(|| meta.true_peak_linear.filter(|v| v.is_finite() && *v > 0.0));

    let integrated_lufs = if let Some(d) = rg_db {
        Some(-18.0 - d)
    } else {
        measured_lufs
    };

    let Some(integrated_lufs) = integrated_lufs else {
        let applied_db = (MATCHED_LOUDNESS_COLD_FALLBACK_DB + safe_offset)
            .clamp(MATCHED_LOUDNESS_MIN_GAIN_DB, MATCHED_LOUDNESS_MAX_GAIN_DB);
        return MatchedLoudnessResult {
            mode,
            applied_db,
            linear_gain: 10.0_f32.powf(applied_db / 20.0),
            target_lufs: base_target_lufs,
            perceived_lufs: None,
            effective_lufs: None,
            peak,
            loudness_range_lu: if lra > 0.0 { Some(lra) } else { None },
            clipping_prevented: false,
            continuity_clamped: false,
            has_measurement: false,
        };
    };

    let perceived_lufs = integrated_lufs + 0.25 * (lra - 8.0).max(0.0);

    let (desired_target_lufs, continuity_clamped) = match prev_effective_lufs.filter(|v| v.is_finite()) {
        Some(prev) => {
            let drift = base_target_lufs - prev;
            let clamped_drift = drift.clamp(
                -MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU,
                MATCHED_LOUDNESS_ANCHOR_DRIFT_PER_TRACK_LU,
            );
            let anchored = prev + clamped_drift;
            let bounded = anchored.clamp(
                prev - MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU,
                prev + MATCHED_LOUDNESS_CONTINUITY_MAX_JUMP_LU,
            );
            (bounded, (bounded - base_target_lufs).abs() > 1e-4)
        }
        None => (base_target_lufs, false),
    };

    let desired_db = desired_target_lufs - perceived_lufs;
    let mut applied_db = desired_db.clamp(
        MATCHED_LOUDNESS_MIN_GAIN_DB,
        MATCHED_LOUDNESS_MAX_GAIN_DB,
    );
    let mut linear_gain = 10.0_f32.powf(applied_db / 20.0);
    let mut clipping_prevented = false;

    if let Some(p) = peak {
        let transient_headroom_linear =
            10.0_f32.powf(MATCHED_LOUDNESS_TRANSIENT_HEADROOM_DB / 20.0);
        let max_linear = transient_headroom_linear / p;
        if linear_gain > max_linear {
            linear_gain = max_linear;
            applied_db = (20.0 * linear_gain.max(1e-6).log10())
                .clamp(MATCHED_LOUDNESS_MIN_GAIN_DB, MATCHED_LOUDNESS_MAX_GAIN_DB);
            linear_gain = 10.0_f32.powf(applied_db / 20.0);
            clipping_prevented = true;
        }
    }

    let effective_lufs = perceived_lufs + applied_db;
    MatchedLoudnessResult {
        mode,
        applied_db,
        linear_gain,
        target_lufs: desired_target_lufs,
        perceived_lufs: Some(perceived_lufs),
        effective_lufs: Some(effective_lufs),
        peak,
        loudness_range_lu: if lra > 0.0 { Some(lra) } else { None },
        clipping_prevented,
        continuity_clamped,
        has_measurement: true,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayGainResult {
    pub mode: ReplayGainMode,
    pub applied_db: f32,
    pub linear_gain: f32,
    pub peak: Option<f32>,
    pub clipping_prevented: bool,
    /// True when valid REPLAYGAIN_TRACK_GAIN / REPLAYGAIN_ALBUM_GAIN tags were present.
    #[serde(default)]
    pub has_tags: bool,
}

impl ReplayGainResult {
    pub fn compute(meta: Option<&TrackReplayGain>, mode: ReplayGainMode) -> Self {
        let Some(meta) = meta else {
            return Self {
                mode,
                applied_db: 0.0,
                linear_gain: 1.0,
                peak: None,
                clipping_prevented: false,
                has_tags: false,
            };
        };
        if mode == ReplayGainMode::Off {
            return Self {
                mode,
                applied_db: 0.0,
                linear_gain: 1.0,
                peak: None,
                clipping_prevented: false,
                has_tags: false,
            };
        }

        let (db, peak) = match mode {
            ReplayGainMode::Track => {
                if let Some(d) = meta.track_db.filter(|v| v.is_finite()) {
                    (Some(d), meta.track_peak.filter(|v| v.is_finite() && *v > 0.0))
                } else {
                    (
                        meta.album_db.filter(|v| v.is_finite()),
                        meta.album_peak.filter(|v| v.is_finite() && *v > 0.0),
                    )
                }
            }
            ReplayGainMode::Album => {
                if let Some(d) = meta.album_db.filter(|v| v.is_finite()) {
                    (Some(d), meta.album_peak.filter(|v| v.is_finite() && *v > 0.0))
                } else {
                    (
                        meta.track_db.filter(|v| v.is_finite()),
                        meta.track_peak.filter(|v| v.is_finite() && *v > 0.0),
                    )
                }
            }
            ReplayGainMode::Off => (None, None),
        };

        let Some(raw_db) = db else {
            return Self {
                mode,
                applied_db: 0.0,
                linear_gain: 1.0,
                peak: None,
                clipping_prevented: false,
                has_tags: false,
            };
        };

        let clamped_db = raw_db.clamp(-18.0, 12.0);
        let mut linear = 10.0_f32.powf(clamped_db / 20.0);
        let mut clipping_prevented = false;

        if let Some(p) = peak {
            if linear * p > 0.99 {
                linear = 0.99 / p;
                clipping_prevented = true;
            }
        }

        let applied_db = 20.0 * linear.max(1e-6).log10();
        Self {
            mode,
            applied_db,
            linear_gain: linear.clamp(0.05, 4.0),
            peak,
            clipping_prevented,
            has_tags: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KaraokeConfig {
    pub enabled: bool,
    /// Vocal attenuation strength in `[0.0, 1.0]`.
    pub attenuation: f32,
}

impl Default for KaraokeConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            attenuation: 0.0,
        }
    }
}

/// Stereo Direct Form II Transposed Biquad Filter (RBJ Audio EQ Cookbook).
#[derive(Debug, Clone)]
pub struct StereoBiquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1_l: f32,
    z2_l: f32,
    z1_r: f32,
    z2_r: f32,
}

impl Default for StereoBiquad {
    fn default() -> Self {
        Self::identity()
    }
}

impl StereoBiquad {
    pub fn identity() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1_l: 0.0,
            z2_l: 0.0,
            z1_r: 0.0,
            z2_r: 0.0,
        }
    }

    pub fn reset_state(&mut self) {
        self.z1_l = 0.0;
        self.z2_l = 0.0;
        self.z1_r = 0.0;
        self.z2_r = 0.0;
    }

    pub fn set_identity(&mut self) {
        self.b0 = 1.0;
        self.b1 = 0.0;
        self.b2 = 0.0;
        self.a1 = 0.0;
        self.a2 = 0.0;
    }

    fn apply_normalized(&mut self, b0: f32, b1: f32, b2: f32, a0: f32, a1: f32, a2: f32) {
        if !a0.is_finite() || a0.abs() < 1e-12 {
            self.set_identity();
            return;
        }
        let nb0 = b0 / a0;
        let nb1 = b1 / a0;
        let nb2 = b2 / a0;
        let na1 = a1 / a0;
        let na2 = a2 / a0;
        if nb0.is_finite()
            && nb1.is_finite()
            && nb2.is_finite()
            && na1.is_finite()
            && na2.is_finite()
        {
            self.b0 = nb0;
            self.b1 = nb1;
            self.b2 = nb2;
            self.a1 = na1;
            self.a2 = na2;
        } else {
            self.set_identity();
        }
    }

    pub fn set_peaking(&mut self, sample_rate: f32, freq_hz: f32, q: f32, gain_db: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() || !gain_db.is_finite() || gain_db.abs() < 0.01 {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 1.0).clamp(0.05, 18.0);
        let safe_gain = gain_db.clamp(-24.0, 24.0);

        let a = 10.0_f32.powf(safe_gain / 40.0);
        let w0 = 2.0 * PI * f0 / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);

        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha / a;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    /// RBJ Audio EQ Cookbook Low-Shelf biquad filter with arbitrary frequency, Q, and gain (dB).
    pub fn set_lowshelf(&mut self, sample_rate: f32, freq_hz: f32, q: f32, gain_db: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() || !gain_db.is_finite() || gain_db.abs() < 0.01 {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.05, 18.0);
        let safe_gain = gain_db.clamp(-24.0, 24.0);

        let a = 10.0_f32.powf(safe_gain / 40.0);
        let w0 = 2.0 * PI * f0 / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;

        let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0);
        let a2 = (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    /// RBJ Audio EQ Cookbook High-Shelf biquad filter with arbitrary frequency, Q, and gain (dB).
    pub fn set_highshelf(&mut self, sample_rate: f32, freq_hz: f32, q: f32, gain_db: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() || !gain_db.is_finite() || gain_db.abs() < 0.01 {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.05, 18.0);
        let safe_gain = gain_db.clamp(-24.0, 24.0);

        let a = 10.0_f32.powf(safe_gain / 40.0);
        let w0 = 2.0 * PI * f0 / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;

        let b0 = a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha);
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0);
        let b2 = a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha);
        let a0 = (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w0);
        let a2 = (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_lowpass(&mut self, sample_rate: f32, freq_hz: f32, q: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let clamped = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.05, 18.0);
        let w0 = 2.0 * PI * clamped / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);

        let b0 = (1.0 - cos_w0) * 0.5;
        let b1 = 1.0 - cos_w0;
        let b2 = (1.0 - cos_w0) * 0.5;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    pub fn set_highpass(&mut self, sample_rate: f32, freq_hz: f32, q: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let clamped = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.05, 18.0);
        let w0 = 2.0 * PI * clamped / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);

        let b0 = (1.0 + cos_w0) * 0.5;
        let b1 = -(1.0 + cos_w0);
        let b2 = (1.0 + cos_w0) * 0.5;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    /// RBJ Audio EQ Cookbook Notch (band-stop) biquad filter.
    pub fn set_notch(&mut self, sample_rate: f32, freq_hz: f32, q: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if !freq_hz.is_finite() {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.49).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 1.0).clamp(0.05, 18.0);
        let w0 = 2.0 * PI * f0 / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * safe_q);

        let b0 = 1.0;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha;

        self.apply_normalized(b0, b1, b2, a0, a1, a2);
    }

    #[inline]
    pub fn process_stereo(&mut self, l: f32, r: f32) -> (f32, f32) {
        let l = if l.is_finite() { l } else { 0.0 };
        let r = if r.is_finite() { r } else { 0.0 };

        let out_l = self.b0 * l + self.z1_l;
        self.z1_l = self.b1 * l - self.a1 * out_l + self.z2_l;
        self.z2_l = self.b2 * l - self.a2 * out_l;

        let out_r = self.b0 * r + self.z1_r;
        self.z1_r = self.b1 * r - self.a1 * out_r + self.z2_r;
        self.z2_r = self.b2 * r - self.a2 * out_r;

        if !out_l.is_finite() || !out_r.is_finite() {
            self.reset_state();
            return (0.0, 0.0);
        }

        (out_l, out_r)
    }
}

/// 10-band graphic & arbitrary-band parametric equalizer + preamp + Bauer crossfeed + stereo balance + mono downmix.
#[derive(Debug, Clone)]
pub struct TenBandEq {
    sample_rate: f32,
    config: EqConfig,
    preamp_linear: f32,
    bands: [StereoBiquad; 10],
    parametric_filters: Vec<StereoBiquad>,
    use_parametric: bool,
    crossfeed_lpf: StereoBiquad,
    crossfeed_amount: f32,
    direct_gain: f32,
    cross_gain: f32,
    balance_gain_l: f32,
    balance_gain_r: f32,
    mono_downmix: bool,
}

impl TenBandEq {
    pub fn new(sample_rate: f32) -> Self {
        let mut eq = Self {
            sample_rate: sanitize_finite(sample_rate, 48_000.0).max(8_000.0),
            config: EqConfig::default(),
            preamp_linear: 1.0,
            bands: std::array::from_fn(|_| StereoBiquad::identity()),
            parametric_filters: Vec::new(),
            use_parametric: false,
            crossfeed_lpf: StereoBiquad::identity(),
            crossfeed_amount: 0.0,
            direct_gain: 1.0,
            cross_gain: 0.0,
            balance_gain_l: 1.0,
            balance_gain_r: 1.0,
            mono_downmix: false,
        };
        eq.recompute();
        eq
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).max(8_000.0);
        if (sr - self.sample_rate).abs() > 1.0 {
            self.sample_rate = sr;
            for b in &mut self.bands {
                b.reset_state();
            }
            for b in &mut self.parametric_filters {
                b.reset_state();
            }
            self.crossfeed_lpf.reset_state();
            self.recompute();
        }
    }

    pub fn update(&mut self, mut config: EqConfig) {
        // Sanitize all scalar fields so config() never exposes NaN/Inf.
        config.preamp_db = sanitize_finite(config.preamp_db, 0.0).clamp(-24.0, 24.0);
        for b in &mut config.bands {
            *b = sanitize_finite(*b, 0.0).clamp(-24.0, 24.0);
        }
        config.crossfeed = sanitize_finite(config.crossfeed, 0.0).clamp(0.0, 1.0);
        config.stereo_balance = sanitize_finite(config.stereo_balance, 0.0).clamp(-1.0, 1.0);
        let max_nyquist_freq = (self.sample_rate * 0.49).max(20.0);
        for pb in &mut config.parametric_bands {
            pb.frequency = sanitize_finite(pb.frequency, 1000.0).clamp(20.0, max_nyquist_freq);
            pb.gain_db = sanitize_finite(pb.gain_db, 0.0).clamp(-24.0, 24.0);
            pb.q = sanitize_finite(pb.q, 0.707).clamp(0.05, 18.0);
        }
        self.config = config;
        self.recompute();
    }

    pub fn config(&self) -> &EqConfig {
        &self.config
    }

    fn recompute(&mut self) {
        let preamp_db = sanitize_finite(self.config.preamp_db, 0.0).clamp(-24.0, 24.0);
        self.preamp_linear = 10.0_f32.powf(preamp_db / 20.0);

        for (i, freq) in EQ_FREQUENCIES.iter().enumerate() {
            let gain = sanitize_finite(self.config.bands[i], 0.0).clamp(-24.0, 24.0);
            self.bands[i].set_peaking(self.sample_rate, *freq, 1.41, gain);
        }

        self.use_parametric =
            self.config.mode == EqMode::Parametric && !self.config.parametric_bands.is_empty();

        if self.use_parametric {
            let count = self.config.parametric_bands.len();
            if self.parametric_filters.len() != count {
                self.parametric_filters
                    .resize_with(count, StereoBiquad::identity);
            }
            for (filter, band) in self
                .parametric_filters
                .iter_mut()
                .zip(self.config.parametric_bands.iter())
            {
                if !band.enabled {
                    filter.set_identity();
                } else {
                    match band.filter_type {
                        ParametricFilterType::Peaking => filter.set_peaking(
                            self.sample_rate,
                            band.frequency,
                            band.q,
                            band.gain_db,
                        ),
                        ParametricFilterType::LowShelf => filter.set_lowshelf(
                            self.sample_rate,
                            band.frequency,
                            band.q,
                            band.gain_db,
                        ),
                        ParametricFilterType::HighShelf => filter.set_highshelf(
                            self.sample_rate,
                            band.frequency,
                            band.q,
                            band.gain_db,
                        ),
                        ParametricFilterType::HighPass => {
                            filter.set_highpass(self.sample_rate, band.frequency, band.q)
                        }
                        ParametricFilterType::LowPass => {
                            filter.set_lowpass(self.sample_rate, band.frequency, band.q)
                        }
                        ParametricFilterType::Notch => {
                            filter.set_notch(self.sample_rate, band.frequency, band.q)
                        }
                    }
                }
            }
        }

        // Bauer 700 Hz LPF Crossfeed matrix
        self.crossfeed_lpf.set_lowpass(self.sample_rate, 700.0, 0.707);
        self.crossfeed_amount = sanitize_finite(self.config.crossfeed, 0.0).clamp(0.0, 1.0);
        self.direct_gain = 1.0 - self.crossfeed_amount * 0.18;
        self.cross_gain = self.crossfeed_amount * 0.35;

        // Stereo Balance (-1.0 = full left, 0.0 = center, +1.0 = full right)
        let bal = sanitize_finite(self.config.stereo_balance, 0.0).clamp(-1.0, 1.0);
        if bal < 0.0 {
            self.balance_gain_l = 1.0;
            self.balance_gain_r = (1.0 + bal).clamp(0.0, 1.0);
        } else if bal > 0.0 {
            self.balance_gain_l = (1.0 - bal).clamp(0.0, 1.0);
            self.balance_gain_r = 1.0;
        } else {
            self.balance_gain_l = 1.0;
            self.balance_gain_r = 1.0;
        }

        self.mono_downmix = self.config.mono_downmix;
    }

    #[inline]
    pub fn process_stereo(&mut self, mut l: f32, mut r: f32) -> (f32, f32) {
        l = sanitize_finite(l, 0.0);
        r = sanitize_finite(r, 0.0);

        if self.config.enabled {
            l *= self.preamp_linear;
            r *= self.preamp_linear;
            if self.use_parametric {
                for band in &mut self.parametric_filters {
                    (l, r) = band.process_stereo(l, r);
                }
            } else {
                for band in &mut self.bands {
                    (l, r) = band.process_stereo(l, r);
                }
            }
        }

        // Mono Downmix takes precedence over Bauer headphone crossfeed (matches Web Audio)
        if self.mono_downmix {
            let m = 0.5 * (l + r);
            l = m;
            r = m;
        } else if self.crossfeed_amount > 1e-4 {
            let (lp_l, lp_r) = self.crossfeed_lpf.process_stereo(l, r);
            let out_l = l * self.direct_gain + lp_r * self.cross_gain;
            let out_r = r * self.direct_gain + lp_l * self.cross_gain;
            l = out_l;
            r = out_r;
        }

        // Stereo Balance attenuation
        l *= self.balance_gain_l;
        r *= self.balance_gain_r;

        (sanitize_finite(l, 0.0), sanitize_finite(r, 0.0))
    }
}

/// Mid/Side center-channel vocal attenuation with low-end bass preservation (< 180 Hz).
#[derive(Debug, Clone)]
pub struct VocalAttenuationStage {
    sample_rate: f32,
    config: KaraokeConfig,
    low_lp: StereoBiquad,
    high_hp: StereoBiquad,
}

impl VocalAttenuationStage {
    pub fn new(sample_rate: f32) -> Self {
        let mut stage = Self {
            sample_rate: sample_rate.max(8000.0),
            config: KaraokeConfig::default(),
            low_lp: StereoBiquad::identity(),
            high_hp: StereoBiquad::identity(),
        };
        stage.recompute();
        stage
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        let sr = sample_rate.max(8000.0);
        if (sr - self.sample_rate).abs() > 1.0 {
            self.sample_rate = sr;
            self.low_lp.reset_state();
            self.high_hp.reset_state();
            self.recompute();
        }
    }

    pub fn update(&mut self, config: KaraokeConfig) {
        self.config = KaraokeConfig {
            enabled: config.enabled,
            attenuation: config.attenuation.clamp(0.0, 1.0),
        };
    }

    pub fn config(&self) -> &KaraokeConfig {
        &self.config
    }

    fn recompute(&mut self) {
        // Split at 180 Hz: keep sub-bass/kick intact in the center while cancelling center vocals above 180 Hz.
        self.low_lp.set_lowpass(self.sample_rate, 180.0, 0.707);
        self.high_hp.set_highpass(self.sample_rate, 180.0, 0.707);
    }

    #[inline]
    pub fn process_stereo(&mut self, l: f32, r: f32) -> (f32, f32) {
        if !self.config.enabled || self.config.attenuation <= 0.001 {
            return (l, r);
        }
        let (low_l, low_r) = self.low_lp.process_stereo(l, r);
        let (hi_l, hi_r) = self.high_hp.process_stereo(l, r);

        let mid = 0.5 * (hi_l + hi_r);
        let side = 0.5 * (hi_l - hi_r);
        let kept_mid = mid * (1.0 - self.config.attenuation);

        let out_l = low_l + (kept_mid + side);
        let out_r = low_r + (kept_mid - side);
        (out_l, out_r)
    }
}

/// Sweet Fades envelope detection thresholds and guard constants.
pub const SWEET_FADE_INTRO_THRESHOLD_DB: f32 = -24.0;
pub const SWEET_FADE_OUTRO_THRESHOLD_DB: f32 = -18.0;
pub const SWEET_FADE_COLD_OPEN_GUARD_SEC: f32 = 0.35;
pub const SWEET_FADE_HEAD_SCAN_SEC: f32 = 15.0;
pub const SWEET_FADE_TAIL_SCAN_SEC: f32 = 20.0;
pub const SWEET_FADE_WINDOW_MS: f32 = 50.0;

/// Real-envelope Sweet Fades cue-in / outro knees scanned from decoded PCM.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweetFadeEnvelope {
    /// First sustained 50 ms window crossing -24 dBFS in the first 15 s.
    pub intro_onset_sec: f32,
    /// Last sustained 50 ms window above -18 dBFS in the final 20 s before tail silence.
    pub outro_decay_sec: f32,
    /// Total scanned audio duration in seconds.
    pub duration_sec: f32,
    /// True when `intro_onset_sec < 0.35s` (immediate vocal/downbeat attack).
    pub is_cold_open: bool,
    /// Recommended cue-in timestamp (0.0 when `is_cold_open` is true).
    pub recommended_cue_in_sec: f32,
    /// Recommended outro transition start timestamp in seconds.
    pub recommended_outro_start_sec: f32,
}

/// Fast head/tail envelope scanner over the first 15 s and final 20 s of interleaved PCM.
pub fn scan_sweet_fade_envelope(
    samples: &[f32],
    sample_rate: u32,
    channels: u16,
) -> SweetFadeEnvelope {
    let sr = (sample_rate.max(8_000)) as usize;
    let ch = (channels.max(1)) as usize;
    let total_frames = samples.len() / ch;
    let duration_sec = total_frames as f32 / sr as f32;

    if total_frames == 0 {
        return SweetFadeEnvelope {
            intro_onset_sec: 0.0,
            outro_decay_sec: 0.0,
            duration_sec: 0.0,
            is_cold_open: true,
            recommended_cue_in_sec: 0.0,
            recommended_outro_start_sec: 0.0,
        };
    }

    let win_frames = ((sr as f32 * SWEET_FADE_WINDOW_MS) / 1000.0)
        .round()
        .max(1.0) as usize;
    let intro_thresh_lin = 10.0_f32.powf(SWEET_FADE_INTRO_THRESHOLD_DB / 20.0);
    let outro_thresh_lin = 10.0_f32.powf(SWEET_FADE_OUTRO_THRESHOLD_DB / 20.0);

    let window_rms = |start_frame: usize, end_frame: usize| -> f32 {
        let count = end_frame.saturating_sub(start_frame);
        if count == 0 {
            return 0.0;
        }
        let mut sum_sq = 0.0_f64;
        let start_idx = start_frame * ch;
        let end_idx = (end_frame * ch).min(samples.len());
        let slice = &samples[start_idx..end_idx];
        for &s in slice {
            if s.is_finite() {
                sum_sq += (s as f64) * (s as f64);
            }
        }
        let denom = slice.len().max(1) as f64;
        (sum_sq / denom).sqrt() as f32
    };

    // Head scan: first 15 seconds for -24 dBFS sustained 50 ms onset
    let head_limit_frames = ((SWEET_FADE_HEAD_SCAN_SEC * sr as f32) as usize).min(total_frames);
    let mut intro_onset_sec = 0.0_f32;
    let mut found_intro = false;
    let mut frame = 0usize;
    while frame + win_frames <= head_limit_frames {
        let rms_val = window_rms(frame, frame + win_frames);
        if rms_val >= intro_thresh_lin {
            intro_onset_sec = frame as f32 / sr as f32;
            found_intro = true;
            break;
        }
        frame += win_frames;
    }
    if !found_intro && head_limit_frames > 0 {
        let rem_rms = window_rms(frame, head_limit_frames);
        if rem_rms >= intro_thresh_lin {
            intro_onset_sec = frame as f32 / sr as f32;
        }
    }

    // Tail scan: final 20 seconds (bounded to <= 50% of track length so mid-song bridges are never scanned)
    // backwards for last sustained 50 ms window >= -18 dBFS.
    let max_tail_frames = ((SWEET_FADE_TAIL_SCAN_SEC * sr as f32) as usize).min(
        if total_frames >= win_frames * 4 {
            total_frames / 2
        } else {
            total_frames
        },
    );
    let tail_start_frame = total_frames.saturating_sub(max_tail_frames);
    let mut outro_decay_sec = duration_sec;
    let mut found_outro = false;
    let mut end_frame = total_frames;
    while end_frame >= tail_start_frame + win_frames {
        let start_f = end_frame - win_frames;
        let rms_val = window_rms(start_f, end_frame);
        if rms_val >= outro_thresh_lin {
            outro_decay_sec = end_frame as f32 / sr as f32;
            found_outro = true;
            break;
        }
        end_frame = start_f;
    }
    if !found_outro {
        // Track tail is entirely below -18 dBFS (e.g. quiet classical/ambient outro vs true dead silence).
        // Scan backwards for the -42 dBFS silence floor so audible quiet outros are preserved while dead silence trims cleanly.
        let silence_floor_lin = 10.0_f32.powf(-42.0 / 20.0);
        let mut scan_end = total_frames;
        let mut found_audible_tail = false;
        while scan_end >= tail_start_frame + win_frames {
            let start_f = scan_end - win_frames;
            if window_rms(start_f, scan_end) >= silence_floor_lin {
                outro_decay_sec = scan_end as f32 / sr as f32;
                found_audible_tail = true;
                break;
            }
            scan_end = start_f;
        }
        if !found_audible_tail {
            outro_decay_sec = tail_start_frame as f32 / sr as f32;
        }
    }

    let is_cold_open = intro_onset_sec < SWEET_FADE_COLD_OPEN_GUARD_SEC;
    let recommended_cue_in_sec = if is_cold_open { 0.0 } else { intro_onset_sec };

    SweetFadeEnvelope {
        intro_onset_sec,
        outro_decay_sec,
        duration_sec,
        is_cold_open,
        recommended_cue_in_sec,
        recommended_outro_start_sec: outro_decay_sec,
    }
}

/// Cumulative integrated-LUFS loudness normalizer for untagged tracks (ITU-R BS.1770 relative gate).
/// Targets -14 LUFS without mid-song sliding-window pumping:
/// - Absolute gate at -40 LUFS (-56 dBFS raw RMS) ignores silence & ultra-quiet passages.
/// - Relative gate at -10 dB below running loudest block prevents quiet verses/bridges from pulling LUFS down.
/// - Clamped to [-9, +1.5] dB with gentle asymmetric slew (<= 0.5 dB/s down, <= 0.25 dB/s up).
/// - Once >= 10 s of active audio has been integrated on a track, upward gain is locked so it can NEVER swell louder mid-song.
/// - Followed by a 0.98 (-0.17 dBFS) soft-knee tanh true-peak limiter.
pub const UNTAGGED_TARGET_LUFS: f32 = -14.0;
pub const UNTAGGED_MIN_GAIN_DB: f32 = -9.0;
pub const UNTAGGED_MAX_GAIN_DB: f32 = 1.5;
pub const UNTAGGED_SLEW_DOWN_DB_PER_SEC: f32 = 0.5;
pub const UNTAGGED_SLEW_UP_DB_PER_SEC: f32 = 0.25;
pub const UNTAGGED_MAX_SLEW_DB_PER_SEC: f32 = UNTAGGED_SLEW_DOWN_DB_PER_SEC;
pub const UNTAGGED_ABSOLUTE_GATE_LUFS: f32 = -40.0;
pub const UNTAGGED_RELATIVE_GATE_DB: f32 = -10.0;
pub const UNTAGGED_UPWARD_LOCK_SEC: f64 = 10.0;
/// Momentary raw RMS gate (-56 dBFS) & K-weighted gate (-55 LUFS) preventing digital silence
/// or -60 dBFS dithering/noise floor from ever affecting track loudness integration.
pub const UNTAGGED_SILENCE_GATE_RAW_DB: f64 = -56.0;
pub const UNTAGGED_SILENCE_GATE_LUFS: f32 = -55.0;

#[derive(Debug, Clone)]
pub struct UntaggedLoudnessNormalizer {
    sample_rate: f32,
    k_shelf: StereoBiquad,
    k_highpass: StereoBiquad,
    bucket_frames: usize,
    frames_in_bucket: usize,
    bucket_raw_sum_sq: f64,
    bucket_k_sum_sq: f64,
    integrated_power_sum: f64,
    active_integrated_sec: f64,
    peak_block_lufs: f32,
    upward_locked: bool,
    current_gain_db: f32,
    current_gain_linear: f32,
    estimated_lufs: f32,
}

impl UntaggedLoudnessNormalizer {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sanitize_finite(sample_rate, 48_000.0).clamp(8_000.0, 384_000.0);
        let mut norm = Self {
            sample_rate: sr,
            k_shelf: StereoBiquad::identity(),
            k_highpass: StereoBiquad::identity(),
            bucket_frames: ((sr * 0.1).round() as usize).max(1),
            frames_in_bucket: 0,
            bucket_raw_sum_sq: 0.0,
            bucket_k_sum_sq: 0.0,
            integrated_power_sum: 0.0,
            active_integrated_sec: 0.0,
            peak_block_lufs: f32::NEG_INFINITY,
            upward_locked: false,
            current_gain_db: 0.0,
            current_gain_linear: 1.0,
            estimated_lufs: UNTAGGED_TARGET_LUFS,
        };
        norm.recompute_filters();
        norm
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).clamp(8_000.0, 384_000.0);
        if (sr - self.sample_rate).abs() > 1.0 {
            self.sample_rate = sr;
            self.bucket_frames = ((sr * 0.1).round() as usize).max(1);
            self.recompute_filters();
            self.reset();
        }
    }

    fn recompute_filters(&mut self) {
        // ITU-R BS.1770 K-weighting approximation: +4 dB high-shelf at 1681 Hz + 38 Hz HPF
        self.k_shelf
            .set_highshelf(self.sample_rate, 1681.974, 0.707, 4.0);
        self.k_highpass.set_highpass(self.sample_rate, 38.135, 0.5);
    }

    pub fn reset(&mut self) {
        self.k_shelf.reset_state();
        self.k_highpass.reset_state();
        self.frames_in_bucket = 0;
        self.bucket_raw_sum_sq = 0.0;
        self.bucket_k_sum_sq = 0.0;
        self.integrated_power_sum = 0.0;
        self.active_integrated_sec = 0.0;
        self.peak_block_lufs = f32::NEG_INFINITY;
        self.upward_locked = false;
        self.current_gain_db = 0.0;
        self.current_gain_linear = 1.0;
        self.estimated_lufs = UNTAGGED_TARGET_LUFS;
    }

    /// Seed the normalizer from a previously settled per-track gain (in dB) so replaying a track
    /// starts at the right gain from 0.0 s with upward gain already locked.
    pub fn seed_cached_gain_db(&mut self, gain_db: f32, estimated_lufs: Option<f32>) {
        self.reset();
        let clamped = sanitize_finite(gain_db, 0.0).clamp(UNTAGGED_MIN_GAIN_DB, UNTAGGED_MAX_GAIN_DB);
        self.current_gain_db = clamped;
        self.current_gain_linear = 10.0_f32.powf(clamped / 20.0);
        self.upward_locked = true;
        if let Some(lufs) = estimated_lufs.filter(|v| v.is_finite()) {
            self.estimated_lufs = lufs;
        }
    }

    pub fn current_gain_db(&self) -> f32 {
        self.current_gain_db
    }

    pub fn current_gain_linear(&self) -> f32 {
        self.current_gain_linear
    }

    pub fn estimated_lufs(&self) -> f32 {
        self.estimated_lufs
    }

    pub fn active_integrated_sec(&self) -> f64 {
        self.active_integrated_sec
    }

    pub fn is_upward_locked(&self) -> bool {
        self.upward_locked
    }

    #[inline]
    pub fn process_stereo(&mut self, l: f32, r: f32) -> (f32, f32) {
        let l = sanitize_finite(l, 0.0);
        let r = sanitize_finite(r, 0.0);

        let raw_power = 0.5 * ((l as f64) * (l as f64) + (r as f64) * (r as f64));

        // K-weighted measurement path
        let (kl, kr) = self.k_shelf.process_stereo(l, r);
        let (kl, kr) = self.k_highpass.process_stereo(kl, kr);
        let frame_power = 0.5 * ((kl as f64) * (kl as f64) + (kr as f64) * (kr as f64));

        self.bucket_raw_sum_sq += raw_power;
        self.bucket_k_sum_sq += frame_power;
        self.frames_in_bucket += 1;

        if self.frames_in_bucket >= self.bucket_frames {
            let cur_count = self.frames_in_bucket.max(1);
            let safe_dur = (cur_count as f64 / self.sample_rate as f64).clamp(0.01, 1.0);
            let cur_raw_mean_sq = (self.bucket_raw_sum_sq / cur_count as f64).max(1e-18);
            let cur_raw_db = 10.0 * cur_raw_mean_sq.log10();
            let cur_k_mean_sq = (self.bucket_k_sum_sq / cur_count as f64).max(1e-18);
            let cur_k_lufs = (-0.691 + 10.0 * cur_k_mean_sq.log10()) as f32;
            self.frames_in_bucket = 0;
            self.bucket_raw_sum_sq = 0.0;
            self.bucket_k_sum_sq = 0.0;

            // 1. Absolute gate: ignore digital silence, -60 dBFS noise floor, and < -40 LUFS passages.
            if cur_raw_db > UNTAGGED_SILENCE_GATE_RAW_DB && cur_k_lufs >= UNTAGGED_ABSOLUTE_GATE_LUFS
            {
                if cur_k_lufs > self.peak_block_lufs {
                    self.peak_block_lufs = cur_k_lufs;
                }

                // 2. ITU-R BS.1770 relative gate: ignore blocks > 10 dB below the track's loudest block
                // so quiet verses/bridges NEVER pull the integrated track LUFS down or pump gain up.
                if cur_k_lufs >= self.peak_block_lufs + UNTAGGED_RELATIVE_GATE_DB {
                    self.integrated_power_sum += cur_k_mean_sq * safe_dur;
                    self.active_integrated_sec += safe_dur;
                    if self.active_integrated_sec >= UNTAGGED_UPWARD_LOCK_SEC {
                        self.upward_locked = true;
                    }

                    let mean_sq =
                        (self.integrated_power_sum / self.active_integrated_sec).max(1e-12);
                    let lufs = (-0.691 + 10.0 * mean_sq.log10()) as f32;
                    self.estimated_lufs = lufs;

                    let mut target_db = (UNTAGGED_TARGET_LUFS - lufs)
                        .clamp(UNTAGGED_MIN_GAIN_DB, UNTAGGED_MAX_GAIN_DB);
                    if self.upward_locked && target_db > self.current_gain_db {
                        target_db = self.current_gain_db;
                    }

                    let max_down = UNTAGGED_SLEW_DOWN_DB_PER_SEC * safe_dur as f32;
                    let max_up = if self.upward_locked {
                        0.0
                    } else {
                        UNTAGGED_SLEW_UP_DB_PER_SEC * safe_dur as f32
                    };
                    let delta = (target_db - self.current_gain_db).clamp(-max_down, max_up);
                    self.current_gain_db = (self.current_gain_db + delta)
                        .clamp(UNTAGGED_MIN_GAIN_DB, UNTAGGED_MAX_GAIN_DB);
                    self.current_gain_linear = 10.0_f32.powf(self.current_gain_db / 20.0);
                }
            }
        }

        let out_l = soft_limit(l * self.current_gain_linear);
        let out_r = soft_limit(r * self.current_gain_linear);
        (out_l, out_r)
    }
}

/// Unified real-time stereo DSP chain for `NativeAudioEngine`.
#[derive(Debug, Clone)]
pub struct DspChain {
    pub sample_rate: f32,
    pub bit_perfect: bool,
    pub volume: f32,
    pub muted: bool,
    pub replay_gain: ReplayGainResult,
    pub untagged_normalizer: UntaggedLoudnessNormalizer,
    /// When true, `NativeAudioEngine` already applied independent per-deck static matched
    /// loudness gains before mixing, so `DspChain` skips shared post-mix ReplayGain/AGC.
    pub per_deck_loudness_applied: bool,
    pub eq: TenBandEq,
    pub karaoke: VocalAttenuationStage,
}

/// Alias for `DspChain` for consumers referring to the unified DSP pipeline.
pub type DspPipeline = DspChain;

impl DspChain {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            bit_perfect: false,
            volume: 1.0,
            muted: false,
            replay_gain: ReplayGainResult::compute(None, ReplayGainMode::Off),
            untagged_normalizer: UntaggedLoudnessNormalizer::new(sample_rate),
            per_deck_loudness_applied: false,
            eq: TenBandEq::new(sample_rate),
            karaoke: VocalAttenuationStage::new(sample_rate),
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate.max(8000.0);
        self.untagged_normalizer.set_sample_rate(self.sample_rate);
        self.eq.set_sample_rate(self.sample_rate);
        self.karaoke.set_sample_rate(self.sample_rate);
    }

    /// True when ReplayGain is enabled on an untagged track (no REPLAYGAIN_* tags present).
    pub fn is_untagged_fallback_active(&self) -> bool {
        !self.bit_perfect
            && self.replay_gain.mode != ReplayGainMode::Off
            && !self.replay_gain.has_tags
    }

    /// Process interleaved stereo `f32` samples in-place.
    pub fn process_interleaved(&mut self, samples: &mut [f32]) {
        if self.muted {
            samples.fill(0.0);
            return;
        }

        // Bit-Perfect mode: completely bypass all DSP stages!
        if self.bit_perfect {
            if (self.volume - 1.0).abs() > 1e-4 {
                let vol = self.volume.clamp(0.0, 1.0);
                for s in samples.iter_mut() {
                    *s *= vol;
                }
            }
            return;
        }

        let use_untagged_fallback =
            !self.per_deck_loudness_applied && self.is_untagged_fallback_active();
        let rg = if self.per_deck_loudness_applied {
            1.0
        } else {
            self.replay_gain.linear_gain
        };
        let vol = self.volume.clamp(0.0, 1.0);

        for frame in samples.chunks_exact_mut(2) {
            let (mut l, mut r) = if use_untagged_fallback {
                self.untagged_normalizer.process_stereo(frame[0], frame[1])
            } else {
                (frame[0] * rg, frame[1] * rg)
            };

            (l, r) = self.karaoke.process_stereo(l, r);
            (l, r) = self.eq.process_stereo(l, r);

            l *= vol;
            r *= vol;

            // Gentle soft-clipping guard above 0.98 (-0.17 dBFS) to prevent harsh digital clipping
            frame[0] = soft_limit(l);
            frame[1] = soft_limit(r);
        }
    }

    pub fn signal_chain_labels(&self) -> Vec<String> {
        if self.bit_perfect {
            return vec!["Symphonia/Native".into(), "Bit-Perfect Direct Output".into()];
        }
        let mut chain = vec!["Native PCM".to_string()];
        if self.replay_gain.mode != ReplayGainMode::Off {
            if self.replay_gain.has_tags {
                chain.push(format!("ReplayGain ({:+.1} dB)", self.replay_gain.applied_db));
            } else {
                chain.push(format!(
                    "Auto Loudness Fallback ({:+.1} dB -> -14 LUFS)",
                    self.untagged_normalizer.current_gain_db()
                ));
            }
        }
        if self.karaoke.config().enabled && self.karaoke.config().attenuation > 0.01 {
            chain.push(format!(
                "Vocal Attenuation ({}%)",
                (self.karaoke.config().attenuation * 100.0).round() as u32
            ));
        }
        let eq_cfg = self.eq.config();
        if eq_cfg.enabled {
            if eq_cfg.mode == EqMode::Parametric && !eq_cfg.parametric_bands.is_empty() {
                chain.push(format!("Parametric EQ ({})", eq_cfg.preset));
            } else {
                chain.push(format!("10-Band EQ ({})", eq_cfg.preset));
            }
        }
        if eq_cfg.mono_downmix {
            chain.push("Mono Downmix".into());
        } else if eq_cfg.crossfeed > 0.005 {
            chain.push(format!(
                "Bauer Crossfeed ({}%)",
                (eq_cfg.crossfeed.clamp(0.0, 1.0) * 100.0).round() as u32
            ));
        }
        if eq_cfg.stereo_balance.abs() > 0.005 {
            chain.push(format!(
                "Balance ({:+.0}%)",
                eq_cfg.stereo_balance.clamp(-1.0, 1.0) * 100.0
            ));
        }
        chain.push("Soft Limiter -> cpal DAC".into());
        chain
    }
}

#[inline]
pub fn soft_limit(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    if x.abs() <= 0.98 {
        x
    } else {
        x.signum() * (0.98 + 0.02 * ((x.abs() - 0.98) / 0.02).tanh())
    }
}

/// Number of perceptual logarithmic spectrum bands emitted to the UI visualizer.
pub const FFT_BAND_COUNT: usize = 32;
const FFT_WINDOW_SIZE: usize = 256;

/// Lightweight, zero-dependency real-time 32-band FFT spectrum analyzer.
/// Runs off the real-time audio callback (on the engine worker thread) over interleaved stereo PCM.
pub struct SpectrumAnalyzer {
    ring: [f32; FFT_WINDOW_SIZE],
    write_pos: usize,
    samples_since_fft: usize,
    hann: [f32; FFT_WINDOW_SIZE],
    smoothed: [f32; FFT_BAND_COUNT],
    bins: [u8; FFT_BAND_COUNT],
}

impl Default for SpectrumAnalyzer {
    fn default() -> Self {
        Self::new()
    }
}

impl SpectrumAnalyzer {
    pub fn new() -> Self {
        let mut hann = [0.0f32; FFT_WINDOW_SIZE];
        let denom = (FFT_WINDOW_SIZE - 1) as f32;
        for (i, w) in hann.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (2.0 * PI * i as f32 / denom).cos());
        }
        Self {
            ring: [0.0; FFT_WINDOW_SIZE],
            write_pos: 0,
            samples_since_fft: 0,
            hann,
            smoothed: [0.0; FFT_BAND_COUNT],
            bins: [0; FFT_BAND_COUNT],
        }
    }

    pub fn reset(&mut self) {
        self.ring = [0.0; FFT_WINDOW_SIZE];
        self.write_pos = 0;
        self.samples_since_fft = 0;
        self.smoothed = [0.0; FFT_BAND_COUNT];
        self.bins = [0; FFT_BAND_COUNT];
    }

    /// Gently decays spectrum bins toward zero when paused/stopped.
    pub fn decay(&mut self) -> [u8; FFT_BAND_COUNT] {
        for i in 0..FFT_BAND_COUNT {
            self.smoothed[i] *= 0.72;
            if self.smoothed[i] < 0.01 {
                self.smoothed[i] = 0.0;
            }
            self.bins[i] = (self.smoothed[i] * 255.0).round().clamp(0.0, 255.0) as u8;
        }
        self.bins
    }

    /// Feed interleaved stereo PCM samples; recomputes 32 logarithmic FFT bands whenever enough samples arrive.
    pub fn push_interleaved(&mut self, stereo_pcm: &[f32]) -> [u8; FFT_BAND_COUNT] {
        for frame in stereo_pcm.chunks_exact(2) {
            let mono = 0.5 * (frame[0] + frame[1]);
            self.ring[self.write_pos] = mono;
            self.write_pos = (self.write_pos + 1) % FFT_WINDOW_SIZE;
            self.samples_since_fft += 1;
        }

        if self.samples_since_fft >= FFT_WINDOW_SIZE / 2 {
            self.samples_since_fft = 0;
            self.compute_fft();
        }
        self.bins
    }

    pub fn bins(&self) -> [u8; FFT_BAND_COUNT] {
        self.bins
    }

    fn compute_fft(&mut self) {
        let mut re = [0.0f32; FFT_WINDOW_SIZE];
        let mut im = [0.0f32; FFT_WINDOW_SIZE];

        for i in 0..FFT_WINDOW_SIZE {
            let idx = (self.write_pos + i) % FFT_WINDOW_SIZE;
            re[i] = self.ring[idx] * self.hann[i];
        }

        // Bit-reversal permutation
        let mut j = 0usize;
        for i in 1..FFT_WINDOW_SIZE {
            let mut bit = FFT_WINDOW_SIZE >> 1;
            while (j & bit) != 0 {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }

        // Iterative radix-2 Cooley-Tukey FFT
        let mut len = 2usize;
        while len <= FFT_WINDOW_SIZE {
            let half = len >> 1;
            let ang = -2.0 * PI / len as f32;
            let wlen_re = ang.cos();
            let wlen_im = ang.sin();
            let mut i = 0usize;
            while i < FFT_WINDOW_SIZE {
                let mut w_re = 1.0f32;
                let mut w_im = 0.0f32;
                for k in 0..half {
                    let u_re = re[i + k];
                    let u_im = im[i + k];
                    let v_re = re[i + k + half] * w_re - im[i + k + half] * w_im;
                    let v_im = re[i + k + half] * w_im + im[i + k + half] * w_re;
                    re[i + k] = u_re + v_re;
                    im[i + k] = u_im + v_im;
                    re[i + k + half] = u_re - v_re;
                    im[i + k + half] = u_im - v_im;
                    let next_w_re = w_re * wlen_re - w_im * wlen_im;
                    w_im = w_re * wlen_im + w_im * wlen_re;
                    w_re = next_w_re;
                }
                i += len;
            }
            len <<= 1;
        }

        // Map 128 positive FFT bins onto 32 perceptual logarithmic bands (bin 1..127)
        let max_bin = (FFT_WINDOW_SIZE / 2 - 1) as f32;
        let inv_n = 2.0 / FFT_WINDOW_SIZE as f32;

        for band in 0..FFT_BAND_COUNT {
            let t0 = band as f32 / FFT_BAND_COUNT as f32;
            let t1 = (band + 1) as f32 / FFT_BAND_COUNT as f32;
            let b0 = (1.0 * max_bin.powf(t0)).floor().clamp(1.0, max_bin) as usize;
            let b1 = (1.0 * max_bin.powf(t1)).ceil().clamp(b0 as f32, max_bin) as usize;

            let mut peak = 0.0f32;
            for b in b0..=b1 {
                let mag = (re[b] * re[b] + im[b] * im[b]).sqrt() * inv_n;
                if mag > peak {
                    peak = mag;
                }
            }

            // Convert amplitude to dB (-62 dB floor to -4 dB ceiling)
            let db = 20.0 * peak.max(1e-6).log10();
            let norm = ((db + 62.0) / 58.0).clamp(0.0, 1.0);

            // Fast attack, smooth release
            let prev = self.smoothed[band];
            let next = if norm > prev {
                prev * 0.25 + norm * 0.75
            } else {
                prev * 0.68 + norm * 0.32
            };
            self.smoothed[band] = next;
            self.bins[band] = (next * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

fn default_myxer_move_kind() -> String {
    "harmonic_blend".to_string()
}

fn default_myxer_crossfade_secs() -> f32 {
    6.0
}

fn default_myxer_bass_swap_fraction() -> f32 {
    0.5
}

fn default_myxer_initial_playback_rate() -> f32 {
    1.0
}

/// Native Myxer v3 transition plan executed headlessly inside `emify-audio`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MyxerNativePlan {
    #[serde(default = "default_myxer_move_kind")]
    pub move_kind: String,
    #[serde(default = "default_myxer_crossfade_secs")]
    pub crossfade_secs: f32,
    #[serde(default)]
    pub mix_out_sec: Option<f64>,
    #[serde(default)]
    pub cue_in_sec: f64,
    #[serde(default = "default_myxer_bass_swap_fraction")]
    pub bass_swap_at_fraction: f32,
    #[serde(default = "default_myxer_initial_playback_rate")]
    pub initial_playback_rate: f32,
    #[serde(default)]
    pub post_mix_return_bars: u32,
    #[serde(default)]
    pub vocal_duck_db: f32,
    #[serde(default)]
    pub echo_delay_sec: f32,
    #[serde(default)]
    pub echo_feedback: f32,
}

impl Default for MyxerNativePlan {
    fn default() -> Self {
        Self {
            move_kind: default_myxer_move_kind(),
            crossfade_secs: default_myxer_crossfade_secs(),
            mix_out_sec: None,
            cue_in_sec: 0.0,
            bass_swap_at_fraction: default_myxer_bass_swap_fraction(),
            initial_playback_rate: default_myxer_initial_playback_rate(),
            post_mix_return_bars: 0,
            vocal_duck_db: 0.0,
            echo_delay_sec: 0.0,
            echo_feedback: 0.0,
        }
    }
}

impl MyxerNativePlan {
    /// Returns a sanitized copy with all numeric parameters finite and clamped to safe DSP bounds.
    pub fn sanitized(mut self) -> Self {
        self.crossfade_secs = sanitize_finite(self.crossfade_secs, 0.0).clamp(0.0, 20.0);
        self.mix_out_sec = self.mix_out_sec.filter(|v| v.is_finite() && *v >= 0.0);
        self.cue_in_sec = if self.cue_in_sec.is_finite() {
            self.cue_in_sec.max(0.0)
        } else {
            0.0
        };
        self.bass_swap_at_fraction =
            sanitize_finite(self.bass_swap_at_fraction, 0.5).clamp(0.15, 0.85);
        self.initial_playback_rate =
            sanitize_finite(self.initial_playback_rate, 1.0).clamp(0.85, 1.18);
        self.vocal_duck_db = sanitize_finite(self.vocal_duck_db, 0.0).clamp(0.0, 12.0);
        self.echo_delay_sec = sanitize_finite(self.echo_delay_sec, 0.0).clamp(0.0, 1.2);
        self.echo_feedback = sanitize_finite(self.echo_feedback, 0.0).clamp(0.0, 0.75);
        self
    }

    #[inline]
    pub fn is_echo_enabled(&self) -> bool {
        self.echo_feedback > 0.01 && self.echo_delay_sec > 0.02
    }
}

/// Compact lazily-allocated stereo echo-out delay bus (max 1.2s stereo f32 ring buffer ~460 KB at 48 kHz).
/// Zero heap allocation when unused or reset.
#[derive(Debug, Clone)]
pub struct StereoEchoBus {
    max_frames: usize,
    buf: Vec<f32>,
    write_idx: usize,
}

impl Default for StereoEchoBus {
    fn default() -> Self {
        Self::new(48_000.0)
    }
}

impl StereoEchoBus {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sanitize_finite(sample_rate, 48_000.0).clamp(8_000.0, 192_000.0);
        let max_frames = ((sr * 1.2).ceil() as usize).max(1);
        Self {
            max_frames,
            buf: Vec::new(),
            write_idx: 0,
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        let sr = sanitize_finite(sample_rate, 48_000.0).clamp(8_000.0, 192_000.0);
        let next_max = ((sr * 1.2).ceil() as usize).max(1);
        if next_max != self.max_frames {
            self.max_frames = next_max;
            self.reset();
        }
    }

    #[inline]
    pub fn is_allocated(&self) -> bool {
        !self.buf.is_empty()
    }

    /// Clears and releases the internal ring buffer so idle playback uses zero heap.
    pub fn reset(&mut self) {
        self.buf = Vec::new();
        self.write_idx = 0;
    }

    /// Processes one stereo frame through the echo-out delay line and returns the wet `(l, r)` echo tail.
    pub fn process_stereo(
        &mut self,
        l: f32,
        r: f32,
        send_gain: f32,
        delay_samples: usize,
        feedback: f32,
    ) -> (f32, f32) {
        let fb = sanitize_finite(feedback, 0.0).clamp(0.0, 0.75);
        let send = sanitize_finite(send_gain, 0.0).clamp(0.0, 1.0);
        let in_l = if l.is_finite() { l.clamp(-4.0, 4.0) } else { 0.0 };
        let in_r = if r.is_finite() { r.clamp(-4.0, 4.0) } else { 0.0 };

        if self.buf.is_empty() {
            if fb <= 0.01 || delay_samples == 0 || send <= 1e-6 {
                return (0.0, 0.0);
            }
            let alloc_frames = self.max_frames.max(delay_samples.min(self.max_frames) + 1);
            self.buf = vec![0.0_f32; alloc_frames * 2];
            self.write_idx = 0;
        }

        let len_frames = self.buf.len() / 2;
        if len_frames < 2 {
            return (0.0, 0.0);
        }

        let delay = delay_samples.clamp(1, len_frames - 1);
        let read_idx = (self.write_idx + len_frames - delay) % len_frames;
        let wet_l = self.buf[read_idx * 2];
        let wet_r = self.buf[read_idx * 2 + 1];

        let mut next_l = in_l * send + wet_l * fb;
        let mut next_r = in_r * send + wet_r * fb;

        if !next_l.is_finite() || next_l.abs() < 1e-20 {
            next_l = 0.0;
        } else {
            next_l = next_l.clamp(-2.0, 2.0);
        }
        if !next_r.is_finite() || next_r.abs() < 1e-20 {
            next_r = 0.0;
        } else {
            next_r = next_r.clamp(-2.0, 2.0);
        }

        self.buf[self.write_idx * 2] = next_l;
        self.buf[self.write_idx * 2 + 1] = next_r;
        self.write_idx = (self.write_idx + 1) % len_frames;

        (wet_l, wet_r)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(samples: &[f32]) -> f32 {
        let sum: f32 = samples.iter().map(|s| s * s).sum();
        (sum / samples.len().max(1) as f32).sqrt()
    }

    #[test]
    fn bit_perfect_is_exact_passthrough() {
        let mut chain = DspChain::new(48_000.0);
        chain.bit_perfect = true;
        chain.volume = 1.0;
        // Even with EQ and Karaoke enabled, bit-perfect must bypass them completely.
        chain.eq.update(EqConfig {
            enabled: true,
            preamp_db: -6.0,
            bands: [6.0; 10],
            preset: "Test".into(),
            crossfeed: 0.8,
            stereo_balance: -0.9,
            mono_downmix: true,
            ..Default::default()
        });
        chain.karaoke.update(KaraokeConfig {
            enabled: true,
            attenuation: 1.0,
        });

        let original = vec![0.123456, -0.654321, 0.5, -0.5, 0.999, -0.999];
        let mut buf = original.clone();
        chain.process_interleaved(&mut buf);
        assert_eq!(buf, original);
    }

    #[test]
    fn eq_boosts_target_band() {
        let sr = 48_000.0;
        let mut eq = TenBandEq::new(sr);
        let mut bands = [0.0; 10];
        bands[5] = 6.0; // 1000 Hz = +6 dB
        eq.update(EqConfig {
            enabled: true,
            preamp_db: 0.0,
            bands,
            preset: "1kBoost".into(),
            ..Default::default()
        });

        let n = 4800;
        let mut input = Vec::with_capacity(n * 2);
        let mut output = Vec::with_capacity(n * 2);
        for i in 0..n {
            let s = 0.2 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            input.push(s);
            input.push(s);
            let (ol, or) = eq.process_stereo(s, s);
            output.push(ol);
            output.push(or);
        }
        // Skip first 400 samples for filter settle
        let in_rms = rms(&input[800..]);
        let out_rms = rms(&output[800..]);
        let gain_db = 20.0 * (out_rms / in_rms).log10();
        assert!(
            gain_db > 5.0 && gain_db < 7.0,
            "expected ~+6 dB at 1kHz, got {gain_db:.2} dB"
        );
    }

    #[test]
    fn karaoke_attenuates_center_vocals_and_preserves_side_and_bass() {
        let sr = 48_000.0;
        let mut stage = VocalAttenuationStage::new(sr);
        stage.update(KaraokeConfig {
            enabled: true,
            attenuation: 1.0,
        });

        // 1. Center-panned 1 kHz vocal should be strongly attenuated
        let mut vocal_out = Vec::new();
        for i in 0..4800 {
            let s = 0.5 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            let (ol, or) = stage.process_stereo(s, s);
            vocal_out.push(ol);
            vocal_out.push(or);
        }
        let vocal_rms = rms(&vocal_out[1000..]);
        assert!(
            vocal_rms < 0.05,
            "expected center 1kHz vocal to be strongly attenuated, got RMS {vocal_rms:.4}"
        );

        // 2. Hard-panned side signal (L = +s, R = -s) at 1 kHz should survive
        let mut stage2 = VocalAttenuationStage::new(sr);
        stage2.update(KaraokeConfig {
            enabled: true,
            attenuation: 1.0,
        });
        let mut side_out = Vec::new();
        for i in 0..4800 {
            let s = 0.5 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            let (ol, or) = stage2.process_stereo(s, -s);
            side_out.push(ol);
            side_out.push(or);
        }
        let side_rms = rms(&side_out[1000..]);
        assert!(
            side_rms > 0.30,
            "expected side signal to survive vocal attenuation, got RMS {side_rms:.4}"
        );

        // 3. Center-panned 60 Hz bass should be preserved
        let mut stage3 = VocalAttenuationStage::new(sr);
        stage3.update(KaraokeConfig {
            enabled: true,
            attenuation: 1.0,
        });
        let mut bass_out = Vec::new();
        for i in 0..9600 {
            let s = 0.5 * (2.0 * PI * 60.0 * i as f32 / sr).sin();
            let (ol, or) = stage3.process_stereo(s, s);
            bass_out.push(ol);
            bass_out.push(or);
        }
        let bass_rms = rms(&bass_out[2000..]);
        assert!(
            bass_rms > 0.25,
            "expected 60Hz center bass to be preserved, got RMS {bass_rms:.4}"
        );
    }

    #[test]
    fn replay_gain_prevents_clipping() {
        let meta = TrackReplayGain {
            track_db: Some(6.0),
            track_peak: Some(0.95),
            album_db: None,
            album_peak: None,
            ..Default::default()
        };
        let res = ReplayGainResult::compute(Some(&meta), ReplayGainMode::Track);
        assert!(res.clipping_prevented);
        assert!(res.linear_gain * 0.95 <= 0.991);
    }

    #[test]
    fn spectrum_analyzer_detects_tone_and_decays_in_silence() {
        let sr = 48_000.0;
        let mut analyzer = SpectrumAnalyzer::new();
        let mut tone = Vec::with_capacity(1024 * 2);
        for i in 0..1024 {
            let s = 0.6 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            tone.push(s);
            tone.push(s);
        }
        let bins = analyzer.push_interleaved(&tone);
        assert_eq!(bins.len(), FFT_BAND_COUNT);
        let peak = *bins.iter().max().unwrap_or(&0);
        assert!(peak > 120, "expected strong 1kHz FFT peak, got {peak}");

        // Decay in silence reduces energy smoothly
        let mut decayed = bins;
        for _ in 0..20 {
            decayed = analyzer.decay();
        }
        let post_peak = *decayed.iter().max().unwrap_or(&0);
        assert!(post_peak < 10, "expected FFT to decay near zero, got {post_peak}");
    }

    fn measure_tone_gain_db(eq: &mut TenBandEq, sr: f32, freq_hz: f32) -> f32 {
        let n = 8192;
        let mut input = Vec::with_capacity(n);
        let mut output = Vec::with_capacity(n);
        for i in 0..n {
            let s = 0.2 * (2.0 * PI * freq_hz * i as f32 / sr).sin();
            let (ol, _or) = eq.process_stereo(s, s);
            if i >= 2048 {
                input.push(s);
                output.push(ol);
            }
        }
        20.0 * (rms(&output) / rms(&input).max(1e-9)).log10()
    }

    #[test]
    fn parametric_rbj_peaking_lowshelf_highshelf_responses() {
        let sr = 48_000.0;

        // 1. Peaking (PK) +6 dB at 1500 Hz, Q = 2.0
        let mut pk_eq = TenBandEq::new(sr);
        pk_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "PK Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "pk1".into(),
                enabled: true,
                filter_type: ParametricFilterType::Peaking,
                frequency: 1500.0,
                gain_db: 6.0,
                q: 2.0,
            }],
            ..Default::default()
        });
        let pk_at_center = measure_tone_gain_db(&mut pk_eq, sr, 1500.0);
        let pk_far = measure_tone_gain_db(&mut pk_eq, sr, 100.0);
        assert!(
            pk_at_center > 5.2 && pk_at_center < 6.8,
            "expected ~+6 dB PK at 1500Hz, got {pk_at_center:.2} dB"
        );
        assert!(
            pk_far.abs() < 0.5,
            "expected ~0 dB PK far from center (100Hz), got {pk_far:.2} dB"
        );

        // 2. Low-Shelf (LS) +6 dB below 250 Hz, Q = 0.707
        let mut ls_eq = TenBandEq::new(sr);
        ls_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "LS Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "ls1".into(),
                enabled: true,
                filter_type: ParametricFilterType::LowShelf,
                frequency: 250.0,
                gain_db: 6.0,
                q: 0.707,
            }],
            ..Default::default()
        });
        let ls_low = measure_tone_gain_db(&mut ls_eq, sr, 60.0);
        let ls_high = measure_tone_gain_db(&mut ls_eq, sr, 4000.0);
        assert!(
            ls_low > 5.0 && ls_low < 6.8,
            "expected ~+6 dB LS at 60Hz, got {ls_low:.2} dB"
        );
        assert!(
            ls_high.abs() < 0.4,
            "expected ~0 dB LS at 4kHz, got {ls_high:.2} dB"
        );

        // 3. High-Shelf (HS) +6 dB above 4000 Hz, Q = 0.707
        let mut hs_eq = TenBandEq::new(sr);
        hs_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "HS Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "hs1".into(),
                enabled: true,
                filter_type: ParametricFilterType::HighShelf,
                frequency: 4000.0,
                gain_db: 6.0,
                q: 0.707,
            }],
            ..Default::default()
        });
        let hs_low = measure_tone_gain_db(&mut hs_eq, sr, 150.0);
        let hs_high = measure_tone_gain_db(&mut hs_eq, sr, 12_000.0);
        assert!(
            hs_low.abs() < 0.4,
            "expected ~0 dB HS at 150Hz, got {hs_low:.2} dB"
        );
        assert!(
            hs_high > 5.0 && hs_high < 6.8,
            "expected ~+6 dB HS at 12kHz, got {hs_high:.2} dB"
        );
    }

    #[test]
    fn bauer_crossfeed_bleeds_low_frequencies_more_than_high_frequencies() {
        let sr = 48_000.0;

        // Low-frequency L-only tone (200 Hz < 700 Hz LPF)
        let mut low_pipe = DspPipeline::new(sr);
        low_pipe.eq.update(EqConfig {
            enabled: false,
            crossfeed: 1.0,
            ..Default::default()
        });
        let mut low_buf = Vec::with_capacity(4800 * 2);
        for i in 0..4800 {
            let l = 0.5 * (2.0 * PI * 200.0 * i as f32 / sr).sin();
            low_buf.push(l);
            low_buf.push(0.0);
        }
        low_pipe.process_interleaved(&mut low_buf);
        let low_r: Vec<f32> = low_buf[1600..].chunks_exact(2).map(|f| f[1]).collect();
        let low_l: Vec<f32> = low_buf[1600..].chunks_exact(2).map(|f| f[0]).collect();
        let low_bleed_ratio = rms(&low_r) / rms(&low_l).max(1e-9);

        // High-frequency L-only tone (4000 Hz >> 700 Hz LPF)
        let mut high_pipe = DspPipeline::new(sr);
        high_pipe.eq.update(EqConfig {
            enabled: false,
            crossfeed: 1.0,
            ..Default::default()
        });
        let mut high_buf = Vec::with_capacity(4800 * 2);
        for i in 0..4800 {
            let l = 0.5 * (2.0 * PI * 4000.0 * i as f32 / sr).sin();
            high_buf.push(l);
            high_buf.push(0.0);
        }
        high_pipe.process_interleaved(&mut high_buf);
        let high_r: Vec<f32> = high_buf[1600..].chunks_exact(2).map(|f| f[1]).collect();
        let high_l: Vec<f32> = high_buf[1600..].chunks_exact(2).map(|f| f[0]).collect();
        let high_bleed_ratio = rms(&high_r) / rms(&high_l).max(1e-9);

        assert!(
            low_bleed_ratio > 0.30,
            "expected substantial 200Hz crossfeed bleed into R, got ratio {low_bleed_ratio:.3}"
        );
        assert!(
            high_bleed_ratio < 0.05,
            "expected 4kHz crossfeed bleed attenuated by 700Hz LPF, got ratio {high_bleed_ratio:.3}"
        );
        assert!(low_bleed_ratio > high_bleed_ratio * 5.0);
    }

    #[test]
    fn stereo_balance_attenuates_opposite_channel() {
        let mut pipe = DspPipeline::new(48_000.0);

        // Hard left (-1.0): L preserved, R muted
        pipe.eq.update(EqConfig {
            stereo_balance: -1.0,
            ..Default::default()
        });
        let mut buf = vec![0.4, 0.4, -0.4, -0.4];
        pipe.process_interleaved(&mut buf);
        assert!((buf[0] - 0.4).abs() < 1e-5);
        assert!(buf[1].abs() < 1e-5);

        // Partial right (+0.5): L attenuated by 50%, R preserved
        pipe.eq.update(EqConfig {
            stereo_balance: 0.5,
            ..Default::default()
        });
        let mut buf2 = vec![0.4, 0.4, -0.4, -0.4];
        pipe.process_interleaved(&mut buf2);
        assert!((buf2[0] - 0.2).abs() < 1e-5);
        assert!((buf2[1] - 0.4).abs() < 1e-5);

        // Hard right (+1.0): L muted, R preserved
        pipe.eq.update(EqConfig {
            stereo_balance: 1.0,
            ..Default::default()
        });
        let mut buf3 = vec![0.4, 0.4];
        pipe.process_interleaved(&mut buf3);
        assert!(buf3[0].abs() < 1e-5);
        assert!((buf3[1] - 0.4).abs() < 1e-5);
    }

    #[test]
    fn mono_downmix_sums_left_and_right_equally() {
        let mut pipe = DspPipeline::new(48_000.0);
        pipe.eq.update(EqConfig {
            mono_downmix: true,
            crossfeed: 0.9, // Mono downmix takes precedence
            ..Default::default()
        });

        let mut buf = vec![0.8, 0.0, 0.0, -0.6, 0.4, 0.2];
        pipe.process_interleaved(&mut buf);

        assert!((buf[0] - 0.4).abs() < 1e-5 && (buf[1] - 0.4).abs() < 1e-5);
        assert!((buf[2] + 0.3).abs() < 1e-5 && (buf[3] + 0.3).abs() < 1e-5);
        assert!((buf[4] - 0.3).abs() < 1e-5 && (buf[5] - 0.3).abs() < 1e-5);
    }

    #[test]
    fn dsp_pipeline_zero_nan_safety_with_extreme_inputs() {
        let mut pipe = DspPipeline::new(f32::NAN);
        pipe.eq.update(EqConfig {
            enabled: true,
            preamp_db: f32::INFINITY,
            bands: [f32::NAN; 10],
            preset: "Extreme".into(),
            mode: EqMode::Parametric,
            parametric_bands: vec![
                ParametricBand {
                    id: "bad1".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::Peaking,
                    frequency: f32::NAN,
                    gain_db: f32::INFINITY,
                    q: 0.0,
                },
                ParametricBand {
                    id: "bad2".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::LowShelf,
                    frequency: -500.0,
                    gain_db: -999.0,
                    q: f32::NEG_INFINITY,
                },
                ParametricBand {
                    id: "bad3".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::HighShelf,
                    frequency: 999_999.0,
                    gain_db: 999.0,
                    q: 999.0,
                },
            ],
            crossfeed: f32::NAN,
            stereo_balance: f32::NEG_INFINITY,
            mono_downmix: false,
        });

        let mut buf = vec![
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            0.5,
            100.0,
            -100.0,
            0.25,
            -0.25,
        ];
        pipe.process_interleaved(&mut buf);
        for (idx, s) in buf.iter().enumerate() {
            assert!(
                s.is_finite() && s.abs() <= 1.0,
                "sample {idx} was not finite/bounded: {s}"
            );
        }
    }

    #[test]
    fn eq_config_serde_supports_legacy_camel_and_snake_case() {
        // Legacy 10-band graphic payload without new fields
        let legacy: EqConfig = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "preampDb": -2.5,
            "bands": [3.0, 2.0, 1.0, 0.0, 0.0, 0.0, 1.0, 2.0, 3.0, 4.0],
            "preset": "LegacyRock"
        }))
        .expect("legacy EqConfig should deserialize");
        assert!(legacy.enabled);
        assert_eq!(legacy.mode, EqMode::Graphic);
        assert!(legacy.parametric_bands.is_empty());
        assert_eq!(legacy.crossfeed, 0.0);
        assert_eq!(legacy.stereo_balance, 0.0);
        assert!(!legacy.mono_downmix);

        // Snake-case + shorthand filter codes (PK/LS/HS)
        let snake: EqConfig = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "preamp_db": -4.0,
            "mode": "parametric",
            "parametric_bands": [
                { "id": "b1", "enabled": true, "type": "LS", "frequency": 95.0, "gain_db": 4.5, "q": 0.71 },
                { "id": "b2", "enabled": true, "type": "PK", "frequency": 2400.0, "gain_db": -3.0, "q": 2.2 },
                { "id": "b3", "enabled": true, "type": "HS", "frequency": 10000.0, "gain_db": 2.0, "q": 0.71 }
            ],
            "crossfeed": 0.45,
            "stereo_balance": -0.25,
            "mono_downmix": true
        }))
        .expect("snake_case EqConfig should deserialize");
        assert_eq!(snake.mode, EqMode::Parametric);
        assert_eq!(snake.parametric_bands.len(), 3);
        assert_eq!(snake.parametric_bands[0].filter_type, ParametricFilterType::LowShelf);
        assert_eq!(snake.parametric_bands[1].filter_type, ParametricFilterType::Peaking);
        assert_eq!(snake.parametric_bands[2].filter_type, ParametricFilterType::HighShelf);
        assert!((snake.crossfeed - 0.45).abs() < 1e-5);
        assert!((snake.stereo_balance + 0.25).abs() < 1e-5);
        assert!(snake.mono_downmix);
    }

    #[test]
    fn parametric_rbj_highpass_lowpass_notch_responses() {
        let sr = 48_000.0;

        // 1. HighPass at 1000 Hz, Q = 0.707
        let mut hp_eq = TenBandEq::new(sr);
        hp_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "HP Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "hp1".into(),
                enabled: true,
                filter_type: ParametricFilterType::HighPass,
                frequency: 1000.0,
                gain_db: 0.0,
                q: 0.707,
            }],
            ..Default::default()
        });
        let hp_low = measure_tone_gain_db(&mut hp_eq, sr, 100.0);
        let hp_high = measure_tone_gain_db(&mut hp_eq, sr, 6000.0);
        assert!(hp_low < -20.0, "expected strong HP attenuation at 100Hz, got {hp_low:.2} dB");
        assert!(hp_high.abs() < 0.6, "expected ~0 dB HP passband at 6kHz, got {hp_high:.2} dB");

        // 2. LowPass at 1000 Hz, Q = 0.707
        let mut lp_eq = TenBandEq::new(sr);
        lp_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "LP Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "lp1".into(),
                enabled: true,
                filter_type: ParametricFilterType::LowPass,
                frequency: 1000.0,
                gain_db: 0.0,
                q: 0.707,
            }],
            ..Default::default()
        });
        let lp_low = measure_tone_gain_db(&mut lp_eq, sr, 100.0);
        let lp_high = measure_tone_gain_db(&mut lp_eq, sr, 8000.0);
        assert!(lp_low.abs() < 0.6, "expected ~0 dB LP passband at 100Hz, got {lp_low:.2} dB");
        assert!(lp_high < -20.0, "expected strong LP attenuation at 8kHz, got {lp_high:.2} dB");

        // 3. Notch at 1000 Hz, Q = 4.0
        let mut notch_eq = TenBandEq::new(sr);
        notch_eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "Notch Test".into(),
            parametric_bands: vec![ParametricBand {
                id: "no1".into(),
                enabled: true,
                filter_type: ParametricFilterType::Notch,
                frequency: 1000.0,
                gain_db: 0.0,
                q: 4.0,
            }],
            ..Default::default()
        });
        let notch_center = measure_tone_gain_db(&mut notch_eq, sr, 1000.0);
        let notch_low = measure_tone_gain_db(&mut notch_eq, sr, 200.0);
        let notch_high = measure_tone_gain_db(&mut notch_eq, sr, 5000.0);
        assert!(
            notch_center < -20.0,
            "expected deep notch cut at 1kHz, got {notch_center:.2} dB"
        );
        assert!(
            notch_low.abs() < 0.5 && notch_high.abs() < 0.5,
            "expected ~0 dB away from notch (200Hz={notch_low:.2}, 5kHz={notch_high:.2})"
        );
    }

    #[test]
    fn sweet_fade_envelope_detects_intro_outro_and_cold_open_guard() {
        let sr = 48_000u32;
        let total_secs = 25usize;
        let total_frames = total_secs * sr as usize;

        // Track A: 3.0s silence intro -> loud body -> 4.0s silence tail
        let mut samples = vec![0.0_f32; total_frames * 2];
        for f in (3 * sr as usize)..(21 * sr as usize) {
            let s = 0.5 * (2.0 * PI * 440.0 * f as f32 / sr as f32).sin();
            samples[f * 2] = s;
            samples[f * 2 + 1] = s;
        }
        let env = scan_sweet_fade_envelope(&samples, sr, 2);
        assert!(!env.is_cold_open);
        assert!(
            (env.intro_onset_sec - 3.0).abs() <= 0.1,
            "expected intro onset ~3.0s, got {}",
            env.intro_onset_sec
        );
        assert!(
            (env.recommended_cue_in_sec - 3.0).abs() <= 0.1,
            "expected cue-in ~3.0s, got {}",
            env.recommended_cue_in_sec
        );
        assert!(
            (env.outro_decay_sec - 21.0).abs() <= 0.1,
            "expected outro decay ~21.0s, got {}",
            env.outro_decay_sec
        );

        // Track B: Cold-open vocal at 0.15s (< 0.35s guard) must force recommended_cue_in_sec = 0.0
        let mut cold_samples = vec![0.0_f32; (10 * sr as usize) * 2];
        let start_frame = (0.15 * sr as f32) as usize;
        for f in start_frame..(10 * sr as usize) {
            let s = 0.4 * (2.0 * PI * 880.0 * f as f32 / sr as f32).sin();
            cold_samples[f * 2] = s;
            cold_samples[f * 2 + 1] = s;
        }
        let cold_env = scan_sweet_fade_envelope(&cold_samples, sr, 2);
        assert!(cold_env.is_cold_open);
        assert!(cold_env.intro_onset_sec < SWEET_FADE_COLD_OPEN_GUARD_SEC);
        assert_eq!(cold_env.recommended_cue_in_sec, 0.0);
    }

    #[test]
    fn untagged_loudness_fallback_clamps_gain_limits_peaks_and_bypasses_tagged_tracks() {
        let sr = 48_000.0;

        // 1. Hot untagged signal (0.9 amp -> ~-3 LUFS) should attenuate smoothly (<= 0.5 dB/s), clamped >= -9 dB
        let mut chain = DspChain::new(sr);
        chain.replay_gain = ReplayGainResult::compute(None, ReplayGainMode::Track);
        assert!(chain.is_untagged_fallback_active());

        let mut hot = Vec::with_capacity((sr as usize * 12) * 2);
        for i in 0..(sr as usize * 12) {
            let s = 0.9 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            hot.push(s);
            hot.push(s);
        }
        chain.process_interleaved(&mut hot);
        let gain_db = chain.untagged_normalizer.current_gain_db();
        assert!(
            gain_db <= -4.0 && gain_db >= UNTAGGED_MIN_GAIN_DB - 0.01,
            "expected hot untagged track attenuated within [-9, -4] dB, got {gain_db:.2} dB"
        );
        assert!(chain.untagged_normalizer.is_upward_locked());
        for &s in &hot {
            assert!(s.abs() <= 1.0, "soft limiter must cap true peaks <= 1.0, got {s}");
        }

        // 2. Quiet untagged signal (0.04 amp -> ~-31 LUFS) should boost gently (<= 0.25 dB/s), clamped <= +1.5 dB
        let mut quiet_chain = DspChain::new(sr);
        quiet_chain.replay_gain = ReplayGainResult::compute(None, ReplayGainMode::Track);
        let mut quiet = Vec::with_capacity((sr as usize * 8) * 2);
        for i in 0..(sr as usize * 8) {
            let s = 0.04 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            quiet.push(s);
            quiet.push(s);
        }
        quiet_chain.process_interleaved(&mut quiet);
        let quiet_gain_db = quiet_chain.untagged_normalizer.current_gain_db();
        assert!(
            quiet_gain_db >= 1.0 && quiet_gain_db <= UNTAGGED_MAX_GAIN_DB + 0.01,
            "expected quiet untagged track boosted within [+1.0, +1.5] dB, got {quiet_gain_db:.2} dB"
        );

        // 2b. Zero mid-song upward pumping: loud chorus (12s) dropping into quiet bridge (15s) MUST NEVER pump gain upward!
        let mut chorus_bridge = UntaggedLoudnessNormalizer::new(sr);
        for i in 0..(sr as usize * 12) {
            let s = 0.85 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            chorus_bridge.process_stereo(s, s);
        }
        let gain_after_chorus = chorus_bridge.current_gain_db();
        assert!(gain_after_chorus < -4.0);
        assert!(chorus_bridge.is_upward_locked());

        // Quiet bridge (~-22 LUFS, > 10 dB below chorus) for 15 seconds
        for i in 0..(sr as usize * 15) {
            let s = 0.08 * (2.0 * PI * 1000.0 * i as f32 / sr).sin();
            chorus_bridge.process_stereo(s, s);
        }
        assert!(
            chorus_bridge.current_gain_db() <= gain_after_chorus + 1e-4,
            "quiet mid-song bridge must NEVER pump gain upward (was {gain_after_chorus:.2} dB, got {:.2} dB)",
            chorus_bridge.current_gain_db()
        );

        // 3. Tagged track with REPLAYGAIN_* bypasses untagged normalizer completely
        let meta = TrackReplayGain {
            track_db: Some(-3.0),
            track_peak: Some(0.9),
            album_db: None,
            album_peak: None,
            ..Default::default()
        };
        let mut tagged_chain = DspChain::new(sr);
        tagged_chain.replay_gain = ReplayGainResult::compute(Some(&meta), ReplayGainMode::Track);
        assert!(tagged_chain.replay_gain.has_tags);
        assert!(!tagged_chain.is_untagged_fallback_active());
        let mut buf = vec![0.5_f32; 9600];
        tagged_chain.process_interleaved(&mut buf);
        assert_eq!(tagged_chain.untagged_normalizer.current_gain_db(), 0.0);
    }

    #[test]
    fn untagged_loudness_gates_silence_and_minus_60db_noise_floor_and_honors_zero_db_rg_tag() {
        // 1. Digital silence (0.0) and -60 dBFS noise floor MUST NOT ramp gain up before a loud drop
        for &sr in &[44_100.0_f32, 48_000.0, 96_000.0, 192_000.0] {
            let mut norm = UntaggedLoudnessNormalizer::new(sr);
            // 4 seconds of pure digital silence
            for _ in 0..(sr as usize * 4) {
                let (l, r) = norm.process_stereo(0.0, 0.0);
                assert_eq!(l, 0.0);
                assert_eq!(r, 0.0);
            }
            assert_eq!(
                norm.current_gain_db(),
                0.0,
                "digital silence at {sr} Hz must stay at 0.0 dB, got {}",
                norm.current_gain_db()
            );

            // 4 seconds of -60 dBFS RMS noise floor / dither (amp ~ 0.001414 -> mean_sq = 1e-6 = -60 dBFS)
            for i in 0..(sr as usize * 4) {
                let dither = 0.0014 * (2.0 * PI * 3000.0 * i as f32 / sr).sin();
                let (ol, or) = norm.process_stereo(dither, -dither);
                assert!(ol.is_finite() && or.is_finite());
            }
            assert_eq!(
                norm.current_gain_db(),
                0.0,
                "-60 dBFS noise floor at {sr} Hz must stay gated at 0.0 dB, got {}",
                norm.current_gain_db()
            );

            // Inject NaN / Inf spikes: output must stay finite and bounded <= 1.0
            let (nl, nr) = norm.process_stereo(f32::NAN, f32::INFINITY);
            assert!(nl.is_finite() && nr.is_finite() && nl.abs() <= 1.0 && nr.abs() <= 1.0);
        }

        // 2. Hot track (-6 LUFS) followed by 3s dramatic silent pause before a drop must NOT ramp gain upward!
        let sr = 48_000.0;
        let mut drop_norm = UntaggedLoudnessNormalizer::new(sr);
        for i in 0..(sr as usize * 8) {
            let s = 0.85 * (2.0 * PI * 440.0 * i as f32 / sr).sin();
            drop_norm.process_stereo(s, s);
        }
        let gain_before_pause = drop_norm.current_gain_db();
        assert!(gain_before_pause < -3.0);
        for _ in 0..(sr as usize * 3) {
            drop_norm.process_stereo(0.0, 0.0);
        }
        assert!(
            (drop_norm.current_gain_db() - gain_before_pause).abs() < 1e-4,
            "silent pause on hot track must hold attenuation ({gain_before_pause} dB), got {}",
            drop_norm.current_gain_db()
        );

        // 3. Explicit 0.0 dB ReplayGain tag (Some(0.0)) MUST be treated as a valid tag, bypassing untagged normalizer!
        let zero_rg = TrackReplayGain {
            track_db: Some(0.0),
            album_db: None,
            track_peak: Some(0.95),
            album_peak: None,
            ..Default::default()
        };
        let mut zero_chain = DspChain::new(48_000.0);
        zero_chain.replay_gain = ReplayGainResult::compute(Some(&zero_rg), ReplayGainMode::Track);
        assert!(zero_chain.replay_gain.has_tags);
        assert_eq!(zero_chain.replay_gain.applied_db, 0.0);
        assert!(!zero_chain.is_untagged_fallback_active());
    }

    #[test]
    fn sweet_fade_quiet_mid_song_bridge_never_triggers_early_outro_fade() {
        let sr = 16_000u32;
        let total_secs = 60usize;
        let total_frames = total_secs * sr as usize;
        let mut samples = vec![0.0_f32; total_frames * 2];

        // 0..2s intro silence, 2..20s chorus (0.45), 20..36s quiet mid-song bridge (0.005 = -49 dBFS),
        // 36..57s final chorus (0.45), 57..60s outro silence
        for f in (2 * sr as usize)..(57 * sr as usize) {
            let amp = if f >= 20 * sr as usize && f < 36 * sr as usize {
                0.005
            } else {
                0.45
            };
            let s = amp * (2.0 * PI * 440.0 * f as f32 / sr as f32).sin();
            samples[f * 2] = s;
            samples[f * 2 + 1] = s;
        }

        let env = scan_sweet_fade_envelope(&samples, sr, 2);
        assert!((env.intro_onset_sec - 2.0).abs() <= 0.1);
        assert!(
            (env.outro_decay_sec - 57.0).abs() <= 0.1,
            "quiet mid-song bridge must never pull outro_decay_sec early; expected ~57.0s, got {}",
            env.outro_decay_sec
        );
    }

    #[test]
    fn biquad_clamps_nyquist_and_min_q_and_serde_matches_typescript_1_to_1() {
        // 1. Serde 1:1 casing parity with TypeScript ("highpass", "lowpass", "notch") + PascalCase aliases
        for (ts_str, variant) in [
            ("peaking", ParametricFilterType::Peaking),
            ("lowshelf", ParametricFilterType::LowShelf),
            ("highshelf", ParametricFilterType::HighShelf),
            ("highpass", ParametricFilterType::HighPass),
            ("lowpass", ParametricFilterType::LowPass),
            ("notch", ParametricFilterType::Notch),
        ] {
            let serialized = serde_json::to_string(&variant).unwrap();
            assert_eq!(serialized, format!("\"{ts_str}\""));
            let parsed: ParametricFilterType = serde_json::from_str(&serialized).unwrap();
            assert_eq!(parsed, variant);
        }
        assert_eq!(
            serde_json::from_str::<ParametricFilterType>("\"HighPass\"").unwrap(),
            ParametricFilterType::HighPass
        );
        assert_eq!(
            serde_json::from_str::<ParametricFilterType>("\"LowPass\"").unwrap(),
            ParametricFilterType::LowPass
        );
        assert_eq!(
            serde_json::from_str::<ParametricFilterType>("\"Notch\"").unwrap(),
            ParametricFilterType::Notch
        );

        // 2. Nyquist (freq >= 0.5 * sr) & zero/low Q (q = 0.0 / 0.05) stability at 44.1 kHz
        let sr = 44_100.0;
        let mut eq = TenBandEq::new(sr);
        eq.update(EqConfig {
            enabled: true,
            mode: EqMode::Parametric,
            preset: "NyquistClamp".into(),
            parametric_bands: vec![
                ParametricBand {
                    id: "hp".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::HighPass,
                    frequency: 1.0, // clamps to 20 Hz
                    gain_db: 0.0,
                    q: 0.0, // clamps to 0.05
                },
                ParametricBand {
                    id: "lp".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::LowPass,
                    frequency: 30_000.0, // above 22,050 Hz Nyquist -> clamps to 0.49 * 44100 = 21,609 Hz
                    gain_db: 0.0,
                    q: 0.05,
                },
                ParametricBand {
                    id: "no".into(),
                    enabled: true,
                    filter_type: ParametricFilterType::Notch,
                    frequency: 22_050.0, // exact Nyquist -> clamps to 21,609 Hz
                    gain_db: 0.0,
                    q: 0.02, // clamps to 0.05
                },
            ],
            ..Default::default()
        });
        assert_eq!(eq.config().parametric_bands[0].frequency, 20.0);
        assert!((eq.config().parametric_bands[0].q - 0.05).abs() < 1e-5);
        assert!((eq.config().parametric_bands[1].frequency - sr * 0.49).abs() < 1.0);
        assert!((eq.config().parametric_bands[2].frequency - sr * 0.49).abs() < 1.0);

        for i in 0..10_000 {
            let s = 0.8 * (2.0 * PI * 440.0 * i as f32 / sr).sin();
            let (ol, or) = eq.process_stereo(s, -s);
            assert!(
                ol.is_finite() && or.is_finite() && ol.abs() < 5.0 && or.abs() < 5.0,
                "unstable pole detected at sample {i}: ({ol}, {or})"
            );
        }
    }

    #[test]
    fn matched_deck_loudness_parity_handles_hot_and_quiet_dynamic_tracks_with_continuity() {
        // 1. Loud modern master (-7 LUFS, LRA 5, peak 1.0) -> attenuated to -16 LUFS (-9.0 dB)
        let loud_meta = TrackReplayGain {
            integrated_lufs: Some(-7.0),
            loudness_range_lu: Some(5.0),
            true_peak_linear: Some(1.0),
            ..Default::default()
        };
        let loud = resolve_matched_deck_loudness(Some(&loud_meta), None, ReplayGainMode::Track, 0.0);
        assert!((loud.applied_db - (-9.0)).abs() < 0.05);
        assert!((loud.effective_lufs.unwrap() - (-16.0)).abs() < 0.05);
        assert!(!loud.clipping_prevented);

        // 2. Quiet dynamic 80s/acoustic track (-24 LUFS, LRA 14, single snare transient peak 0.98)
        // Perceived LUFS = -24.0 + 0.25 * (14 - 8) = -22.5 LUFS -> desires +6.5 dB.
        // With +4.0 dB transient limiter headroom (1.585 / 0.98 = +4.17 dB), receives > +4.0 dB
        // instead of old 1.0 / 0.98 (+0.17 dB) whisper-quiet starvation!
        let quiet_snare = TrackReplayGain {
            integrated_lufs: Some(-24.0),
            loudness_range_lu: Some(14.0),
            true_peak_linear: Some(0.98),
            ..Default::default()
        };
        let quiet = resolve_matched_deck_loudness(
            Some(&quiet_snare),
            loud.effective_lufs,
            ReplayGainMode::Track,
            0.0,
        );
        assert!(quiet.applied_db > 4.0, "expected > +4 dB boost, got {}", quiet.applied_db);
        assert!(quiet.clipping_prevented);
        // Downstream soft_limit keeps transient spikes <= 1.0
        assert!(soft_limit(0.98 * quiet.linear_gain) <= 1.0);

        // 3. Quiet track with moderate peak (0.65) gets full +6.5 dB boost -> -16.0 LUFS within ±1.0 LU of loud track!
        let quiet_clean = TrackReplayGain {
            integrated_lufs: Some(-24.0),
            loudness_range_lu: Some(14.0),
            true_peak_linear: Some(0.65),
            ..Default::default()
        };
        let matched = resolve_matched_deck_loudness(
            Some(&quiet_clean),
            loud.effective_lufs,
            ReplayGainMode::Track,
            0.0,
        );
        assert!((matched.applied_db - 6.5).abs() < 0.05);
        assert!((matched.effective_lufs.unwrap() - loud.effective_lufs.unwrap()).abs() <= 1.0);

        // 4. Continuity anchor: when previous track ended at -18.5 LUFS, next track drifts at most +1.0 LU
        let anchored = resolve_matched_deck_loudness(
            Some(&loud_meta),
            Some(-18.5),
            ReplayGainMode::Track,
            0.0,
        );
        assert!(anchored.continuity_clamped);
        assert!((anchored.effective_lufs.unwrap() - (-17.5)).abs() < 0.05);
        assert!((anchored.effective_lufs.unwrap() - (-18.5)).abs() <= 1.5);
    }

    #[test]
    fn stereo_echo_bus_lazy_alloc_stability_zero_nan_and_decay() {
        let mut bus = StereoEchoBus::new(48_000.0);
        assert!(!bus.is_allocated(), "StereoEchoBus must allocate zero heap when unused");

        // Below feedback/delay thresholds -> stays unallocated and silent
        assert_eq!(bus.process_stereo(0.8, -0.8, 0.5, 4800, 0.005), (0.0, 0.0));
        assert_eq!(bus.process_stereo(0.8, -0.8, 0.5, 0, 0.5), (0.0, 0.0));
        assert!(!bus.is_allocated());

        // Impulse at frame 0 with 100ms delay (4800 frames) and 0.5 feedback
        let delay = 4800usize;
        let (l0, r0) = bus.process_stereo(1.0, -0.5, 0.8, delay, 0.5);
        assert!(bus.is_allocated());
        assert_eq!((l0, r0), (0.0, 0.0));

        let mut tap1 = (0.0f32, 0.0f32);
        let mut tap2 = (0.0f32, 0.0f32);
        let mut tap3 = (0.0f32, 0.0f32);
        for f in 1..=(delay * 3 + 10) {
            let out = bus.process_stereo(0.0, 0.0, 0.0, delay, 0.5);
            assert!(out.0.is_finite() && out.1.is_finite());
            if f == delay {
                tap1 = out;
            } else if f == delay * 2 {
                tap2 = out;
            } else if f == delay * 3 {
                tap3 = out;
            }
        }

        // Geometric decay: tap1 ~ (0.8, -0.4), tap2 ~ (0.4, -0.2), tap3 ~ (0.2, -0.1)
        assert!((tap1.0 - 0.8).abs() < 1e-4 && (tap1.1 + 0.4).abs() < 1e-4);
        assert!((tap2.0 - 0.4).abs() < 1e-4 && (tap2.1 + 0.2).abs() < 1e-4);
        assert!((tap3.0 - 0.2).abs() < 1e-4 && (tap3.1 + 0.1).abs() < 1e-4);

        // Zero-NaN safety with extreme/non-finite inputs
        let bad = bus.process_stereo(f32::NAN, f32::INFINITY, f32::NAN, delay, f32::INFINITY);
        assert!(bad.0.is_finite() && bad.1.is_finite());
        for _ in 0..(delay * 12) {
            let out = bus.process_stereo(0.0, 0.0, 0.0, delay, 0.5);
            assert!(out.0.is_finite() && out.1.is_finite() && out.0.abs() <= 2.0);
        }
        let tail = bus.process_stereo(0.0, 0.0, 0.0, delay, 0.5);
        assert!(tail.0.abs() < 0.01 && tail.1.abs() < 0.01);

        // Reset releases heap buffer
        bus.reset();
        assert!(!bus.is_allocated());
    }

    #[test]
    fn myxer_native_plan_serde_and_sanitization() {
        let plan = serde_json::from_value::<MyxerNativePlan>(serde_json::json!({
            "moveKind": "vocal_relay",
            "crossfadeSecs": 7.5,
            "mixOutSec": 182.4,
            "cueInSec": 8.0,
            "bassSwapAtFraction": 0.99,
            "initialPlaybackRate": 1.5,
            "postMixReturnBars": 4,
            "vocalDuckDb": 18.0,
            "echoDelaySec": 2.5,
            "echoFeedback": 0.95
        }))
        .expect("MyxerNativePlan should deserialize from camelCase JSON")
        .sanitized();

        assert_eq!(plan.move_kind, "vocal_relay");
        assert!((plan.crossfade_secs - 7.5).abs() < 1e-5);
        assert_eq!(plan.mix_out_sec, Some(182.4));
        assert_eq!(plan.cue_in_sec, 8.0);
        assert!((plan.bass_swap_at_fraction - 0.85).abs() < 1e-5);
        assert!((plan.initial_playback_rate - 1.18).abs() < 1e-5);
        assert_eq!(plan.post_mix_return_bars, 4);
        assert!((plan.vocal_duck_db - 12.0).abs() < 1e-5);
        assert!((plan.echo_delay_sec - 1.2).abs() < 1e-5);
        assert!((plan.echo_feedback - 0.75).abs() < 1e-5);
        assert!(plan.is_echo_enabled());
    }
}
