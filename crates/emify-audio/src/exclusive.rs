use serde::{Deserialize, Serialize};

/// Canonical hardware exclusive DAC backend kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExclusiveBackendKind {
    PipeWireRateMatch,
    AlsaDirect,
    WasapiExclusive,
    CoreAudioHogMode,
    SharedFallback,
}

impl ExclusiveBackendKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::PipeWireRateMatch => "PipeWire Rate-Match",
            Self::AlsaDirect => "ALSA Direct",
            Self::WasapiExclusive => "WASAPI Exclusive",
            Self::CoreAudioHogMode => "CoreAudio Hog Mode",
            Self::SharedFallback => "Shared Fallback",
        }
    }

    pub fn is_exclusive(self) -> bool {
        !matches!(self, Self::SharedFallback)
    }
}

/// Structured result of negotiating an exclusive hardware DAC session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExclusiveBackendNegotiation {
    pub backend: ExclusiveBackendKind,
    pub backend_label: String,
    pub exclusive_locked: bool,
    pub negotiated_sample_rate: Option<u32>,
    pub device_target: Option<String>,
    pub fallback_reason: Option<String>,
}

impl ExclusiveBackendNegotiation {
    pub fn acquired(
        backend: ExclusiveBackendKind,
        negotiated_sample_rate: Option<u32>,
        device_target: Option<String>,
    ) -> Self {
        Self {
            backend,
            backend_label: backend.label().to_string(),
            exclusive_locked: backend.is_exclusive(),
            negotiated_sample_rate,
            device_target,
            fallback_reason: None,
        }
    }

    pub fn shared_fallback(
        reason: impl Into<String>,
        negotiated_sample_rate: Option<u32>,
        device_target: Option<String>,
    ) -> Self {
        Self {
            backend: ExclusiveBackendKind::SharedFallback,
            backend_label: ExclusiveBackendKind::SharedFallback.label().to_string(),
            exclusive_locked: false,
            negotiated_sample_rate,
            device_target,
            fallback_reason: Some(reason.into()),
        }
    }
}

/// Platform-specific release handle held for the lifetime of an active exclusive session.
#[derive(Debug, Default)]
enum PlatformReleaseHandle {
    #[default]
    None,
    #[cfg(target_os = "linux")]
    PipeWireForceRate { active: bool },
    #[cfg(target_os = "windows")]
    WasapiExclusive { _device_name: Option<String> },
    #[cfg(target_os = "macos")]
    CoreAudioHog { device_id: u32, active: bool },
}

/// RAII guard for an active exclusive DAC negotiation.
/// Dropping or calling [`ExclusiveSessionGuard::release`] restores OS audio clock / hog locks.
#[derive(Debug)]
pub struct ExclusiveSessionGuard {
    negotiation: ExclusiveBackendNegotiation,
    release_handle: PlatformReleaseHandle,
}

impl ExclusiveSessionGuard {
    pub fn negotiation(&self) -> &ExclusiveBackendNegotiation {
        &self.negotiation
    }

    pub fn is_exclusive_locked(&self) -> bool {
        self.negotiation.exclusive_locked
    }

    /// Downgrade this session to `"Shared Fallback"` (for example, when downstream stream open fails).
    pub fn downgrade_to_shared_fallback(&mut self, reason: impl Into<String>) {
        self.release();
        self.negotiation = ExclusiveBackendNegotiation::shared_fallback(
            reason,
            self.negotiation.negotiated_sample_rate,
            self.negotiation.device_target.clone(),
        );
    }

    /// Explicitly release any platform-level exclusive lock or clock override.
    pub fn release(&mut self) {
        match &mut self.release_handle {
            PlatformReleaseHandle::None => {}
            #[cfg(target_os = "linux")]
            PlatformReleaseHandle::PipeWireForceRate { active } => {
                if *active {
                    let _ = set_pipewire_force_rate(None);
                    *active = false;
                }
            }
            #[cfg(target_os = "windows")]
            PlatformReleaseHandle::WasapiExclusive { .. } => {
                // Probe client was released before cpal stream open so cpal can claim the endpoint.
            }
            #[cfg(target_os = "macos")]
            PlatformReleaseHandle::CoreAudioHog { device_id, active } => {
                if *active {
                    let _ = macos_release_hog_mode(*device_id);
                    *active = false;
                }
            }
        }
        self.release_handle = PlatformReleaseHandle::None;
    }
}

impl Drop for ExclusiveSessionGuard {
    fn drop(&mut self) {
        self.release();
    }
}

/// Parsed ALSA hardware playback device entry from `/proc/asound/pcm`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlsaHardwareDevice {
    pub card: u32,
    pub device: u32,
    pub name: String,
}

