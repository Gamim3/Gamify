use crate::decoder::{AudioDecoder, DecoderBackend, ResolvedMedia, StereoResampler};
pub use crate::dsp::MyxerNativePlan;
use crate::dsp::{
    resolve_matched_deck_loudness, DspChain, EqConfig, KaraokeConfig, MatchedLoudnessResult,
    ReplayGainMode, ReplayGainResult, SpectrumAnalyzer, StereoBiquad, StereoEchoBus,
    SweetFadeEnvelope, TrackReplayGain, FFT_BAND_COUNT, SWEET_FADE_TAIL_SCAN_SEC,
};
use crate::exclusive::{
    negotiate_exclusive_session, ExclusiveBackendKind, ExclusiveSessionGuard,
};
use crate::plugin::{DspChain as PluginDspChain, DspProcessor};
use crate::{DeckId, TransitionPlan};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use emify_protocol::TransitionMode;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use ringbuf::traits::{Consumer, Split};
use ringbuf::traits::{Observer, Producer};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use ringbuf::HeapRb;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::f32::consts::FRAC_PI_2;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTrackRequest {
    pub track_id: String,
    pub uri: String,
    #[serde(default)]
    pub suffix: Option<String>,
    #[serde(default)]
    pub duration_secs: Option<f64>,
    #[serde(default)]
    pub start_position_secs: Option<f64>,
    #[serde(default)]
    pub bpm: Option<f32>,
    #[serde(default)]
    pub replay_gain: Option<TrackReplayGain>,
    #[serde(default)]
    pub autoplay: bool,
}

