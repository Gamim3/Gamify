# Gamify Security Policy

**Maintainer:** Gamime - Nodemi  
**Official Repository:** `https://github.com/Gamim3/Gamify`

---

## Supported Versions

Security fixes are actively maintained on the current pre-release / release line:

| Version | Supported |
| --- | --- |
| `2.7.x` (`2.7.0-dev-*` / `2.7.0`) | Yes |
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

- **Companion API Authentication**: Sensitive Companion endpoints (localization, playlist sync, plugin management, library tools) require authenticated requests (`X-Emify-Token` / Bearer token) when exposed beyond loopback.
- **SSRF & Redirect Protection**: Outbound user-configurable endpoints (such as custom translation servers) block private/link-local/metadata IP ranges and disable HTTP redirects.
- **Strict Payload & Media Sanitization**: Custom cover art accepts only validated raster formats (`JPEG`/`PNG`/`WebP`) within strict size limits; inline `SVG` and `javascript:` URIs are rejected.
- **Hardened Desktop Shell**: Electron IPC bridges enforce strict origin and download-URL validation, sandboxing, and explicit preload allowlists.
- **Rate Limiting & Security Headers**: Public share endpoints enforce per-IP rate limiting, and Companion responses include `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: SAMEORIGIN`.
- **Safe Self-Hosting Practices**: Always run Gamify behind a TLS reverse proxy (HTTPS) when exposing it outside your LAN, keep `EMIFY_COMPANION_TOKEN` secret, and restrict NAS credentials files to `chmod 600`.