impl AlsaHardwareDevice {
    pub fn hw_id(&self) -> String {
        format!("hw:{},{}", self.card, self.device)
    }
}

/// Availability state of an ALSA hardware playback subdevice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlsaSubdeviceState {
    Available,
    Busy {
        owner_pid: Option<u32>,
        state: String,
    },
    Unknown,
}

/// Pure probe snapshot for Linux exclusive negotiation (used both live and in unit tests).
#[derive(Debug, Clone)]
pub struct LinuxExclusiveProbe {
    pub pipewire_rate_match: Result<Option<u32>, String>,
    pub alsa_devices: Vec<(AlsaHardwareDevice, AlsaSubdeviceState)>,
    pub cpal_output_available: bool,
}

/// Parse `/proc/asound/pcm` text into available ALSA hardware playback devices.
///
/// Example line:
/// `00-00: ALC1220 Analog : ALC1220 Analog : playback 1 : capture 1`
pub fn parse_proc_asound_pcm(contents: &str) -> Vec<AlsaHardwareDevice> {
    let mut devices = Vec::new();
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((id_part, rest)) = line.split_once(':') else {
            continue;
        };
        if !rest.to_ascii_lowercase().contains("playback") {
            continue;
        }
        let Some((card_str, dev_str)) = id_part.trim().split_once('-') else {
            continue;
        };
        let (Ok(card), Ok(device)) = (card_str.trim().parse::<u32>(), dev_str.trim().parse::<u32>())
        else {
            continue;
        };
        let name = rest
            .split(':')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("ALSA Hardware PCM")
            .to_string();
        devices.push(AlsaHardwareDevice { card, device, name });
    }
    devices
}

/// Parse `/proc/asound/card<C>/pcm<D>p/sub0/status` to determine whether the hardware subdevice is busy.
pub fn parse_alsa_subdevice_status(contents: &str, current_pid: u32) -> AlsaSubdeviceState {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return AlsaSubdeviceState::Unknown;
    }
    if trimmed.eq_ignore_ascii_case("closed") {
        return AlsaSubdeviceState::Available;
    }

    let mut state: Option<String> = None;
    let mut owner_pid: Option<u32> = None;

    for line in trimmed.lines() {
        if let Some((key, val)) = line.split_once(':') {
            let k = key.trim().to_ascii_lowercase();
            let v = val.trim();
            if k == "state" {
                state = Some(v.to_string());
            } else if k == "owner_pid" {
                owner_pid = v.parse::<u32>().ok();
            }
        }
    }

    let state_str = state.unwrap_or_else(|| "OPEN".to_string());
    if owner_pid == Some(current_pid) {
        return AlsaSubdeviceState::Available;
    }
    if matches!(
        state_str.to_ascii_uppercase().as_str(),
        "RUNNING" | "PREPARED" | "DRAINING" | "PAUSED" | "OPEN" | "SETUP" | "XRUN"
    ) {
        return AlsaSubdeviceState::Busy {
            owner_pid,
            state: state_str,
        };
    }

    AlsaSubdeviceState::Available
}

