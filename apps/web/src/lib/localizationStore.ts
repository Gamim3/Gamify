import { useEffect, useState } from "react";
import { hasNonLatinScript, romanizeLyricText } from "./lyricsParser";
import type { LocalizationProvider, MetadataLocalizationMode } from "../types/music";

export type LocalizeKind = "artist" | "album" | "track";

export interface LocalizedMetadataEntry {
  kind: LocalizeKind;
  sourceText: string;
  targetLang: string;
  romanized: string | null;
  translated: string | null;
  sourceLang: string | null;
  provider: string;
}

export interface LocalizedLyricsPayload {
  trackId: string;
  targetLang: string;
  detectedLang: string | null;
  romanizedLines: (string | null)[];
  translatedLines: (string | null)[];
  provider: string;
}

export interface LocalizationRequestConfig {
  companionUrl: string;
  targetLang: string;
  provider?: LocalizationProvider;
  customEndpoint?: string;
  customApiKey?: string;
  authHeaders?: Record<string, string>;
}

export const SUPPORTED_TARGET_LANGUAGES: { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "nl", label: "Nederlands" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "de", label: "Deutsch" },
  { code: "pt", label: "Português" },
  { code: "it", label: "Italiano" },
  { code: "pl", label: "Polski" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh", label: "中文" },
];

const METADATA_CACHE_STORAGE_KEY = "gamify_localized_metadata_v1";
const MAX_LOCAL_METADATA_CACHE = 2500;

const metadataCache = new Map<string, LocalizedMetadataEntry>();
const pendingMetadataQueue = new Map<
  string,
  { kind: LocalizeKind; text: string; artist?: string; mbid?: string; config: LocalizationRequestConfig }
>();
const inFlightMetadataKeys = new Set<string>();
const failedMetadataKeys = new Set<string>();
const listeners = new Set<() => void>();

const lyricsCache = new Map<string, LocalizedLyricsPayload>();
const lyricsInFlight = new Map<string, Promise<LocalizedLyricsPayload | null>>();

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let hydratedFromStorage = false;
let hydratedLangFromCompanion: string | null = null;
let cacheVersion = 0;

function emitChange(): void {
  cacheVersion++;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeLocalizationCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function makeMetadataCacheKey(kind: LocalizeKind, targetLang: string, text: string): string {
  const normLang = (targetLang || "en").trim().toLowerCase() || "en";
  return `${kind}:${normLang}:${text.trim().toLowerCase()}`;
}

function hydrateFromLocalStorage(): void {
  if (hydratedFromStorage || typeof localStorage === "undefined") return;
  hydratedFromStorage = true;
  try {
    const raw = localStorage.getItem(METADATA_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, LocalizedMetadataEntry>;
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.sourceText === "string") {
        metadataCache.set(k, v);
      }
    }
  } catch {
    // ignore corrupted storage
  }
}

function persistToLocalStorage(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const entries = Array.from(metadataCache.entries());
    const trimmed =
      entries.length > MAX_LOCAL_METADATA_CACHE
        ? entries.slice(entries.length - MAX_LOCAL_METADATA_CACHE)
        : entries;
    localStorage.setItem(METADATA_CACHE_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // ignore quota errors
  }
}

export function resetLocalizationCachesForTest(): void {
  metadataCache.clear();
  pendingMetadataQueue.clear();
  inFlightMetadataKeys.clear();
  failedMetadataKeys.clear();
  lyricsCache.clear();
  lyricsInFlight.clear();
  hydratedFromStorage = false;
  hydratedLangFromCompanion = null;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  emitChange();
}

export function seedLocalizedMetadataEntry(entry: LocalizedMetadataEntry): void {
  hydrateFromLocalStorage();
  const key = makeMetadataCacheKey(entry.kind, entry.targetLang, entry.sourceText);
  metadataCache.set(key, entry);
  persistToLocalStorage();
  emitChange();
}

export function getCachedLocalizedMetadata(
  kind: LocalizeKind,
  text: string,
  targetLang = "en"
): LocalizedMetadataEntry | null {
  hydrateFromLocalStorage();
  if (!text || !text.trim()) return null;
  const key = makeMetadataCacheKey(kind, targetLang, text);
  return metadataCache.get(key) ?? null;
}

/**
 * Synchronous alias lookup for Search filtering.
 * Returns lowercased romanized + translated aliases for a given text if cached (or offline-romanizable).
 */
