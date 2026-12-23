# Gamify Security Policy

**Maintainer:** Gamime - Nodemi  
**Official Repository:** `https://github.com/Gamim3/Gamify`

---

## Supported Versions

Security fixes are actively maintained on the current pre-release / release line:

| Version | Supported |
| --- | --- |
| `2.7.x` (`2.7.1`) | Yes |
| `1.0.0` (Gamify Lite) | Critical security fixes only |
| Older pre-2.7 builds | No |

---

## Reporting a Vulnerability

Please **do NOT** open a public GitHub issue for unpatched security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories**:
1. Go to `https://github.com/Gamim3/Gamify/security/advisories/new`.
2. Provide a clear description of the issue, affected component (Web client, Companion API, Electron/Tauri shell, or install scripts), and minimal reproduction steps.
3. Allow reasonable time for triage and a fix before any public disclosure.

---

## Security Architecture Highlights

Gamify is built for self-hosted and local-first environments and enforces defense-in-depth protections:

- **Companion API Authentication & Session Tokens (`v2.7.1`)**: Sensitive Companion endpoints require authenticated requests. Clients exchange credentials once via `POST /api/v1/auth/session` for a short-lived HMAC-signed Bearer session token (used for both HTTP and WebSocket `auth_hello`), avoiding repeated transmission of plaintext passwords.
- **API v2 External Plugin Token Isolation (`v2.7.1`)**: External `GamifyAPI` v2 plugins authenticate with scoped capability tokens isolated from Companion admin/session credentials, with strict manifest and permission validation.
- **Cryptographically Signed Updates (`v2.7.1`)**: Release checksums (`SHA256SUMS.txt`) are signed with Ed25519 (`SHA256SUMS.txt.sig`) in CI, and local LAN/Desktop updaters verify SHA-256 digests and detached Ed25519 signatures before launching any installer.
- **Hardened Desktop & Mobile Shells (`v2.7.1`)**: Electron and Tauri generate per-launch `EMIFY_LOCAL_IPC_TOKEN` secrets for local Companion IPC, enforce strict origin/Host validation, sandboxed preload allowlists, scoped Android `FileProvider` paths, allowlisted `MEDIA_PLAY_FROM_SEARCH` extras, and restricted native audio file paths.
- **SSRF & Redirect Protection**: Outbound user-configurable endpoints (such as custom translation servers) block private/link-local/metadata IP ranges and disable HTTP redirects.
- **Strict Payload & Media Sanitization**: Custom cover art accepts only validated raster formats (`JPEG`/`PNG`/`WebP`) within strict size limits; inline `SVG` and `javascript:` URIs are rejected.
- **Rate Limiting, Least Privilege & Security Headers**: Public share endpoints enforce per-IP rate limiting; LXC/Docker deployments run with non-root/no-new-privileges hardening, pinned image tags, `0700` data directories, baseline `Content-Security-Policy`, `Permissions-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `X-Frame-Options: SAMEORIGIN`.
- **Safe Self-Hosting Practices**: Always run Gamify behind a TLS reverse proxy (HTTPS) when exposing it outside your LAN, keep `EMIFY_COMPANION_TOKEN` and `EMIFY_SHARE_SECRET` secret, and restrict NAS credentials files to `chmod 600`.
