/**
 * LAN P2P Offline Swarm Cache client helpers (`2.7.0-dev-3.1`).
 *
 * Advertises offline-cached track manifests to the Companion registry and fetches
 * cached bytes directly from peer LAN endpoints with strict WebCrypto SHA-256
 * verification and automatic fallback to `null` (so callers fall back to Navidrome).
 */

export interface LanP2pManifestItem {
  trackId: string;
  sha256: string;
  sizeBytes: number;
  codec: string;
}

export interface LanP2pManifestPayload {
  deviceId: string;
  deviceName: string;
  lanEndpoint: string;
  items: LanP2pManifestItem[];
}

export interface LanP2pManifestResponse {
  deviceId: string;
  acceptedItems: number;
  updatedAt: string;
}

export interface LanP2pPeerEntry {
  deviceId: string;
  deviceName: string;
  lanEndpoint: string;
  itemCount: number;
  updatedAt: string;
  matchedItem?: LanP2pManifestItem;
}

export interface LanP2pPeersResponse {
  trackId?: string;
  peers: LanP2pPeerEntry[];
  count: number;
}

export interface LanP2pFetchResult {
  source: "lan_p2p";
  bytes: Uint8Array;
  peerDeviceId: string;
}

export interface LanP2pClientOptions {
  companionBaseUrl?: string;
  authHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value.trim());
}

function isPrivateOrLoopbackIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b] = octets;
  // Explicitly reject link-local / cloud metadata 169.254.0.0/16.
  if (a === 169 && b === 254) return false;
  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateOrLoopbackIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "::1") return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:192.168.1.10 or ::ffff:a9fe:a9fe)
  if (host.startsWith("::ffff:")) {
    const tail = host.slice("::ffff:".length);
    if (tail.includes(".")) return isPrivateOrLoopbackIpv4(tail);
    const hexParts = tail.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrLoopbackIpv4(ipv4);
      }
    }
    return false;
  }
  // Reject link-local fe80::/10 explicitly; allow ULA fc00::/7.
  const firstHextet = host.split(":")[0];
  if (!firstHextet) return false;
  const val = Number.parseInt(firstHextet, 16);
  if (!Number.isFinite(val)) return false;
  if ((val & 0xffc0) === 0xfe80) return false;
  return (val & 0xfe00) === 0xfc00;
}

/**
 * Client-side mirror of Companion's strict LAN-only endpoint validation.
 * Allows only `http`/`https` private RFC1918, loopback, IPv6 ULA, or `.local`/`.lan`/`.home.arpa` hosts.
 */
export function isAllowedLanEndpoint(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;

  const host = parsed.hostname.replace(/\.$/, "").toLowerCase();
  if (!host) return false;
  if (
    host === "metadata.google.internal" ||
    host === "metadata.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host.includes("169.254.169.254")
  ) {
    return false;
  }
  if (host === "localhost") return true;
  if (host.startsWith("[") || host.includes(":")) return isPrivateOrLoopbackIpv6(host);
  if (isPrivateOrLoopbackIpv4(host)) return true;
  if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa")) {
    return host.split(".")[0].length > 0;
  }
  return false;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto subtle.digest is unavailable in this environment");
  }
  const view = new Uint8Array(bytes.byteLength);
  view.set(bytes);
  const digest = await subtle.digest("SHA-256", view.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function buildCompanionUrl(path: string, baseUrl?: string): string {
  const cleanBase = (baseUrl ?? "").trim().replace(/\/+$/, "");
  return `${cleanBase}${path}`;
}

export async function advertiseOfflineManifest(
  payload: LanP2pManifestPayload,
  options: LanP2pClientOptions = {}
): Promise<LanP2pManifestResponse> {
  if (!isAllowedLanEndpoint(payload.lanEndpoint)) {
    throw new Error("lanEndpoint must target a private RFC1918, loopback, or local LAN host");
  }
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(buildCompanionUrl("/api/v1/p2p/manifest", options.companionBaseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.authHeaders ?? {}),
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(detail || `Failed to advertise P2P manifest (${res.status})`);
  }
  return (await res.json()) as LanP2pManifestResponse;
}

export async function findLanPeersForTrack(
  trackId?: string,
  options: LanP2pClientOptions = {}
): Promise<LanP2pPeersResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const query = trackId?.trim() ? `?trackId=${encodeURIComponent(trackId.trim())}` : "";
  const res = await fetchFn(
    buildCompanionUrl(`/api/v1/p2p/peers${query}`, options.companionBaseUrl),
    {
      method: "GET",
      headers: {
        ...(options.authHeaders ?? {}),
      },
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(detail || `Failed to query LAN P2P peers (${res.status})`);
  }
  return (await res.json()) as LanP2pPeersResponse;
}

export async function deregisterLanPeer(
  deviceId: string,
  options: LanP2pClientOptions = {}
): Promise<boolean> {
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(
    buildCompanionUrl(
      `/api/v1/p2p/manifest/${encodeURIComponent(deviceId)}`,
      options.companionBaseUrl
    ),
    {
      method: "DELETE",
      headers: {
        ...(options.authHeaders ?? {}),
      },
    }
  );
  if (res.status === 404) return false;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(detail || `Failed to deregister P2P peer (${res.status})`);
  }
  return true;
}

/**
 * Attempts to download a track from candidate LAN peers in order, verifying each
 * downloaded buffer's SHA-256 via WebCrypto. Rejects tampered/mismatched payloads
 * and moves to the next peer, returning `null` if no peer succeeds so callers
 * can seamlessly fall back to Navidrome.
 */
export async function fetchTrackFromLanPeer(
  peers: Pick<LanP2pPeerEntry, "deviceId" | "lanEndpoint">[],
  trackId: string,
  expectedSha256: string,
  fetchFn: typeof fetch = fetch
): Promise<LanP2pFetchResult | null> {
  const cleanTrackId = trackId.trim();
  const expected = expectedSha256.trim().toLowerCase();
  if (!cleanTrackId || !isValidSha256Hex(expected) || peers.length === 0) {
    return null;
  }

  for (const peer of peers) {
    if (!peer?.deviceId || !isAllowedLanEndpoint(peer.lanEndpoint)) {
      continue;
    }
    const base = peer.lanEndpoint.trim().replace(/\/+$/, "");
    const url = `${base}/api/v1/p2p/cache/${encodeURIComponent(cleanTrackId)}`;
    try {
      const res = await fetchFn(url, { method: "GET" });
      if (!res.ok) continue;
      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const actualHex = await computeSha256Hex(bytes);
      if (actualHex !== expected) {
        continue;
      }
      return {
        source: "lan_p2p",
        bytes,
        peerDeviceId: peer.deviceId,
      };
    } catch {
      continue;
    }
  }

  return null;
}