/// Evaluate Linux exclusive backend selection from a collected probe snapshot.
pub fn negotiate_linux_from_probe(
    requested_device_id: Option<&str>,
    target_sample_rate: Option<u32>,
    probe: &LinuxExclusiveProbe,
) -> ExclusiveBackendNegotiation {
    let requested_clean = requested_device_id
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let explicit_alsa_hw = requested_clean
        .map(|d| d.starts_with("hw:") || d.starts_with("plughw:"))
        .unwrap_or(false);

    // If the user did not explicitly pin an ALSA hw: device, prefer PipeWire clock rate-match first.
    if !explicit_alsa_hw {
        if let Ok(negotiated_sr) = probe.pipewire_rate_match {
            return ExclusiveBackendNegotiation::acquired(
                ExclusiveBackendKind::PipeWireRateMatch,
                negotiated_sr.or(target_sample_rate),
                requested_clean.map(str::to_string),
            );
        }
    }

    // Attempt ALSA hw: hardware device negotiation.
    if !probe.alsa_devices.is_empty() {
        let matched = if let Some(req) = requested_clean {
            let req_norm = req.strip_prefix("plughw:").map(|s| format!("hw:{s}"));
            let req_lower = req.to_ascii_lowercase();
            probe
                .alsa_devices
                .iter()
                .find(|(dev, _)| {
                    dev.hw_id() == req
                        || req_norm.as_deref() == Some(dev.hw_id().as_str())
                        || dev.name.to_ascii_lowercase().contains(&req_lower)
                })
                .or_else(|| {
                    if explicit_alsa_hw {
                        None
                    } else {
                        probe.alsa_devices.first()
                    }
                })
        } else {
            probe.alsa_devices.first()
        };

        if let Some((dev, state)) = matched {
            return match state {
                AlsaSubdeviceState::Available | AlsaSubdeviceState::Unknown => {
                    if probe.cpal_output_available {
                        ExclusiveBackendNegotiation::acquired(
                            ExclusiveBackendKind::AlsaDirect,
                            target_sample_rate,
                            Some(dev.hw_id()),
                        )
                    } else {
                        ExclusiveBackendNegotiation::shared_fallback(
                            format!(
                                "ALSA {} detected but no active cpal output device is reachable; using Shared Fallback",
                                dev.hw_id()
                            ),
                            target_sample_rate,
                            Some(dev.hw_id()),
                        )
                    }
                }
                AlsaSubdeviceState::Busy { owner_pid, state } => {
                    let owner_desc = owner_pid
                        .map(|p| format!("PID {p}"))
                        .unwrap_or_else(|| "another process".to_string());
                    ExclusiveBackendNegotiation::shared_fallback(
                        format!(
                            "ALSA {} is busy ({state}, held by {owner_desc}); using Shared Fallback",
                            dev.hw_id()
                        ),
                        target_sample_rate,
                        Some(dev.hw_id()),
                    )
                }
            };
        }

        if let Some(req) = requested_clean {
            return ExclusiveBackendNegotiation::shared_fallback(
                format!(
                    "Requested ALSA hardware device '{req}' was not found in /proc/asound/pcm; using Shared Fallback"
                ),
                target_sample_rate,
                Some(req.to_string()),
            );
        }
    }

    let pw_reason = match &probe.pipewire_rate_match {
        Err(e) if !e.is_empty() => format!(" ({e})"),
        _ => String::new(),
    };
    ExclusiveBackendNegotiation::shared_fallback(
        format!(
            "PipeWire rate-match unavailable{pw_reason} and no ALSA hw: playback device available; using Shared Fallback"
        ),
        target_sample_rate,
        requested_clean.map(str::to_string),
    )
}

/// Map a Windows WASAPI HRESULT into a structured `ExclusiveBackendNegotiation`.
/// Kept platform-independent so unit tests can verify busy/unsupported HRESULT fallbacks on all OSes.
pub fn map_wasapi_exclusive_hresult(
    hresult: i32,
    sample_rate: Option<u32>,
    device_target: Option<String>,
) -> ExclusiveBackendNegotiation {
    // Standard WASAPI HRESULT constants:
    // S_OK = 0x00000000
    // AUDCLNT_E_DEVICE_IN_USE = 0x8889000A
    // AUDCLNT_E_UNSUPPORTED_FORMAT = 0x88890008
    // AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED = 0x8889000E
    // AUDCLNT_E_DEVICE_INVALIDATED = 0x88890004
    const S_OK: i32 = 0;
    const AUDCLNT_E_DEVICE_INVALIDATED: i32 = 0x8889_0004_u32 as i32;
    const AUDCLNT_E_UNSUPPORTED_FORMAT: i32 = 0x8889_0008_u32 as i32;
    const AUDCLNT_E_DEVICE_IN_USE: i32 = 0x8889_000A_u32 as i32;
    const AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED: i32 = 0x8889_000E_u32 as i32;

    match hresult {
        S_OK => ExclusiveBackendNegotiation::acquired(
            ExclusiveBackendKind::WasapiExclusive,
            sample_rate,
            device_target,
        ),
        AUDCLNT_E_DEVICE_IN_USE => ExclusiveBackendNegotiation::shared_fallback(
            "WASAPI Exclusive device is busy (AUDCLNT_E_DEVICE_IN_USE); using Shared Fallback",
            sample_rate,
            device_target,
        ),
        AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED => ExclusiveBackendNegotiation::shared_fallback(
            "WASAPI Exclusive mode disabled in Windows sound settings (AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED); using Shared Fallback",
            sample_rate,
            device_target,
        ),
        AUDCLNT_E_UNSUPPORTED_FORMAT => ExclusiveBackendNegotiation::shared_fallback(
            format!(
                "WASAPI Exclusive format{} unsupported by DAC (AUDCLNT_E_UNSUPPORTED_FORMAT); using Shared Fallback",
                sample_rate
                    .map(|sr| format!(" ({sr} Hz)"))
                    .unwrap_or_default()
            ),
            sample_rate,
            device_target,
        ),
        AUDCLNT_E_DEVICE_INVALIDATED => ExclusiveBackendNegotiation::shared_fallback(
            "WASAPI audio endpoint was invalidated/disconnected (AUDCLNT_E_DEVICE_INVALIDATED); using Shared Fallback",
            sample_rate,
            device_target,
        ),
        other => ExclusiveBackendNegotiation::shared_fallback(
            format!(
                "WASAPI Exclusive negotiation failed (HRESULT 0x{:08X}); using Shared Fallback",
                other as u32
            ),
            sample_rate,
            device_target,
        ),
    }
}