export function getSearchAliases(text: string | undefined | null, targetLang = "en"): string[] {
  hydrateFromLocalStorage();
  if (!text || !text.trim() || !hasNonLatinScript(text)) return [];
  const aliases = new Set<string>();
  const kinds: LocalizeKind[] = ["track", "artist", "album"];
  for (const kind of kinds) {
    const hit = metadataCache.get(makeMetadataCacheKey(kind, targetLang, text));
    if (hit?.romanized) aliases.add(hit.romanized.toLowerCase());
    if (hit?.translated) aliases.add(hit.translated.toLowerCase());
  }
  if (aliases.size === 0) {
    const offline = romanizeLyricText(text);
    if (offline) aliases.add(offline.toLowerCase());
  }
  return Array.from(aliases);
}

export function matchesLocalizedSearch(
  rawText: string | undefined | null,
  normalizedQuery: string,
  targetLang = "en"
): boolean {
  if (!rawText || !normalizedQuery) return false;
  if (rawText.toLowerCase().includes(normalizedQuery)) return true;
  const aliases = getSearchAliases(rawText, targetLang);
  return aliases.some((a) => a.includes(normalizedQuery));
}

export async function hydrateLocalizationCacheFromCompanion(
  companionUrl: string,
  targetLang = "en",
  authHeaders?: Record<string, string>
): Promise<number> {
  hydrateFromLocalStorage();
  const cleanUrl = (companionUrl || "").trim().replace(/\/+$/, "");
  const normLang = (targetLang || "en").trim().toLowerCase() || "en";
  if (!cleanUrl || hydratedLangFromCompanion === `${cleanUrl}:${normLang}`) {
    return metadataCache.size;
  }
  hydratedLangFromCompanion = `${cleanUrl}:${normLang}`;
  try {
    const resp = await fetch(
      `${cleanUrl}/api/v1/localize/cache?targetLang=${encodeURIComponent(normLang)}`,
      authHeaders && Object.keys(authHeaders).length > 0 ? { headers: { ...authHeaders } } : undefined
    );
    if (!resp.ok) return metadataCache.size;
    const data = (await resp.json()) as { entries?: Record<string, LocalizedMetadataEntry> };
    if (data.entries && typeof data.entries === "object") {
      let added = 0;
      for (const [k, v] of Object.entries(data.entries)) {
        if (v && typeof v.sourceText === "string") {
          metadataCache.set(k, v);
          added++;
        }
      }
      if (added > 0) {
        persistToLocalStorage();
        emitChange();
      }
    }
  } catch {
    // Companion offline — stay gracefully on localStorage + offline romanizer
  }
  return metadataCache.size;
}

async function flushPendingMetadataBatch(): Promise<void> {
  flushTimer = null;
  if (pendingMetadataQueue.size === 0) return;

  const batchEntries = Array.from(pendingMetadataQueue.entries()).slice(0, 40);
  for (const [k] of batchEntries) {
    pendingMetadataQueue.delete(k);
    inFlightMetadataKeys.add(k);
  }

  // Group by companionUrl + targetLang
  const firstCfg = batchEntries[0][1].config;
  const cleanUrl = (firstCfg.companionUrl || "").trim().replace(/\/+$/, "");
  if (!cleanUrl) {
    for (const [k] of batchEntries) inFlightMetadataKeys.delete(k);
    return;
  }

  try {
    const resp = await fetch(`${cleanUrl}/api/v1/localize/metadata`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(firstCfg.authHeaders ?? {}),
      },
      body: JSON.stringify({
        targetLang: firstCfg.targetLang || "en",
        provider: firstCfg.provider ?? "auto",
        customEndpoint: firstCfg.customEndpoint || undefined,
        customApiKey: firstCfg.customApiKey || undefined,
        items: batchEntries.map(([, item]) => ({
          kind: item.kind,
          text: item.text,
          artist: item.artist,
          mbid: item.mbid,
        })),
      }),
    });
    if (resp.ok) {
      const data = (await resp.json()) as { results?: Record<string, LocalizedMetadataEntry> };
      let updated = false;
      if (data.results) {
        for (const [key, entry] of Object.entries(data.results)) {
          metadataCache.set(key, entry);
          updated = true;
        }
      }
      if (updated) {
        persistToLocalStorage();
        emitChange();
      }
    } else {
      for (const [k] of batchEntries) failedMetadataKeys.add(k);
    }
  } catch {
    for (const [k] of batchEntries) failedMetadataKeys.add(k);
  } finally {
    for (const [k] of batchEntries) inFlightMetadataKeys.delete(k);
    if (pendingMetadataQueue.size > 0 && !flushTimer) {
      flushTimer = setTimeout(() => void flushPendingMetadataBatch(), 80);
    }
  }
}

