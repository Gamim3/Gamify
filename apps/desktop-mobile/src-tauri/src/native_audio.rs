use emify_audio::dsp::{EqConfig, KaraokeConfig, ReplayGainMode};
use emify_audio::engine::{
    AudioOutputDevice, EngineStateSnapshot, LoadTrackRequest, TransitionConfig,
};

#[cfg(desktop)]
use emify_audio::engine::{EngineEvent, NativeAudioEngine};
#[cfg(desktop)]
use std::sync::Arc;
#[cfg(desktop)]
use tauri::{Emitter, Manager};

pub struct NativeAudioState {
    #[cfg(desktop)]
    pub engine: NativeAudioEngine,
}

impl NativeAudioState {
    pub fn new(app_handle: tauri::AppHandle) -> Self {
        #[cfg(desktop)]
        {
            let handle = app_handle.clone();
            let engine = NativeAudioEngine::new(Some(Arc::new(move |event: EngineEvent| {
                if let Some(tray_audio) =
                    handle.try_state::<crate::tray_audio::TrayAudioState>()
                {
                    if tray_audio.is_active() {
                        tray_audio.handle_engine_event(&handle, &event);
                    }
                }
                if let Some(win) = handle.get_webview_window("main") {
                    let _ = win.emit("emify-audio-event", &event);
                }
            })));
            Self { engine }
        }
        #[cfg(not(desktop))]
        {
            let _ = app_handle;
            Self {}
        }
    }
}

#[tauri::command]
pub fn native_audio_state(state: tauri::State<'_, NativeAudioState>) -> EngineStateSnapshot {
    #[cfg(desktop)]
    {
        state.engine.get_state()
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
        EngineStateSnapshot {
            available: false,
            ..Default::default()
        }
    }
}

#[tauri::command]
pub fn native_audio_get_fft(state: tauri::State<'_, NativeAudioState>) -> tauri::ipc::Response {
    #[cfg(desktop)]
    {
        tauri::ipc::Response::new(state.engine.get_fft_bins())
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
        tauri::ipc::Response::new(vec![0u8; 32])
    }
}

#[tauri::command]
pub fn native_audio_get_mir_energy(state: tauri::State<'_, NativeAudioState>) -> f32 {
    #[cfg(desktop)]
    {
        state.engine.get_mir_energy()
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
        0.0
    }
}

#[tauri::command]
pub fn native_audio_list_devices() -> Vec<AudioOutputDevice> {
    #[cfg(desktop)]
    {
        NativeAudioEngine::list_output_devices()
    }
    #[cfg(not(desktop))]
    {
        Vec::new()
    }
}

fn validate_load_track_uri(raw_uri: &str) -> Result<(), String> {
    let trimmed = raw_uri.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid track URI: empty or contains NUL byte".into());
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        if trimmed.chars().any(|c| c.is_control()) {
            return Err("Invalid track URL: contains control characters".into());
        }
        return Ok(());
    }

    let candidate_path = if lower.starts_with("file://") {
        let stripped = &trimmed[7..];
        #[cfg(windows)]
        let stripped = stripped.strip_prefix('/').unwrap_or(stripped);
        stripped
    } else if let Some(scheme_idx) = trimmed.find("://") {
        let scheme = &trimmed[..scheme_idx];
        return Err(format!("Unsupported track URI scheme: {scheme}"));
    } else {
        trimmed
    };

    #[cfg(unix)]
    {
        if candidate_path.starts_with("/dev/")
            || candidate_path == "/dev"
            || candidate_path.starts_with("/proc/")
            || candidate_path.starts_with("/sys/")
        {
            return Err("Refusing to load non-regular device or virtual filesystem path".into());
        }
    }

    let canonical = std::fs::canonicalize(candidate_path)
        .map_err(|_| "Local track file does not exist or cannot be resolved".to_string())?;

    #[cfg(unix)]
    {
        let canonical_str = canonical.to_string_lossy();
        if canonical_str.starts_with("/dev/")
            || canonical_str == "/dev"
            || canonical_str.starts_with("/proc/")
            || canonical_str.starts_with("/sys/")
        {
            return Err("Refusing to load non-regular device or virtual filesystem path".into());
        }
    }

    let meta = std::fs::metadata(&canonical)
        .map_err(|_| "Unable to inspect local track file metadata".to_string())?;
    if !meta.is_file() {
        return Err("Local track path must be a regular file".into());
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_load_and_play(
    state: tauri::State<'_, NativeAudioState>,
    request: LoadTrackRequest,
) -> Result<(), String> {
    validate_load_track_uri(&request.uri)?;
    #[cfg(desktop)]
    {
        state.engine.load_and_play(request);
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, request);
        Err("Native desktop audio engine is not active on mobile".into())
    }
}

