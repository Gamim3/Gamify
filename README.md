<div align="center">
  <img src="./apps/web/public/icons/Fulllogo.svg" alt="Gamify Logo" width="320" />
  <br />
  <h3>Your self-hosted & local music library, elevated with frosted-glass design, native Rust audio, and a psychoacoustic Queue & Flow Engine.</h3>

  <p>
    <img src="https://img.shields.io/badge/version-v2.7.0-7c3aed?style=for-the-badge" alt="Version v2.7.0" />
    <img src="https://img.shields.io/badge/license-AGPL--3.0--only-2563eb?style=for-the-badge" alt="License AGPL-3.0-only" />
    <img src="https://img.shields.io/badge/logos%20%26%20brand-All%20Rights%20Reserved-dc2626?style=for-the-badge" alt="Logos All Rights Reserved" />
    <img src="https://img.shields.io/badge/tests-591%20passing-16a34a?style=for-the-badge" alt="591 Automated Tests Passing" />
    <img src="https://img.shields.io/badge/non--commercial-no%20donations-0f766e?style=for-the-badge" alt="Non-Commercial, No Donations" />
  </p>

  <p>
    <strong>Web PWA</strong> · <strong>Linux / Windows / macOS</strong> · <strong>Android / Android Auto / Wear OS</strong> · <strong>Docker</strong> · <strong>Proxmox VE LXC</strong>
  </p>

  <p>
    <a href="#why-gamify">Features</a> •
    <a href="#the-gamify-queue--flow-engine">Queue & Flow Engine</a> •
    <a href="#quick-install">Quick Install</a> •
    <a href="#built-transparently-with-ai">AI Disclosure</a> •
    <a href="./FEATURES.md">Full Feature Index</a> •
    <a href="./TRADEMARK.md">Brand & Logo Rights</a> •
    <a href="./TERMS.md">Terms</a>
  </p>
</div>

---

## About Gamify

**Gamify** is a **non-commercial, open-source passion project** created by **Gamime - Nodemi** to build the listening, queueing, discovery, and audio features that were missing from existing music players.

- **100% Free & Non-Commercial** — Gamify has no paid tiers, no ads, no telemetry, and **does not accept donations or sponsorships**.
- **Bring Your Own Library** — Connects to **OpenSubsonic / Navidrome**, **Jellyfin**, **Plex**, or runs **100% locally** directly from your own folders or **NFS / SMB NAS** shares with zero server required.
- **Privacy First** — Your listening history, energy curves, skip memory, and Lookback archives stay strictly on your own device or self-hosted Companion.

---

## The Gamify Queue & Flow Engine

At the heart of Gamify is its signature **Queue & Flow Engine** — engineered so the visible queue is always transparent, linear, and musical:

- **Linear Queue Truth**: What you see in the queue is always what plays next. Shuffling reorders the upcoming queue cleanly without ever pulling already-played tracks back in.
- **Flow Shuffle & Adaptive Skip Learning**: Learns from skips and completions in real time. Repeatedly skipping an artist or vibe applies decaying penalties (`skipMemoryStore`), while finishing a track gradually lifts past penalties.
- **MIR Psychoacoustic Perceived Energy (BPM-Decoupled)**: Measures real musical intensity using live FFT **RMS loudness (48%)**, **spectral centroid (27%)**, **spectral flux (25%)**, ReplayGain LUFS, and crest factor — because a slow doom-metal track is high-energy while a fast acoustic ballad is gentle.
- **Circadian Energy Curves & Familiar / Balanced / Discover Modes**: Shapes transitions smoothly across your session, balancing comfort picks and unplayed gems.
- **Endless Queue, Bridge Path & Daily Cuts**: Generate seamless infinite listening sessions, harmonic Camelot-key journeys between any two tracks, and fresh circadian-tuned Daily Cuts.

> **Copyleft Protection**: The Gamify Queue & Flow Engine is licensed strictly under **GNU AGPL-3.0-only**. Any fork, adaptation, or network-hosted service using it must remain open-source under AGPL-3.0-only and preserve attribution to **Gamime - Nodemi** (see [NOTICE](./NOTICE)).

---

## Why Gamify?

