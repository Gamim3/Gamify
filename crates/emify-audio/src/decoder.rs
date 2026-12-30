use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tempfile::{NamedTempFile, TempPath};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DecodeError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("HTTP stream error: {0}")]
    Http(String),
    #[error("Unsupported audio format: {0}")]
    Unsupported(String),
    #[error("Decoder error: {0}")]
    Decode(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecoderBackend {
    Symphonia,
    FfmpegFallback,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackAudioInfo {
    pub codec: String,
    pub backend: DecoderBackend,
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_secs: Option<f64>,
    pub bits_per_sample: Option<u32>,
}

/// Initial bytes buffered before unblocking Symphonia probing (~64 KiB for instant start).
const PROGRESSIVE_PREBUFFER_BYTES: usize = 64 * 1024;
/// Safety cap for in-memory progressive HTTP stream buffers (256 MiB).
const MAX_PROGRESSIVE_BUFFER_BYTES: usize = 256 * 1024 * 1024;

struct StreamBufferInner {
    bytes: Vec<u8>,
    content_length: Option<u64>,
    finished: bool,
    error: Option<String>,
}

/// Shared progressive HTTP buffer filled by a background reader thread.
pub struct StreamingHttpBuffer {
    inner: Mutex<StreamBufferInner>,
    cv: Condvar,
    cancelled: AtomicBool,
}

impl StreamingHttpBuffer {
    fn new(content_length: Option<u64>) -> Arc<Self> {
        let initial_cap = content_length
            .map(|len| (len as usize).min(2 * 1024 * 1024))
            .unwrap_or(PROGRESSIVE_PREBUFFER_BYTES);
        Arc::new(Self {
            inner: Mutex::new(StreamBufferInner {
                bytes: Vec::with_capacity(initial_cap),
                content_length,
                finished: false,
                error: None,
            }),
            cv: Condvar::new(),
            cancelled: AtomicBool::new(false),
        })
    }

    fn push_chunk(&self, chunk: &[u8]) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.bytes.len().saturating_add(chunk.len()) > MAX_PROGRESSIVE_BUFFER_BYTES {
            guard.error = Some("HTTP audio stream exceeded 256 MiB buffer limit".to_string());
            guard.finished = true;
            self.cv.notify_all();
            return false;
        }
        guard.bytes.extend_from_slice(chunk);
        self.cv.notify_all();
        true
    }

    fn mark_finished(&self, err: Option<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = err {
            guard.error = Some(e);
        }
        guard.finished = true;
        self.cv.notify_all();
    }

    fn wait_for_bytes(&self, min_bytes: usize) -> Result<(), DecodeError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while guard.bytes.len() < min_bytes && !guard.finished {
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        if guard.bytes.is_empty() {
            if let Some(ref e) = guard.error {
                return Err(DecodeError::Http(e.clone()));
            }
        }
        Ok(())
    }

    fn wait_until_complete(&self) -> Result<Vec<u8>, DecodeError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.finished {
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(ref e) = guard.error {
            if guard.bytes.is_empty() {
                return Err(DecodeError::Http(e.clone()));
            }
        }
        Ok(guard.bytes.clone())
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.cv.notify_all();
    }
}

/// Symphonia [`MediaSource`] backed by a progressively downloading [`StreamingHttpBuffer`].
pub struct StreamingHttpMediaSource {
    buf: Arc<StreamingHttpBuffer>,
    pos: usize,
}

impl StreamingHttpMediaSource {
    pub fn new(buf: Arc<StreamingHttpBuffer>) -> Self {
        Self { buf, pos: 0 }
    }
}

impl Read for StreamingHttpMediaSource {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut guard = self.buf.inner.lock().unwrap_or_else(|e| e.into_inner());
        while self.pos >= guard.bytes.len() && !guard.finished {
            if self.buf.cancelled.load(Ordering::Relaxed) {
                return Ok(0);
            }
            guard = self.buf.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        if self.pos >= guard.bytes.len() {
            if let Some(ref err) = guard.error {
                return Err(std::io::Error::new(std::io::ErrorKind::Other, err.clone()));
            }
            return Ok(0);
        }
        let avail = &guard.bytes[self.pos..];
        let n = avail.len().min(out.len());
        out[..n].copy_from_slice(&avail[..n]);
        self.pos += n;
        Ok(n)
    }
}

impl Seek for StreamingHttpMediaSource {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let mut guard = self.buf.inner.lock().unwrap_or_else(|e| e.into_inner());
        let target: i64 = match style {
            SeekFrom::Start(offset) => offset as i64,
            SeekFrom::Current(delta) => (self.pos as i64).saturating_add(delta),
            SeekFrom::End(delta) => {
                let total = if let Some(cl) = guard.content_length {
                    cl as i64
                } else {
                    while !guard.finished && !self.buf.cancelled.load(Ordering::Relaxed) {
                        guard = self.buf.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                    }
                    guard.bytes.len() as i64
                };
                total.saturating_add(delta)
            }
        };
        if target < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Cannot seek before byte 0",
            ));
        }
        self.pos = target as usize;
        Ok(self.pos as u64)
    }
}

impl MediaSource for StreamingHttpMediaSource {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        let guard = self.buf.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.finished {
            Some(guard.bytes.len() as u64)
        } else {
            guard.content_length
        }
    }
}