#[tauri::command]
pub fn native_audio_preload_next(
    state: tauri::State<'_, NativeAudioState>,
    request: LoadTrackRequest,
) -> Result<(), String> {
    validate_load_track_uri(&request.uri)?;
    #[cfg(desktop)]
    {
        state.engine.preload_next(request);
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, request);
        Ok(())
    }
}

#[tauri::command]
pub fn native_audio_play(state: tauri::State<'_, NativeAudioState>) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.play();
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_pause(state: tauri::State<'_, NativeAudioState>) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.pause();
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_stop(state: tauri::State<'_, NativeAudioState>) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.stop();
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_seek(
    state: tauri::State<'_, NativeAudioState>,
    position_secs: f64,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.seek(position_secs);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, position_secs);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_volume(
    state: tauri::State<'_, NativeAudioState>,
    volume: f32,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_volume(volume);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, volume);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_muted(
    state: tauri::State<'_, NativeAudioState>,
    muted: bool,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_muted(muted);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, muted);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_speed(
    state: tauri::State<'_, NativeAudioState>,
    speed: f32,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_playback_speed(speed);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, speed);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_eq(
    state: tauri::State<'_, NativeAudioState>,
    config: EqConfig,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_eq(config);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, config);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_replay_gain(
    state: tauri::State<'_, NativeAudioState>,
    mode: ReplayGainMode,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_replay_gain_mode(mode);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, mode);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_karaoke(
    state: tauri::State<'_, NativeAudioState>,
    config: KaraokeConfig,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_karaoke(config);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, config);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_transition(
    state: tauri::State<'_, NativeAudioState>,
    config: TransitionConfig,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_transition(config);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, config);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_bit_perfect(
    state: tauri::State<'_, NativeAudioState>,
    enabled: bool,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_bit_perfect(enabled);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, enabled);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_exclusive_mode(
    state: tauri::State<'_, NativeAudioState>,
    enabled: bool,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_exclusive_mode(enabled);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, enabled);
    }
    Ok(())
}

#[tauri::command]
pub fn native_audio_set_output_device(
    state: tauri::State<'_, NativeAudioState>,
    device_id: Option<String>,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        state.engine.set_output_device(device_id);
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, device_id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_load_track_uri;

    #[test]
    fn allows_http_and_https_uris() {
        assert!(validate_load_track_uri("https://music.example.com/stream/123").is_ok());
        assert!(validate_load_track_uri("http://127.0.0.1:4533/rest/stream?id=1").is_ok());
    }

    #[test]
    fn rejects_unsupported_schemes_and_empty() {
        assert!(validate_load_track_uri("").is_err());
        assert!(validate_load_track_uri("ftp://example.com/track.mp3").is_err());
        assert!(validate_load_track_uri("https://example.com/a\nb").is_err());
    }

    #[test]
    fn allows_regular_file_and_rejects_devices_and_dirs() {
        let dir = std::env::temp_dir().join(format!("emify_native_audio_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("sample.flac");
        std::fs::write(&file, b"fake audio").unwrap();

        assert!(validate_load_track_uri(&file.to_string_lossy()).is_ok());
        assert!(validate_load_track_uri(&format!("file://{}", file.to_string_lossy())).is_ok());
        assert!(validate_load_track_uri(&dir.to_string_lossy()).is_err());
        #[cfg(unix)]
        {
            assert!(validate_load_track_uri("/dev/null").is_err());
            assert!(validate_load_track_uri("file:///dev/zero").is_err());
        }

        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir(&dir);
    }
}
