# Gamify — Complete Feature & Roadmap List

> **Current Release:** `v2.7.0` (Full) / `v1.0.0-lite` (Gamify Lite)  
> **Status Legend:** `Released` | `In Dev` | `Planned` | `Not Planned`

---

## 1. Sound & Audio Engine

| Feature | Status | Version | What it does |
|---|---|---|---|
| **Dual-Deck Gapless & FlowMix** | `Released` | `v1.0.0` / `v2.7.0` | True gapless track handoff, smooth FlowMix crossfading, 5 hard dual-deck audio invariants & crossfade on >2s timeline seeks |
| **Signal Path & Track Inspector** | `Released` | `v1.0.0` | Live DSP chain, codec, bit depth, sample rate, and ReplayGain inspector |
| **Multi-Band EQ & Visualizer** | `Released` | `v1.0.0` | Custom equalizer presets, ReplayGain, and real-time audio visualizer (`EqualizerModal`, `AudioVisualizer`) |
| **Perceptual Volume Curve** | `Released` | `v1.0.0` | Exponential volume curve matching natural human loudness perception and PipeWire gain scaling |
| **Vocal Attenuation (Karaoke DSP)** | `Released` | `v1.0.0` | Real-time vocal reduction (`0–100%`) for karaoke playback |
| **Speaker / DAC Output Picker (`setSinkId`)** | `Released` | `v2.0.0` | Select local speakers/DACs directly from `PlayerBar` with browser device-unlock |
| **Rust Native Audio Engine (`emify-audio`)** | `Released` | `v2.0.0` | `symphonia` + `cpal` native decoder, DSP pipeline, and `emify-audio-daemon` JSON-RPC backend for Electron & Tauri |
| **Android Audio Compatibility Gate** | `Released` | `v2.1.3` | Gates `cpal`/`oboe-sys` out of Android builds to prevent `__gxx_personality_v0` link errors |
| **Bit-Perfect Exclusive Mode (`exclusive.rs`)** | `Released` | `v2.4.0` / `v2.6.1` | Multi-OS Exclusive DAC (`exclusive.rs`) — direct WASAPI Exclusive / CoreAudio Hog / PipeWire / ALSA Direct bypass without OS resampling |
| **Rust DSP Port (`emify-audio`)** | `Released` | `v2.6.1` | Native Rust DSP chain: Parametric EQ (PK/LS/HS biquads), AutoEQ headphone profiles, Bauer stereophonic-to-binaural Crossfeed, Stereo Balance, and Mono fold-down |
| **Progressive HTTP Rust Streaming** | `Released` | `v2.4.2` | Buffered HTTP Range ring-buffer streaming in `emify-audio` for instant Hi-Res FLAC playback |
| **MIR Perceived Energy Engine (`acousticEnergy.ts`)** | `Released` | `v2.7.0` | Decouples perceived energy from raw BPM using live FFT RMS loudness, spectral centroid, spectral flux, ReplayGain LUFS/crest factor & timbre cues |
| **Velocity-Sensitive Infinite Sleep Timer** | `Released` | `v2.7.0-dev-4.11` | Scroll-speed ruler slider (1m / 5m / 15m steps) with toggleable End-of-Track smooth ramp-down in EQ & Now Playing 3-dots menu |
| **Sample-Accurate Multi-Room Sync** | `Planned` | `v3.0.0` | Sub-10ms synchronized multi-room playback across Desktop, Mobile, and Companion nodes |
| **AI Stem Karaoke (Demucs)** | `Not Planned` | `—` | Companion-side AI vocal/instrumental stem separation for studio-grade karaoke |

---

## 2. App & Platform