/// Evaluate CoreAudio `kAudioDevicePropertyHogMode` ownership before attempting to hog the DAC.
/// Kept platform-independent so unit tests can verify hog-mode contention fallback on all OSes.
pub fn evaluate_coreaudio_hog_owner(
    current_owner_pid: i32,
    our_pid: i32,
    sample_rate: Option<u32>,
    device_target: Option<String>,
) -> Result<(), ExclusiveBackendNegotiation> {
    if current_owner_pid == -1 || current_owner_pid == our_pid {
        Ok(())
    } else {
        Err(ExclusiveBackendNegotiation::shared_fallback(
            format!(
                "CoreAudio DAC is currently hogged by PID {current_owner_pid}; using Shared Fallback"
            ),
            sample_rate,
            device_target,
        ))
    }
}

/// Negotiate an exclusive hardware DAC session on the current OS, returning an RAII guard.
///
/// On ALL platforms, if hardware exclusive access is busy, denied, or unsupported, this function
/// gracefully returns a non-failing [`ExclusiveSessionGuard`] configured as `"Shared Fallback"`
/// with an exact diagnostic `fallback_reason`.
pub fn negotiate_exclusive_session(
    requested_device_id: Option<&str>,
    target_sample_rate: Option<u32>,
    headless: bool,
) -> ExclusiveSessionGuard {
    let valid_sr = target_sample_rate.filter(|r| (44_100..=384_000).contains(r));

    if headless {
        return ExclusiveSessionGuard {
            negotiation: ExclusiveBackendNegotiation::shared_fallback(
                "Headless test engine active; hardware exclusive lock skipped (Shared Fallback)",
                valid_sr,
                requested_device_id.map(str::to_string),
            ),
            release_handle: PlatformReleaseHandle::None,
        };
    }

    #[cfg(target_os = "linux")]
    {
        negotiate_linux_live(requested_device_id, valid_sr)
    }

    #[cfg(target_os = "windows")]
    {
        negotiate_windows_wasapi(requested_device_id, valid_sr)
    }

    #[cfg(target_os = "macos")]
    {
        negotiate_macos_coreaudio_hog(requested_device_id, valid_sr)
    }

    #[cfg(target_os = "android")]
    {
        ExclusiveSessionGuard {
            negotiation: ExclusiveBackendNegotiation::shared_fallback(
                "Exclusive DAC mode is desktop-only; using Android ExoPlayer (Shared Fallback)",
                valid_sr,
                requested_device_id.map(str::to_string),
            ),
            release_handle: PlatformReleaseHandle::None,
        }
    }

    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        target_os = "macos",
        target_os = "android"
    )))]
    {
        ExclusiveSessionGuard {
            negotiation: ExclusiveBackendNegotiation::shared_fallback(
                "Exclusive DAC mode is unsupported on this OS; using Shared Fallback",
                valid_sr,
                requested_device_id.map(str::to_string),
            ),
            release_handle: PlatformReleaseHandle::None,
        }
    }
}

#[cfg(target_os = "linux")]
fn set_pipewire_force_rate(sample_rate: Option<u32>) -> Result<Option<u32>, String> {
    let val = match sample_rate {
        Some(sr) => sr.to_string(),
        None => "0".to_string(),
    };
    let output = std::process::Command::new("pw-metadata")
        .args(["-n", "settings", "0", "clock.force-rate", &val])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("pw-metadata unavailable: {e}"))?;

    if output.status.success() {
        Ok(sample_rate)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("pw-metadata exited with status {}", output.status)
        } else {
            format!("pw-metadata failed: {stderr}")
        })
    }
}

#[cfg(target_os = "linux")]
fn probe_pipewire_available() -> Result<Option<u32>, String> {
    let output = std::process::Command::new("pw-metadata")
        .args(["-n", "settings", "0", "clock.force-rate"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("pw-metadata unavailable: {e}"))?;

    if output.status.success() {
        Ok(None)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("pw-metadata exited with status {}", output.status)
        } else {
            format!("pw-metadata failed: {stderr}")
        })
    }
}