export function enqueueMetadataLocalization(
  kind: LocalizeKind,
  text: string,
  config: LocalizationRequestConfig,
  extra?: { artist?: string; mbid?: string }
): void {
  hydrateFromLocalStorage();
  const trimmed = (text || "").trim();
  if (!trimmed || !hasNonLatinScript(trimmed)) return;
  const cleanUrl = (config.companionUrl || "").trim();
  if (!cleanUrl) return;

  const key = makeMetadataCacheKey(kind, config.targetLang, trimmed);
  if (
    metadataCache.has(key) ||
    inFlightMetadataKeys.has(key) ||
    pendingMetadataQueue.has(key) ||
    failedMetadataKeys.has(key)
  ) {
    return;
  }
  pendingMetadataQueue.set(key, {
    kind,
    text: trimmed,
    artist: extra?.artist,
    mbid: extra?.mbid,
    config,
  });
  if (!flushTimer) {
    flushTimer = setTimeout(() => void flushPendingMetadataBatch(), 80);
  }
}

export function resolveLocalizedDisplay(
  rawText: string,
  entry: LocalizedMetadataEntry | null,
  mode: MetadataLocalizationMode
): { primary: string; secondary: string | null } {
  if (!rawText || mode === "off") {
    return { primary: rawText, secondary: null };
  }
  // Prefer MusicBrainz/translated name if available, else romanized, else offline romanizer
  const candidate =
    (entry?.provider === "musicbrainz" ? entry.translated ?? entry.romanized : null) ??
    entry?.translated ??
    entry?.romanized ??
    (hasNonLatinScript(rawText) ? romanizeLyricText(rawText) : null);

  if (!candidate || candidate.trim().toLowerCase() === rawText.trim().toLowerCase()) {
    return { primary: rawText, secondary: null };
  }
  if (mode === "prefer_localized") {
    return { primary: candidate, secondary: rawText };
  }
  return { primary: rawText, secondary: candidate };
}

export function useLocalizedMetadata(
  kind: LocalizeKind,
  text: string | undefined | null,
  mode: MetadataLocalizationMode,
  config: LocalizationRequestConfig,
  extra?: { artist?: string; mbid?: string }
): { primary: string; secondary: string | null; entry: LocalizedMetadataEntry | null } {
  const safeText = text ?? "";
  const [, setTick] = useState(cacheVersion);

  useEffect(() => {
    if (mode === "off" || !safeText || !hasNonLatinScript(safeText)) return;
    const onUpdate = () => setTick(cacheVersion);
    listeners.add(onUpdate);
    enqueueMetadataLocalization(kind, safeText, config, extra);
    return () => {
      listeners.delete(onUpdate);
    };
  }, [
    kind,
    safeText,
    mode,
    config.companionUrl,
    config.targetLang,
    config.provider,
    config.customEndpoint,
    extra?.artist,
    extra?.mbid,
  ]);

  if (mode === "off" || !safeText || !hasNonLatinScript(safeText)) {
    return { primary: safeText, secondary: null, entry: null };
  }

  const entry = getCachedLocalizedMetadata(kind, safeText, config.targetLang);
  const resolved = resolveLocalizedDisplay(safeText, entry, mode);
  return { ...resolved, entry };
}

export async function requestLyricsLocalization(
  trackId: string,
  lines: string[],
  config: LocalizationRequestConfig
): Promise<LocalizedLyricsPayload | null> {
  if (!trackId || lines.length === 0) return null;
  const normLang = (config.targetLang || "en").trim().toLowerCase() || "en";
  const cacheKey = `${trackId}:${normLang}:${lines.length}:${lines[0]?.slice(0, 24) ?? ""}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached) return cached;

  const existingPromise = lyricsInFlight.get(cacheKey);
  if (existingPromise) return existingPromise;

  const cleanUrl = (config.companionUrl || "").trim().replace(/\/+$/, "");
  if (!cleanUrl) return null;

  const promise = (async (): Promise<LocalizedLyricsPayload | null> => {
    try {
      const resp = await fetch(`${cleanUrl}/api/v1/localize/lyrics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(config.authHeaders ?? {}),
        },
        body: JSON.stringify({
          trackId,
          targetLang: normLang,
          lines,
          provider: config.provider ?? "auto",
          customEndpoint: config.customEndpoint || undefined,
          customApiKey: config.customApiKey || undefined,
        }),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as LocalizedLyricsPayload;
      if (
        Array.isArray(data.romanizedLines) &&
        Array.isArray(data.translatedLines) &&
        data.romanizedLines.length === lines.length &&
        data.translatedLines.length === lines.length
      ) {
        lyricsCache.set(cacheKey, data);
        return data;
      }
      return null;
    } catch {
      return null;
    } finally {
      lyricsInFlight.delete(cacheKey);
    }
  })();

  lyricsInFlight.set(cacheKey, promise);
  return promise;
}