/// Holds either a local filesystem path or a progressively streaming HTTP(S) media source.
pub struct ResolvedMedia {
    path: PathBuf,
    _temp_guard: Option<TempPath>,
    streaming: Option<Arc<StreamingHttpBuffer>>,
    extension_hint: Option<String>,
}

impl Drop for ResolvedMedia {
    fn drop(&mut self) {
        if let Some(ref stream) = self.streaming {
            stream.cancel();
        }
    }
}

impl ResolvedMedia {
    pub fn open_uri(uri: &str, suffix_hint: Option<&str>) -> Result<Self, DecodeError> {
        let trimmed = uri.trim();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            let client = reqwest::blocking::Client::builder()
                .http1_only()
                .user_agent("Gamify/2.8.2")
                .connect_timeout(std::time::Duration::from_secs(10))
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .map_err(|e| DecodeError::Http(e.to_string()))?;

            const MAX_HTTP_ATTEMPTS: u32 = 3;
            let mut resp_opt = None;
            let mut last_err = String::new();
            for attempt in 1..=MAX_HTTP_ATTEMPTS {
                match client.get(trimmed).send() {
                    Ok(r) => {
                        let status = r.status();
                        if status.is_success() {
                            resp_opt = Some(r);
                            break;
                        }
                        let code = status.as_u16();
                        last_err = format!("HTTP {status} fetching audio stream");
                        if matches!(code, 502 | 503 | 504) && attempt < MAX_HTTP_ATTEMPTS {
                            std::thread::sleep(std::time::Duration::from_millis(
                                250 * u64::from(attempt),
                            ));
                            continue;
                        }
                        return Err(DecodeError::Http(last_err));
                    }
                    Err(e) => {
                        last_err = e.to_string();
                        if attempt < MAX_HTTP_ATTEMPTS {
                            std::thread::sleep(std::time::Duration::from_millis(
                                250 * u64::from(attempt),
                            ));
                            continue;
                        }
                        return Err(DecodeError::Http(last_err));
                    }
                }
            }
            let mut resp = resp_opt.ok_or_else(|| DecodeError::Http(last_err))?;

            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_ascii_lowercase());
            let content_length = resp.content_length();

            let ext = suffix_hint
                .map(|s| s.trim_start_matches('.').to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .or_else(|| content_type.as_deref().and_then(ext_from_content_type))
                .or_else(|| ext_from_url(trimmed));

            let stream_buf = StreamingHttpBuffer::new(content_length);
            let writer_buf = Arc::clone(&stream_buf);
            std::thread::Builder::new()
                .name("emify-http-stream".into())
                .spawn(move || {
                    let mut chunk = [0u8; 32 * 1024];
                    loop {
                        if writer_buf.cancelled.load(Ordering::Relaxed) {
                            writer_buf.mark_finished(None);
                            break;
                        }
                        match resp.read(&mut chunk) {
                            Ok(0) => {
                                writer_buf.mark_finished(None);
                                break;
                            }
                            Ok(n) => {
                                if !writer_buf.push_chunk(&chunk[..n]) {
                                    break;
                                }
                            }
                            Err(e) => {
                                writer_buf.mark_finished(Some(e.to_string()));
                                break;
                            }
                        }
                    }
                })
                .map_err(|e| DecodeError::Io(e))?;

            // Wait only for the initial ~64 KiB header/frames so playback starts immediately.
            stream_buf.wait_for_bytes(PROGRESSIVE_PREBUFFER_BYTES)?;

            Ok(Self {
                path: PathBuf::new(),
                _temp_guard: None,
                streaming: Some(stream_buf),
                extension_hint: ext,
            })
        } else {
            let local_str = trimmed.strip_prefix("file://").unwrap_or(trimmed);
            let path = PathBuf::from(local_str);
            if !path.exists() {
                return Err(DecodeError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("Audio file not found: {}", path.display()),
                )));
            }
            let ext = suffix_hint
                .map(|s| s.trim_start_matches('.').to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    path.extension()
                        .and_then(|e| e.to_str())
                        .map(|s| s.to_ascii_lowercase())
                });
            Ok(Self {
                path,
                _temp_guard: None,
                streaming: None,
                extension_hint: ext,
            })
        }
    }

    /// Open a Symphonia [`MediaSource`] (progressive HTTP stream or local file).
    fn open_media_source(&self) -> Result<Box<dyn MediaSource>, DecodeError> {
        if let Some(ref stream_buf) = self.streaming {
            Ok(Box::new(StreamingHttpMediaSource::new(Arc::clone(stream_buf))))
        } else {
            let file = File::open(&self.path)?;
            Ok(Box::new(file))
        }
    }

    /// Materialize a progressive HTTP stream to a temp file when FFmpeg fallback is required.
    fn materialize_for_ffmpeg(&mut self) -> Result<(), DecodeError> {
        if !self.path.as_os_str().is_empty() {
            return Ok(());
        }
        if let Some(ref stream_buf) = self.streaming {
            let bytes = stream_buf.wait_until_complete()?;
            let mut tmp = NamedTempFile::new()?;
            tmp.as_file_mut().write_all(&bytes)?;
            tmp.as_file_mut().flush()?;
            let temp_path = tmp.into_temp_path();
            self.path = temp_path.to_path_buf();
            self._temp_guard = Some(temp_path);
        }
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn extension_hint(&self) -> Option<&str> {
        self.extension_hint.as_deref()
    }

    pub fn is_local_file(&self) -> bool {
        self.streaming.is_none() && !self.path.as_os_str().is_empty()
    }
}