#[cfg(target_os = "linux")]
fn probe_alsa_devices() -> Vec<(AlsaHardwareDevice, AlsaSubdeviceState)> {
    let Ok(pcm_text) = std::fs::read_to_string("/proc/asound/pcm") else {
        return Vec::new();
    };
    let current_pid = std::process::id();
    parse_proc_asound_pcm(&pcm_text)
        .into_iter()
        .map(|dev| {
            let status_path = format!(
                "/proc/asound/card{}/pcm{}p/sub0/status",
                dev.card, dev.device
            );
            let state = match std::fs::read_to_string(&status_path) {
                Ok(content) => parse_alsa_subdevice_status(&content, current_pid),
                Err(_) => AlsaSubdeviceState::Unknown,
            };
            (dev, state)
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn negotiate_linux_live(
    requested_device_id: Option<&str>,
    target_sample_rate: Option<u32>,
) -> ExclusiveSessionGuard {
    use cpal::traits::HostTrait;

    let explicit_alsa_hw = requested_device_id
        .map(str::trim)
        .map(|d| d.starts_with("hw:") || d.starts_with("plughw:"))
        .unwrap_or(false);

    let pipewire_rate_match = if explicit_alsa_hw {
        Err("explicit ALSA hw: target requested".to_string())
    } else if let Some(sr) = target_sample_rate {
        set_pipewire_force_rate(Some(sr))
    } else {
        probe_pipewire_available()
    };

    let cpal_output_available = cpal::default_host().default_output_device().is_some();
    let alsa_devices = if pipewire_rate_match.is_ok() {
        Vec::new()
    } else {
        probe_alsa_devices()
    };

    let probe = LinuxExclusiveProbe {
        pipewire_rate_match,
        alsa_devices,
        cpal_output_available,
    };

    let negotiation = negotiate_linux_from_probe(requested_device_id, target_sample_rate, &probe);
    let release_handle = if negotiation.backend == ExclusiveBackendKind::PipeWireRateMatch
        && target_sample_rate.is_some()
    {
        PlatformReleaseHandle::PipeWireForceRate { active: true }
    } else {
        PlatformReleaseHandle::None
    };

    ExclusiveSessionGuard {
        negotiation,
        release_handle,
    }
}

#[cfg(target_os = "windows")]
fn negotiate_windows_wasapi(
    requested_device_id: Option<&str>,
    target_sample_rate: Option<u32>,
) -> ExclusiveSessionGuard {
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_STREAMFLAGS_NOPERSIST, WAVEFORMATEX,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    let device_label = requested_device_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let result: Result<ExclusiveBackendNegotiation, ExclusiveBackendNegotiation> = unsafe {
        // Initialize COM on this thread (ignore RPC_E_CHANGED_MODE if already initialized).
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| {
                map_wasapi_exclusive_hresult(e.code().0, target_sample_rate, device_label.clone())
            })?;

        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| {
                map_wasapi_exclusive_hresult(e.code().0, target_sample_rate, device_label.clone())
            })?;

        let audio_client: IAudioClient =
            device.Activate(CLSCTX_ALL, None).map_err(|e| {
                map_wasapi_exclusive_hresult(e.code().0, target_sample_rate, device_label.clone())
            })?;

        let mix_fmt_ptr = audio_client.GetMixFormat().map_err(|e| {
            map_wasapi_exclusive_hresult(e.code().0, target_sample_rate, device_label.clone())
        })?;

        // H10: Keep the COM-allocated WAVEFORMATEX / WAVEFORMATEXTENSIBLE buffer alive via an RAII
        // guard and mutate nSamplesPerSec / nAvgBytesPerSec in place so WASAPI never reads past
        // a truncated stack copy when cbSize > 0.
        struct CoTaskMemWaveFormatGuard(*mut WAVEFORMATEX);
        impl Drop for CoTaskMemWaveFormatGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        CoTaskMemFree(Some(self.0 as *const core::ffi::c_void));
                    }
                }
            }
        }
        let mix_fmt_guard = CoTaskMemWaveFormatGuard(mix_fmt_ptr);

        let fmt_ref = &mut *mix_fmt_guard.0;
        let probe_sr = target_sample_rate.unwrap_or(fmt_ref.nSamplesPerSec);
        fmt_ref.nSamplesPerSec = probe_sr;
        fmt_ref.nAvgBytesPerSec = fmt_ref
            .nSamplesPerSec
            .saturating_mul(fmt_ref.nBlockAlign as u32);

        let hr_supported = audio_client.IsFormatSupported(
            AUDCLNT_SHAREMODE_EXCLUSIVE,
            mix_fmt_guard.0 as *const WAVEFORMATEX,
            None,
        );
        if hr_supported.is_err() {
            return ExclusiveSessionGuard {
                negotiation: map_wasapi_exclusive_hresult(
                    hr_supported.0,
                    Some(probe_sr),
                    device_label,
                ),
                release_handle: PlatformReleaseHandle::None,
            };
        }

        let mut default_period: i64 = 0;
        let mut min_period: i64 = 0;
        let _ = audio_client.GetDevicePeriod(Some(&mut default_period), Some(&mut min_period));
        let hns_period = if min_period > 0 {
            min_period
        } else {
            default_period.max(100_000)
        };

        // Verify exclusive hardware lock availability via AUDCLNT_SHAREMODE_EXCLUSIVE.
        let init_res = audio_client.Initialize(
            AUDCLNT_SHAREMODE_EXCLUSIVE,
            AUDCLNT_STREAMFLAGS_NOPERSIST,
            hns_period,
            0,
            mix_fmt_guard.0 as *const WAVEFORMATEX,
            None,
        );
        match init_res {
            Ok(()) => {
                // Drop probe IAudioClient immediately so the playback stream can open the DAC cleanly.
                drop(audio_client);
                Ok(ExclusiveBackendNegotiation::acquired(
                    ExclusiveBackendKind::WasapiExclusive,
                    Some(probe_sr),
                    device_label.clone(),
                ))
            }
            Err(e) => Err(map_wasapi_exclusive_hresult(
                e.code().0,
                Some(probe_sr),
                device_label.clone(),
            )),
        }
    };

    match result {
        Ok(negotiation) => ExclusiveSessionGuard {
            negotiation,
            release_handle: PlatformReleaseHandle::WasapiExclusive {
                _device_name: device_label,
            },
        },
        Err(fallback) => ExclusiveSessionGuard {
            negotiation: fallback,
            release_handle: PlatformReleaseHandle::None,
        },
    }
}