| Feature | Status | Version | What it does |
|---|---|---|---|
| **Desktop Electron Full (`@emify/desktop-electron`)** | `Released` | `v1.0.0` / `v2.0.0` | Chromium/Electron 42 desktop app (`.deb`, `.exe`, `.dmg`, Flatpak, Arch `PKGBUILD`) with Rust audio daemon & EPIPE sandbox fix (`v2.0.1`) |
| **Companion Server (`apps/companion`)** | `Released` | `v1.0.0` | Rust Axum/WebSocket backend for Connect, Jam, Cast, Ingest, Radio, and Share |
| **Embedded Companion Sidecar** | `Released` | `v2.0.0` | Bundled Companion binary inside Electron + graceful Companion-less UX fallback |
| **Discord Rich Presence & Media Keys** | `Released` | `v1.0.0` | Shows live now-playing status in Discord and supports OS hardware media keys (`MediaSession`) |
| **Unified `__GAMIFY_NATIVE__` Bridge** | `Released` | `v2.0.0` | Single capability bridge across Electron, Tauri, and Web (`nativeBridge.ts`) |
| **Gamify Lite (`VITE_GAMIFY_FLAVOR=lite`)** | `Released` | `v1.0.0-lite` | Lightweight Tauri (`dev.emify.lite`) desktop build with Rust audio (`deb`, `AppImage`, `exe`, `msi`, `dmg`) |
| **GitHub Release & Connect Auto-Updater** | `Released` | `v2.0.0` / `v2.1.0` | In-app GitHub Release update checker and authenticated Gamify Connect auto-update system behind Navidrome login |
| **Android Auto Offline & Adaptive Sync** | `Released` | `v2.0.0` | Native `GamifyMediaLibraryService`, browse tree, voice search, scrobble tracker, offline store, and adaptive sync scheduler |
| **Android 15/16 Release & 16KB Alignment** | `Released` | `v2.1.2` | 16KB ELF page-size alignment for Pixel Android 15/16, ProGuard keep rules, and safe `MainActivity` `MediaController` bind |
| **Jetpack Glance Widgets** | `Released` | `v2.2.0` | `NowPlayingGlanceWidget` and `QuickLaunchGlanceWidget` with configuration activity, snapshots, and theme resolver |
| **Android System UI, Tile, Shortcuts & PiP** | `Released` | `v2.2.0` | Quick Settings tile, app launcher shortcuts, Picture-in-Picture (`PipMiniView`), deep links, and artwork disk cache |
| **Security Hardening (Companion & Web)** | `Released` | `v2.1.1` / `v2.2.1` | Chromecast TLS TOFU cert pinning, 14-char Jam room codes + constant-time token compare, WS origin & pre-auth limits, `crypto.subtle` credential sealing, and safe `?companion=` origin validation |
| **Android 16KB Zipalign & Windows Lite CI** | `Released` | `v2.2.2` | Automated Android `sdkmanager` 16KB zipalign setup and Windows `build:lite` release pipeline (`.env.lite`) |
| **Proxmox LXC In-Place Updater** | `Released` | `v2.0.0` | Script (`deploy/update-proxmox-lxc.sh`) for updating self-hosted Proxmox LXC deployments |
| **Wear OS Companion Controls (`:wear` Gradle)** | `Released` | `v2.4.0` / `v2.6.1` | Smartwatch playback controls, wrist-based queue/volume management, and dedicated `:wear` Gradle build |
| **Android FIFO/Direct Bridge & Dual-ExoPlayer Crossfade** | `Released` | `v2.6.1` | FIFO/Direct `GamifyAutoBridge`, Dual-ExoPlayer smooth crossfade, Cold-Start Resume, and Infinite Queue auto-refill |
| **Multi-Server Music Backends** | `Released` | `v2.4.0` / `v2.6.0` | Switch between OpenSubsonic/Navidrome, Jellyfin, and Plex servers with isolated offline caches — works with and without Gamify Connect |
| **Gamify Link Toolset (`Link Toolset` v2)** | `Released` | `v2.5.0` / `v2.7.0` | Optional Desktop/Mobile local sidecar with `/health`, modular feature toggles (Cast, Ingest, Disk Library, Scrobble/Metadata), live logs & Settings controls |
| **Plugin & Native Expansion Seams (`DspChain` + `NativeExtensionHost`)** | `Released` | `v2.4.2` / `v2.6.0` | Future-proof `pluginRegistry.ts`, `DspChain` audio pipeline hooks, and `NativeExtensionHost` runtime seams for `v3.0.0` & Gamify DJ+ |
| **GamifyAPI Toggleable Plugin System** | `Released` | `v2.6.0` / `v2.7.0` | Toggleable first-party & local side-loaded plugin runtime (`GamifyAPI`) with strict manifest & permission validation |
| **Local LAN Remote-Update Tool (Gamify Link)** | `Released` | `v2.6.0` | SHA-256 verified LAN release distribution via `UPDATES_DIR`, live WebSocket update push, and optional GitHub release cache sync |
| **Linux & Desktop OS Media Controls** | `Released` | `v2.6.0` | Hardened MPRIS/D-Bus and OS hardware media key integration across Linux and Desktop targets |
| **Clean Public Distribution (No Built-in Downloaders)** | `Released` | `v2.7.0` | Provided "as is" with zero built-in media downloaders, fair-use external APIs, and local-only plugin side-loading |
| **Gamify DJ+ (Expansion)** | `Planned` | `v3.0.0` | Possible expansion on Gamify/Gamify Lite with advanced studio/DJ/Hi-Fi controls, enhanced karaoke support, and potential DJ sound-system support |
| **GamifAI (Optional First-Party AI Server)** | `Planned` | `v3.1.0` | Optional `GamifyAPI` plugin replacing/upgrading built-in AudioMuse-AI with a faster, better-optimized first-party AI server |
| **Gamify SoundFX Engine (Addon)** | `Planned` | `v3.2.0` | Optional SFX library & instant soundboard addon (layered over DJ+ & AutoMix with auto-ducking, ambient loops & MIDI/hotkey triggers) for radio stations, D&D campaigns & live events |

