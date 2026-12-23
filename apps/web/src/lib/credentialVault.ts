export interface VaultCredentials {
  navidromeUrl: string;
  username: string;
  password: string;
  companionUrl?: string;
}

export interface SavedServerProfile {
  serverId: string;
  label: string;
  navidromeUrl: string;
  username: string;
  companionUrl?: string;
  lastUsedAt: number;
}

export interface SavedServerEntry extends SavedServerProfile {
  password: string;
}

/**
 * Deterministic, filesystem-safe server namespace ID derived from normalized
 * Navidrome URL + lowercase username so offline caches and queues stay isolated.
 */
export function computeServerId(navidromeUrl: string, username: string): string {
  const normUrl = navidromeUrl.trim().replace(/\/+$/, "").toLowerCase();
  const normUser = username.trim().toLowerCase();
  const input = `${normUrl}|${normUser}`;
  // Dual 32-bit FNV-1a hash -> 16-char hex digest (synchronous, collision-resistant)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `srv_${hex}`;
}

const VAULT_DB_NAME = "gamify_cred_vault_v1";
const VAULT_STORE = "keys";
const VAULT_KEY_ID = "session-aes-gcm-v1";

let memoryKey: CryptoKey | null = null;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(VAULT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(VAULT_STORE)) {
          db.createObjectStore(VAULT_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function loadOrCreateVaultKey(allowCreate: boolean): Promise<CryptoKey | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  if (memoryKey) return memoryKey;

  if (!allowCreate) {
    const db = await openVaultDb();
    if (db) {
      try {
        const existing = await new Promise<CryptoKey | null>((resolve) => {
          const tx = db.transaction(VAULT_STORE, "readonly");
          const req = tx.objectStore(VAULT_STORE).get(VAULT_KEY_ID);
          req.onsuccess = () => resolve((req.result as CryptoKey) ?? null);
          req.onerror = () => resolve(null);
        });
        db.close();
        if (existing) {
          memoryKey = existing;
          return existing;
        }
      } catch {
        db.close();
      }
    }
    return null;
  }

  try {
    // Non-extractable AES-256-GCM key: cannot be exported to raw bytes even by scripts
    const key = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    memoryKey = key;
    // Persist non-extractable key to IndexedDB asynchronously without blocking login
    void openVaultDb().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(VAULT_STORE, "readwrite");
        tx.objectStore(VAULT_STORE).put(key, VAULT_KEY_ID);
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
      } catch {
        db.close();
      }
    });
    return key;
  } catch {
    return null;
  }
}

export async function sealCredentials(creds: VaultCredentials): Promise<string> {
  const key = (await loadOrCreateVaultKey(false)) ?? (await loadOrCreateVaultKey(true));
  if (!key || typeof crypto === "undefined" || !crypto.subtle) {
    // SEC-06: Refuse insecure plaintext/base64 persistence when Web Crypto is unavailable
    throw new Error("Web Crypto API unavailable; refusing insecure credential persistence");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(creds));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return JSON.stringify({
    v: 1,
    alg: "AES-GCM",
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  });
}