#[cfg(target_os = "macos")]
mod macos_coreaudio {
    use core::ffi::c_void;

    pub type AudioObjectID = u32;
    pub type AudioDeviceID = AudioObjectID;
    pub type OSStatus = i32;

    pub const K_AUDIO_OBJECT_SYSTEM_OBJECT: AudioObjectID = 1;
    // 'dOut' = 0x644F7574
    pub const K_AUDIO_HARDWARE_PROPERTY_DEFAULT_OUTPUT_DEVICE: u32 = 0x644F_7574;
    // 'oink' = 0x6F696E6B (kAudioDevicePropertyHogMode)
    pub const K_AUDIO_DEVICE_PROPERTY_HOG_MODE: u32 = 0x6F69_6E6B;
    // 'glob' = 0x676C6F62
    pub const K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL: u32 = 0x676C_6F62;
    // 'outp' = 0x6F757470
    pub const K_AUDIO_OBJECT_PROPERTY_SCOPE_OUTPUT: u32 = 0x6F75_7470;
    pub const K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN: u32 = 0;

    #[repr(C)]
    pub struct AudioObjectPropertyAddress {
        pub m_selector: u32,
        pub m_scope: u32,
        pub m_element: u32,
    }

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        pub fn AudioObjectGetPropertyData(
            in_object_id: AudioObjectID,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> OSStatus;

        pub fn AudioObjectSetPropertyData(
            in_object_id: AudioObjectID,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            in_data_size: u32,
            in_data: *const c_void,
        ) -> OSStatus;
    }
}