| Area | Highlights |
| --- | --- |
| **Gamify Queue & Flow Engine** | Linear queue truth, Flow Shuffle, MIR Perceived Energy, adaptive skip/redemption memory, Camelot harmonic scoring, Endless Queue, Bridge Path & Daily Cuts. |
| **Gamify Lookback** | Seasonal (Q1–Q4) & Yearly frosted-glass listening stories with bespoke animated seasonal scenes, theme-aware PNG collector's posters, and an immutable year-long frozen Lookback Mix archive. |
| **FlowMix & Native Rust Audio** | Dual-deck gapless playback & harmonic transitions, native Rust `emify-audio` daemon (Symphonia + `cpal`), Exclusive DAC mode, Parametric EQ, AutoEQ presets, Crossfeed & 6 WebGL2 Spectrum Shaders. |
| **Multi-Server & 100% Local** | OpenSubsonic / Navidrome, Jellyfin, Plex, or 100% offline Local Folders — plus built-in **NFS & SMB/CIFS NAS** setup in both server installers. |
| **Gamify Link, Rooms & Cast** | Cross-device playback handoff, synchronized Listening Rooms, Chromecast, DLNA, Sonos, AirPlay, Android Auto, Wear OS, and responsive Foldable / Tablet layouts. |
| **Lyrics, Localization & Tag Studio** | Time-synced lyrics with per-line Romaji / localization support (including self-hosted LibreTranslate), built-in Tag Studio, multi-artist splitter, and library duplicate fixer. |
| **Extensible Plugin System** | Drop-in local plugin side-loading from Desktop or self-hosted Companion with strict manifest validation and sandboxed UI slots. |

See [FEATURES.md](./FEATURES.md) for the complete technical feature breakdown.

---

## Quick Install

### 1. Docker (Interactive Stack + Optional Navidrome, AudioMuse-AI, LibreTranslate & NAS)

```bash
git clone https://github.com/Gamim3/Gamify.git
cd Gamify
sudo bash deploy/install-docker.sh
```

- Configures **Local folder**, **NFS NAS**, or **SMB/CIFS NAS** (`chmod 600` credentials + `/etc/fstab` persistence).
- Lets you toggle optional **Navidrome**, **AudioMuse-AI**, and **LibreTranslate** profiles.
- Installs a 1-command updater: `gamify-update`.

### 2. Proxmox VE LXC (Automated Container + Host NAS Bind-Mount)

Run directly on your **Proxmox VE host**:

```bash
git clone https://github.com/Gamim3/Gamify.git
cd Gamify
bash deploy/quick-install-proxmox.sh
```

- Creates an unprivileged LXC (`nesting=1,keyctl=1`), mounts your **Local / NFS / SMB NAS** share cleanly on the Proxmox host (with `uid=100000,gid=100000` mapping for SMB), and bind-mounts it to `/music`.
- Includes zero-downtime updates via `gamify-update` (`deploy/update-proxmox-lxc.sh`).

### 3. Local Development

```bash
pnpm install
pnpm dev
# Run automated test suites (Web + Rust)
pnpm test
cargo test --workspace
```

---

## Built Transparently With AI

Gamify is developed openly and honestly:

- **Human Vision, Design & Ownership**: Every feature concept, architectural direction, UI/UX design, original hand-crafted logo & brand artwork, manual QA testing, and release decision is led by **Gamime - Nodemi**.
- **AI-Assisted Engineering**: AI coding assistants are used to accelerate implementation, refactoring, cross-platform glue code, and automated test coverage (**591 automated Web & Rust tests**).
- **Security-First Review**: Security controls (Companion authentication, SSRF/redirect guards, media sanitization, Electron IPC hardening, and rate limiting) are explicitly audited and verified by automated tests.

---

## License, Attribution & Brand Protection

Please note the clear distinction between Gamify's **open-source code** and its **protected brand & original artwork**:

| Asset | License / Terms | Details |
| --- | --- | --- |
| **Source Code & Queue Engine** | **GNU AGPL-3.0-only** ([LICENSE](./LICENSE)) | Free to inspect, self-host, and fork. Derivative works—including network-hosted web services—**must** remain AGPL-3.0-only, publish full source code, and preserve [NOTICE](./NOTICE) crediting **Gamime - Nodemi**. |
| **Logos, Icons & "Gamify" Name** | **All Rights Reserved** ([TRADEMARK.md](./TRADEMARK.md)) | Original artwork (`Fulllogo.*`, `iconlogo.*`, `textlogo.*`, `GAMIFY_DJ_PLUS.png`) and the **Gamify** name are **NOT** open-source. **No commercial sales, no merchandise, no informal reuse, and no modified forks using the Gamify name or logos.** |
| **Usage & Self-Hosting** | [TERMS.md](./TERMS.md) | Provided "AS IS", non-commercial, zero donations, zero telemetry. Users are responsible for their own media libraries. |
| **Security** | [SECURITY.md](./SECURITY.md) | Private vulnerability reporting via GitHub Security Advisories. |

---

<div align="center">
  <sub>Crafted by <strong>Gamime - Nodemi</strong> — Non-Commercial · Open-Source (AGPL-3.0-only) · Original Artwork All Rights Reserved</sub>
</div>