---

## 3. UX & Workflows

| Feature | Status | Version | What it does |
|---|---|---|---|
| **Power Library Table & Filters** | `Released` | `v1.0.0` | Multi-column sorting, BPM/year/codec/rating filters, and virtualized scrolling (`LibraryView`) |
| **Queue Snapshots & Swipe Undo** | `Released` | `v1.0.0` / `v2.0.0` | Save/restore queues, swipe-to-remove with undo (`UpNextQueueList`, `SwipeableTrackRow`), and stable Fisher-Yates shuffle |
| **Gamify Link & Independent Playback** | `Released` | `v1.0.0` / `v2.7.0` | Live cross-device playback control, OS device naming, live `PlayerBar` remote sync, and Independent Playback mode |
| **Chromecast & UPnP/DLNA Casting** | `Released` | `v1.0.0` | Cast audio to Chromecast and DLNA speakers via Companion LAN media proxy |
| **Listening Rooms & Party Remote** | `Released` | `v1.0.0` / `v2.7.0` | Synced group listening & shared host queue with QR guest invites (`JamGuestView`, `ConnectJamView`) |
| **Public Track & Mixtape Sharing** | `Released` | `v1.0.0` / `v2.7.0` | Generate shareable public track & live-mixed Mixtape links (`ShareTrackModal`, `PublicShareView`) |
| **Internet Radio, Endless Queue & Daily Cuts** | `Released` | `v1.0.0` / `v2.7.0` | Web radio stations (`RadioView`), Endless Queue auto-radio, 4-Tab Discover Hub, and Flow-Powered Daily Cuts (`DiscoverMixesSection`) |
| **LRCLIB + Navidrome Synced & Romaji Lyrics** | `Released` | `v2.0.0` / `v2.7.0` | Multi-pass LRCLIB lyrics lookup with per-line Romaji romanization, translated metadata overlay, source switcher, and -0.5s/+0.5s timing nudge |
| **Damerau-Levenshtein Fuzzy Search & `Cmd/Ctrl+K`** | `Released` | `v2.0.0` | Typo-tolerant (3+ char) search across Sidebar, Library, Albums, Artists, and Command Palette |
| **Missing Albums & Local Library Upload** | `Released` | `v2.0.0` / `v2.7.0` | Detects missing artist albums (`ArtistDetailView`) and supports direct local audio file upload into your own music server |
| **3-Tab Listening Stats & Cross-Device History** | `Released` | `v2.0.0` / `v2.7.0` | Overview & Lookback, Taste & Auto-DJ (Listening DNA), Library Health, and cross-device play history sync (`ListeningStatsView`) |
| **Native Disk Offline Cache & LAN P2P Swarm** | `Released` | `v2.0.0` / `v2.7.0` | Native disk offline caching, Next-3 pre-cache, 1-tap Offline Backup, SHA-256 LAN P2P peer sync & persistent offline lyrics |
| **Gamify Flow, Flow Shuffle & Adaptive Energy Curve** | `Released` | `v2.7.0` | Pluggable Gamify Flow Auto-DJ, linear Shuffle + toggleable Flow Shuffle, persistent skip memory, MIR energy curve & circadian self-learning |
| **Phone & Mobile UX Polish** | `Released` | `v2.2.0` / `v2.3.0` | Refined touch targets, context menus, popovers, and mobile navigation across all views |
| **Hold-Then-Swipe Rows & Pull-to-Refresh** | `Released` | `v2.3.0` | Press-and-hold before swipe actions (`SwipeableTrackRow`), compact track rows, and pull-to-refresh on mobile views |
| **Bottom "More" Sheet & Clamped Menus** | `Released` | `v2.3.0` | Mobile bottom-sheet overflow (`MobileNavDrawer`) and viewport-clamped context menus (`viewportMenu.ts`, `ContextMenu`, `AlbumContextMenu`) |
| **Smart Playlists & Rule Builder** | `Released` | `v2.4.0` | Dynamic playlists built from rules (BPM, year, codec, rating, play count) |
| **Last.fm & ListenBrainz Sync** | `Released` | `v2.4.0` | Direct scrobbling, loved track sync, and ListenBrainz weekly playlists |
| **AudioMuse-AI Deep Mixes (Native)** | `Released` | `v2.4.0` | Permanently built-in (no plugin) when AudioMuse is connected to Navidrome: mood sliders, transition-path playlists, and BPM/key-matched AutoMix |
| **Tag Studio, Split Albums & Multi-Artist Fixer** | `Released` | `v2.4.0` / `v2.7.0` | Edit ID3/FLAC tags, MusicBrainz cover art, Permanent Split Albums fix, 1-click Multi-Artist Split All fixer, Duplicate Artist Merger & Audio Forensics |
| **Custom Playlist Cover Art & Playlist Stats** | `Released` | `v2.7.0-dev-4.14` | Upload custom 512×512 playlist art, pick from tracks, sync via Companion, and view Top Playlists in Stats |
| **Clickable Credits, PDF Liner Notes & Bridge Path** | `Released` | `v2.6.1` / `v2.7.0` | Clickable multi-artist credits (`ArtistLinks`), embedded PDF Liner Notes viewer, and Multi-Stop Bridge Path playlists |