#[cfg(target_os = "macos")]
fn macos_release_hog_mode(device_id: u32) -> Result<(), i32> {
    use core::ffi::c_void;
    use macos_coreaudio::*;

    let addr = AudioObjectPropertyAddress {
        m_selector: K_AUDIO_DEVICE_PROPERTY_HOG_MODE,
        m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_OUTPUT,
        m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
    };
    let mut release_pid: i32 = -1;
    let status = unsafe {
        AudioObjectSetPropertyData(
            device_id,
            &addr,
            0,
            core::ptr::null(),
            core::mem::size_of::<i32>() as u32,
            &mut release_pid as *mut i32 as *const c_void,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(status)
    }
}

#[cfg(target_os = "macos")]
fn negotiate_macos_coreaudio_hog(
    requested_device_id: Option<&str>,
    target_sample_rate: Option<u32>,
) -> ExclusiveSessionGuard {
    use core::ffi::c_void;
    use macos_coreaudio::*;

    let device_label = requested_device_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let default_addr = AudioObjectPropertyAddress {
        m_selector: K_AUDIO_HARDWARE_PROPERTY_DEFAULT_OUTPUT_DEVICE,
        m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
        m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
    };

    let mut device_id: AudioDeviceID = 0;
    let mut size = core::mem::size_of::<AudioDeviceID>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(
            K_AUDIO_OBJECT_SYSTEM_OBJECT,
            &default_addr,
            0,
            core::ptr::null(),
            &mut size,
            &mut device_id as *mut AudioDeviceID as *mut c_void,
        )
    };
    if status != 0 || device_id == 0 {
        return ExclusiveSessionGuard {
            negotiation: ExclusiveBackendNegotiation::shared_fallback(
                format!(
                    "CoreAudio default output device query failed (OSStatus {status}); using Shared Fallback"
                ),
                target_sample_rate,
                device_label,
            ),
            release_handle: PlatformReleaseHandle::None,
        };
    }

    let hog_addr = AudioObjectPropertyAddress {
        m_selector: K_AUDIO_DEVICE_PROPERTY_HOG_MODE,
        m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_OUTPUT,
        m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
    };

    let mut current_owner: i32 = -1;
    let mut pid_size = core::mem::size_of::<i32>() as u32;
    let get_status = unsafe {
        AudioObjectGetPropertyData(
            device_id,
            &hog_addr,
            0,
            core::ptr::null(),
            &mut pid_size,
            &mut current_owner as *mut i32 as *mut c_void,
        )
    };

    let our_pid = std::process::id() as i32;
    if get_status == 0 {
        if let Err(fallback) =
            evaluate_coreaudio_hog_owner(current_owner, our_pid, target_sample_rate, device_label.clone())
        {
            return ExclusiveSessionGuard {
                negotiation: fallback,
                release_handle: PlatformReleaseHandle::None,
            };
        }
    }

    let mut desired_pid: i32 = our_pid;
    let set_status = unsafe {
        AudioObjectSetPropertyData(
            device_id,
            &hog_addr,
            0,
            core::ptr::null(),
            core::mem::size_of::<i32>() as u32,
            &mut desired_pid as *mut i32 as *const c_void,
        )
    };
    if set_status != 0 {
        return ExclusiveSessionGuard {
            negotiation: ExclusiveBackendNegotiation::shared_fallback(
                format!(
                    "CoreAudio Hog Mode (kAudioDevicePropertyHogMode) denied (OSStatus {set_status}); using Shared Fallback"
                ),
                target_sample_rate,
                device_label,
            ),
            release_handle: PlatformReleaseHandle::None,
        };
    }

    ExclusiveSessionGuard {
        negotiation: ExclusiveBackendNegotiation::acquired(
            ExclusiveBackendKind::CoreAudioHogMode,
            target_sample_rate,
            device_label.or_else(|| Some(format!("CoreAudio:{device_id}"))),
        ),
        release_handle: PlatformReleaseHandle::CoreAudioHog {
            device_id,
            active: true,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_prefers_pipewire_rate_match_when_available() {
        let probe = LinuxExclusiveProbe {
            pipewire_rate_match: Ok(Some(96_000)),
            alsa_devices: vec![(
                AlsaHardwareDevice {
                    card: 0,
                    device: 0,
                    name: "USB Audio DAC".into(),
                },
                AlsaSubdeviceState::Available,
            )],
            cpal_output_available: true,
        };

        let result = negotiate_linux_from_probe(None, Some(96_000), &probe);
        assert_eq!(result.backend, ExclusiveBackendKind::PipeWireRateMatch);
        assert_eq!(result.backend_label, "PipeWire Rate-Match");
        assert!(result.exclusive_locked);
        assert_eq!(result.negotiated_sample_rate, Some(96_000));
        assert!(result.fallback_reason.is_none());
    }

    #[test]
    fn linux_selects_alsa_hw_direct_when_pipewire_unavailable_and_device_free() {
        let probe = LinuxExclusiveProbe {
            pipewire_rate_match: Err("pw-metadata unavailable".into()),
            alsa_devices: vec![(
                AlsaHardwareDevice {
                    card: 1,
                    device: 0,
                    name: "Topping E30 II".into(),
                },
                AlsaSubdeviceState::Available,
            )],
            cpal_output_available: true,
        };

        let result = negotiate_linux_from_probe(Some("hw:1,0"), Some(192_000), &probe);
        assert_eq!(result.backend, ExclusiveBackendKind::AlsaDirect);
        assert_eq!(result.backend_label, "ALSA Direct");
        assert!(result.exclusive_locked);
        assert_eq!(result.device_target.as_deref(), Some("hw:1,0"));
        assert_eq!(result.negotiated_sample_rate, Some(192_000));
        assert!(result.fallback_reason.is_none());
    }

    #[test]
    fn linux_falls_back_to_shared_when_alsa_hw_device_is_busy() {
        let probe = LinuxExclusiveProbe {
            pipewire_rate_match: Err("pw-metadata unavailable".into()),
            alsa_devices: vec![(
                AlsaHardwareDevice {
                    card: 0,
                    device: 0,
                    name: "ALC1220 Analog".into(),
                },
                AlsaSubdeviceState::Busy {
                    owner_pid: Some(4242),
                    state: "RUNNING".into(),
                },
            )],
            cpal_output_available: true,
        };

        let result = negotiate_linux_from_probe(None, Some(48_000), &probe);
        assert_eq!(result.backend, ExclusiveBackendKind::SharedFallback);
        assert_eq!(result.backend_label, "Shared Fallback");
        assert!(!result.exclusive_locked);
        let reason = result.fallback_reason.expect("expected fallback reason");
        assert!(reason.contains("hw:0,0"));
        assert!(reason.contains("4242"));
        assert!(reason.contains("Shared Fallback"));
    }

    #[test]
    fn parses_proc_asound_pcm_and_subdevice_status_accurately() {
        let pcm_sample = "\
00-00: ALC1220 Analog : ALC1220 Analog : playback 1 : capture 1
00-02: ALC1220 Alt Analog : ALC1220 Alt Analog : capture 1
01-00: USB Audio : USB Audio : playback 1
";
        let devices = parse_proc_asound_pcm(pcm_sample);
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].hw_id(), "hw:0,0");
        assert_eq!(devices[0].name, "ALC1220 Analog");
        assert_eq!(devices[1].hw_id(), "hw:1,0");

        assert_eq!(
            parse_alsa_subdevice_status("closed\n", 1000),
            AlsaSubdeviceState::Available
        );
        assert_eq!(
            parse_alsa_subdevice_status("state: RUNNING\nowner_pid   : 1000\n", 1000),
            AlsaSubdeviceState::Available
        );
        assert_eq!(
            parse_alsa_subdevice_status("state: RUNNING\nowner_pid   : 9999\n", 1000),
            AlsaSubdeviceState::Busy {
                owner_pid: Some(9999),
                state: "RUNNING".into(),
            }
        );
    }

    #[test]
    fn wasapi_hresult_mapping_handles_success_and_busy_fallback() {
        let ok = map_wasapi_exclusive_hresult(0, Some(96_000), Some("USB DAC".into()));
        assert_eq!(ok.backend, ExclusiveBackendKind::WasapiExclusive);
        assert_eq!(ok.backend_label, "WASAPI Exclusive");
        assert!(ok.exclusive_locked);
        assert!(ok.fallback_reason.is_none());

        let busy = map_wasapi_exclusive_hresult(
            0x8889_000A_u32 as i32,
            Some(96_000),
            Some("USB DAC".into()),
        );
        assert_eq!(busy.backend, ExclusiveBackendKind::SharedFallback);
        assert_eq!(busy.backend_label, "Shared Fallback");
        assert!(!busy.exclusive_locked);
        assert!(busy
            .fallback_reason
            .as_deref()
            .unwrap_or_default()
            .contains("AUDCLNT_E_DEVICE_IN_USE"));
    }

    #[test]
    fn coreaudio_hog_owner_check_detects_other_process_contention() {
        assert!(evaluate_coreaudio_hog_owner(-1, 500, Some(48_000), None).is_ok());
        assert!(evaluate_coreaudio_hog_owner(500, 500, Some(48_000), None).is_ok());

        let err = evaluate_coreaudio_hog_owner(777, 500, Some(192_000), Some("DAC".into()))
            .expect_err("expected hog contention fallback");
        assert_eq!(err.backend, ExclusiveBackendKind::SharedFallback);
        assert_eq!(err.backend_label, "Shared Fallback");
        assert!(!err.exclusive_locked);
        assert!(err
            .fallback_reason
            .as_deref()
            .unwrap_or_default()
            .contains("777"));
    }

    #[test]
    fn headless_negotiation_safely_returns_shared_fallback_and_downgrade_works() {
        let mut guard = negotiate_exclusive_session(None, Some(44_100), true);
        assert_eq!(
            guard.negotiation().backend,
            ExclusiveBackendKind::SharedFallback
        );
        assert_eq!(guard.negotiation().backend_label, "Shared Fallback");
        assert!(!guard.is_exclusive_locked());

        guard.downgrade_to_shared_fallback("Simulated busy device during stream open");
        assert_eq!(guard.negotiation().backend_label, "Shared Fallback");
        assert!(guard
            .negotiation()
            .fallback_reason
            .as_deref()
            .unwrap_or_default()
            .contains("Simulated busy device"));
    }
}