fn default_skip_crossfade() -> f32 {
    1.5
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossfadeToTrackRequest {
    pub track: LoadTrackRequest,
    #[serde(default = "default_skip_crossfade")]
    pub crossfade_secs: f32,
    #[serde(default = "default_true")]
    pub eq_sweep: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionConfig {
    pub mode: TransitionMode,
    pub crossfade_secs: f32,
}

impl Default for TransitionConfig {
    fn default() -> Self {
        Self {
            mode: TransitionMode::Gapless,
            crossfade_secs: 6.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStateSnapshot {
    pub available: bool,
    pub is_playing: bool,
    pub is_buffering: bool,
    pub track_id: Option<String>,
    pub position_secs: f64,
    pub duration_secs: f64,
    pub active_deck: DeckId,
    pub is_transitioning: bool,
    pub transition_progress_pct: f32,
    pub volume: f32,
    pub muted: bool,
    pub playback_speed: f32,
    pub bit_perfect: bool,
    pub bit_perfect_active: bool,
    pub exclusive_mode: bool,
    pub exclusive_active: bool,
    pub exclusive_backend: Option<String>,
    pub exclusive_fallback_reason: Option<String>,
    pub codec: Option<String>,
    pub decoder_backend: Option<DecoderBackend>,
    pub source_sample_rate: Option<u32>,
    pub output_sample_rate: u32,
    pub bits_per_sample: Option<u32>,
    pub output_device_id: Option<String>,
    pub output_device_name: Option<String>,
    pub eq_enabled: bool,
    pub eq_preset: String,
    pub preamp_db: f32,
    pub replay_gain_mode: ReplayGainMode,
    pub replay_gain_applied_db: f32,
    pub replay_gain_linear: f32,
    pub replay_gain_clipping_prevented: bool,
    pub karaoke_enabled: bool,
    pub vocal_attenuation: f32,
    pub transition_mode: TransitionMode,
    pub signal_chain: Vec<String>,
    pub error: Option<String>,
}

impl Default for EngineStateSnapshot {
    fn default() -> Self {
        Self {
            available: true,
            is_playing: false,
            is_buffering: false,
            track_id: None,
            position_secs: 0.0,
            duration_secs: 0.0,
            active_deck: DeckId::A,
            is_transitioning: false,
            transition_progress_pct: 0.0,
            volume: 1.0,
            muted: false,
            playback_speed: 1.0,
            bit_perfect: false,
            bit_perfect_active: false,
            exclusive_mode: false,
            exclusive_active: false,
            exclusive_backend: None,
            exclusive_fallback_reason: None,
            codec: None,
            decoder_backend: None,
            source_sample_rate: None,
            output_sample_rate: 48_000,
            bits_per_sample: None,
            output_device_id: None,
            output_device_name: None,
            eq_enabled: false,
            eq_preset: "Flat".into(),
            preamp_db: 0.0,
            replay_gain_mode: ReplayGainMode::Off,
            replay_gain_applied_db: 0.0,
            replay_gain_linear: 1.0,
            replay_gain_clipping_prevented: false,
            karaoke_enabled: false,
            vocal_attenuation: 0.0,
            transition_mode: TransitionMode::Gapless,
            signal_chain: vec!["Native PCM".into(), "cpal DAC".into()],
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum EngineEvent {
    State(EngineStateSnapshot),
    #[serde(rename_all = "camelCase")]
    TrackEnded {
        #[serde(alias = "track_id")]
        track_id: String,
    },
    #[serde(rename_all = "camelCase")]
    TrackAdvanced {
        #[serde(alias = "from_track_id")]
        from_track_id: String,
        #[serde(alias = "to_track_id")]
        to_track_id: String,
    },
    Error {
        message: String,
    },
}

enum EngineCommand {
    LoadAndPlay(LoadTrackRequest),
    PreloadNext(LoadTrackRequest),
    CrossfadeToTrack(CrossfadeToTrackRequest),
    Play,
    Pause,
    Stop,
    Seek(f64),
    SetVolume(f32),
    SetMuted(bool),
    SetPlaybackSpeed(f32),
    SetEq(EqConfig),
    SetReplayGainMode(ReplayGainMode),
    SetKaraoke(KaraokeConfig),
    SetTransition(TransitionConfig),
    SetMyxerPlan(Option<MyxerNativePlan>),
    SetBitPerfect(bool),
    SetExclusiveMode(bool),
    SetOutputDevice(Option<String>),
    Shutdown,
}

struct LoadedDeck {
    track_id: String,
    decoder: AudioDecoder,
    resampler: StereoResampler,
    pending_pcm: VecDeque<f32>,
    eof: bool,
    position_frames_out: u64,
    duration_secs: f64,
    bpm: Option<f32>,
    replay_gain: Option<TrackReplayGain>,
    matched_loudness: MatchedLoudnessResult,
    sweet_fade: Option<SweetFadeEnvelope>,
}

impl LoadedDeck {
    fn open(req: LoadTrackRequest, fallback_sr: u32) -> Result<Self, String> {
        let media = ResolvedMedia::open_uri(&req.uri, req.suffix.as_deref())
            .map_err(|e| e.to_string())?;
        let mut decoder = AudioDecoder::open(media, fallback_sr).map_err(|e| e.to_string())?;
        let duration_secs = decoder
            .info()
            .duration_secs
            .or(req.duration_secs)
            .unwrap_or(0.0);

        let sweet_fade = decoder.probe_local_sweet_fade(duration_secs);

        let mut start_pos = req.start_position_secs.unwrap_or(0.0).max(0.0);
        if start_pos > 0.05 {
            if let Err(err) = decoder.seek(start_pos) {
                tracing::warn!("Initial seek failed: {err}");
                start_pos = 0.0;
            }
        }

        let sr = fallback_sr.max(8000);
        Ok(Self {
            track_id: req.track_id,
            decoder,
            resampler: StereoResampler::with_target_rate(sr),
            pending_pcm: VecDeque::with_capacity(16_384),
            eof: false,
            position_frames_out: (start_pos * sr as f64) as u64,
            duration_secs,
            bpm: req.bpm,
            replay_gain: req.replay_gain,
            matched_loudness: MatchedLoudnessResult::default(),
            sweet_fade,
        })
    }

    fn retune_output_sample_rate(&mut self, old_sr: u32, new_sr: u32) {
        let new_sr = new_sr.max(8_000);
        self.resampler.set_target_rate(new_sr);
        if old_sr == new_sr || old_sr == 0 {
            return;
        }
        if !self.pending_pcm.is_empty() {
            let queued: Vec<f32> = self.pending_pcm.drain(..).collect();
            let mut converter = StereoResampler::with_target_rate(new_sr);
            let step = old_sr as f64 / new_sr as f64;
            let converted = converter.process(&queued, step);
            self.pending_pcm.extend(converted);
        }
        self.position_frames_out = ((self.position_frames_out as f64)
            * (new_sr as f64 / old_sr as f64))
            .round() as u64;
    }

    fn position_secs(&self, output_sr: u32) -> f64 {
        self.position_frames_out as f64 / output_sr.max(1) as f64
    }

    fn remaining_secs(&self, output_sr: u32) -> Option<f64> {
        if self.duration_secs <= 0.0 {
            return None;
        }
        let effective_end = match &self.sweet_fade {
            Some(env)
                if self.duration_secs > 12.0
                    && (env.outro_decay_sec as f64) > 0.0
                    && (env.outro_decay_sec as f64) < self.duration_secs - 0.5 =>
            {
                let min_end = (self.duration_secs - SWEET_FADE_TAIL_SCAN_SEC as f64).max(0.0);
                (env.outro_decay_sec as f64).clamp(min_end, self.duration_secs)
            }
            _ => self.duration_secs,
        };
        Some((effective_end - self.position_secs(output_sr)).max(0.0))
    }

    fn pull_resampled_stereo(&mut self, output_sr: u32, speed: f32, frames_needed: usize) -> Vec<f32> {
        let samples_needed = frames_needed * 2;
        let src_sr = self.decoder.info().sample_rate as f64;
        let step = (src_sr / output_sr.max(1) as f64) * (speed.clamp(0.5, 2.0) as f64);

        while self.pending_pcm.len() < samples_needed && !self.eof {
            match self.decoder.next_stereo_frames() {
                Ok(Some(raw)) => {
                    let resampled = self.resampler.process(&raw, step);
                    self.pending_pcm.extend(resampled);
                }
                Ok(None) => {
                    self.eof = true;
                    break;
                }
                Err(err) => {
                    tracing::warn!("Decode error on track {}: {err}", self.track_id);
                    self.eof = true;
                    break;
                }
            }
        }

        let take = self.pending_pcm.len().min(samples_needed);
        let mut out = Vec::with_capacity(take);
        for _ in 0..take {
            if let Some(s) = self.pending_pcm.pop_front() {
                out.push(s);
            }
        }
        self.position_frames_out += (out.len() / 2) as u64;
        out
    }

    fn seek(&mut self, seconds: f64, output_sr: u32) -> Result<(), String> {
        self.decoder.seek(seconds).map_err(|e| e.to_string())?;
        self.resampler.reset();
        self.pending_pcm.clear();
        self.eof = false;
        self.position_frames_out = (seconds.max(0.0) * output_sr.max(1) as f64) as u64;
        Ok(())
    }
}

type EventCallback = Arc<dyn Fn(EngineEvent) + Send + Sync>;

/// Thread-safe handle to the native Rust `symphonia` + `cpal` dual-deck audio engine.
pub struct NativeAudioEngine {
    tx: Sender<EngineCommand>,
    state: Arc<RwLock<EngineStateSnapshot>>,
    fft_bins: Arc<RwLock<[u8; FFT_BAND_COUNT]>>,
    dsp_chain: Arc<Mutex<PluginDspChain>>,
    has_dsp_processors: Arc<AtomicBool>,
    _worker: Option<thread::JoinHandle<()>>,
}

impl NativeAudioEngine {
    pub fn new(on_event: Option<EventCallback>) -> Self {
        Self::spawn(on_event, false)
    }

    /// Creates a headless engine (no `cpal` hardware audio stream) for deterministic unit/CI tests.
    pub fn new_headless(on_event: Option<EventCallback>) -> Self {
        Self::spawn(on_event, true)
    }

    fn spawn(on_event: Option<EventCallback>, headless: bool) -> Self {
        let (tx, rx) = mpsc::channel::<EngineCommand>();
        let state = Arc::new(RwLock::new(EngineStateSnapshot::default()));
        let state_clone = Arc::clone(&state);
        let fft_bins = Arc::new(RwLock::new([0u8; FFT_BAND_COUNT]));
        let fft_clone = Arc::clone(&fft_bins);
        let dsp_chain = Arc::new(Mutex::new(PluginDspChain::new(48_000, 2)));
        let dsp_chain_clone = Arc::clone(&dsp_chain);
        let has_dsp_processors = Arc::new(AtomicBool::new(false));
        let has_dsp_clone = Arc::clone(&has_dsp_processors);

        let worker = thread::Builder::new()
            .name("emify-audio-engine".into())
            .spawn(move || {
                run_engine_loop(
                    rx,
                    state_clone,
                    fft_clone,
                    dsp_chain_clone,
                    has_dsp_clone,
                    on_event,
                    headless,
                );
            })
            .expect("failed to spawn emify-audio-engine thread");

        Self {
            tx,
            state,
            fft_bins,
            dsp_chain,
            has_dsp_processors,
            _worker: Some(worker),
        }
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn list_output_devices() -> Vec<AudioOutputDevice> {
        #[cfg(target_os = "linux")]
        {
            let pulse_sinks = list_linux_pulse_sinks();
            if !pulse_sinks.is_empty() {
                return pulse_sinks;
            }
        }

        let host = cpal::default_host();
        let default_name = host
            .default_output_device()
            .and_then(|d| d.name().ok())
            .unwrap_or_default();

        let Ok(devices) = host.output_devices() else {
            return Vec::new();
        };

        devices
            .filter_map(|d| {
                let name = d.name().ok()?;
                Some(AudioOutputDevice {
                    id: name.clone(),
                    is_default: !default_name.is_empty() && name == default_name,
                    name,
                })
            })
            .collect()
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    pub fn list_output_devices() -> Vec<AudioOutputDevice> {
        Vec::new()
    }

    pub fn get_state(&self) -> EngineStateSnapshot {
        self.state.read().map(|s| s.clone()).unwrap_or_default()
    }

    /// Returns the latest 32-band logarithmic FFT spectrum (`0..255` per band).
    pub fn get_fft_bins(&self) -> Vec<u8> {
        self.fft_bins
            .read()
            .map(|b| b.to_vec())
            .unwrap_or_else(|_| vec![0u8; FFT_BAND_COUNT])
    }

    /// Computes MIR perceived energy (0.0..=1.0) directly from the live 32-band Rust FFT:
    /// RMS loudness (48%) + normalized spectral centroid (27%) + high-band energy proxy (25%).
    pub fn get_mir_energy(&self) -> f32 {
        let bins = self.get_fft_bins();
        if bins.is_empty() {
            return 0.0;
        }
        let n = bins.len() as f32;
        let mut sum_sq = 0.0f32;
        let mut weighted_idx = 0.0f32;
        let mut total_mag = 0.0f32;
        let mut upper_sum = 0.0f32;
        let mid_idx = bins.len() / 2;

        for (i, &b) in bins.iter().enumerate() {
            let v = (b as f32) / 255.0;
            sum_sq += v * v;
            weighted_idx += (i as f32) * v;
            total_mag += v;
            if i >= mid_idx {
                upper_sum += v;
            }
        }
        let rms = (sum_sq / n).sqrt().clamp(0.0, 1.0);
        let centroid = if total_mag > 1e-4 {
            (weighted_idx / (total_mag * (n - 1.0).max(1.0))).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let upper = (upper_sum / (n * 0.5).max(1.0)).clamp(0.0, 1.0);
        (rms * 0.48 + centroid * 0.27 + upper * 0.25).clamp(0.0, 1.0)
    }

    pub fn load_and_play(&self, req: LoadTrackRequest) {
        let _ = self.tx.send(EngineCommand::LoadAndPlay(req));
    }

    pub fn preload_next(&self, req: LoadTrackRequest) {
        let _ = self.tx.send(EngineCommand::PreloadNext(req));
    }

    pub fn crossfade_to_track(&self, req: CrossfadeToTrackRequest) {
        let _ = self.tx.send(EngineCommand::CrossfadeToTrack(req));
    }

    pub fn set_myxer_plan(&self, plan: Option<MyxerNativePlan>) {
        let _ = self.tx.send(EngineCommand::SetMyxerPlan(plan));
    }

    pub fn play(&self) {
        let _ = self.tx.send(EngineCommand::Play);
    }

    pub fn pause(&self) {
        let _ = self.tx.send(EngineCommand::Pause);
    }

    pub fn stop(&self) {
        let _ = self.tx.send(EngineCommand::Stop);
    }

    pub fn seek(&self, seconds: f64) {
        let _ = self.tx.send(EngineCommand::Seek(seconds));
    }

    pub fn set_volume(&self, volume: f32) {
        let _ = self.tx.send(EngineCommand::SetVolume(volume.clamp(0.0, 1.0)));
    }

    pub fn set_muted(&self, muted: bool) {
        let _ = self.tx.send(EngineCommand::SetMuted(muted));
    }

    pub fn set_playback_speed(&self, speed: f32) {
        let _ = self
            .tx
            .send(EngineCommand::SetPlaybackSpeed(speed.clamp(0.5, 2.0)));
    }

    pub fn set_eq(&self, eq: EqConfig) {
        let _ = self.tx.send(EngineCommand::SetEq(eq));
    }

    pub fn set_replay_gain_mode(&self, mode: ReplayGainMode) {
        let _ = self.tx.send(EngineCommand::SetReplayGainMode(mode));
    }

    pub fn set_karaoke(&self, karaoke: KaraokeConfig) {
        let _ = self.tx.send(EngineCommand::SetKaraoke(karaoke));
    }

    pub fn set_transition(&self, transition: TransitionConfig) {
        let _ = self.tx.send(EngineCommand::SetTransition(transition));
    }

    pub fn set_bit_perfect(&self, enabled: bool) {
        let _ = self.tx.send(EngineCommand::SetBitPerfect(enabled));
    }

    pub fn set_exclusive_mode(&self, enabled: bool) {
        let _ = self.tx.send(EngineCommand::SetExclusiveMode(enabled));
    }

    pub fn set_output_device(&self, device_id: Option<String>) {
        let _ = self.tx.send(EngineCommand::SetOutputDevice(device_id));
    }

    /// Register (or replace by `id()`) a modular native Rust DSP processor stage.
    /// When empty, the audio loop takes a lock-free fast path and skips mutex locking entirely.
    pub fn register_dsp_processor(&self, processor: Box<dyn DspProcessor>) {
        if let Ok(mut chain) = self.dsp_chain.lock() {
            chain.upsert(processor);
            self.has_dsp_processors
                .store(!chain.is_empty(), Ordering::Release);
        }
    }

    /// Remove a registered DSP processor by its stable ID. Returns true if removed.
    pub fn remove_dsp_processor(&self, id: &str) -> bool {
        if let Ok(mut chain) = self.dsp_chain.lock() {
            let removed = chain.remove_by_id(id);
            self.has_dsp_processors
                .store(!chain.is_empty(), Ordering::Release);
            return removed;
        }
        false
    }

    /// Remove all registered modular DSP processors and re-enable the lock-free fast path.
    pub fn clear_dsp_processors(&self) {
        if let Ok(mut chain) = self.dsp_chain.lock() {
            chain.clear();
            self.has_dsp_processors.store(false, Ordering::Release);
        }
    }

    /// Ordered IDs of currently registered modular DSP processors.
    pub fn dsp_processor_ids(&self) -> Vec<&'static str> {
        if !self.has_dsp_processors.load(Ordering::Acquire) {
            return Vec::new();
        }
        self.dsp_chain
            .lock()
            .map(|chain| chain.processor_ids())
            .unwrap_or_default()
    }
}

impl Drop for NativeAudioEngine {
    fn drop(&mut self) {
        let _ = self.tx.send(EngineCommand::Shutdown);
    }
}

struct ActiveStream {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    _stream: cpal::Stream,
    sample_rate: u32,
    device_name: String,
    ring_prod: ringbuf::HeapProd<f32>,
    playing_flag: Arc<AtomicBool>,
    flush_flag: Arc<AtomicBool>,
    _consumed_frames: Arc<AtomicU64>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn open_cpal_stream(
    _requested_device_id: Option<&str>,
    _preferred_sample_rate: Option<u32>,
) -> Result<ActiveStream, String> {
    Err("Android uses native ExoPlayer".into())
}

#[cfg(target_os = "linux")]
fn get_linux_default_pulse_sink() -> Option<String> {
    let out = std::process::Command::new("pactl")
        .arg("get-default-sink")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

#[cfg(target_os = "linux")]
fn list_linux_pulse_sinks() -> Vec<AudioOutputDevice> {
    let default_sink = get_linux_default_pulse_sink().unwrap_or_default();
    let Ok(out) = std::process::Command::new("pactl")
        .args(["--format=json", "list", "sinks"])
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let Ok(entries) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) else {
        return Vec::new();
    };
    let mut devices = Vec::new();
    for entry in entries {
        let Some(sink_name) = entry.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        if sink_name.trim().is_empty() {
            continue;
        }
        let desc = entry
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(sink_name);
        devices.push(AudioOutputDevice {
            id: format!("pulse-sink:{sink_name}"),
            name: desc.to_string(),
            is_default: !default_sink.is_empty() && sink_name == default_sink,
        });
    }
    // Sort default sink first, then alphabetically
    devices.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    devices
}

#[cfg(target_os = "linux")]
fn move_emify_pulse_streams_to_sink(sink_name: &str) {
    let Ok(out) = std::process::Command::new("pactl")
        .args(["--format=json", "list", "sink-inputs"])
        .output()
    else {
        return;
    };
    if !out.status.success() {
        return;
    }
    let Ok(inputs) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) else {
        return;
    };
    let my_pid = std::process::id().to_string();
    for input in inputs {
        let props = input.get("properties");
        let app_name = props
            .and_then(|p| p.get("application.name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let bin_name = props
            .and_then(|p| p.get("application.process.binary"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let proc_id = props
            .and_then(|p| p.get("application.process.id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if proc_id == my_pid
            || app_name.contains("emify-app")
            || app_name.contains("emify-audio")
            || bin_name == "emify-app"
            || bin_name == "emify-audio-daemon"
        {
            if let Some(idx) = input.get("index").and_then(|v| v.as_u64()) {
                let _ = std::process::Command::new("pactl")
                    .args(["move-sink-input", &idx.to_string(), sink_name])
                    .output();
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_pulse_sink_label(sink_name: &str) -> String {
    let target_id = format!("pulse-sink:{sink_name}");
    list_linux_pulse_sinks()
        .into_iter()
        .find(|d| d.id == target_id)
        .map(|d| d.name)
        .unwrap_or_else(|| sink_name.to_string())
}

#[cfg(target_os = "linux")]
fn resolve_linux_default_output_label() -> String {
    list_linux_pulse_sinks()
        .into_iter()
        .find(|d| d.is_default)
        .map(|d| d.name)
        .or_else(|| {
            cpal::default_host()
                .default_output_device()
                .and_then(|d| d.name().ok())
        })
        .unwrap_or_else(|| "Default Output".to_string())
}

#[cfg(target_os = "linux")]
fn spawn_linux_pulse_sink_move_retries(sink_name: String, delays_ms: &'static [u64]) {
    std::thread::spawn(move || {
        let mut prev_ms = 0u64;
        for &target_ms in delays_ms {
            let wait_ms = target_ms.saturating_sub(prev_ms);
            if wait_ms > 0 {
                std::thread::sleep(Duration::from_millis(wait_ms));
            }
            prev_ms = target_ms;
            move_emify_pulse_streams_to_sink(&sink_name);
        }
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn open_cpal_stream(
    requested_device_id: Option<&str>,
    preferred_sample_rate: Option<u32>,
) -> Result<ActiveStream, String> {
    let host = cpal::default_host();

    #[cfg(target_os = "linux")]
    let mut resolved_pulse_label: Option<String> = None;

    #[cfg(target_os = "linux")]
    let effective_alsa_id: Option<&str> = if let Some(sink_name) =
        requested_device_id.and_then(|id| id.strip_prefix("pulse-sink:"))
    {
        let trimmed_sink = sink_name.trim();
        if !trimmed_sink.is_empty() {
            resolved_pulse_label = Some(resolve_linux_pulse_sink_label(trimmed_sink));
        }
        // Always open cpal via host.default_output_device() on Linux for PipeWire/PulseAudio sinks
        // (never mutate PULSE_SINK env vars or open raw "pulse" ALSA alias).
        None
    } else if requested_device_id.map(|s| s.trim().is_empty()).unwrap_or(true) {
        None
    } else {
        requested_device_id
    };

    #[cfg(not(target_os = "linux"))]
    let effective_alsa_id = requested_device_id;

    let device = if let Some(target_id) = effective_alsa_id.filter(|s| !s.trim().is_empty()) {
        host.output_devices()
            .ok()
            .and_then(|mut devs| devs.find(|d| d.name().ok().as_deref() == Some(target_id)))
            .or_else(|| host.default_output_device())
    } else {
        host.default_output_device()
    }
    .ok_or_else(|| "No audio output device available".to_string())?;

    #[cfg(target_os = "linux")]
    let device_name = resolved_pulse_label
        .unwrap_or_else(|| device.name().unwrap_or_else(|_| "Default Output".into()));
    #[cfg(not(target_os = "linux"))]
    let device_name = device.name().unwrap_or_else(|_| "Default Output".into());

    // Pick exact preferred sample rate if device supports it (enables true Bit-Perfect!), otherwise default.
    let mut chosen_config = device
        .default_output_config()
        .map_err(|e| format!("Failed to query default output config: {e}"))?;

    let is_supported_fmt = |fmt: cpal::SampleFormat| {
        matches!(
            fmt,
            cpal::SampleFormat::F32
                | cpal::SampleFormat::I16
                | cpal::SampleFormat::I32
                | cpal::SampleFormat::U16
        )
    };

    if !is_supported_fmt(chosen_config.sample_format()) {
        if let Ok(ranges) = device.supported_output_configs() {
            for range in ranges {
                if range.channels() >= 2 && is_supported_fmt(range.sample_format()) {
                    chosen_config = range.with_max_sample_rate();
                    break;
                }
            }
        }
    }

    if let Some(pref_sr) = preferred_sample_rate {
        if let Ok(ranges) = device.supported_output_configs() {
            for range in ranges {
                if range.channels() >= 2
                    && is_supported_fmt(range.sample_format())
                    && range.min_sample_rate().0 <= pref_sr
                    && range.max_sample_rate().0 >= pref_sr
                {
                    chosen_config = range.with_sample_rate(cpal::SampleRate(pref_sr));
                    break;
                }
            }
        }
    }

    let sample_rate = chosen_config.sample_rate().0;
    let channels = chosen_config.channels() as usize;
    let sample_format = chosen_config.sample_format();
    let stream_config: cpal::StreamConfig = chosen_config.into();

    // ~1.5 seconds of stereo f32 ring buffer
    let rb_capacity = (sample_rate as usize * 2 * 3) / 2;
    let rb = HeapRb::<f32>::new(rb_capacity.max(32_768));
    let (ring_prod, mut ring_cons) = rb.split();

    let playing_flag = Arc::new(AtomicBool::new(false));
    let flush_flag = Arc::new(AtomicBool::new(false));
    let consumed_frames = Arc::new(AtomicU64::new(0));

    let p_flag = Arc::clone(&playing_flag);
    let f_flag = Arc::clone(&flush_flag);
    let c_frames = Arc::clone(&consumed_frames);

    let err_fn = |err| {
        tracing::error!("cpal output stream error: {err}");
    };

    let stream = match sample_format {
        cpal::SampleFormat::F32 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [f32], _| {
                    if f_flag.swap(false, Ordering::AcqRel) {
                        ring_cons.clear();
                    }
                    if !p_flag.load(Ordering::Acquire) {
                        data.fill(0.0);
                        return;
                    }
                    let mut frames_done = 0u64;
                    for frame in data.chunks_mut(channels) {
                        let l = ring_cons.try_pop().unwrap_or(0.0);
                        let r = ring_cons.try_pop().unwrap_or(0.0);
                        if channels == 1 {
                            frame[0] = 0.5 * (l + r);
                        } else {
                            frame[0] = l;
                            frame[1] = r;
                            for extra in frame.iter_mut().skip(2) {
                                *extra = 0.0;
                            }
                        }
                        frames_done += 1;
                    }
                    c_frames.fetch_add(frames_done, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to build f32 cpal stream: {e}"))?,
        cpal::SampleFormat::I16 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [i16], _| {
                    if f_flag.swap(false, Ordering::AcqRel) {
                        ring_cons.clear();
                    }
                    if !p_flag.load(Ordering::Acquire) {
                        data.fill(0);
                        return;
                    }
                    let mut frames_done = 0u64;
                    for frame in data.chunks_mut(channels) {
                        let l = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let r = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let li = (l * i16::MAX as f32) as i16;
                        let ri = (r * i16::MAX as f32) as i16;
                        if channels == 1 {
                            frame[0] = ((l + r) * 0.5 * i16::MAX as f32) as i16;
                        } else {
                            frame[0] = li;
                            frame[1] = ri;
                            for extra in frame.iter_mut().skip(2) {
                                *extra = 0;
                            }
                        }
                        frames_done += 1;
                    }
                    c_frames.fetch_add(frames_done, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to build i16 cpal stream: {e}"))?,
        cpal::SampleFormat::U16 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [u16], _| {
                    if f_flag.swap(false, Ordering::AcqRel) {
                        ring_cons.clear();
                    }
                    if !p_flag.load(Ordering::Acquire) {
                        data.fill(u16::MAX / 2);
                        return;
                    }
                    let mut frames_done = 0u64;
                    for frame in data.chunks_mut(channels) {
                        let l = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let r = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let lu = ((l * 0.5 + 0.5) * u16::MAX as f32) as u16;
                        let ru = ((r * 0.5 + 0.5) * u16::MAX as f32) as u16;
                        if channels == 1 {
                            frame[0] = (((l + r) * 0.25 + 0.5) * u16::MAX as f32) as u16;
                        } else {
                            frame[0] = lu;
                            frame[1] = ru;
                            for extra in frame.iter_mut().skip(2) {
                                *extra = u16::MAX / 2;
                            }
                        }
                        frames_done += 1;
                    }
                    c_frames.fetch_add(frames_done, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to build u16 cpal stream: {e}"))?,
        cpal::SampleFormat::I32 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [i32], _| {
                    if f_flag.swap(false, Ordering::AcqRel) {
                        ring_cons.clear();
                    }
                    if !p_flag.load(Ordering::Acquire) {
                        data.fill(0);
                        return;
                    }
                    let mut frames_done = 0u64;
                    for frame in data.chunks_mut(channels) {
                        let l = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let r = ring_cons.try_pop().unwrap_or(0.0).clamp(-1.0, 1.0);
                        let li = (l as f64 * i32::MAX as f64) as i32;
                        let ri = (r as f64 * i32::MAX as f64) as i32;
                        if channels == 1 {
                            frame[0] = (((l + r) * 0.5) as f64 * i32::MAX as f64) as i32;
                        } else {
                            frame[0] = li;
                            frame[1] = ri;
                            for extra in frame.iter_mut().skip(2) {
                                *extra = 0;
                            }
                        }
                        frames_done += 1;
                    }
                    c_frames.fetch_add(frames_done, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
            .map_err(|e| format!("Failed to build i32 cpal stream: {e}"))?,
        other => {
            return Err(format!("Unsupported cpal sample format: {other:?}"));
        }
    };

    stream
        .play()
        .map_err(|e| format!("Failed to start cpal output stream: {e}"))?;

    Ok(ActiveStream {
        _stream: stream,
        sample_rate,
        device_name,
        ring_prod,
        playing_flag,
        flush_flag,
        _consumed_frames: consumed_frames,
    })
}

fn retune_decks_and_dsp_for_output_sr(
    prev_sr: u32,
    new_sr: u32,
    dsp: &mut DspChain,
    echo_bus: &mut StereoEchoBus,
    plugin_dsp_chain: &Arc<Mutex<PluginDspChain>>,
    active_deck: &mut Option<LoadedDeck>,
    next_deck: &mut Option<LoadedDeck>,
    is_transitioning: bool,
    transition_elapsed_frames: &mut u64,
    transition_total_frames: &mut u64,
) {
    dsp.set_sample_rate(new_sr as f32);
    echo_bus.set_sample_rate(new_sr as f32);
    if let Ok(mut chain) = plugin_dsp_chain.lock() {
        chain.prepare(new_sr, 2);
    }
    if let Some(d) = active_deck.as_mut() {
        d.retune_output_sample_rate(prev_sr, new_sr);
    }
    if let Some(n) = next_deck.as_mut() {
        n.retune_output_sample_rate(prev_sr, new_sr);
    }
    if is_transitioning && prev_sr > 0 && prev_sr != new_sr {
        let scale = new_sr as f64 / prev_sr as f64;
        *transition_elapsed_frames = (*transition_elapsed_frames as f64 * scale).round() as u64;
        *transition_total_frames =
            (*transition_total_frames as f64 * scale).round().max(1.0) as u64;
    }
}

fn run_engine_loop(
    rx: Receiver<EngineCommand>,
    shared_state: Arc<RwLock<EngineStateSnapshot>>,
    shared_fft: Arc<RwLock<[u8; FFT_BAND_COUNT]>>,
    plugin_dsp_chain: Arc<Mutex<PluginDspChain>>,
    has_plugin_dsp: Arc<AtomicBool>,
    on_event: Option<EventCallback>,
    headless: bool,
) {
    let mut output_device_id: Option<String> = None;
    #[cfg(target_os = "linux")]
    let mut selected_linux_pulse_sink: Option<String> = None;
    let mut stream: Option<ActiveStream> = if headless {
        None
    } else {
        open_cpal_stream(None, None).ok()
    };

    let mut output_sr = stream.as_ref().map(|s| s.sample_rate).unwrap_or(48_000);
    let mut dsp = DspChain::new(output_sr as f32);
    dsp.per_deck_loudness_applied = true;
    let mut last_effective_lufs: Option<f32> = None;
    if let Ok(mut chain) = plugin_dsp_chain.lock() {
        chain.prepare(output_sr, 2);
    }
    let mut spectrum = SpectrumAnalyzer::new();
    let mut replay_gain_mode = ReplayGainMode::Off;
    let mut transition_cfg = TransitionConfig::default();
    let mut playback_speed: f32 = 1.0;
    let mut exclusive_mode = false;
    let mut exclusive_guard: Option<ExclusiveSessionGuard> = None;
    let mut exclusive_backend: Option<String> = None;
    let mut exclusive_fallback_reason: Option<String> = None;

    let mut active_deck_id = DeckId::A;
    let mut active_deck: Option<LoadedDeck> = None;
    let mut next_deck: Option<LoadedDeck> = None;
    let mut is_playing = false;
    let mut is_transitioning = false;
    let mut transition_plan: Option<TransitionPlan> = None;
    let mut active_myxer_plan: Option<MyxerNativePlan> = None;
    let mut pending_preload_after_transition: Option<LoadTrackRequest> = None;
    let mut pending_myxer_plan_after_transition: Option<MyxerNativePlan> = None;
    let mut transition_elapsed_frames: u64 = 0;
    let mut transition_total_frames: u64 = 0;
    let mut out_hpf = StereoBiquad::identity();
    let mut in_lpf = StereoBiquad::identity();
    let mut out_vocal_duck = StereoBiquad::identity();
    let mut echo_bus = StereoEchoBus::new(output_sr as f32);
    let mut last_error: Option<String> = None;

    let emit = |ev: EngineEvent| {
        if let Some(cb) = &on_event {
            cb(ev);
        }
    };

    let sync_snapshot = |is_buffering: bool,
                             is_playing: bool,
                             active_deck_id: DeckId,
                             active_deck: &Option<LoadedDeck>,
                             is_transitioning: bool,
                             transition_elapsed_frames: u64,
                             transition_total_frames: u64,
                             dsp: &DspChain,
                             replay_gain_mode: ReplayGainMode,
                             playback_speed: f32,
                             transition_cfg: &TransitionConfig,
                             output_sr: u32,
                             output_device_id: &Option<String>,
                             stream: &Option<ActiveStream>,
                             last_error: &Option<String>,
                             exclusive_mode: bool,
                             exclusive_backend: &Option<String>,
                             exclusive_fallback_reason: &Option<String>| {
        let (track_id, pos, dur, codec, backend, src_sr, bps) = if let Some(d) = active_deck {
            let buffered_frames = stream
                .as_ref()
                .map(|s| (s.ring_prod.occupied_len() / 2) as u64)
                .unwrap_or(0);
            let heard_frames = d.position_frames_out.saturating_sub(buffered_frames);
            let pos_sec = heard_frames as f64 / output_sr.max(1) as f64;
            (
                Some(d.track_id.clone()),
                pos_sec,
                d.duration_secs,
                Some(d.decoder.info().codec.clone()),
                Some(d.decoder.info().backend),
                Some(d.decoder.info().sample_rate),
                d.decoder.info().bits_per_sample,
            )
        } else {
            (None, 0.0, 0.0, None, None, None, None)
        };

        let progress_pct = if is_transitioning && transition_total_frames > 0 {
            ((transition_elapsed_frames as f32 / transition_total_frames as f32) * 100.0)
                .clamp(0.0, 100.0)
        } else {
            0.0
        };

        let bit_perfect_active =
            dsp.bit_perfect && src_sr.map(|sr| sr == output_sr).unwrap_or(false);
        let exclusive_active = exclusive_mode
            && bit_perfect_active
            && exclusive_backend
                .as_deref()
                .is_some_and(|b| b != ExclusiveBackendKind::SharedFallback.label());

        let mut signal_chain = dsp.signal_chain_labels();
        if !dsp.bit_perfect && has_plugin_dsp.load(Ordering::Acquire) {
            if let Ok(chain) = plugin_dsp_chain.try_lock() {
                if chain.has_active_processors() {
                    for id in chain.processor_ids() {
                        signal_chain.push(format!("Plugin DSP ({id})"));
                    }
                }
            }
        }

        let snap = EngineStateSnapshot {
            available: true,
            is_playing,
            is_buffering,
            track_id,
            position_secs: pos,
            duration_secs: dur,
            active_deck: active_deck_id,
            is_transitioning,
            transition_progress_pct: progress_pct,
            volume: dsp.volume,
            muted: dsp.muted,
            playback_speed,
            bit_perfect: dsp.bit_perfect,
            bit_perfect_active,
            exclusive_mode,
            exclusive_active,
            exclusive_backend: exclusive_backend.clone(),
            exclusive_fallback_reason: exclusive_fallback_reason.clone(),
            codec,
            decoder_backend: backend,
            source_sample_rate: src_sr,
            output_sample_rate: output_sr,
            bits_per_sample: bps,
            output_device_id: output_device_id.clone(),
            output_device_name: stream.as_ref().map(|s| s.device_name.clone()),
            eq_enabled: dsp.eq.config().enabled,
            eq_preset: dsp.eq.config().preset.clone(),
            preamp_db: dsp.eq.config().preamp_db,
            replay_gain_mode,
            replay_gain_applied_db: dsp.replay_gain.applied_db,
            replay_gain_linear: dsp.replay_gain.linear_gain,
            replay_gain_clipping_prevented: dsp.replay_gain.clipping_prevented,
            karaoke_enabled: dsp.karaoke.config().enabled,
            vocal_attenuation: dsp.karaoke.config().attenuation,
            transition_mode: transition_cfg.mode,
            signal_chain,
            error: last_error.clone(),
        };

        if let Ok(mut guard) = shared_state.write() {
            *guard = snap;
        }
    };

    'engine_loop: loop {
        // Drain all pending commands without blocking if playing, or block briefly when idle.
        let mut next_cmd = if is_playing {
            rx.try_recv().ok()
        } else {
            rx.recv_timeout(Duration::from_millis(30)).ok()
        };

        while let Some(cmd) = next_cmd {
            let mut pending_load_and_play: Option<LoadTrackRequest> = None;
            match cmd {
                EngineCommand::Shutdown => break 'engine_loop,
                EngineCommand::LoadAndPlay(req) => {
                    pending_load_and_play = Some(req);
                }
                EngineCommand::CrossfadeToTrack(req) => {
                    pending_preload_after_transition = None;
                    pending_myxer_plan_after_transition = None;
                    if !is_playing
                        || active_deck.is_none()
                        || !req.crossfade_secs.is_finite()
                        || req.crossfade_secs <= 0.1
                    {
                        pending_load_and_play = Some(req.track);
                    } else {
                        // If a rapid second skip arrives mid-crossfade into a different track,
                        // promote the currently audible `next_deck` to `active_deck` first so we
                        // never jump back to the fading-out track!
                        if is_transitioning
                            && next_deck
                                .as_ref()
                                .is_some_and(|d| d.track_id != req.track.track_id)
                        {
                            if let Some(promoted) = next_deck.take() {
                                let matched = promoted.matched_loudness.clone();
                                if let Some(eff) = matched.effective_lufs {
                                    last_effective_lufs = Some(eff);
                                }
                                dsp.replay_gain = ReplayGainResult {
                                    mode: replay_gain_mode,
                                    applied_db: matched.applied_db,
                                    linear_gain: matched.linear_gain,
                                    peak: matched.peak,
                                    clipping_prevented: matched.clipping_prevented,
                                    has_tags: matched.has_measurement,
                                };
                                active_deck = Some(promoted);
                                active_deck_id = active_deck_id.opposite();
                            }
                            is_transitioning = false;
                            transition_plan = None;
                            active_myxer_plan = None;
                        }
                        let fast_path = next_deck
                            .as_ref()
                            .is_some_and(|d| d.track_id == req.track.track_id);
                        let ready = if fast_path {
                            true
                        } else {
                            match LoadedDeck::open(req.track, output_sr) {
                                Ok(mut deck) => {
                                    let anchor = active_deck
                                        .as_ref()
                                        .and_then(|d| d.matched_loudness.effective_lufs)
                                        .or(last_effective_lufs);
                                    deck.matched_loudness = resolve_matched_deck_loudness(
                                        deck.replay_gain.as_ref(),
                                        anchor,
                                        replay_gain_mode,
                                        0.0,
                                    );
                                    next_deck = Some(deck);
                                    true
                                }
                                Err(err) => {
                                    last_error = Some(err.clone());
                                    emit(EngineEvent::Error { message: err });
                                    false
                                }
                            }
                        };
                        if ready && next_deck.is_some() {
                            let fade_secs = req.crossfade_secs.clamp(0.3, 4.0);
                            is_transitioning = true;
                            transition_elapsed_frames = 0;
                            transition_total_frames =
                                ((fade_secs as f64) * output_sr as f64).round().max(1.0) as u64;
                            active_myxer_plan = None;
                            out_hpf.reset_state();
                            in_lpf.reset_state();
                            out_vocal_duck.reset_state();
                            echo_bus.reset();
                            transition_plan = Some(TransitionPlan {
                                mode: TransitionMode::AutoMix,
                                crossfade_secs: fade_secs,
                                outgoing_bpm: active_deck.as_ref().and_then(|d| d.bpm),
                                incoming_bpm: next_deck.as_ref().and_then(|d| d.bpm),
                                target_stretch_ratio: 1.0,
                                eq_sweep_enabled: req.eq_sweep,
                                outgoing_hpf_hz: 420.0,
                                incoming_lpf_start_hz: 900.0,
                                compatibility_score: 100,
                            });
                        }
                    }
                }
                EngineCommand::PreloadNext(req) => {
                    if is_transitioning {
                        // Never overwrite the active crossfade target deck mid-transition;
                        // stage `req` once `fade_done` promotes `next_deck` -> `active_deck`.
                        pending_preload_after_transition = Some(req);
                    } else {
                        let has_explicit_start = req
                            .start_position_secs
                            .is_some_and(|s| s.is_finite() && s > 0.0);
                        match LoadedDeck::open(req, output_sr) {
                            Ok(mut deck) => {
                                if !has_explicit_start {
                                    if let Some(ref myxer) = active_myxer_plan {
                                        if myxer.move_kind != "gapless_album"
                                            && myxer.cue_in_sec > 0.05
                                        {
                                            let _ = deck.seek(myxer.cue_in_sec, output_sr);
                                        }
                                    } else if matches!(
                                        transition_cfg.mode,
                                        TransitionMode::SmartCrossfade | TransitionMode::AutoMix
                                    ) {
                                        if let Some(env) = deck.sweet_fade {
                                            // Enforces < 0.35s cold-open guard (recommended_cue_in_sec == 0.0 when is_cold_open)
                                            let max_cue =
                                                (deck.duration_secs as f32 * 0.18).max(0.0);
                                            let cue_in = env.recommended_cue_in_sec.min(max_cue);
                                            if cue_in > 0.05 {
                                                let _ = deck.seek(cue_in as f64, output_sr);
                                            }
                                        }
                                    }
                                }
                                let anchor = active_deck
                                    .as_ref()
                                    .and_then(|d| d.matched_loudness.effective_lufs)
                                    .or(last_effective_lufs);
                                deck.matched_loudness = resolve_matched_deck_loudness(
                                    deck.replay_gain.as_ref(),
                                    anchor,
                                    replay_gain_mode,
                                    0.0,
                                );
                                next_deck = Some(deck);
                            }
                            Err(err) => {
                                tracing::warn!("Failed to preload next deck: {err}");
                            }
                        }
                    }
                }
                EngineCommand::Play => {
                    if active_deck.is_some() {
                        is_playing = true;
                        if let Some(s) = &stream {
                            s.playing_flag.store(true, Ordering::Release);
                        }
                    }
                }
                EngineCommand::Pause => {
                    is_playing = false;
                    if let Some(s) = &stream {
                        s.playing_flag.store(false, Ordering::Release);
                    }
                }
                EngineCommand::Stop => {
                    is_playing = false;
                    is_transitioning = false;
                    transition_plan = None;
                    active_myxer_plan = None;
                    pending_preload_after_transition = None;
                    pending_myxer_plan_after_transition = None;
                    out_vocal_duck.reset_state();
                    echo_bus.reset();
                    active_deck = None;
                    next_deck = None;
                    if has_plugin_dsp.load(Ordering::Acquire) {
                        if let Ok(mut chain) = plugin_dsp_chain.lock() {
                            chain.reset();
                        }
                    }
                    if let Some(s) = &stream {
                        s.playing_flag.store(false, Ordering::Release);
                        s.flush_flag.store(true, Ordering::Release);
                    }
                }
                EngineCommand::Seek(secs) => {
                    if let Some(deck) = active_deck.as_mut() {
                        if let Err(err) = deck.seek(secs, output_sr) {
                            last_error = Some(err.clone());
                            emit(EngineEvent::Error { message: err });
                        } else {
                            if has_plugin_dsp.load(Ordering::Acquire) {
                                if let Ok(mut chain) = plugin_dsp_chain.lock() {
                                    chain.reset();
                                }
                            }
                            if let Some(s) = &stream {
                                s.flush_flag.store(true, Ordering::Release);
                            }
                        }
                    }
                }
                EngineCommand::SetVolume(vol) => {
                    dsp.volume = vol.clamp(0.0, 1.0);
                }
                EngineCommand::SetMuted(m) => {
                    dsp.muted = m;
                }
                EngineCommand::SetPlaybackSpeed(spd) => {
                    playback_speed = spd.clamp(0.5, 2.0);
                }
                EngineCommand::SetEq(eq) => {
                    dsp.eq.update(eq);
                }
                EngineCommand::SetReplayGainMode(mode) => {
                    replay_gain_mode = mode;
                    if let Some(deck) = active_deck.as_mut() {
                        let matched = resolve_matched_deck_loudness(
                            deck.replay_gain.as_ref(),
                            None,
                            replay_gain_mode,
                            0.0,
                        );
                        last_effective_lufs = matched.effective_lufs;
                        deck.matched_loudness = matched.clone();
                        dsp.replay_gain = ReplayGainResult {
                            mode: replay_gain_mode,
                            applied_db: matched.applied_db,
                            linear_gain: matched.linear_gain,
                            peak: matched.peak,
                            clipping_prevented: matched.clipping_prevented,
                            has_tags: matched.has_measurement,
                        };
                    } else {
                        dsp.replay_gain = ReplayGainResult::compute(None, replay_gain_mode);
                    }
                    if let Some(next) = next_deck.as_mut() {
                        next.matched_loudness = resolve_matched_deck_loudness(
                            next.replay_gain.as_ref(),
                            last_effective_lufs,
                            replay_gain_mode,
                            0.0,
                        );
                    }
                }
                EngineCommand::SetKaraoke(k) => {
                    dsp.karaoke.update(k);
                }
                EngineCommand::SetTransition(cfg) => {
                    transition_cfg = cfg;
                }
                EngineCommand::SetMyxerPlan(plan) => {
                    let sanitized = plan.map(MyxerNativePlan::sanitized);
                    if is_transitioning {
                        pending_myxer_plan_after_transition = sanitized;
                    } else {
                        active_myxer_plan = sanitized;
                        if let (Some(ref myxer), Some(nd)) =
                            (active_myxer_plan.as_ref(), next_deck.as_mut())
                        {
                            if myxer.move_kind != "gapless_album"
                                && myxer.cue_in_sec > 0.05
                                && nd.position_secs(output_sr) < 0.05
                            {
                                let _ = nd.seek(myxer.cue_in_sec, output_sr);
                            }
                        }
                    }
                }
                EngineCommand::SetBitPerfect(bp) => {
                    dsp.bit_perfect = bp;
                    if bp && !headless {
                        if let Some(src_sr) =
                            active_deck.as_ref().map(|d| d.decoder.info().sample_rate)
                        {
                            if src_sr != output_sr {
                                if let Ok(new_stream) =
                                    open_cpal_stream(output_device_id.as_deref(), Some(src_sr))
                                {
                                    #[cfg(target_os = "linux")]
                                    let mut new_stream = new_stream;
                                    let prev_sr = output_sr;
                                    output_sr = new_stream.sample_rate;
                                    retune_decks_and_dsp_for_output_sr(
                                        prev_sr,
                                        output_sr,
                                        &mut dsp,
                                        &mut echo_bus,
                                        &plugin_dsp_chain,
                                        &mut active_deck,
                                        &mut next_deck,
                                        is_transitioning,
                                        &mut transition_elapsed_frames,
                                        &mut transition_total_frames,
                                    );
                                    #[cfg(target_os = "linux")]
                                    if let Some(ref sink) = selected_linux_pulse_sink {
                                        new_stream.device_name =
                                            resolve_linux_pulse_sink_label(sink);
                                        spawn_linux_pulse_sink_move_retries(
                                            sink.clone(),
                                            &[40, 150],
                                        );
                                    }
                                    new_stream.playing_flag.store(is_playing, Ordering::Release);
                                    stream = Some(new_stream);
                                }
                            }
                        }
                    }
                }
                EngineCommand::SetExclusiveMode(ex) => {
                    exclusive_mode = ex;
                    if ex {
                        dsp.bit_perfect = true;
                        let src_sr = active_deck.as_ref().map(|d| d.decoder.info().sample_rate);
                        drop(exclusive_guard.take());
                        let mut guard = negotiate_exclusive_session(
                            output_device_id.as_deref(),
                            src_sr,
                            headless,
                        );
                        if !headless && guard.is_exclusive_locked() {
                            if let Some(sr) = src_sr {
                                if sr != output_sr {
                                    match open_cpal_stream(output_device_id.as_deref(), Some(sr)) {
                                        Ok(new_stream) => {
                                            #[cfg(target_os = "linux")]
                                            let mut new_stream = new_stream;
                                            let prev_sr = output_sr;
                                            output_sr = new_stream.sample_rate;
                                            retune_decks_and_dsp_for_output_sr(
                                                prev_sr,
                                                output_sr,
                                                &mut dsp,
                                                &mut echo_bus,
                                                &plugin_dsp_chain,
                                                &mut active_deck,
                                                &mut next_deck,
                                                is_transitioning,
                                                &mut transition_elapsed_frames,
                                                &mut transition_total_frames,
                                            );
                                            #[cfg(target_os = "linux")]
                                            if let Some(ref sink) = selected_linux_pulse_sink {
                                                new_stream.device_name =
                                                    resolve_linux_pulse_sink_label(sink);
                                                spawn_linux_pulse_sink_move_retries(
                                                    sink.clone(),
                                                    &[40, 150],
                                                );
                                            }
                                            new_stream
                                                .playing_flag
                                                .store(is_playing, Ordering::Release);
                                            stream = Some(new_stream);
                                        }
                                        Err(err) => {
                                            guard.downgrade_to_shared_fallback(format!(
                                                "Device busy or rate {sr} Hz unsupported; using Shared Fallback ({err})"
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                        exclusive_backend = Some(guard.negotiation().backend_label.clone());
                        exclusive_fallback_reason = guard.negotiation().fallback_reason.clone();
                        exclusive_guard = Some(guard);
                    } else {
                        exclusive_guard = None;
                        exclusive_backend = None;
                        exclusive_fallback_reason = None;
                    }
                }
                EngineCommand::SetOutputDevice(dev_id) => {
                    let normalized_dev_id = dev_id
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    output_device_id = normalized_dev_id;

                    #[cfg(target_os = "linux")]
                    let handled_linux_pulse_in_place = if !exclusive_mode && stream.is_some() {
                        if let Some(raw_sink) = output_device_id
                            .as_deref()
                            .and_then(|id| id.strip_prefix("pulse-sink:"))
                        {
                            let sink = raw_sink.trim().to_string();
                            if !sink.is_empty() {
                                selected_linux_pulse_sink = Some(sink.clone());
                                if let Some(s) = stream.as_mut() {
                                    s.device_name = resolve_linux_pulse_sink_label(&sink);
                                }
                                spawn_linux_pulse_sink_move_retries(sink, &[0, 40]);
                                true
                            } else {
                                false
                            }
                        } else if output_device_id.is_none() {
                            selected_linux_pulse_sink = None;
                            if let Some(s) = stream.as_mut() {
                                s.device_name = resolve_linux_default_output_label();
                            }
                            std::thread::spawn(|| {
                                if let Some(def) = get_linux_default_pulse_sink() {
                                    move_emify_pulse_streams_to_sink(&def);
                                }
                            });
                            true
                        } else {
                            selected_linux_pulse_sink = None;
                            false
                        }
                    } else {
                        selected_linux_pulse_sink = output_device_id
                            .as_deref()
                            .and_then(|id| id.strip_prefix("pulse-sink:"))
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string);
                        false
                    };

                    #[cfg(not(target_os = "linux"))]
                    let handled_linux_pulse_in_place = false;

                    if !handled_linux_pulse_in_place {
                        if exclusive_mode {
                            let src_sr =
                                active_deck.as_ref().map(|d| d.decoder.info().sample_rate);
                            drop(exclusive_guard.take());
                            let guard = negotiate_exclusive_session(
                                output_device_id.as_deref(),
                                src_sr,
                                headless,
                            );
                            exclusive_backend = Some(guard.negotiation().backend_label.clone());
                            exclusive_fallback_reason =
                                guard.negotiation().fallback_reason.clone();
                            exclusive_guard = Some(guard);
                        }
                        if !headless {
                            let pref_sr = if dsp.bit_perfect {
                                active_deck.as_ref().map(|d| d.decoder.info().sample_rate)
                            } else {
                                None
                            };
                            match open_cpal_stream(output_device_id.as_deref(), pref_sr) {
                                Ok(new_stream) => {
                                    #[cfg(target_os = "linux")]
                                    let mut new_stream = new_stream;
                                    let prev_sr = output_sr;
                                    output_sr = new_stream.sample_rate;
                                    retune_decks_and_dsp_for_output_sr(
                                        prev_sr,
                                        output_sr,
                                        &mut dsp,
                                        &mut echo_bus,
                                        &plugin_dsp_chain,
                                        &mut active_deck,
                                        &mut next_deck,
                                        is_transitioning,
                                        &mut transition_elapsed_frames,
                                        &mut transition_total_frames,
                                    );
                                    #[cfg(target_os = "linux")]
                                    if let Some(ref sink) = selected_linux_pulse_sink {
                                        new_stream.device_name =
                                            resolve_linux_pulse_sink_label(sink);
                                        spawn_linux_pulse_sink_move_retries(
                                            sink.clone(),
                                            &[40, 150],
                                        );
                                    }
                                    new_stream
                                        .playing_flag
                                        .store(is_playing, Ordering::Release);
                                    stream = Some(new_stream);
                                }
                                Err(err) => {
                                    if exclusive_mode {
                                        let reason = format!(
                                            "Selected output device unavailable; using Shared Fallback ({err})"
                                        );
                                        if let Some(guard) = exclusive_guard.as_mut() {
                                            guard.downgrade_to_shared_fallback(reason.clone());
                                        }
                                        exclusive_backend = Some(
                                            ExclusiveBackendKind::SharedFallback
                                                .label()
                                                .to_string(),
                                        );
                                        exclusive_fallback_reason = Some(reason);
                                    }
                                    last_error = Some(err.clone());
                                    emit(EngineEvent::Error { message: err });
                                }
                            }
                        }
                    }
                }
            }

            if let Some(req) = pending_load_and_play {
                last_error = None;
                is_transitioning = false;
                transition_plan = None;
                active_myxer_plan = None;
                pending_preload_after_transition = None;
                pending_myxer_plan_after_transition = None;
                out_vocal_duck.reset_state();
                echo_bus.reset();
                next_deck = None;
                let autoplay = req.autoplay;

                sync_snapshot(
                    true,
                    is_playing,
                    active_deck_id,
                    &active_deck,
                    is_transitioning,
                    transition_elapsed_frames,
                    transition_total_frames,
                    &dsp,
                    replay_gain_mode,
                    playback_speed,
                    &transition_cfg,
                    output_sr,
                    &output_device_id,
                    &stream,
                    &last_error,
                    exclusive_mode,
                    &exclusive_backend,
                    &exclusive_fallback_reason,
                );

                let deck_initial_sr = output_sr;
                match LoadedDeck::open(req, deck_initial_sr) {
                    Ok(mut deck) => {
                        let matched = resolve_matched_deck_loudness(
                            deck.replay_gain.as_ref(),
                            last_effective_lufs,
                            replay_gain_mode,
                            0.0,
                        );
                        if let Some(eff) = matched.effective_lufs {
                            last_effective_lufs = Some(eff);
                        }
                        deck.matched_loudness = matched.clone();
                        dsp.replay_gain = ReplayGainResult {
                            mode: replay_gain_mode,
                            applied_db: matched.applied_db,
                            linear_gain: matched.linear_gain,
                            peak: matched.peak,
                            clipping_prevented: matched.clipping_prevented,
                            has_tags: matched.has_measurement,
                        };
                        dsp.untagged_normalizer.reset();
                        // If output stream failed to open at startup (e.g. Windows WASAPI device not ready), retry now
                        if !headless && stream.is_none() {
                            match open_cpal_stream(output_device_id.as_deref(), None) {
                                Ok(new_stream) => {
                                    #[cfg(target_os = "linux")]
                                    let mut new_stream = new_stream;
                                    let prev_sr = output_sr;
                                    output_sr = new_stream.sample_rate;
                                    retune_decks_and_dsp_for_output_sr(
                                        prev_sr,
                                        output_sr,
                                        &mut dsp,
                                        &mut echo_bus,
                                        &plugin_dsp_chain,
                                        &mut active_deck,
                                        &mut next_deck,
                                        is_transitioning,
                                        &mut transition_elapsed_frames,
                                        &mut transition_total_frames,
                                    );
                                    #[cfg(target_os = "linux")]
                                    if let Some(ref sink) = selected_linux_pulse_sink {
                                        new_stream.device_name =
                                            resolve_linux_pulse_sink_label(sink);
                                        spawn_linux_pulse_sink_move_retries(
                                            sink.clone(),
                                            &[40, 150],
                                        );
                                    }
                                    stream = Some(new_stream);
                                }
                                Err(err) => {
                                    last_error = Some(err.clone());
                                    is_playing = false;
                                    emit(EngineEvent::Error { message: err });
                                    next_cmd = rx.try_recv().ok();
                                    continue;
                                }
                            }
                        }
                        let src_sr = deck.decoder.info().sample_rate;
                        if exclusive_mode {
                            drop(exclusive_guard.take());
                            let guard = negotiate_exclusive_session(
                                output_device_id.as_deref(),
                                Some(src_sr),
                                headless,
                            );
                            exclusive_backend =
                                Some(guard.negotiation().backend_label.clone());
                            exclusive_fallback_reason =
                                guard.negotiation().fallback_reason.clone();
                            exclusive_guard = Some(guard);
                        }
                        // In Bit-Perfect mode, re-open cpal at the track's exact native sample rate!
                        if dsp.bit_perfect && !headless && src_sr != output_sr {
                            match open_cpal_stream(output_device_id.as_deref(), Some(src_sr)) {
                                Ok(new_stream) => {
                                    #[cfg(target_os = "linux")]
                                    let mut new_stream = new_stream;
                                    let prev_sr = output_sr;
                                    output_sr = new_stream.sample_rate;
                                    retune_decks_and_dsp_for_output_sr(
                                        prev_sr,
                                        output_sr,
                                        &mut dsp,
                                        &mut echo_bus,
                                        &plugin_dsp_chain,
                                        &mut active_deck,
                                        &mut next_deck,
                                        is_transitioning,
                                        &mut transition_elapsed_frames,
                                        &mut transition_total_frames,
                                    );
                                    #[cfg(target_os = "linux")]
                                    if let Some(ref sink) = selected_linux_pulse_sink {
                                        new_stream.device_name =
                                            resolve_linux_pulse_sink_label(sink);
                                        spawn_linux_pulse_sink_move_retries(
                                            sink.clone(),
                                            &[40, 150],
                                        );
                                    }
                                    stream = Some(new_stream);
                                }
                                Err(err) if exclusive_mode => {
                                    let reason = format!(
                                        "Device busy or rate {src_sr} Hz unsupported; using Shared Fallback ({err})"
                                    );
                                    if let Some(guard) = exclusive_guard.as_mut() {
                                        guard.downgrade_to_shared_fallback(reason.clone());
                                    }
                                    exclusive_backend = Some(
                                        ExclusiveBackendKind::SharedFallback
                                            .label()
                                            .to_string(),
                                    );
                                    exclusive_fallback_reason = Some(reason);
                                }
                                Err(_) => {}
                            }
                        }
                        deck.retune_output_sample_rate(deck_initial_sr, output_sr);
                        if let Some(s) = &stream {
                            s.flush_flag.store(true, Ordering::Release);
                            s.playing_flag.store(autoplay, Ordering::Release);
                        }
                        if has_plugin_dsp.load(Ordering::Acquire) {
                            if let Ok(mut chain) = plugin_dsp_chain.lock() {
                                chain.reset();
                            }
                        }
                        active_deck = Some(deck);
                        is_playing = autoplay;
                    }
                    Err(err) => {
                        last_error = Some(err.clone());
                        is_playing = false;
                        if let Some(s) = &stream {
                            s.playing_flag.store(false, Ordering::Release);
                        }
                        emit(EngineEvent::Error { message: err });
                    }
                }
            }
            next_cmd = rx.try_recv().ok();
        }

        // Produce audio frames into ring buffer when playing
        if is_playing {
            let chunk_frames: usize = 1024;
            let has_room = match &stream {
                Some(s) => s.ring_prod.vacant_len() >= chunk_frames * 2,
                None => true, // Headless mode drains immediately
            };

            if has_room {
                if let Some(deck) = active_deck.as_mut() {
                    // Check if we should begin a Myxer v3 or SmartCrossfade / AutoMix transition into next_deck
                    if !is_transitioning && next_deck.is_some() {
                        if let Some(ref myxer_plan) = active_myxer_plan {
                            if myxer_plan.move_kind != "gapless_album" {
                                let fade_secs = if myxer_plan.crossfade_secs > 0.05 {
                                    myxer_plan.crossfade_secs.min(20.0)
                                } else {
                                    0.05
                                };
                                let pos_secs = deck.position_secs(output_sr);
                                let trigger_by_mix_out = myxer_plan
                                    .mix_out_sec
                                    .is_some_and(|mo| pos_secs >= mo);
                                let trigger_by_rem = deck
                                    .remaining_secs(output_sr)
                                    .is_some_and(|rem| rem <= fade_secs as f64);
                                if trigger_by_mix_out || trigger_by_rem {
                                    is_transitioning = true;
                                    transition_elapsed_frames = 0;
                                    transition_total_frames = ((fade_secs as f64)
                                        * output_sr as f64)
                                        .round()
                                        .max(1.0)
                                        as u64;
                                    out_hpf.reset_state();
                                    in_lpf.reset_state();
                                    out_vocal_duck.reset_state();
                                    echo_bus.reset();
                                    transition_plan = Some(TransitionPlan {
                                        mode: TransitionMode::AutoMix,
                                        crossfade_secs: fade_secs,
                                        outgoing_bpm: deck.bpm,
                                        incoming_bpm: next_deck.as_ref().and_then(|n| n.bpm),
                                        target_stretch_ratio: myxer_plan.initial_playback_rate,
                                        eq_sweep_enabled: myxer_plan.move_kind != "hard_cut",
                                        outgoing_hpf_hz: 420.0,
                                        incoming_lpf_start_hz: 900.0,
                                        compatibility_score: 100,
                                    });
                                }
                            }
                        } else if matches!(
                            transition_cfg.mode,
                            TransitionMode::SmartCrossfade | TransitionMode::AutoMix
                        ) {
                            let plan = TransitionPlan::compute(
                                transition_cfg.mode,
                                deck.bpm,
                                next_deck.as_ref().and_then(|n| n.bpm),
                            );
                            let fade_secs = if transition_cfg.crossfade_secs > 0.5 {
                                transition_cfg.crossfade_secs.min(12.0)
                            } else {
                                plan.crossfade_secs
                            };
                            if let Some(rem) = deck.remaining_secs(output_sr) {
                                if rem <= fade_secs as f64 && fade_secs > 0.2 {
                                    is_transitioning = true;
                                    transition_elapsed_frames = 0;
                                    transition_total_frames =
                                        ((fade_secs as f64) * output_sr as f64) as u64;
                                    out_hpf.reset_state();
                                    in_lpf.reset_state();
                                    out_vocal_duck.reset_state();
                                    echo_bus.reset();
                                    transition_plan = Some(plan);
                                }
                            }
                        }
                    }

                    let mut out_pcm =
                        deck.pull_resampled_stereo(output_sr, playback_speed, chunk_frames);
                    let deck_out_gain = if dsp.bit_perfect || replay_gain_mode == ReplayGainMode::Off {
                        1.0
                    } else {
                        deck.matched_loudness.linear_gain
                    };

                    // Mix incoming deck if transitioning, applying independent per-deck static
                    // loudness gains BEFORE summing so loud/quiet tracks match from frame 0.
                    if is_transitioning {
                        if let (Some(incoming), Some(plan)) =
                            (next_deck.as_mut(), transition_plan.as_ref())
                        {
                            let deck_in_gain =
                                if dsp.bit_perfect || replay_gain_mode == ReplayGainMode::Off {
                                    1.0
                                } else {
                                    incoming.matched_loudness.linear_gain
                                };
                            let t_chunk = (transition_elapsed_frames as f32
                                / transition_total_frames.max(1) as f32)
                                .clamp(0.0, 1.0);
                            let in_speed = if let Some(ref myxer) = active_myxer_plan {
                                let rate = myxer.initial_playback_rate
                                    + (1.0 - myxer.initial_playback_rate) * t_chunk;
                                playback_speed * rate
                            } else {
                                playback_speed * plan.target_stretch_ratio
                            };
                            let in_frames_needed = (out_pcm.len() / 2).max(chunk_frames);
                            let in_pcm =
                                incoming.pull_resampled_stereo(output_sr, in_speed, in_frames_needed);

                            let frames = (out_pcm.len() / 2).max(in_pcm.len() / 2);
                            out_pcm.resize(frames * 2, 0.0);

                            let vocal_duck_db = active_myxer_plan
                                .as_ref()
                                .map(|m| m.vocal_duck_db)
                                .unwrap_or(0.0);
                            let vocal_duck_active = vocal_duck_db > 0.5;
                            let echo_params = active_myxer_plan
                                .as_ref()
                                .filter(|m| m.is_echo_enabled())
                                .map(|m| {
                                    let delay_samples = ((m.echo_delay_sec as f64)
                                        * (output_sr as f64))
                                        .round()
                                        as usize;
                                    (delay_samples, m.echo_feedback)
                                });

                            for f in 0..frames {
                                let t = (transition_elapsed_frames as f32
                                    / transition_total_frames.max(1) as f32)
                                    .clamp(0.0, 1.0);
                                let gain_out = (t * FRAC_PI_2).cos() * deck_out_gain;
                                let gain_in = (t * FRAC_PI_2).sin() * deck_in_gain;

                                let (mut ol, mut or) = (out_pcm[f * 2], out_pcm[f * 2 + 1]);
                                let (mut il, mut ir) = if f * 2 + 1 < in_pcm.len() {
                                    (in_pcm[f * 2], in_pcm[f * 2 + 1])
                                } else {
                                    (0.0, 0.0)
                                };

                                if f % 64 == 0 {
                                    if plan.eq_sweep_enabled {
                                        let hpf_hz = if let Some(ref myxer) = active_myxer_plan {
                                            let b = myxer.bass_swap_at_fraction;
                                            let swap_lo = (b - 0.18).max(0.0);
                                            let swap_hi = (b + 0.18).min(1.0);
                                            let u = ((t - swap_lo) / (swap_hi - swap_lo).max(0.05))
                                                .clamp(0.0, 1.0);
                                            let smooth_u = u * u * (3.0 - 2.0 * u);
                                            20.0 + (plan.outgoing_hpf_hz - 20.0) * smooth_u
                                        } else {
                                            20.0 + (plan.outgoing_hpf_hz - 20.0) * t
                                        };
                                        let lpf_hz = plan.incoming_lpf_start_hz
                                            + (20_000.0 - plan.incoming_lpf_start_hz) * t;
                                        out_hpf.set_highpass(output_sr as f32, hpf_hz, 0.707);
                                        in_lpf.set_lowpass(output_sr as f32, lpf_hz, 0.707);
                                    }
                                    if vocal_duck_active {
                                        let duck = vocal_duck_db * (t * 1.5).clamp(0.0, 1.0);
                                        out_vocal_duck.set_peaking(
                                            output_sr as f32,
                                            1200.0,
                                            0.9,
                                            -duck,
                                        );
                                    }
                                }
                                if plan.eq_sweep_enabled {
                                    (ol, or) = out_hpf.process_stereo(ol, or);
                                    (il, ir) = in_lpf.process_stereo(il, ir);
                                }
                                if vocal_duck_active {
                                    (ol, or) = out_vocal_duck.process_stereo(ol, or);
                                }

                                let (echo_l, echo_r) =
                                    if let Some((delay_samples, feedback)) = echo_params {
                                        let send_gain = (t * 1.2).min(1.0)
                                            * (1.0 - t * 0.5)
                                            * 0.55
                                            * deck_out_gain;
                                        echo_bus.process_stereo(
                                            ol,
                                            or,
                                            send_gain,
                                            delay_samples,
                                            feedback,
                                        )
                                    } else {
                                        (0.0, 0.0)
                                    };

                                out_pcm[f * 2] = ol * gain_out + il * gain_in + echo_l;
                                out_pcm[f * 2 + 1] = or * gain_out + ir * gain_in + echo_r;
                                transition_elapsed_frames += 1;
                            }
                        }
                    } else if (deck_out_gain - 1.0).abs() > 1e-4 {
                        for s in out_pcm.iter_mut() {
                            *s *= deck_out_gain;
                        }
                    }

                    if !out_pcm.is_empty() {
                        dsp.process_interleaved(&mut out_pcm);
                        // Fast-path: skip mutex acquisition entirely when no modular DSP plugins are registered.
                        if !dsp.bit_perfect && has_plugin_dsp.load(Ordering::Acquire) {
                            if let Ok(mut chain) = plugin_dsp_chain.lock() {
                                if chain.has_active_processors() {
                                    chain.process_interleaved(&mut out_pcm);
                                }
                            }
                        }
                        let bins = spectrum.push_interleaved(&out_pcm);
                        if let Ok(mut guard) = shared_fft.try_write() {
                            *guard = bins;
                        }
                        if let Some(s) = &mut stream {
                            let _ = s.ring_prod.push_slice(&out_pcm);
                        }
                    }

                    // Check if active deck ended or crossfade finished
                    let fade_done = is_transitioning
                        && transition_elapsed_frames >= transition_total_frames;
                    let active_done = deck.eof && deck.pending_pcm.is_empty();

                    if fade_done || active_done {
                        let finished_id = deck.track_id.clone();
                        if let Some(promoted) = next_deck.take() {
                            let next_id = promoted.track_id.clone();
                            let matched = promoted.matched_loudness.clone();
                            if let Some(eff) = matched.effective_lufs {
                                last_effective_lufs = Some(eff);
                            }
                            dsp.replay_gain = ReplayGainResult {
                                mode: replay_gain_mode,
                                applied_db: matched.applied_db,
                                linear_gain: matched.linear_gain,
                                peak: matched.peak,
                                clipping_prevented: matched.clipping_prevented,
                                has_tags: matched.has_measurement,
                            };
                            dsp.untagged_normalizer.reset();
                            active_deck = Some(promoted);
                            active_deck_id = active_deck_id.opposite();
                            is_transitioning = false;
                            transition_plan = None;
                            active_myxer_plan = pending_myxer_plan_after_transition.take();
                            out_vocal_duck.reset_state();
                            echo_bus.reset();
                            emit(EngineEvent::TrackAdvanced {
                                from_track_id: finished_id,
                                to_track_id: next_id.clone(),
                            });
                            if let Some(deferred_req) = pending_preload_after_transition.take() {
                                if deferred_req.track_id != next_id {
                                    let has_explicit_start = deferred_req
                                        .start_position_secs
                                        .is_some_and(|s| s.is_finite() && s > 0.0);
                                    match LoadedDeck::open(deferred_req, output_sr) {
                                        Ok(mut deferred_deck) => {
                                            if !has_explicit_start {
                                                if let Some(ref myxer) = active_myxer_plan {
                                                    if myxer.move_kind != "gapless_album"
                                                        && myxer.cue_in_sec > 0.05
                                                    {
                                                        let _ = deferred_deck
                                                            .seek(myxer.cue_in_sec, output_sr);
                                                    }
                                                }
                                            }
                                            let anchor = active_deck
                                                .as_ref()
                                                .and_then(|d| d.matched_loudness.effective_lufs)
                                                .or(last_effective_lufs);
                                            deferred_deck.matched_loudness =
                                                resolve_matched_deck_loudness(
                                                    deferred_deck.replay_gain.as_ref(),
                                                    anchor,
                                                    replay_gain_mode,
                                                    0.0,
                                                );
                                            next_deck = Some(deferred_deck);
                                        }
                                        Err(err) => {
                                            tracing::warn!(
                                                "Failed to open deferred preload next deck: {err}"
                                            );
                                        }
                                    }
                                }
                            }
                        } else if active_done {
                            // Wait for ring buffer to finish draining before firing TrackEnded
                            let remaining_buffered = stream
                                .as_ref()
                                .map(|s| s.ring_prod.occupied_len())
                                .unwrap_or(0);
                            if remaining_buffered < 256 {
                                is_playing = false;
                                is_transitioning = false;
                                if let Some(s) = &stream {
                                    s.playing_flag.store(false, Ordering::Release);
                                }
                                emit(EngineEvent::TrackEnded {
                                    track_id: finished_id,
                                });
                            }
                        }
                    }
                } else {
                    is_playing = false;
                }
            } else {
                let decayed = spectrum.decay();
                if let Ok(mut guard) = shared_fft.try_write() {
                    *guard = decayed;
                }
                thread::sleep(Duration::from_millis(8));
            }

            if headless {
                thread::sleep(Duration::from_millis(5));
            }
        }

        sync_snapshot(
            false,
            is_playing,
            active_deck_id,
            &active_deck,
            is_transitioning,
            transition_elapsed_frames,
            transition_total_frames,
            &dsp,
            replay_gain_mode,
            playback_speed,
            &transition_cfg,
            output_sr,
            &output_device_id,
            &stream,
            &last_error,
            exclusive_mode,
            &exclusive_backend,
            &exclusive_fallback_reason,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;
    use std::io::Write;
    use tempfile::NamedTempFile;

    fn make_wav(duration_secs: f32) -> NamedTempFile {
        let sr: u32 = 44_100;
        let mut tmp = NamedTempFile::with_suffix(".wav").unwrap();
        let num_frames = (sr as f32 * duration_secs) as u32;
        let data_size = num_frames * 4;
        tmp.write_all(b"RIFF").unwrap();
        tmp.write_all(&(36 + data_size).to_le_bytes()).unwrap();
        tmp.write_all(b"WAVEfmt ").unwrap();
        tmp.write_all(&16u32.to_le_bytes()).unwrap();
        tmp.write_all(&1u16.to_le_bytes()).unwrap();
        tmp.write_all(&2u16.to_le_bytes()).unwrap();
        tmp.write_all(&sr.to_le_bytes()).unwrap();
        tmp.write_all(&(sr * 4).to_le_bytes()).unwrap();
        tmp.write_all(&4u16.to_le_bytes()).unwrap();
        tmp.write_all(&16u16.to_le_bytes()).unwrap();
        tmp.write_all(b"data").unwrap();
        tmp.write_all(&data_size.to_le_bytes()).unwrap();
        for i in 0..num_frames {
            let s = (0.3 * (2.0 * PI * 440.0 * i as f32 / sr as f32).sin() * 32767.0) as i16;
            tmp.write_all(&s.to_le_bytes()).unwrap();
            tmp.write_all(&s.to_le_bytes()).unwrap();
        }
        tmp.flush().unwrap();
        tmp
    }

    #[test]
    fn headless_engine_plays_gaplessly_and_emits_track_advanced() {
        let wav1 = make_wav(0.15);
        let wav2 = make_wav(0.15);

        let advanced = Arc::new(AtomicBool::new(false));
        let ended = Arc::new(AtomicBool::new(false));
        let adv_clone = Arc::clone(&advanced);
        let end_clone = Arc::clone(&ended);

        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| match ev {
            EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } => {
                if from_track_id == "t1" && to_track_id == "t2" {
                    adv_clone.store(true, Ordering::SeqCst);
                }
            }
            EngineEvent::TrackEnded { track_id } => {
                if track_id == "t2" {
                    end_clone.store(true, Ordering::SeqCst);
                }
            }
            _ => {}
        })));

        engine.set_transition(TransitionConfig {
            mode: TransitionMode::Gapless,
            crossfade_secs: 0.0,
        });

        engine.load_and_play(LoadTrackRequest {
            track_id: "t1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.15),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: true,
        });

        engine.preload_next(LoadTrackRequest {
            track_id: "t2".into(),
            uri: wav2.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.15),
            start_position_secs: None,
            bpm: Some(122.0),
            replay_gain: None,
            autoplay: false,
        });

        for _ in 0..80 {
            if advanced.load(Ordering::SeqCst) && ended.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        assert!(
            advanced.load(Ordering::SeqCst),
            "expected gapless TrackAdvanced from t1 -> t2"
        );
        assert!(ended.load(Ordering::SeqCst), "expected TrackEnded for t2");
        assert_eq!(engine.get_state().active_deck, DeckId::B);
    }

    #[test]
    fn headless_engine_wires_plugin_dsp_chain_and_clears_cleanly() {
        use std::sync::atomic::AtomicUsize;

        struct SpyProcessor {
            id: &'static str,
            prepared_sr: Arc<AtomicUsize>,
            calls: Arc<AtomicUsize>,
            samples_processed: Arc<AtomicUsize>,
            resets: Arc<AtomicUsize>,
        }

        impl DspProcessor for SpyProcessor {
            fn id(&self) -> &'static str {
                self.id
            }

            fn prepare(&mut self, sample_rate: u32, _channels: u16) {
                self.prepared_sr
                    .store(sample_rate as usize, Ordering::SeqCst);
            }

            fn process_interleaved(&mut self, samples: &mut [f32]) {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.samples_processed
                    .fetch_add(samples.len(), Ordering::SeqCst);
                for s in samples.iter_mut() {
                    *s *= 0.5;
                }
            }

            fn reset(&mut self) {
                self.resets.fetch_add(1, Ordering::SeqCst);
            }
        }

        let wav = make_wav(0.18);
        let ended = Arc::new(AtomicBool::new(false));
        let ended_clone = Arc::clone(&ended);

        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackEnded { track_id } = ev {
                if track_id == "dsp-test" {
                    ended_clone.store(true, Ordering::SeqCst);
                }
            }
        })));

        assert!(engine.dsp_processor_ids().is_empty());

        let prepared_sr = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let samples_processed = Arc::new(AtomicUsize::new(0));
        let resets = Arc::new(AtomicUsize::new(0));

        engine.register_dsp_processor(Box::new(SpyProcessor {
            id: "test.gain_half",
            prepared_sr: Arc::clone(&prepared_sr),
            calls: Arc::clone(&calls),
            samples_processed: Arc::clone(&samples_processed),
            resets: Arc::clone(&resets),
        }));

        assert_eq!(engine.dsp_processor_ids(), vec!["test.gain_half"]);
        assert_eq!(prepared_sr.load(Ordering::SeqCst), 48_000);

        engine.load_and_play(LoadTrackRequest {
            track_id: "dsp-test".into(),
            uri: wav.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.18),
            start_position_secs: None,
            bpm: None,
            replay_gain: None,
            autoplay: true,
        });

        for _ in 0..80 {
            if ended.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        assert!(ended.load(Ordering::SeqCst), "expected track to finish");
        assert!(
            calls.load(Ordering::SeqCst) > 0,
            "expected registered DspProcessor::process_interleaved to be invoked"
        );
        assert!(
            samples_processed.load(Ordering::SeqCst) > 0,
            "expected non-zero samples processed by plugin DSP chain"
        );
        assert!(
            resets.load(Ordering::SeqCst) >= 1,
            "expected reset() on track load"
        );
        assert!(
            engine
                .get_state()
                .signal_chain
                .iter()
                .any(|s| s.contains("test.gain_half")),
            "expected signal_chain to include registered plugin DSP ID"
        );

        let calls_before_clear = calls.load(Ordering::SeqCst);
        engine.clear_dsp_processors();
        assert!(engine.dsp_processor_ids().is_empty());

        // Play again after clearing — cleared processor must no longer be invoked
        let ended_second = Arc::new(AtomicBool::new(false));
        let wav2 = make_wav(0.12);
        engine.load_and_play(LoadTrackRequest {
            track_id: "dsp-test-2".into(),
            uri: wav2.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.12),
            start_position_secs: None,
            bpm: None,
            replay_gain: None,
            autoplay: true,
        });
        for _ in 0..40 {
            if !engine.get_state().is_playing && engine.get_state().track_id.as_deref() == Some("dsp-test-2") {
                ended_second.store(true, Ordering::SeqCst);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            calls_before_clear,
            "cleared DSP processor should not be invoked on subsequent playback"
        );
    }

    #[test]
    fn headless_engine_reports_shared_fallback_telemetry_for_exclusive_mode() {
        let engine = NativeAudioEngine::new_headless(None);
        engine.set_exclusive_mode(true);

        let mut snap = engine.get_state();
        for _ in 0..40 {
            snap = engine.get_state();
            if snap.exclusive_mode && snap.exclusive_backend.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        assert!(snap.exclusive_mode);
        assert!(snap.bit_perfect);
        assert!(!snap.exclusive_active);
        assert_eq!(snap.exclusive_backend.as_deref(), Some("Shared Fallback"));
        assert!(snap.exclusive_fallback_reason.is_some());

        engine.set_exclusive_mode(false);
        for _ in 0..40 {
            snap = engine.get_state();
            if !snap.exclusive_mode && snap.exclusive_backend.is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!snap.exclusive_mode);
        assert!(snap.exclusive_backend.is_none());
        assert!(snap.exclusive_fallback_reason.is_none());
    }

    #[test]
    fn loaded_deck_probes_local_sweet_fade_without_blocking_and_enforces_cold_open_guard() {
        let sr: u32 = 16_000;
        let write_structured_wav = |intro_silence_sec: f32, total_sec: f32, tail_silence_sec: f32| {
            let mut tmp = NamedTempFile::with_suffix(".wav").unwrap();
            let num_frames = (sr as f32 * total_sec) as u32;
            let data_size = num_frames * 4;
            tmp.write_all(b"RIFF").unwrap();
            tmp.write_all(&(36 + data_size).to_le_bytes()).unwrap();
            tmp.write_all(b"WAVEfmt ").unwrap();
            tmp.write_all(&16u32.to_le_bytes()).unwrap();
            tmp.write_all(&1u16.to_le_bytes()).unwrap();
            tmp.write_all(&2u16.to_le_bytes()).unwrap();
            tmp.write_all(&sr.to_le_bytes()).unwrap();
            tmp.write_all(&(sr * 4).to_le_bytes()).unwrap();
            tmp.write_all(&4u16.to_le_bytes()).unwrap();
            tmp.write_all(&16u16.to_le_bytes()).unwrap();
            tmp.write_all(b"data").unwrap();
            tmp.write_all(&data_size.to_le_bytes()).unwrap();
            let start_f = (intro_silence_sec * sr as f32) as u32;
            let end_f = ((total_sec - tail_silence_sec) * sr as f32) as u32;
            for i in 0..num_frames {
                let s = if i >= start_f && i < end_f {
                    (0.45 * (2.0 * PI * 440.0 * i as f32 / sr as f32).sin() * 32767.0) as i16
                } else {
                    0
                };
                tmp.write_all(&s.to_le_bytes()).unwrap();
                tmp.write_all(&s.to_le_bytes()).unwrap();
            }
            tmp.flush().unwrap();
            tmp
        };

        // 1. 2.0s intro silence + 3.0s tail silence on 20s track
        let wav_quiet_intro = write_structured_wav(2.0, 20.0, 3.0);
        let deck1 = LoadedDeck::open(
            LoadTrackRequest {
                track_id: "sf-1".into(),
                uri: wav_quiet_intro.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(20.0),
                start_position_secs: None,
                bpm: Some(120.0),
                replay_gain: None,
                autoplay: false,
            },
            48_000,
        )
        .unwrap();
        let env1 = deck1.sweet_fade.expect("expected local SweetFadeEnvelope");
        assert!(!env1.is_cold_open);
        assert!((env1.recommended_cue_in_sec - 2.0).abs() <= 0.15);
        assert!((env1.outro_decay_sec - 17.0).abs() <= 0.15);
        // Effective remaining_secs at pos 0 uses outro_decay_sec (~17.0s) instead of 20.0s
        let rem1 = deck1.remaining_secs(48_000).unwrap();
        assert!((rem1 - 17.0).abs() <= 0.2);

        // 2. Long >35s track (45.0s total, 3.0s intro silence, 4.0s tail silence) exercises head (15s) + seek-tail (20s) fast probe
        let wav_long = write_structured_wav(3.0, 45.0, 4.0);
        let deck_long = LoadedDeck::open(
            LoadTrackRequest {
                track_id: "sf-long".into(),
                uri: wav_long.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(45.0),
                start_position_secs: None,
                bpm: Some(122.0),
                replay_gain: None,
                autoplay: false,
            },
            48_000,
        )
        .unwrap();
        let env_long = deck_long.sweet_fade.expect("expected long local SweetFadeEnvelope");
        assert!(!env_long.is_cold_open);
        assert!((env_long.recommended_cue_in_sec - 3.0).abs() <= 0.15);
        assert!((env_long.outro_decay_sec - 41.0).abs() <= 0.2);

        // 3. Cold-open track (0.1s < 0.35s) forces recommended_cue_in_sec == 0.0
        let wav_cold = write_structured_wav(0.1, 15.0, 0.5);
        let deck2 = LoadedDeck::open(
            LoadTrackRequest {
                track_id: "sf-2".into(),
                uri: wav_cold.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(15.0),
                start_position_secs: None,
                bpm: Some(124.0),
                replay_gain: None,
                autoplay: false,
            },
            48_000,
        )
        .unwrap();
        let env2 = deck2.sweet_fade.expect("expected local SweetFadeEnvelope");
        assert!(env2.is_cold_open);
        assert_eq!(env2.recommended_cue_in_sec, 0.0);
    }

    #[test]
    fn engine_event_serializes_exact_camelcase_fields_for_ts_bridge() {
        let ended = EngineEvent::TrackEnded {
            track_id: "track-42".into(),
        };
        let ended_json = serde_json::to_string(&ended).unwrap();
        assert_eq!(
            ended_json,
            r#"{"event":"track_ended","data":{"trackId":"track-42"}}"#
        );
        let parsed_ended: EngineEvent = serde_json::from_str(&ended_json).unwrap();
        match parsed_ended {
            EngineEvent::TrackEnded { track_id } => assert_eq!(track_id, "track-42"),
            other => panic!("unexpected event variant: {other:?}"),
        }

        let advanced = EngineEvent::TrackAdvanced {
            from_track_id: "track-1".into(),
            to_track_id: "track-2".into(),
        };
        let advanced_json = serde_json::to_string(&advanced).unwrap();
        assert_eq!(
            advanced_json,
            r#"{"event":"track_advanced","data":{"fromTrackId":"track-1","toTrackId":"track-2"}}"#
        );
        let parsed_adv: EngineEvent = serde_json::from_str(&advanced_json).unwrap();
        match parsed_adv {
            EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } => {
                assert_eq!(from_track_id, "track-1");
                assert_eq!(to_track_id, "track-2");
            }
            other => panic!("unexpected event variant: {other:?}"),
        }
    }

    #[test]
    fn loaded_deck_retunes_resampler_and_preserves_position_across_44k1_and_48k_switches() {
        let wav = make_wav(0.5); // 44,100 Hz source WAV
        let mut deck = LoadedDeck::open(
            LoadTrackRequest {
                track_id: "retune-test".into(),
                uri: wav.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(0.5),
                start_position_secs: None,
                bpm: None,
                replay_gain: None,
                autoplay: true,
            },
            48_000,
        )
        .unwrap();

        assert_eq!(deck.resampler.target_rate(), Some(48_000));
        // Pull 4,800 output frames (0.10 s at 48 kHz)
        let chunk_48k = deck.pull_resampled_stereo(48_000, 1.0, 4_800);
        assert_eq!(chunk_48k.len(), 4_800 * 2);
        assert!((deck.position_secs(48_000) - 0.10).abs() < 1e-4);

        // Switch output device to 44.1 kHz mid-stream
        deck.retune_output_sample_rate(48_000, 44_100);
        assert_eq!(deck.resampler.target_rate(), Some(44_100));
        assert!(
            (deck.position_secs(44_100) - 0.10).abs() < 1e-3,
            "position_secs must remain ~0.10s after switching 48k -> 44.1k, got {}",
            deck.position_secs(44_100)
        );

        // Pull another 4,410 frames (0.10 s at 44.1 kHz) and switch back to 48 kHz
        let chunk_44k = deck.pull_resampled_stereo(44_100, 1.0, 4_410);
        assert_eq!(chunk_44k.len(), 4_410 * 2);
        assert!((deck.position_secs(44_100) - 0.20).abs() < 1e-3);

        deck.retune_output_sample_rate(44_100, 48_000);
        assert_eq!(deck.resampler.target_rate(), Some(48_000));
        assert!((deck.position_secs(48_000) - 0.20).abs() < 1e-3);
    }

    #[test]
    fn myxer_plan_gapless_album_bypasses_crossfade_even_in_automix() {
        let wav1 = make_wav(0.25);
        let wav2 = make_wav(0.20);

        let advanced = Arc::new(AtomicBool::new(false));
        let adv_clone = Arc::clone(&advanced);
        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } = ev
            {
                if from_track_id == "g1" && to_track_id == "g2" {
                    adv_clone.store(true, Ordering::SeqCst);
                }
            }
        })));

        // Enable AutoMix with 6s fade — gapless_album plan MUST bypass crossfade completely
        engine.set_transition(TransitionConfig {
            mode: TransitionMode::AutoMix,
            crossfade_secs: 6.0,
        });
        engine.load_and_play(LoadTrackRequest {
            track_id: "g1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.25),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: true,
        });
        engine.preload_next(LoadTrackRequest {
            track_id: "g2".into(),
            uri: wav2.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.20),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: false,
        });
        engine.set_myxer_plan(Some(MyxerNativePlan {
            move_kind: "gapless_album".into(),
            crossfade_secs: 0.0,
            ..Default::default()
        }));

        let mut ever_transitioned = false;
        for _ in 0..100 {
            if engine.get_state().is_transitioning {
                ever_transitioned = true;
            }
            if advanced.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        assert!(
            advanced.load(Ordering::SeqCst),
            "expected gapless_album to promote g1 -> g2"
        );
        assert!(
            !ever_transitioned,
            "gapless_album must never trigger crossfade transition"
        );
    }

    #[test]
    fn myxer_plan_mix_out_sec_triggers_early_transition_with_vocal_duck_and_echo() {
        let wav1 = make_wav(2.0);
        let wav2 = make_wav(0.35);

        let advanced = Arc::new(AtomicBool::new(false));
        let adv_clone = Arc::clone(&advanced);
        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } = ev
            {
                if from_track_id == "m1" && to_track_id == "m2" {
                    adv_clone.store(true, Ordering::SeqCst);
                }
            }
        })));

        // Even with Gapless mode, an active MyxerNativePlan with mix_out_sec triggers early!
        engine.set_transition(TransitionConfig {
            mode: TransitionMode::Gapless,
            crossfade_secs: 0.0,
        });
        engine.load_and_play(LoadTrackRequest {
            track_id: "m1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(2.0),
            start_position_secs: None,
            bpm: Some(124.0),
            replay_gain: None,
            autoplay: true,
        });
        engine.preload_next(LoadTrackRequest {
            track_id: "m2".into(),
            uri: wav2.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(0.35),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: false,
        });
        engine.set_myxer_plan(Some(MyxerNativePlan {
            move_kind: "vocal_relay".into(),
            crossfade_secs: 0.25,
            mix_out_sec: Some(0.10),
            cue_in_sec: 0.0,
            bass_swap_at_fraction: 0.4,
            initial_playback_rate: 1.03,
            post_mix_return_bars: 2,
            vocal_duck_db: 6.0,
            echo_delay_sec: 0.1,
            echo_feedback: 0.45,
        }));

        let mut saw_transitioning = false;
        let mut trigger_pos = 999.0_f64;
        for _ in 0..150 {
            let snap = engine.get_state();
            if snap.is_transitioning && !saw_transitioning {
                saw_transitioning = true;
                trigger_pos = snap.position_secs;
            }
            if advanced.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        assert!(
            saw_transitioning,
            "expected MyxerNativePlan mix_out_sec to trigger transition"
        );
        assert!(
            trigger_pos < 1.2,
            "expected early trigger near mix_out_sec=0.10s (well before 2.0s EOF), got {trigger_pos:.2}s"
        );
        assert!(
            advanced.load(Ordering::SeqCst),
            "expected TrackAdvanced from m1 -> m2 after Myxer transition"
        );
    }

    #[test]
    fn crossfade_to_track_supports_fast_path_and_arbitrary_skip() {
        let wav1 = make_wav(2.0);
        let wav2 = make_wav(2.0);
        let wav3 = make_wav(0.4);

        let advanced_12 = Arc::new(AtomicBool::new(false));
        let advanced_23 = Arc::new(AtomicBool::new(false));
        let a12 = Arc::clone(&advanced_12);
        let a23 = Arc::clone(&advanced_23);

        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackAdvanced {
                from_track_id,
                to_track_id,
            } = ev
            {
                if from_track_id == "s1" && to_track_id == "s2" {
                    a12.store(true, Ordering::SeqCst);
                } else if from_track_id == "s2" && to_track_id == "s3" {
                    a23.store(true, Ordering::SeqCst);
                }
            }
        })));

        engine.load_and_play(LoadTrackRequest {
            track_id: "s1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(2.0),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: true,
        });
        engine.preload_next(LoadTrackRequest {
            track_id: "s2".into(),
            uri: wav2.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(2.0),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: false,
        });

        // Wait briefly for s1 to be playing
        for _ in 0..40 {
            if engine.get_state().is_playing && engine.get_state().track_id.as_deref() == Some("s1") {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        // 1. Fast path: s2 is already preloaded in next_deck
        engine.crossfade_to_track(CrossfadeToTrackRequest {
            track: LoadTrackRequest {
                track_id: "s2".into(),
                uri: wav2.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(2.0),
                start_position_secs: None,
                bpm: Some(120.0),
                replay_gain: None,
                autoplay: true,
            },
            crossfade_secs: 0.3,
            eq_sweep: true,
        });

        for _ in 0..120 {
            if advanced_12.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            advanced_12.load(Ordering::SeqCst),
            "expected fast-path crossfade_to_track to promote s1 -> s2"
        );

        // 2. Arbitrary skip path: s3 is NOT preloaded in next_deck
        engine.crossfade_to_track(CrossfadeToTrackRequest {
            track: LoadTrackRequest {
                track_id: "s3".into(),
                uri: wav3.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(0.4),
                start_position_secs: None,
                bpm: Some(118.0),
                replay_gain: None,
                autoplay: true,
            },
            crossfade_secs: 0.3,
            eq_sweep: false,
        });

        for _ in 0..120 {
            if advanced_23.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            advanced_23.load(Ordering::SeqCst),
            "expected arbitrary-skip crossfade_to_track to promote s2 -> s3"
        );
    }

    #[test]
    fn preload_next_during_crossfade_is_deferred_and_never_causes_double_skip() {
        let wav1 = make_wav(3.0);
        let wav2 = make_wav(3.0);
        let wav3 = make_wav(3.0);

        let advanced_to = Arc::new(Mutex::new(Vec::<String>::new()));
        let advanced_clone = Arc::clone(&advanced_to);
        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackAdvanced { to_track_id, .. } = ev {
                advanced_clone.lock().unwrap().push(to_track_id);
            }
        })));

        engine.load_and_play(LoadTrackRequest {
            track_id: "t1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(3.0),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: true,
        });

        for _ in 0..50 {
            if engine.get_state().is_playing && engine.get_state().track_id.as_deref() == Some("t1") {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        // Start a 0.4s crossfade to t2, then IMMEDIATELY call preload_next(t3) while still transitioning.
        engine.crossfade_to_track(CrossfadeToTrackRequest {
            track: LoadTrackRequest {
                track_id: "t2".into(),
                uri: wav2.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(3.0),
                start_position_secs: None,
                bpm: Some(120.0),
                replay_gain: None,
                autoplay: true,
            },
            crossfade_secs: 0.4,
            eq_sweep: true,
        });
        engine.preload_next(LoadTrackRequest {
            track_id: "t3".into(),
            uri: wav3.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(3.0),
            start_position_secs: None,
            bpm: Some(122.0),
            replay_gain: None,
            autoplay: false,
        });

        for _ in 0..160 {
            if !advanced_to.lock().unwrap().is_empty()
                && engine.get_state().track_id.as_deref() == Some("t2")
            {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        let events = advanced_to.lock().unwrap().clone();
        assert_eq!(
            events,
            vec!["t2".to_string()],
            "PreloadNext mid-crossfade must NOT overwrite t2 with t3; got {:?}",
            events
        );
        assert_eq!(
            engine.get_state().track_id.as_deref(),
            Some("t2"),
            "active track after single skip must be t2, not t3"
        );
    }

    #[test]
    fn rapid_back_to_back_crossfade_promotes_in_flight_deck_cleanly() {
        let wav1 = make_wav(3.0);
        let wav2 = make_wav(3.0);
        let wav3 = make_wav(3.0);

        let advanced_to = Arc::new(Mutex::new(Vec::<String>::new()));
        let advanced_clone = Arc::clone(&advanced_to);
        let engine = NativeAudioEngine::new_headless(Some(Arc::new(move |ev| {
            if let EngineEvent::TrackAdvanced { to_track_id, .. } = ev {
                advanced_clone.lock().unwrap().push(to_track_id);
            }
        })));

        engine.load_and_play(LoadTrackRequest {
            track_id: "r1".into(),
            uri: wav1.path().to_str().unwrap().into(),
            suffix: Some("wav".into()),
            duration_secs: Some(3.0),
            start_position_secs: None,
            bpm: Some(120.0),
            replay_gain: None,
            autoplay: true,
        });

        for _ in 0..50 {
            if engine.get_state().is_playing && engine.get_state().track_id.as_deref() == Some("r1") {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        engine.crossfade_to_track(CrossfadeToTrackRequest {
            track: LoadTrackRequest {
                track_id: "r2".into(),
                uri: wav2.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(3.0),
                start_position_secs: None,
                bpm: Some(120.0),
                replay_gain: None,
                autoplay: true,
            },
            crossfade_secs: 1.5,
            eq_sweep: true,
        });
        thread::sleep(Duration::from_millis(40));
        engine.crossfade_to_track(CrossfadeToTrackRequest {
            track: LoadTrackRequest {
                track_id: "r3".into(),
                uri: wav3.path().to_str().unwrap().into(),
                suffix: Some("wav".into()),
                duration_secs: Some(3.0),
                start_position_secs: None,
                bpm: Some(124.0),
                replay_gain: None,
                autoplay: true,
            },
            crossfade_secs: 0.3,
            eq_sweep: true,
        });

        for _ in 0..160 {
            if advanced_to.lock().unwrap().iter().any(|id| id == "r3") {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        assert_eq!(
            engine.get_state().track_id.as_deref(),
            Some("r3"),
            "rapid back-to-back crossfade should cleanly land on r3"
        );
    }
}