---

## 4. UI & Visuals

| Feature | Status | Version | What it does |
|---|---|---|---|
| **Ambient Cover Art Mesh (`AmbientMesh`)** | `Released` | `v1.0.0` | Dynamic blurred cover-art backdrop extracted from the active track (`colorExtract.ts`) |
| **3D Cover Flow & Album CD Shelf** | `Released` | `v1.0.0` | GPU-composited 3D Cover Flow queue (`QueueCoverFlow3D`), `TopSongsCoverFlow`, and `AlbumCdShelf` |
| **Adaptive, Foldable, Tablet & Car Mode UI** | `Released` | `v1.0.0` / `v2.7.0` | Unified medium-viewport UI (64px icon rail, slide-over glass Queue/Lyrics drawer, hinge-aligned 50/50 split NowPlaying) + simplified `CarModeOverlay` |
| **Unified Connect & DAC Output Popover** | `Released` | `v2.0.0` | Portal-rendered `AudioOutputPopover` combining local Speaker/DAC outputs and Connect & Jam devices |
| **Artist Portrait Fallback Fix** | `Released` | `v2.0.2` | Prevents broken `artistInfo` URLs from overwriting valid artist portraits with `onError` fallback |
| **Flat-UI Performance Mode (Lite)** | `Released` | `v1.0.0-lite` | Replaces `AmbientMesh` with static `#0b0c12` background and disables `backdrop-filter`, blurs, and 3D transforms |
| **Material You Dynamic System UI** | `Released` | `v2.2.0` | `MaterialYouTokenBridge` and monochrome/adaptive Android launcher icons matching Android wallpaper colors |
| **Picture-in-Picture Mini Player** | `Released` | `v2.2.0` | Compact `PipMiniView` layout when Android enters Picture-in-Picture mode |
| **1:1 Interactive Now Playing Sheet** | `Released` | `v2.3.0` | Gesture-driven 1:1 drag-to-expand/dismiss Now Playing sheet (`playerSheetDrag.ts`, `NowPlayingOverlay`, `PlayerBar`) |
| **Gamify Lookback (Seasonal & Yearly)** | `Released` | `v2.7.0` | Scheduled Q1/Q2/Q3 & 2-week Yearly Home Banner with bespoke animated scenes (Snowflakes, Spring Rain/Flowers, Summer Sun/Volleyball, Yearly Fireworks/Disco), Holographic Collector's Pass, theme-aware Frosted-Glass PNG Poster & immutable year-long Lookback Mix archive |
| **Custom CSS Themes & WebGL2 Spectrum Shaders** | `Released` | `v2.6.1` / `v2.7.0` | Sanitized custom CSS theme engine and 6 WebGL2 Spectrum Shader real-time FFT audio visualizers |
| **LAN P2P Offline Cache Sync** | `Planned` | `v3.0.0` | Direct device-to-device offline library sync over local Wi-Fi without re-downloading from the server |