fn ext_from_content_type(ct: &str) -> Option<String> {
    if ct.contains("flac") {
        Some("flac".into())
    } else if ct.contains("mpeg") || ct.contains("mp3") {
        Some("mp3".into())
    } else if ct.contains("mp4") || ct.contains("m4a") || ct.contains("aac") {
        Some("m4a".into())
    } else if ct.contains("ogg") || ct.contains("vorbis") {
        Some("ogg".into())
    } else if ct.contains("opus") {
        Some("opus".into())
    } else if ct.contains("wav") || ct.contains("wave") {
        Some("wav".into())
    } else if ct.contains("aiff") {
        Some("aiff".into())
    } else if ct.contains("webm") {
        Some("webm".into())
    } else {
        None
    }
}

fn ext_from_url(url: &str) -> Option<String> {
    let clean = url.split('?').next().unwrap_or(url);
    let last = clean.rsplit('/').next()?;
    let ext = last.rsplit('.').next()?;
    if ext.len() <= 5 && ext.chars().all(|c| c.is_ascii_alphanumeric()) && last.contains('.') {
        Some(ext.to_ascii_lowercase())
    } else {
        None
    }
}

/// Active audio decoder (either pure-Rust Symphonia or automatic FFmpeg PCM pipe fallback).
pub enum AudioDecoder {
    Symphonia(SymphoniaDecoder),
    Ffmpeg(FfmpegDecoder),
}

impl AudioDecoder {
    /// Open a resolved media file with Symphonia first, falling back to FFmpeg if unsupported.
    pub fn open(mut media: ResolvedMedia, fallback_sample_rate: u32) -> Result<Self, DecodeError> {
        match SymphoniaDecoder::try_open(&media) {
            Ok(dec) => Ok(Self::Symphonia(dec.with_media(media))),
            Err(sym_err) => {
                tracing::info!(
                    "Symphonia could not decode {:?} ({}), attempting FFmpeg fallback",
                    media.extension_hint(),
                    sym_err
                );
                media.materialize_for_ffmpeg()?;
                let ff = FfmpegDecoder::open(media, fallback_sample_rate, 0.0)?;
                Ok(Self::Ffmpeg(ff))
            }
        }
    }

    pub fn info(&self) -> &TrackAudioInfo {
        match self {
            Self::Symphonia(s) => &s.info,
            Self::Ffmpeg(f) => &f.info,
        }
    }

    /// Decode next chunk of interleaved stereo `f32` samples. Returns `Ok(None)` at EOF.
    pub fn next_stereo_frames(&mut self) -> Result<Option<Vec<f32>>, DecodeError> {
        match self {
            Self::Symphonia(s) => s.next_stereo_frames(),
            Self::Ffmpeg(f) => f.next_stereo_frames(),
        }
    }

    /// Seek to `seconds` from start of track.
    pub fn seek(&mut self, seconds: f64) -> Result<(), DecodeError> {
        let clamped = seconds.max(0.0);
        match self {
            Self::Symphonia(s) => s.seek(clamped),
            Self::Ffmpeg(f) => f.seek(clamped),
        }
    }

    /// Bounded local-file-only head (15 s) & tail (20 s) Sweet Fades envelope probe.
    /// Strictly skips progressive HTTP streams so remote 50–150 MB FLACs are never blocked or re-downloaded.
    pub fn probe_local_sweet_fade(
        &mut self,
        duration_secs: f64,
    ) -> Option<crate::dsp::SweetFadeEnvelope> {
        match self {
            Self::Symphonia(s) => s.probe_local_sweet_fade(duration_secs),
            Self::Ffmpeg(_) => None,
        }
    }
}

pub struct SymphoniaDecoder {
    _media: Option<ResolvedMedia>,
    format: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track_id: u32,
    info: TrackAudioInfo,
    sample_buf: Option<SampleBuffer<f32>>,
}

impl SymphoniaDecoder {
    fn try_open(media: &ResolvedMedia) -> Result<Self, DecodeError> {
        let source = media.open_media_source()?;
        let mss = MediaSourceStream::new(source, Default::default());

        let mut hint = Hint::new();
        if let Some(ext) = media.extension_hint() {
            hint.with_extension(ext);
        }

        let probed = symphonia::default::get_probe()
            .format(
                &hint,
                mss,
                &FormatOptions {
                    enable_gapless: true,
                    ..Default::default()
                },
                &MetadataOptions::default(),
            )
            .map_err(|e| DecodeError::Unsupported(e.to_string()))?;

        let format = probed.format;
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| DecodeError::Unsupported("No supported audio track found".into()))?;

        let track_id = track.id;
        let params = track.codec_params.clone();

        let decoder = symphonia::default::get_codecs()
            .make(&params, &DecoderOptions::default())
            .map_err(|e| DecodeError::Unsupported(e.to_string()))?;

        let sample_rate = params.sample_rate.unwrap_or(44_100);
        let channels = params
            .channels
            .map(|c| c.count() as u16)
            .unwrap_or(2)
            .max(1);
        let duration_secs = params
            .n_frames
            .zip(params.time_base)
            .map(|(frames, tb)| {
                let t = tb.calc_time(frames);
                t.seconds as f64 + t.frac
            })
            .or_else(|| params.n_frames.map(|f| f as f64 / sample_rate as f64));

