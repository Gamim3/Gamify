/**
 * Safe URL helpers to prevent unsafe schemes (`javascript:`, `data:`, `vbscript:`, etc.)
 * from reaching `<a href>` attributes.
 */

export function toSafeExternalHttpUrl(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function toSafeDownloadUrl(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Allow same-origin relative paths (e.g. `/api/v1/shares/...`) but reject protocol-relative `//...`
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    // Reject ASCII control characters
    for (let i = 0; i < trimmed.length; i += 1) {
      const code = trimmed.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return undefined;
    }
    return trimmed;
  }
  return toSafeExternalHttpUrl(trimmed);
}