---

## 5. Gamify DJ+ (Planned Expansion)

| Feature | Status | Version | What it does |
|---|---|---|---|
| **Dual-Deck Manual Mixing** | `Planned` | `v3.0.0` | Independent Deck A / Deck B transport, pitch/tempo faders (`±8%`, `±16%`, `Wide`), key lock, and crossfader curve selector |
| **Beatgrid, Cue Points & Loops** | `Planned` | `v3.0.0` | Zoomed beatgrid waveform, hot cues (1–8), memory cues, and beat-quantized auto-loops (`1/4`–`32` beats) |
| **BPM & Harmonic Key Matching** | `Planned` | `v3.0.0` | Automatic BPM/key detection and Camelot-wheel compatibility indicators |
| **Headphone Cue / Pre-Listen Routing** | `Planned` | `v3.0.0` | Dual-bus audio routing (Master Out + Cue/Monitor Out) for live headphone track preview |
| **MIDI Controller Support** | `Planned` | `v3.0.0` | WebMIDI / native MIDI mapping for DJ controllers, jog wheels, faders, and performance pads |
| **Bit-Perfect & Exclusive Audio Output** | `Planned` | `v3.0.0` | Direct ASIO / WASAPI Exclusive / ALSA / PipeWire / CoreAudio pass-through with auto sample-rate switching (`44.1–384 kHz`) |
| **Studio Mastering & DSP Rack** | `Planned` | `v3.0.0` | Parametric 10+ band EQ, multi-band compressor/limiter, stereo width/balance, and VU/LUFS meters |
| **Real-Time Pitch & Key Shifting** | `Planned` | `v3.0.0` | Independent semitone transpose (`±12 st`) and fine cent tuning without affecting tempo |
| **Live Mix Recording** | `Planned` | `v3.0.0` | Record live DJ sets to lossless FLAC/WAV with automatic tracklist/cue-sheet timestamps |
| **Per-Singer Key & Tempo Controls** | `Planned` | `v3.0.0` | Instant key-shift presets (`-3` to `+3` semitones) and tempo adjustment per queued karaoke song |
| **Multi-Mic / Voice Effects Input** | `Planned` | `v3.0.0` | Live microphone pass-through with reverb, echo, compression, and anti-feedback ducking |
| **Singer Rotation & Stage Display** | `Planned` | `v3.0.0` | Karaoke rotation queue with singer names, "Up Next" banner, and dual-screen/HDMI/Cast lyrics stage output |
| **Advanced Vocal Attenuation** | `Planned` | `v3.0.0` | Tunable frequency-band vocal isolation with bass/air preservation and center-channel notch presets |
| **Multi-Channel & Pro Output Routing** | `Planned` | `v3.0.0` | Support for 4-channel+ USB audio interfaces, PA/club mixers, and balanced XLR/TRS DACs |
| **Subwoofer / Crossover & Room Calibration** | `Planned` | `v3.0.0` | Software high-pass/low-pass crossover, delay alignment, and room-EQ profiles for DJ sound systems |
| **DMX / Beat-Synced Lighting Hook** | `Planned` | `v3.0.0` | Companion WebSocket/OSC or DMX bridge emitting live BPM, beat-phase, and energy telemetry |