        let codec_name = format!("{:?}", params.codec);

        let info = TrackAudioInfo {
            codec: codec_name,
            backend: DecoderBackend::Symphonia,
            sample_rate,
            channels,
            duration_secs,
            bits_per_sample: params.bits_per_sample,
        };

        Ok(Self {
            _media: None,
            format,
            decoder,
            track_id,
            info,
            sample_buf: None,
        })
    }

    fn with_media(mut self, media: ResolvedMedia) -> Self {
        self._media = Some(media);
        self
    }

    fn next_stereo_frames(&mut self) -> Result<Option<Vec<f32>>, DecodeError> {
        loop {
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(SymphoniaError::IoError(err))
                    if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    return Ok(None);
                }
                Err(SymphoniaError::ResetRequired) => {
                    self.decoder.reset();
                    continue;
                }
                Err(e) => return Err(DecodeError::Decode(e.to_string())),
            };

            if packet.track_id() != self.track_id {
                continue;
            }

            let decoded = match self.decoder.decode(&packet) {
                Ok(buf) => buf,
                Err(SymphoniaError::DecodeError(_)) => continue,
                Err(SymphoniaError::IoError(err))
                    if err.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    return Ok(None);
                }
                Err(e) => return Err(DecodeError::Decode(e.to_string())),
            };

            let spec = *decoded.spec();
            let channels = spec.channels.count().max(1);
            let duration = decoded.capacity() as u64;

            let sample_buf = self
                .sample_buf
                .get_or_insert_with(|| SampleBuffer::<f32>::new(duration, spec));
            if sample_buf.capacity() < decoded.frames() * channels {
                *sample_buf = SampleBuffer::<f32>::new(duration, spec);
            }
            sample_buf.copy_interleaved_ref(decoded);

            let raw = sample_buf.samples();
            if raw.is_empty() {
                continue;
            }

            let stereo = match channels {
                1 => {
                    let mut out = Vec::with_capacity(raw.len() * 2);
                    for &s in raw {
                        out.push(s);
                        out.push(s);
                    }
                    out
                }
                2 => raw.to_vec(),
                n => {
                    let frames = raw.len() / n;
                    let mut out = Vec::with_capacity(frames * 2);
                    for chunk in raw.chunks_exact(n) {
                        out.push(chunk[0]);
                        out.push(chunk[1]);
                    }
                    out
                }
            };

            return Ok(Some(stereo));
        }
    }

    fn seek(&mut self, seconds: f64) -> Result<(), DecodeError> {
        let secs = seconds.floor() as u64;
        let frac = seconds - seconds.floor();
        self.format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time: Time::new(secs, frac),
                    track_id: Some(self.track_id),
                },
            )
            .map_err(|e| DecodeError::Decode(format!("Seek failed: {e}")))?;
        self.decoder.reset();
        Ok(())
    }

    fn probe_local_sweet_fade(
        &mut self,
        duration_secs: f64,
    ) -> Option<crate::dsp::SweetFadeEnvelope> {
        let is_local = self
            ._media
            .as_ref()
            .is_some_and(|m| m.is_local_file());
        if !is_local || !duration_secs.is_finite() || duration_secs < 12.0 {
            return None;
        }
        let sr = self.info.sample_rate.max(8_000);
        let full_scan_cutoff = (crate::dsp::SWEET_FADE_HEAD_SCAN_SEC
            + crate::dsp::SWEET_FADE_TAIL_SCAN_SEC) as f64;

        // For short local tracks (12..35s), decode in one contiguous pass for exact head + tail knees.
        if duration_secs <= full_scan_cutoff {
            let max_samples = ((duration_secs as f32 + 2.0) * sr as f32) as usize * 2;
            let mut full_pcm = Vec::with_capacity(max_samples);
            while full_pcm.len() < max_samples {
                match self.next_stereo_frames() {
                    Ok(Some(chunk)) => full_pcm.extend_from_slice(&chunk),
                    _ => break,
                }
            }
            if self.seek(0.0).is_err() || full_pcm.is_empty() {
                return None;
            }
            return Some(crate::dsp::scan_sweet_fade_envelope(&full_pcm, sr, 2));
        }

        // For tracks > 35s, decode ONLY the first 15s and seek to decode ONLY the final 20s.
        let head_max_samples =
            ((crate::dsp::SWEET_FADE_HEAD_SCAN_SEC * sr as f32) as usize + 4096) * 2;
        let mut head_pcm = Vec::with_capacity(head_max_samples.min(sr as usize * 16 * 2));

        while head_pcm.len() < head_max_samples {
            match self.next_stereo_frames() {
                Ok(Some(chunk)) => head_pcm.extend_from_slice(&chunk),
                _ => break,
            }
        }
        if head_pcm.is_empty() {
            let _ = self.seek(0.0);
            return None;
        }
        let head_env = crate::dsp::scan_sweet_fade_envelope(&head_pcm, sr, 2);

        let tail_window_sec = crate::dsp::SWEET_FADE_TAIL_SCAN_SEC as f64;
        let tail_seek_sec = (duration_secs - tail_window_sec).max(0.0);

        let outro_decay_sec = if self.seek(tail_seek_sec).is_ok() {
            let tail_max_samples = ((tail_window_sec as f32 + 2.0) * sr as f32) as usize * 2;
            let mut tail_pcm = Vec::with_capacity(tail_max_samples.min(sr as usize * 22 * 2));
            while tail_pcm.len() < tail_max_samples {
                match self.next_stereo_frames() {
                    Ok(Some(chunk)) => tail_pcm.extend_from_slice(&chunk),
                    _ => break,
                }
            }
            if tail_pcm.is_empty() {
                duration_secs as f32
            } else {
                let tail_env = crate::dsp::scan_sweet_fade_envelope(&tail_pcm, sr, 2);
                (tail_seek_sec as f32 + tail_env.outro_decay_sec).min(duration_secs as f32)
            }
        } else {
            duration_secs as f32
        };

        if self.seek(0.0).is_err() {
            return None;
        }

        Some(crate::dsp::SweetFadeEnvelope {
            intro_onset_sec: head_env.intro_onset_sec,
            outro_decay_sec,
            duration_sec: duration_secs as f32,
            is_cold_open: head_env.is_cold_open,
            recommended_cue_in_sec: head_env.recommended_cue_in_sec,
            recommended_outro_start_sec: outro_decay_sec,
        })
    }
}

