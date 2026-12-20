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
    #[serde(rename = "peaking", alias = "PK", alias = "pk", alias = "PEAKING")]
    Peaking,
    #[serde(
        rename = "lowshelf",
        alias = "LS",
        alias = "ls",
        alias = "LSC",
        alias = "LSQ",
        alias = "LOWSHELF"
    )]
    LowShelf,
    #[serde(
        rename = "highshelf",
        alias = "HS",
        alias = "hs",
        alias = "HSC",
        alias = "HSQ",
        alias = "HIGHSHELF"
    )]
    HighShelf,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayGainResult {
    pub mode: ReplayGainMode,
    pub applied_db: f32,
    pub linear_gain: f32,
    pub peak: Option<f32>,
    pub clipping_prevented: bool,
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
            };
        };
        if mode == ReplayGainMode::Off {
            return Self {
                mode,
                applied_db: 0.0,
                linear_gain: 1.0,
                peak: None,
                clipping_prevented: false,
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
        let max_freq = (sr * 0.48).min(20_000.0).max(20.0);
        if freq_hz <= 0.0 || freq_hz >= sr * 0.49 {
            self.set_identity();
            return;
        }
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 1.0).clamp(0.1, 18.0);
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
        if freq_hz <= 0.0 || freq_hz >= sr * 0.49 {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.48).min(20_000.0).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.1, 18.0);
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
        if freq_hz <= 0.0 || freq_hz >= sr * 0.49 {
            self.set_identity();
            return;
        }
        let max_freq = (sr * 0.48).min(20_000.0).max(20.0);
        let f0 = freq_hz.clamp(20.0, max_freq);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.1, 18.0);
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
        let clamped = sanitize_finite(freq_hz, 700.0).clamp(20.0, sr * 0.48);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.1, 18.0);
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
        let clamped = sanitize_finite(freq_hz, 180.0).clamp(10.0, sr * 0.48);
        let safe_q = sanitize_finite(q, 0.707).clamp(0.1, 18.0);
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
        for pb in &mut config.parametric_bands {
            pb.frequency = sanitize_finite(pb.frequency, 1000.0).clamp(20.0, 20_000.0);
            pb.gain_db = sanitize_finite(pb.gain_db, 0.0).clamp(-24.0, 24.0);
            pb.q = sanitize_finite(pb.q, 0.707).clamp(0.1, 18.0);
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

/// Unified real-time stereo DSP chain for `NativeAudioEngine`.
#[derive(Debug, Clone)]
pub struct DspChain {
    pub sample_rate: f32,
    pub bit_perfect: bool,
    pub volume: f32,
    pub muted: bool,
    pub replay_gain: ReplayGainResult,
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
            eq: TenBandEq::new(sample_rate),
            karaoke: VocalAttenuationStage::new(sample_rate),
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate.max(8000.0);
        self.eq.set_sample_rate(self.sample_rate);
        self.karaoke.set_sample_rate(self.sample_rate);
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

        let rg = self.replay_gain.linear_gain;
        let vol = self.volume.clamp(0.0, 1.0);

        for frame in samples.chunks_exact_mut(2) {
            let mut l = frame[0] * rg;
            let mut r = frame[1] * rg;

            (l, r) = self.karaoke.process_stereo(l, r);
            (l, r) = self.eq.process_stereo(l, r);

            l *= vol;
            r *= vol;

            // Gentle soft-clipping guard above 0.98 to prevent harsh digital clipping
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
            chain.push(format!("ReplayGain ({:+.1} dB)", self.replay_gain.applied_db));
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
fn soft_limit(x: f32) -> f32 {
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
}