---

## 6. Long-Term Horizon (`v3.3+` / `v4.0+` — Core, Addons & Extensions)

| Feature | Category | Status | Version | What it does |
|---|---|---|---|---|
| **Gamify Local Connector (LAN Hub)** | `Core` | `Planned` | `v3.3+` | Expands `GCI - Toolset` (`v2.5.0`) into a persistent LAN hub for multi-device Jam/Connect hosting without Docker |
| **Gamify Headless / Hi-Fi Appliance** | `Core` | `Planned` | `v3.3+` | Lightweight headless `emify-audio` + Connect/Cast OS image for Raspberry Pi / mini-PC DACs controlled from any device |
| **Gamify Radio / Broadcast Station** | `Addon` | `Planned` | `v3.3+` | Live DJ, D&D, or 24/7 automated radio broadcasting over Shoutcast/Icecast/WebRTC/HLS (pairs with DJ+ & SoundFX) |
| **Gamify Studio / Stem & Sample Vault** | `Addon` | `Planned` | `v3.3+` | Organize acapellas, instrumentals, loops, and stem packs with instant drag-and-drop into DJ+ decks or SoundFX pads |
| **Gamify Archive / Physical Media Ripper** | `Addon` | `Planned` | `v3.3+` | Built-in CD/SACD ripper (AccurateRip + MusicBrainz + ReplayGain) writing FLAC straight into your library |
| **Gamify Store (Purchase Bridge)** | `Extension` | `Planned` | `v3.3+` | Deep-link to legal DRM-free storefronts (Bandcamp, Qobuz, Beatport, 7digital, Juno) with optional auto-import & tagging |
| **Gamify Social / Listening Rooms & Profiles** | `Extension` | `Planned` | `v3.3+` | Optional federated/self-hosted friend activity, shared playlists, Now Playing profile pages & persistent 24/7 Jam rooms |
| **Gamify Hardware / Controller & TV Bridge** | `Extension` | `Planned` | `v3.3+` | Stream Deck / Loupedeck profiles for DJ+ & SoundFX pads, plus Android TV / Apple TV big-screen Karaoke Stage & Visualizer |