/// FFmpeg PCM pipe fallback decoder for codecs not natively handled by Symphonia (WMA, DSD/DSF/DFF, Opus, etc.).
pub struct FfmpegDecoder {
    media: ResolvedMedia,
    target_sample_rate: u32,
    info: TrackAudioInfo,
    child: Option<Child>,
    stdout: Option<ChildStdout>,
    byte_buf: Vec<u8>,
}

impl FfmpegDecoder {
    fn open(
        media: ResolvedMedia,
        target_sample_rate: u32,
        start_secs: f64,
    ) -> Result<Self, DecodeError> {
        let sr = target_sample_rate.max(8000);
        let duration_secs = probe_duration_ffprobe(media.path());
        let codec_hint = media
            .extension_hint()
            .unwrap_or("ffmpeg")
            .to_ascii_uppercase();

        let mut dec = Self {
            media,
            target_sample_rate: sr,
            info: TrackAudioInfo {
                codec: format!("FFmpeg({codec_hint})"),
                backend: DecoderBackend::FfmpegFallback,
                sample_rate: sr,
                channels: 2,
                duration_secs,
                bits_per_sample: Some(32),
            },
            child: None,
            stdout: None,
            byte_buf: vec![0u8; 4096 * 2 * 4],
        };
        dec.spawn_at(start_secs)?;
        Ok(dec)
    }