export async function unsealCredentials(
  raw: string | null
): Promise<{ creds: VaultCredentials; wasLegacy: boolean } | null> {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v === 1 && typeof parsed.iv === "string" && typeof parsed.ct === "string") {
      const key = await loadOrCreateVaultKey(false);
      if (!key || typeof crypto === "undefined" || !crypto.subtle) return null;
      const iv = base64ToBytes(parsed.iv);
      const ct = base64ToBytes(parsed.ct);
      const plainBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv as BufferSource },
        key,
        ct as BufferSource
      );
      const inner = JSON.parse(new TextDecoder().decode(plainBuf)) as Partial<VaultCredentials>;
      if (inner.navidromeUrl && inner.username && inner.password) {
        return {
          creds: {
            navidromeUrl: inner.navidromeUrl,
            username: inner.username,
            password: inner.password,
            companionUrl: inner.companionUrl ?? "",
          },
          wasLegacy: false,
        };
      }
      return null;
    }

    if (parsed.v === 0 && typeof parsed.d === "string") {
      const inner = JSON.parse(
        new TextDecoder().decode(base64ToBytes(parsed.d))
      ) as Partial<VaultCredentials>;
      if (inner.navidromeUrl && inner.username && inner.password) {
        return {
          creds: {
            navidromeUrl: inner.navidromeUrl,
            username: inner.username,
            password: inner.password,
            companionUrl: inner.companionUrl ?? "",
          },
          wasLegacy: true,
        };
      }
      return null;
    }

    // Legacy plaintext format migration
    const legacy = parsed as Partial<VaultCredentials>;
    if (legacy.navidromeUrl && legacy.username && legacy.password) {
      return {
        creds: {
          navidromeUrl: legacy.navidromeUrl,
          username: legacy.username,
          password: legacy.password,
          companionUrl: legacy.companionUrl ?? "",
        },
        wasLegacy: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function sealServerProfiles(entries: SavedServerEntry[]): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    // Refuse plaintext persistence on non-secure HTTP origins
    return null;
  }
  const key = (await loadOrCreateVaultKey(false)) ?? (await loadOrCreateVaultKey(true));
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(entries));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return JSON.stringify({
    v: 1,
    alg: "AES-GCM",
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  });
}

export async function unsealServerProfiles(raw: string | null): Promise<SavedServerEntry[]> {
  if (!raw || typeof crypto === "undefined" || !crypto.subtle) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.ct !== "string") {
      return [];
    }
    const key = await loadOrCreateVaultKey(false);
    if (!key) return [];
    const iv = base64ToBytes(parsed.iv);
    const ct = base64ToBytes(parsed.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ct as BufferSource
    );
    const decoded = JSON.parse(new TextDecoder().decode(plainBuf)) as unknown;
    if (!Array.isArray(decoded)) return [];
    return decoded.filter(
      (item): item is SavedServerEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as SavedServerEntry).serverId === "string" &&
        typeof (item as SavedServerEntry).navidromeUrl === "string" &&
        typeof (item as SavedServerEntry).username === "string" &&
        typeof (item as SavedServerEntry).password === "string"
    );
  } catch {
    return [];
  }
}

export async function sealPluginSecrets(
  secrets: Record<string, Record<string, string>>
): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    // Refuse plaintext persistence when Web Crypto is unavailable
    return null;
  }
  const key = (await loadOrCreateVaultKey(false)) ?? (await loadOrCreateVaultKey(true));
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(secrets));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return JSON.stringify({
    v: 1,
    alg: "AES-GCM",
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  });
}

export async function unsealPluginSecrets(
  raw: string | null
): Promise<Record<string, Record<string, string>> | null> {
  if (!raw || typeof crypto === "undefined" || !crypto.subtle) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.ct !== "string") {
      return null;
    }
    const key = await loadOrCreateVaultKey(false);
    if (!key) return null;
    const iv = base64ToBytes(parsed.iv);
    const ct = base64ToBytes(parsed.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ct as BufferSource
    );
    const decoded = JSON.parse(new TextDecoder().decode(plainBuf)) as unknown;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const out: Record<string, Record<string, string>> = {};
    for (const [pluginId, fields] of Object.entries(decoded as Record<string, unknown>)) {
      if (!pluginId || !fields || typeof fields !== "object" || Array.isArray(fields)) continue;
      const cleanFields: Record<string, string> = {};
      for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
        if (typeof k === "string" && k.length > 0 && typeof v === "string") {
          cleanFields[k] = v;
        }
      }
      if (Object.keys(cleanFields).length > 0) {
        out[pluginId] = cleanFields;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export async function clearCredentialVaultKey(): Promise<void> {
  memoryKey = null;
  const db = await openVaultDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(VAULT_STORE, "readwrite");
      tx.objectStore(VAULT_STORE).delete(VAULT_KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}
