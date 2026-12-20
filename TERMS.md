# Gamify Terms of Service & Self-Hosting Disclaimer

**Maintainer & Brand Holder:** Gamime - Nodemi  
**Official Repository:** `https://github.com/Gamim3/Gamify`  
**Effective Date:** December 2026

By downloading, building, self-hosting, or using **Gamify** (including the Web PWA, Desktop clients, Mobile builds, Rust Audio Engine, and Companion sidecar), you agree to the following terms.

---

## 1. Non-Commercial Passion Project (No Donations)

Gamify is an independent, **non-commercial open-source project** created by **Gamime - Nodemi** to build the listening, queueing, and library features that were missing from existing music apps.

- Gamify is **free and open-source** under **GNU AGPL-3.0-only** ([LICENSE](./LICENSE)).
- Gamify **is not a commercial product** and **does not accept donations, tips, paid tiers, or sponsorships**.
- Anyone soliciting money, subscriptions, or donations under the Gamify name is **unauthorized and unaffiliated** with Gamime - Nodemi.

---

## 2. Software Provided "AS IS"

In accordance with Sections 15 and 16 of the GNU AGPL-3.0 license, Gamify is provided **"AS IS"**, without warranty of any kind, express or implied, including but not limited to warranties of merchantability, fitness for a particular purpose, audio hardware compatibility, or data retention.

You use Gamify at your own risk. Always maintain backups of your music library and playlists.

---

## 3. User Responsibility & Media Compliance

Gamify is a **bring-your-own-library** music client and optional self-hosted companion. Gamify does **not** host, supply, or distribute copyrighted music files.

- You are **solely responsible** for all media files, local folders, NAS mounts, playlists, metadata, and third-party media servers (such as OpenSubsonic/Navidrome, Jellyfin, Plex, or internet radio streams) that you connect to Gamify.
- You are responsible for ensuring your use of Gamify and your connected media complies with all applicable copyright, licensing, and local laws in your jurisdiction.
- When using optional metadata, lyrics, or translation integrations (such as LRCLIB, MusicBrainz, or a self-hosted LibreTranslate instance), you are responsible for complying with those services' respective terms.

---

## 4. Privacy & Zero Telemetry

Gamify is designed to respect your privacy completely:

- **Zero Analytics / Zero Tracking**: Gamify contains no telemetry, advertising SDKs, crash-reporting beacons, or third-party tracking scripts.
- **Local-First Data**: Listening history, queue preferences, adaptive energy curves, skip memory, and Lookback archives stay on your own device or your own self-hosted Companion instance.

---

## 5. Open-Source Source Code & Queue Engine Obligations

Gamify's source code — including the flagship **Gamify Queue & Flow Engine** (`smartQueueEngine`, `smartQueueFlowEngine`, `acousticEnergy`, `energyMemoryStore`, `skipMemoryStore`, `dailyMixEngine`, `deepMixEngine`, and `radioEngine`) — is licensed under **GNU AGPL-3.0-only**.

If you fork, modify, redistribute, or host a modified version of Gamify over a network:
1. You **must** keep your entire derivative work licensed under **GNU AGPL-3.0-only**.
2. You **must** provide all network users with access to your Complete Corresponding Source Code (AGPL-3.0 Section 13).
3. You **must** preserve all copyright headers and the root [NOTICE](./NOTICE) attribution crediting **Gamime - Nodemi**.

---

## 6. Brand & Logo Protection

The **Gamify** name and all creator-made logos and artwork (`Fulllogo.*`, `iconlogo.*`, `textlogo.*`, `textlogo2-1.*`, `GAMIFY_DJ_PLUS.*`) are **All Rights Reserved — Gamime - Nodemi** and are **excluded** from the AGPL-3.0 license. Informal reuse, redistribution in forks, or commercial sales are strictly prohibited. See [TRADEMARK.md](./TRADEMARK.md).

---

## 7. Transparent AI-Assisted Development Disclosure

Gamify was conceived, designed, hand-branded (original creator-made logos), directed, tested, and security-audited by **Gamime - Nodemi**, with **AI coding assistants used to accelerate code implementation, refactoring, and automated test generation**.

All architecture decisions, feature specifications, UI/UX direction, manual bug hunting, and release approvals are human-driven. As with any software—whether human-written or AI-assisted—users should review configurations and follow standard self-hosting security practices (see [SECURITY.md](./SECURITY.md)).