    fn spawn_at(&mut self, start_secs: f64) -> Result<(), DecodeError> {
        self.kill_child();
        let mut cmd = Command::new("ffmpeg");
        cmd.arg("-v").arg("error");
        if start_secs > 0.01 {
            cmd.arg("-ss").arg(format!("{start_secs:.3}"));
        }
        cmd.arg("-i")
            .arg(self.media.path())
            .arg("-vn")
            .arg("-f")
            .arg("f32le")
            .arg("-ac")
            .arg("2")
            .arg("-ar")
            .arg(self.target_sample_rate.to_string())
            .arg("pipe:1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().map_err(|e| {
            DecodeError::Unsupported(format!(
                "FFmpeg fallback unavailable (install ffmpeg for WMA/DSD/Opus): {e}"
            ))
        })?;
        self.stdout = child.stdout.take();
        self.child = Some(child);
        Ok(())
    }

    fn kill_child(&mut self) {
        self.stdout = None;
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    fn next_stereo_frames(&mut self) -> Result<Option<Vec<f32>>, DecodeError> {
        let Some(stdout) = self.stdout.as_mut() else {
            return Ok(None);
        };
        let mut filled = 0usize;
        let frame_bytes = 8usize; // 2 channels * 4 bytes (f32le)
        while filled < self.byte_buf.len() {
            match stdout.read(&mut self.byte_buf[filled..]) {
                Ok(0) => break,
                Ok(n) => {
                    filled += n;
                    if filled >= 2048 * frame_bytes && filled % frame_bytes == 0 {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(DecodeError::Io(e)),
            }
        }
        let usable = filled - (filled % frame_bytes);
        if usable == 0 {
            return Ok(None);
        }
        let mut out = Vec::with_capacity(usable / 4);
        for chunk in self.byte_buf[..usable].chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(Some(out))
    }

    fn seek(&mut self, seconds: f64) -> Result<(), DecodeError> {
        self.spawn_at(seconds)
    }
}

impl Drop for FfmpegDecoder {
    fn drop(&mut self) {
        self.kill_child();
    }
}

fn probe_duration_ffprobe(path: &Path) -> Option<f64> {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            "-i",
        ])
        .arg(path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    s.trim().parse::<f64>().ok().filter(|d| d.is_finite() && *d > 0.0)
}

/// Lightweight linear-interpolation stereo resampler supporting arbitrary rate/speed ratios.
pub struct StereoResampler {
    frac_pos: f64,
    prev_l: f32,
    prev_r: f32,
    initialized: bool,
    target_rate: Option<u32>,
}

impl Default for StereoResampler {
    fn default() -> Self {
        Self::new()
    }
}

impl StereoResampler {
    pub fn new() -> Self {
        Self {
            frac_pos: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            initialized: false,
            target_rate: None,
        }
    }

    pub fn with_target_rate(target_sr: u32) -> Self {
        Self {
            frac_pos: 0.0,
            prev_l: 0.0,
            prev_r: 0.0,
            initialized: false,
            target_rate: Some(target_sr),
        }
    }

    pub fn set_target_rate(&mut self, target_sr: u32) {
        if self.target_rate != Some(target_sr) {
            self.target_rate = Some(target_sr);
            self.frac_pos = 0.0;
            self.initialized = false;
        }
    }

    pub fn target_rate(&self) -> Option<u32> {
        self.target_rate
    }

    pub fn reset(&mut self) {
        self.frac_pos = 0.0;
        self.prev_l = 0.0;
        self.prev_r = 0.0;
        self.initialized = false;
    }

    /// Resample interleaved stereo `input` given `step = (src_rate / dst_rate) * speed`.
    /// When `step ≈ 1.0`, returns a direct clone with zero interpolation loss (bit-exact).
    pub fn process(&mut self, input: &[f32], step: f64) -> Vec<f32> {
        if input.len() < 2 {
            return Vec::new();
        }
        if (step - 1.0).abs() < 1e-6 && self.frac_pos.abs() < 1e-6 {
            let n = input.len();
            self.prev_l = input[n - 2];
            self.prev_r = input[n - 1];
            self.initialized = true;
            return input.to_vec();
        }

        let frames = input.len() / 2;
        if !self.initialized {
            self.prev_l = input[0];
            self.prev_r = input[1];
            self.initialized = true;
        }

        let est_out = ((frames as f64 / step.max(0.1)).ceil() as usize + 2) * 2;
        let mut out = Vec::with_capacity(est_out);

        while self.frac_pos < frames as f64 {
            let idx = self.frac_pos.floor() as isize;
            let t = (self.frac_pos - idx as f64) as f32;

            let (l0, r0) = if idx <= 0 {
                if idx == 0 {
                    (input[0], input[1])
                } else {
                    (self.prev_l, self.prev_r)
                }
            } else {
                let i = (idx as usize).min(frames - 1) * 2;
                (input[i], input[i + 1])
            };

            let next_idx = (idx + 1).clamp(0, (frames - 1) as isize) as usize * 2;
            let (l1, r1) = (input[next_idx], input[next_idx + 1]);

            out.push(l0 + (l1 - l0) * t);
            out.push(r0 + (r1 - r0) * t);
            self.frac_pos += step;
        }

        self.frac_pos -= frames as f64;
        self.prev_l = input[input.len() - 2];
        self.prev_r = input[input.len() - 1];
        out
    }
}

/// Default maximum PCM byte budget for [`RamPreBuffer`] (2 MiB ≈ 524,288 `f32` samples).
pub const DEFAULT_RAM_PREBUFFER_MAX_BYTES: usize = 2 * 1024 * 1024;

/// Ready-to-consume pre-decoded PCM chunk returned by [`RamPreBuffer::take_ready`].
#[derive(Debug, Clone, PartialEq)]
pub struct ReadyPreBuffer {
    pub track_id: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: Vec<f32>,
}

/// Bounded in-memory PCM pre-buffer for zero-latency gapless next-track handoff.
#[derive(Debug, Clone)]
pub struct RamPreBuffer {
    track_id: Option<String>,
    sample_rate: u32,
    channels: u16,
    samples: Vec<f32>,
    max_bytes: usize,
}

impl Default for RamPreBuffer {
    fn default() -> Self {
        Self::new(DEFAULT_RAM_PREBUFFER_MAX_BYTES)
    }
}

impl RamPreBuffer {
    /// Creates an empty pre-buffer capped at `max_bytes` bytes of interleaved `f32` PCM.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            track_id: None,
            sample_rate: 0,
            channels: 0,
            samples: Vec::new(),
            max_bytes,
        }
    }

    /// Creates a pre-buffer primed for a specific next track.
    pub fn with_track(
        track_id: impl Into<String>,
        sample_rate: u32,
        channels: u16,
        max_bytes: usize,
    ) -> Self {
        Self {
            track_id: Some(track_id.into()),
            sample_rate,
            channels: channels.max(1),
            samples: Vec::new(),
            max_bytes,
        }
    }

    /// Prepares the buffer for `track_id`, clearing any previously buffered track samples.
    pub fn begin_track(&mut self, track_id: impl Into<String>, sample_rate: u32, channels: u16) {
        let next_id = track_id.into();
        let norm_channels = channels.max(1);
        if self.track_id.as_deref() != Some(next_id.as_str())
            || self.sample_rate != sample_rate
            || self.channels != norm_channels
        {
            self.samples.clear();
        }
        self.track_id = Some(next_id);
        self.sample_rate = sample_rate;
        self.channels = norm_channels;
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn len_samples(&self) -> usize {
        self.samples.len()
    }

    pub fn len_bytes(&self) -> usize {
        self.samples.len() * std::mem::size_of::<f32>()
    }

    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    pub fn is_full(&self) -> bool {
        let frame_bytes = (self.channels.max(1) as usize) * std::mem::size_of::<f32>();
        self.len_bytes().saturating_add(frame_bytes) > self.max_bytes
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    pub fn channels(&self) -> u16 {
        self.channels
    }

    pub fn track_id(&self) -> Option<&str> {
        self.track_id.as_deref()
    }

    /// Returns `true` when the buffer holds metadata matching `track_id`.
    pub fn matches_track(&self, track_id: &str) -> bool {
        self.track_id.as_deref() == Some(track_id)
    }

    /// Appends as many complete interleaved frames from `frame` as fit inside `max_bytes`.
    /// Returns the number of `f32` samples actually pushed.
    pub fn push_frame(&mut self, frame: &[f32]) -> usize {
        if frame.is_empty() || self.max_bytes == 0 {
            return 0;
        }
        let ch = (self.channels.max(1)) as usize;
        let max_samples = self.max_bytes / std::mem::size_of::<f32>();
        let remaining_samples = max_samples.saturating_sub(self.samples.len());
        let usable_input = frame.len() - (frame.len() % ch);
        let usable_cap = remaining_samples - (remaining_samples % ch);
        let to_copy = usable_input.min(usable_cap);
        if to_copy == 0 {
            return 0;
        }
        self.samples.extend_from_slice(&frame[..to_copy]);
        to_copy
    }

    /// Consumes and returns the pre-decoded PCM chunk if it matches `track_id` and is non-empty.
    pub fn take_ready(&mut self, track_id: &str) -> Option<ReadyPreBuffer> {
        if !self.matches_track(track_id) || self.samples.is_empty() {
            return None;
        }
        let ready = ReadyPreBuffer {
            track_id: self.track_id.take()?,
            sample_rate: self.sample_rate,
            channels: self.channels,
            samples: std::mem::take(&mut self.samples),
        };
        self.sample_rate = 0;
        self.channels = 0;
        Some(ready)
    }

    /// Drops all buffered samples and clears associated track metadata.
    pub fn clear(&mut self) {
        self.track_id = None;
        self.sample_rate = 0;
        self.channels = 0;
        self.samples.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    fn write_test_wav(sample_rate: u32, duration_secs: f32) -> NamedTempFile {
        let mut tmp = NamedTempFile::with_suffix(".wav").unwrap();
        let num_frames = (sample_rate as f32 * duration_secs) as u32;
        let num_channels: u16 = 2;
        let bits_per_sample: u16 = 16;
        let byte_rate = sample_rate * num_channels as u32 * (bits_per_sample as u32 / 8);
        let block_align = num_channels * (bits_per_sample / 8);
        let data_size = num_frames * block_align as u32;
        let chunk_size = 36 + data_size;

        tmp.write_all(b"RIFF").unwrap();
        tmp.write_all(&chunk_size.to_le_bytes()).unwrap();
        tmp.write_all(b"WAVE").unwrap();
        tmp.write_all(b"fmt ").unwrap();
        tmp.write_all(&16u32.to_le_bytes()).unwrap();
        tmp.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        tmp.write_all(&num_channels.to_le_bytes()).unwrap();
        tmp.write_all(&sample_rate.to_le_bytes()).unwrap();
        tmp.write_all(&byte_rate.to_le_bytes()).unwrap();
        tmp.write_all(&block_align.to_le_bytes()).unwrap();
        tmp.write_all(&bits_per_sample.to_le_bytes()).unwrap();
        tmp.write_all(b"data").unwrap();
        tmp.write_all(&data_size.to_le_bytes()).unwrap();

        for i in 0..num_frames {
            let s = (0.5 * (2.0 * PI * 440.0 * i as f32 / sample_rate as f32).sin() * 32767.0)
                as i16;
            tmp.write_all(&s.to_le_bytes()).unwrap();
            tmp.write_all(&s.to_le_bytes()).unwrap();
        }
        tmp.flush().unwrap();
        tmp
    }

    #[test]
    fn symphonia_decodes_and_seeks_wav() {
        let wav = write_test_wav(44_100, 0.5);
        let media = ResolvedMedia::open_uri(wav.path().to_str().unwrap(), Some("wav")).unwrap();
        let mut dec = AudioDecoder::open(media, 48_000).unwrap();

        assert_eq!(dec.info().backend, DecoderBackend::Symphonia);
        assert_eq!(dec.info().sample_rate, 44_100);
        assert_eq!(dec.info().channels, 2);

        let mut total_frames = 0usize;
        while let Some(chunk) = dec.next_stereo_frames().unwrap() {
            assert_eq!(chunk.len() % 2, 0);
            total_frames += chunk.len() / 2;
        }
        assert!(total_frames >= 22_000);

        dec.seek(0.25).unwrap();
        let after_seek = dec.next_stereo_frames().unwrap();
        assert!(after_seek.is_some());
    }

    #[test]
    fn resampler_passthrough_and_upsample() {
        let mut rs = StereoResampler::new();
        let input = vec![0.1, -0.1, 0.2, -0.2, 0.3, -0.3, 0.4, -0.4];
        let exact = rs.process(&input, 1.0);
        assert_eq!(exact, input);

        rs.reset();
        let upsampled = rs.process(&input, 0.5);
        assert!(upsampled.len() >= input.len() * 2 - 2);
    }

    #[test]
    fn ffmpeg_fallback_decodes_wma_when_available() {
        // Generate a tiny 0.2s WMA file using ffmpeg if present on host
        let wma = NamedTempFile::with_suffix(".wma").unwrap();
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=0.2",
                "-c:a",
                "wmav2",
            ])
            .arg(wma.path())
            .status();
        let Ok(st) = status else {
            return; // ffmpeg not installed in environment
        };
        if !st.success() {
            return;
        }

        let media = ResolvedMedia::open_uri(wma.path().to_str().unwrap(), Some("wma")).unwrap();
        let mut dec = AudioDecoder::open(media, 48_000).unwrap();
        assert_eq!(dec.info().backend, DecoderBackend::FfmpegFallback);
        let mut frames = 0usize;
        while let Some(chunk) = dec.next_stereo_frames().unwrap() {
            frames += chunk.len() / 2;
        }
        assert!(frames > 2000, "expected decoded WMA frames, got {frames}");
    }

    #[test]
    fn progressive_http_stream_decodes_and_seeks_over_loopback() {
        use std::net::TcpListener;

        let wav_file = write_test_wav(44_100, 1.0);
        let wav_bytes = std::fs::read(wav_file.path()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let payload = wav_bytes.clone();
        let server = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut req_buf = [0u8; 1024];
                let _ = sock.read(&mut req_buf);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = sock.write_all(header.as_bytes());
                // Stream in 16 KiB chunks to exercise progressive reading
                for chunk in payload.chunks(16 * 1024) {
                    let _ = sock.write_all(chunk);
                    let _ = sock.flush();
                }
            }
        });

        let url = format!("http://{addr}/stream.wav");
        let media = ResolvedMedia::open_uri(&url, Some("wav")).unwrap();
        let mut dec = AudioDecoder::open(media, 44_100).unwrap();
        assert_eq!(dec.info().backend, DecoderBackend::Symphonia);
        assert_eq!(dec.info().sample_rate, 44_100);

        let first = dec.next_stereo_frames().unwrap();
        assert!(first.is_some());
        dec.seek(0.5).unwrap();
        let mut after_seek_frames = 0usize;
        while let Some(chunk) = dec.next_stereo_frames().unwrap() {
            after_seek_frames += chunk.len() / 2;
        }
        assert!(
            after_seek_frames > 15_000,
            "expected >15000 frames after 0.5s seek, got {after_seek_frames}"
        );
        let _ = server.join();
    }

    #[test]
    fn ram_prebuffer_default_cap_is_2_mib() {
        let buf = RamPreBuffer::default();
        assert_eq!(buf.max_bytes(), 2 * 1024 * 1024);
        assert!(buf.is_empty());
        assert_eq!(buf.track_id(), None);
    }

    #[test]
    fn ram_prebuffer_respects_cap_and_frame_alignment() {
        // 4 stereo frames = 8 f32 samples = 32 bytes
        let mut buf = RamPreBuffer::with_track("trk-next", 48_000, 2, 32);
        let pushed1 = buf.push_frame(&[0.1, -0.1, 0.2, -0.2, 0.3]);
        // Only 2 complete stereo frames (4 samples) fit from 5-sample input
        assert_eq!(pushed1, 4);
        assert_eq!(buf.len_samples(), 4);
        assert_eq!(buf.len_bytes(), 16);
        assert!(!buf.is_full());

        let pushed2 = buf.push_frame(&[0.4, -0.4, 0.5, -0.5, 0.6, -0.6]);
        // Remaining capacity is 4 samples (16 bytes)
        assert_eq!(pushed2, 4);
        assert_eq!(buf.len_bytes(), 32);
        assert!(buf.is_full());

        let pushed3 = buf.push_frame(&[0.7, -0.7]);
        assert_eq!(pushed3, 0);
    }

    #[test]
    fn ram_prebuffer_matches_track_take_ready_and_clear() {
        let mut buf = RamPreBuffer::with_track("trk-a", 44_100, 2, 1024);
        assert!(buf.matches_track("trk-a"));
        assert!(!buf.matches_track("trk-b"));
        assert_eq!(buf.take_ready("trk-a"), None); // empty

        assert_eq!(buf.push_frame(&[0.25, -0.25, 0.5, -0.5]), 4);
        assert_eq!(buf.take_ready("trk-b"), None); // wrong track keeps data
        assert_eq!(buf.len_samples(), 4);

        let ready = buf.take_ready("trk-a").expect("expected ready chunk");
        assert_eq!(ready.track_id, "trk-a");
        assert_eq!(ready.sample_rate, 44_100);
        assert_eq!(ready.channels, 2);
        assert_eq!(ready.samples, vec![0.25, -0.25, 0.5, -0.5]);
        assert!(buf.is_empty());
        assert_eq!(buf.track_id(), None);

        buf.begin_track("trk-c", 48_000, 2);
        buf.push_frame(&[1.0, -1.0]);
        buf.clear();
        assert!(buf.is_empty());
        assert!(!buf.matches_track("trk-c"));
    }

    #[test]
    fn ram_prebuffer_begin_new_track_replaces_old_buffer() {
        let mut buf = RamPreBuffer::default();
        buf.begin_track("trk-1", 44_100, 2);
        buf.push_frame(&[0.1, 0.2, 0.3, 0.4]);
        assert_eq!(buf.len_samples(), 4);

        buf.begin_track("trk-2", 48_000, 2);
        assert!(buf.is_empty());
        assert!(buf.matches_track("trk-2"));
        assert_eq!(buf.sample_rate(), 48_000);
    }
}
