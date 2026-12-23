/*
 * Gamify Queue & Flow Engine — Linear Queue & Flow Shuffle Orchestrator
 * Copyright (C) 2025-2026 Gamime - Nodemi <https://github.com/Gamim3/Gamify>
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * This file is part of Gamify, a non-commercial open-source music client.
 * Any redistribution, modification, or network-hosted derivative work using
 * this Queue & Flow Engine MUST remain licensed under GNU AGPL-3.0-only,
 * preserve this copyright header and the root NOTICE attribution to
 * Gamime - Nodemi, and disclose its complete corresponding source code.
 * Brand names and logos are NOT licensed here (see TRADEMARK.md).
 */

import type { ArtistSummary, Track } from "../types/music";
import { camelotCompatibility, inferCamelotKey } from "./deepMixEngine";
import { getTimeOfDayBucket, getTimeOfDayBucketLabel } from "./energyMemoryStore";
import {
  getCachedGamifaiProfile,
  isGamifyMixPlusEnabled,
  scoreMixPlusBoundaryCompatibility,
} from "./gamifaiClient";
import { getCachedLocalizedMetadata } from "./localizationStore";
import { hasNonLatinScript, romanizeLyricText } from "./lyricsParser";
import {
  buildEntityAffinityIndex,
  computeListenerBehaviorProfile,
  getFlowBehaviorPrior,
  getPlayHistory,
  lookupEntityAffinity,
  type FlowBehaviorPrior,
  type PlayHistoryEvent,
} from "./playHistory";
import {
  AUTO_QUEUE_FROZEN_BUFFER,
  AUTO_QUEUE_RERANK_WINDOW,
  buildSanitizedDebugReport,
  classifyDontRecommendRejection,
  clearQueueRejectionLog,
  computeEnergyCurveScore,
  computeSessionFeedbackAdjustment,
  detectTrackLanguage,
  estimateTrackEnergy,
  extractTrackTags,
  foldedBpmDistance,
  getCachedSonicMatches,
  getDontRecommendPenalty,
  getEnergyCurveProfile,
  getLastQueueRejectionLog,
  getSessionFeedbackState,
  isNonFlatEnergyCurve,
  loadDontRecommend,
  mergeSonicMatches,
  recordQueueRejection,
  scoreModeScaledAffinity,
  type EnergyCurveProfile,
  type QueueRejectionEntry,
  type QueueRejectionReasonCode,
  type SanitizedDebugReport,
  type SessionFeedbackState,
  type SkipIntentKind,
  type SmartQueueMode,
} from "./smartQueueEngine";

export {
  buildSanitizedDebugReport,
  clearQueueRejectionLog,
  getLastQueueRejectionLog,
  recordQueueRejection,
  type QueueRejectionEntry,
  type QueueRejectionReasonCode,
  type SanitizedDebugReport,
};

export type ShuffleMode = "off" | "smart" | "random";

export type QueueEngineMode = "gamify_flow" | "gamify_classic" | "server_native";

export const QUEUE_ENGINE_MODE_STORAGE_KEY = "gamify_queue_engine_mode_v1";
export const QUEUE_ENGINE_CHANGED_EVENT = "gamify:queue-engine-changed";

export type FlowAnchorMode = "lock_vibe" | "balanced" | "wander";

export const FLOW_ANCHOR_MODE_STORAGE_KEY = "gamify_flow_anchor_mode_v1";

export const FLOW_BASE_ARTIST_COOLDOWN = 6;
export const FLOW_BASE_ALBUM_COOLDOWN = 10;
export const FLOW_FRESHNESS_WINDOW_HOURS = 72;
export const FLOW_HARD_MIN_NON_SEED_ARTIST_SPACING = 5;
export const FLOW_SHORT_INTERLUDE_PENALTY = 45;
export const FLOW_INSTRUMENTAL_VARIANT_PENALTY = 28;
export const FLOW_RECENT_RADIO_TTL_MS = 30 * 60 * 1000;
export const FLOW_RECENT_RADIO_PENALTY = 14;

export const FLOW_ARTIST_RADIO_SEED_BOOST = 35;
export const FLOW_ARTIST_RADIO_SEED_COOLDOWN = 2;
export const FLOW_ARTIST_RADIO_SEED_COOLDOWN_STANDARD = 3;
export const FLOW_ALBUM_RADIO_SEED_BOOST = 24;
export const FLOW_ALBUM_RADIO_SEED_COOLDOWN = 4;
export const FLOW_PLAYLIST_RADIO_MAX_ANCHORS = 5;
export const FLOW_MAX_COMBINED_BOOST = 42;

export type FlowSeedContextKind = "song" | "artist" | "album" | "playlist";

export interface AlbumCentroid {
  avgEnergy: number;
  avgBpm: number | null;
  genres: string[];
  moods: string[];
  avgYear: number | null;
  trackCount: number;
}

export interface FlowSeedContext {
  kind: FlowSeedContextKind;
  label?: string;
  artistName?: string;
  albumId?: string;
  albumName?: string;
  albumCentroid?: AlbumCentroid | null;
  playlistId?: string | null;
  playlistAnchors?: Track[];
  seedTrackId?: string;
}

export interface FlowRolloutSummary {
  passCount: number;
  winnerPass: number;
  passScores: number[];
  worstJumpDelta: number | null;
}

export const FLOW_ANCHOR_WEIGHTS: Record<
  FlowAnchorMode,
  { seedWeight: number; liveWeight: number; label: string; description: string }
> = {
  lock_vibe: {
    seedWeight: 0.85,
    liveWeight: 0.15,
    label: "Stay Close",
    description: "85% original seed / 15% live track — stays tightly anchored to your starting mood",
  },
  balanced: {
    seedWeight: 0.6,
    liveWeight: 0.4,
    label: "Adaptive",
    description:
      "Adapts seed/live anchor ratio to your Discovery mode (Familiar 75/25 · Balanced 60/40 · Discover 40/60 · Deep Cuts 35/65)",
  },
  wander: {
    seedWeight: 0.25,
    liveWeight: 0.75,
    label: "Wander",
    description: "25% original seed / 75% live track — drifts organically with each new song",
  },
};

export const ADAPTIVE_DISCOVERY_WEIGHTS: Record<
  SmartQueueMode,
  { seedWeight: number; liveWeight: number }
> = {
  familiar: { seedWeight: 0.75, liveWeight: 0.25 },
  balanced: { seedWeight: 0.6, liveWeight: 0.4 },
  discover: { seedWeight: 0.4, liveWeight: 0.6 },
  deep_cuts: { seedWeight: 0.35, liveWeight: 0.65 },
};

export const QUEUE_ENGINE_LABELS: Record<
  QueueEngineMode,
  { shortLabel: string; label: string; description: string }
> = {
  gamify_flow: {
    shortLabel: "Flow",
    label: "Gamify Flow",
    description: "Dual-anchor blending, adaptive artist cooldowns, 72h freshness & harmonic/tempo staircase",
  },
  gamify_classic: {
    shortLabel: "Classic",
    label: "Gamify Classic",
    description: "Classic Gamify multi-signal smart queue scoring",
  },
  server_native: {
    shortLabel: "Native",
    label: "Navidrome / AudioMuse-AI",
    description: "Direct server recommendation order with Don't Recommend filtering",
  },
};

let flowSessionSeed: Track | null = null;
let flowSeedContext: FlowSeedContext | null = null;
let lastFlowRolloutSummary: FlowRolloutSummary | null = null;
const flowListeners = new Set<() => void>();
let isDispatchingEngineEvent = false;

function notifyFlowListeners(): void {
  for (const listener of flowListeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeFlowEngine(listener: () => void): () => void {
  flowListeners.add(listener);
  return () => {
    flowListeners.delete(listener);
  };
}

function isValidQueueEngineMode(val: unknown): val is QueueEngineMode {
  return val === "gamify_flow" || val === "gamify_classic" || val === "server_native";
}

function isValidFlowAnchorMode(val: unknown): val is FlowAnchorMode {
  return val === "lock_vibe" || val === "balanced" || val === "wander";
}

export function loadQueueEngineMode(): QueueEngineMode {
  if (typeof localStorage === "undefined") return "gamify_flow";
  try {
    const raw = localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY);
    if (isValidQueueEngineMode(raw)) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "gamify_flow";
}

export function saveQueueEngineMode(mode: QueueEngineMode): QueueEngineMode {
  const safeMode: QueueEngineMode = isValidQueueEngineMode(mode) ? mode : "gamify_flow";
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(QUEUE_ENGINE_MODE_STORAGE_KEY, safeMode);
    } catch {
      // ignore storage errors
    }
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    isDispatchingEngineEvent = true;
    try {
      window.dispatchEvent(new CustomEvent(QUEUE_ENGINE_CHANGED_EVENT, { detail: safeMode }));
    } finally {
      isDispatchingEngineEvent = false;
    }
  }
  notifyFlowListeners();
  return safeMode;
}

// Listen to SettingsModal / external engine mode switches
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(QUEUE_ENGINE_CHANGED_EVENT, (evt: Event) => {
    if (isDispatchingEngineEvent) return;
    const detail = (evt as CustomEvent<unknown>).detail;
    if (isValidQueueEngineMode(detail) && typeof localStorage !== "undefined") {
      try {
        if (localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY) !== detail) {
          localStorage.setItem(QUEUE_ENGINE_MODE_STORAGE_KEY, detail);
        }
      } catch {
        // ignore storage errors
      }
    }
    notifyFlowListeners();
  });
}

export function loadFlowAnchorMode(): FlowAnchorMode {
  if (typeof localStorage === "undefined") return "balanced";
  try {
    const raw = localStorage.getItem(FLOW_ANCHOR_MODE_STORAGE_KEY);
    if (isValidFlowAnchorMode(raw)) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "balanced";
}

export function saveFlowAnchorMode(mode: FlowAnchorMode): FlowAnchorMode {
  const safeMode: FlowAnchorMode = isValidFlowAnchorMode(mode) ? mode : "balanced";
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(FLOW_ANCHOR_MODE_STORAGE_KEY, safeMode);
    } catch {
      // ignore storage errors
    }
  }
  notifyFlowListeners();
  return safeMode;
}

export function getFlowAnchorWeights(
  mode: FlowAnchorMode = loadFlowAnchorMode(),
  smartQueueMode?: SmartQueueMode
): {
  seedWeight: number;
  liveWeight: number;
} {
  if (mode === "balanced" && smartQueueMode && ADAPTIVE_DISCOVERY_WEIGHTS[smartQueueMode]) {
    const adaptive = ADAPTIVE_DISCOVERY_WEIGHTS[smartQueueMode];
    return { seedWeight: adaptive.seedWeight, liveWeight: adaptive.liveWeight };
  }
  const entry = FLOW_ANCHOR_WEIGHTS[mode] ?? FLOW_ANCHOR_WEIGHTS.balanced;
  return { seedWeight: entry.seedWeight, liveWeight: entry.liveWeight };
}

export function setFlowSessionSeed(track: Track | null): void {
  flowSessionSeed = track;
  notifyFlowListeners();
}

export function getFlowSessionSeed(): Track | null {
  return flowSessionSeed;
}

export function setFlowSeedContext(context: FlowSeedContext | null): void {
  flowSeedContext = context;
  notifyFlowListeners();
}

export function getFlowSeedContext(): FlowSeedContext | null {
  return flowSeedContext;
}

const flowGeneratedQueues = new WeakMap<Track[], FlowSeedContext | null>();

export function registerFlowGeneratedQueue(
  tracks: Track[],
  seedContext: FlowSeedContext | null
): void {
  if (tracks.length > 0) {
    flowGeneratedQueues.set(tracks, seedContext);
  }
}

export function consumeFlowGeneratedQueue(
  tracks: Track[] | undefined
): { isAutoGenerated: boolean; seedContext: FlowSeedContext | null } | null {
  if (!tracks || !flowGeneratedQueues.has(tracks)) return null;
  const seedContext = flowGeneratedQueues.get(tracks) ?? null;
  flowGeneratedQueues.delete(tracks);
  return { isAutoGenerated: true, seedContext };
}

export function getLastFlowRolloutSummary(): FlowRolloutSummary | null {
  return lastFlowRolloutSummary ? { ...lastFlowRolloutSummary, passScores: [...lastFlowRolloutSummary.passScores] } : null;
}

export function createRandomFlowSeed(): number {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  return ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0) || 1;
}

let flowSessionRolloutSeed: number = createRandomFlowSeed();

export function rotateFlowSessionRolloutSeed(explicitSeed?: number): number {
  flowSessionRolloutSeed =
    typeof explicitSeed === "number" && Number.isFinite(explicitSeed)
      ? explicitSeed >>> 0
      : createRandomFlowSeed();
  notifyFlowListeners();
  return flowSessionRolloutSeed;
}

export function getFlowSessionRolloutSeed(): number {
  return flowSessionRolloutSeed;
}

export function getFlowSessionRolloutSeedHex(): string {
  return `#${(flowSessionRolloutSeed & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
}

export function getDefaultFlowJitter(mode: SmartQueueMode): number {
  switch (mode) {
    case "familiar":
      return 10;
    case "discover":
    case "deep_cuts":
      return 20;
    case "balanced":
    default:
      return 14;
  }
}

const recentRadioQueuedAt = new Map<string, number>();

export function recordRecentRadioBatch(tracks: readonly Track[], nowMs = Date.now()): void {
  // Prune expired entries first
  for (const [id, ts] of recentRadioQueuedAt.entries()) {
    if (nowMs - ts > FLOW_RECENT_RADIO_TTL_MS) {
      recentRadioQueuedAt.delete(id);
    }
  }
  for (const t of tracks) {
    if (t?.id) {
      recentRadioQueuedAt.set(t.id, nowMs);
    }
  }
}

export function clearRecentRadioHistory(): void {
  recentRadioQueuedAt.clear();
}

export function isShortInterludeTrack(track: Track | null | undefined): boolean {
  if (!track) return false;
  return (
    typeof track.durationSecs === "number" &&
    Number.isFinite(track.durationSecs) &&
    track.durationSecs > 0 &&
    track.durationSecs < 60
  );
}

const INSTRUMENTAL_VARIANT_RE =
  /(?:\b(?:instrumental|off[\s-]*vocal|karaoke|minus[\s-]*one|backing[\s-]*track|inst\.?)\b|インスト|オフボーカル|カラオケ)/i;

export function isInstrumentalVariantTrack(track: Track | null | undefined): boolean {
  if (!track?.title) return false;
  return INSTRUMENTAL_VARIANT_RE.test(track.title);
}

const VERSION_BRACKET_RE =
  /\s*[\(\[（【][^)\]）】]*(?:ver\.?|version|instrumental|inst\.?|off[\s-]*vocal|karaoke|acoustic|lofi|lo-fi|remix|live|remaster(?:ed)?|anime[\s-]*size|tv[\s-]*size|short|game[\s-]*size|edit|mix|piano|orchestral|stripped|demo|mono|stereo)[^)\]）】]*[\)\]）】]/gi;

const VERSION_SUFFIX_RE =
  /\s*(?:[-–—~]\s*(?:instrumental|inst\.?|off[\s-]*vocal|karaoke|acoustic(?:\s+ver\.?)?|lofi(?:\s+ver\.?)?|lo-fi(?:\s+ver\.?)?|remix|live|remaster(?:ed)?|anime[\s-]*size|tv[\s-]*size|short[\s-]*ver\.?|game[\s-]*size|radio[\s-]*edit)|\b(?:anime[\s-]*size|tv[\s-]*size|game[\s-]*size|acoustic[\s-]*ver\.?|lofi[\s-]*ver\.?|lo-fi[\s-]*ver\.?|short[\s-]*ver\.?|off[\s-]*vocal|instrumental))\s*$/gi;

const BUILT_IN_ARTIST_ALIAS_GROUPS: readonly (readonly string[])[] = [
  // Vocaloid / SynthV
  ["初音ミク", "hatsune miku", "miku hatsune"],
  ["鏡音リン", "kagamine rin", "rin kagamine"],
  ["鏡音レン", "kagamine len", "len kagamine"],
  ["巡音ルカ", "megurine luka", "luka megurine"],
  ["重音テト", "kasane teto", "teto kasane"],
  ["可不", "kafu"],
  ["花譜", "kaf"],
  ["ピノキオピー", "pinocchiop"],
  ["稲葉曇", "inabakumori"],
  ["いよわ", "iyowa"],
  ["きくお", "kikuo"],
  ["ツミキ", "tsumiki"],
  ["ぬゆり", "nulut"],
  ["じん", "jin"],
  // VTubers / Hololive
  ["森カリオペ", "mori calliope", "calliope mori"],
  ["星街すいせい", "hoshimachi suisei", "suisei hoshimachi"],
  ["宝鐘マリン", "houshou marine", "marine houshou"],
  ["常闇トワ", "tokoyami towa", "towa tokoyami"],
  ["湊あくあ", "minato aqua", "aqua minato"],
  ["白上フブキ", "shirakami fubuki", "fubuki shirakami"],
  ["兎田ぺこら", "usada pekora", "pekora usada"],
  ["さくらみこ", "sakura miko", "miko sakura"],
  ["天音かなた", "amane kanata", "kanata amane"],
  ["がうる・ぐら", "gawr gura", "gura gawr"],
  // J-Pop / Rock / Anime / Game Composers
  ["星野源", "gen hoshino", "hoshino gen"],
  ["横山克", "masaru yokoyama", "yokoyama masaru"],
  ["大間々昂", "takashi ohmama", "ohmama takashi"],
  ["シートベルツ", "seatbelts", "the seatbelts"],
  ["米津玄師", "kenshi yonezu", "yonezu kenshi"],
  ["菅野よう子", "yoko kanno", "kanno yoko"],
  ["澤野弘之", "hiroyuki sawano", "sawano hiroyuki"],
  ["久石譲", "joe hisaishi", "hisaishi joe"],
  ["梶浦由記", "yuki kajiura", "kajiura yuki"],
  ["林ゆうき", "yuki hayashi", "hayashi yuki"],
  ["牛尾憲輔", "kensuke ushio", "ushio kensuke"],
  ["くじら", "kujira"],
  ["水槽", "suisoh"],
  ["ずっと真夜中でいいのに", "ずっと真夜中でいいのに。", "zutomayo"],
  ["宇多田ヒカル", "hikaru utada", "utada hikaru"],
  ["椎名林檎", "sheena ringo", "ringo sheena"],
  ["藤井風", "fujii kaze", "kaze fujii"],
  ["緑黄色社会", "ryokuoushoku shakai"],
  ["東京事変", "tokyo jihen", "tokyo incidents"],
  ["ヨルシカ", "yorushika"],
  ["ヨアソビ", "yoasobi"],
  ["アド", "ado"],
  ["キングヌー", "king gnu"],
  ["あいみょん", "aimyon"],
  ["優里", "yuuri"],
  ["菅田将暉", "masaki suda", "suda masaki"],
  ["秦基博", "motohiro hata", "hata motohiro"],
  ["中島みゆき", "miyuki nakajima", "nakajima miyuki"],
  ["竹内まりや", "mariya takeuchi", "takeuchi mariya"],
  ["山下達郎", "tatsuro yamashita", "yamashita tatsuro"],
  ["坂本龍一", "ryuichi sakamoto", "sakamoto ryuichi"],
  ["平沢進", "susumu hirasawa", "hirasawa susumu"],
  ["鷺巣詩郎", "shiro sagisu", "sagisu shiro"],
  ["植松伸夫", "nobuo uematsu", "uematsu nobuo"],
  ["近藤浩治", "koji kondo", "kondo koji"],
  ["下村陽子", "yoko shimomura", "shimomura yoko"],
  ["光田康典", "yasunori mitsuda", "mitsuda yasunori"],
  ["目黒将司", "shoji meguro", "meguro shoji"],
  ["岡部啓一", "keiichi okabe", "okabe keiichi"],
  ["小塚良太", "ryota kozuka", "kozuka ryota"],
  ["なとり", "natori"],
  ["キタニタツヤ", "tatsuya kitani", "kitani tatsuya"],
  ["須田景凪", "keina suda", "suda keina"],
  ["嵐", "arashi"],
  ["アトラスサウンドチーム", "atlus sound team", "atlus game music"],
];

const BUILT_IN_ARTIST_ALIAS_MAP = new Map<string, string>();
for (const group of BUILT_IN_ARTIST_ALIAS_GROUPS) {
  const canonical = group[1] ?? group[0];
  for (const alias of group) {
    BUILT_IN_ARTIST_ALIAS_MAP.set(alias.trim().toLowerCase(), canonical);
  }
}

const ARTIST_SPLIT_RE = /\s*(?:;|、|\/|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+×\s+|\s+&\s+|\s+with\s+)\s*/i;

function normalizeArtistToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[。．.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function addWordOrderKey(token: string, out: Set<string>): void {
  // For 2-word Latin names (e.g. "Ohmama Takashi" <-> "Takashi Ohmama"), add sorted-word key
  if (/^[a-z0-9]+ [a-z0-9]+$/.test(token)) {
    const parts = token.split(" ").sort();
    out.add(`name:${parts[0]} ${parts[1]}`);
  }
}

/**
 * Resolves all canonical identity keys for an artist string (and optional Navidrome artistId),
 * unifying translated/romanized forms (via localizationStore + offline transliteration + built-in CJK aliases),
 * reversed 2-word romanized names, and multi-artist collaborations.
 */
export function resolveCanonicalArtistKeys(
  artistName: string | undefined | null,
  artistId?: string | null
): string[] {
  const keys = new Set<string>();
  const cleanId = (artistId || "").trim();
  if (cleanId) {
    keys.add(`id:${cleanId.toLowerCase()}`);
  }
  const raw = (artistName || "").trim();
  if (!raw) return Array.from(keys);

  const parts = raw
    .split(ARTIST_SPLIT_RE)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) parts.push(raw);

  for (const part of parts) {
    const norm = normalizeArtistToken(part);
    if (!norm) continue;
    const builtIn = BUILT_IN_ARTIST_ALIAS_MAP.get(norm);
    const primary = builtIn ?? norm;
    keys.add(primary);
    addWordOrderKey(primary, keys);
    if (builtIn && builtIn !== norm) {
      keys.add(norm);
    }

    // Pull cached ARTIST translations & romanizations from localizationStore (+ offline Kana/Hangul/Cyrillic).
    // Strictly query kind === "artist" so track/album machine translations never bridge unrelated artists.
    if (hasNonLatinScript(part)) {
      const hit = getCachedLocalizedMetadata("artist", part, "en");
      const localizedAliases: string[] = [];
      if (hit?.romanized) localizedAliases.push(hit.romanized);
      if (hit?.translated) localizedAliases.push(hit.translated);
      if (localizedAliases.length === 0) {
        const offline = romanizeLyricText(part);
        if (offline) localizedAliases.push(offline);
      }
      for (const aliasRaw of localizedAliases) {
        const aliasNorm = normalizeArtistToken(aliasRaw);
        if (!aliasNorm) continue;
        const aliasBuiltIn = BUILT_IN_ARTIST_ALIAS_MAP.get(aliasNorm);
        const resolvedAlias = aliasBuiltIn ?? aliasNorm;
        keys.add(resolvedAlias);
        addWordOrderKey(resolvedAlias, keys);
      }
    }
  }

  return Array.from(keys);
}

export function artistsShareIdentity(keysA: readonly string[], keysB: readonly string[]): boolean {
  if (keysA.length === 0 || keysB.length === 0) return false;
  for (let i = 0; i < keysA.length; i++) {
    const ka = keysA[i];
    for (let j = 0; j < keysB.length; j++) {
      if (ka === keysB[j]) return true;
    }
  }
  return false;
}

export interface MergedArtistSummary extends ArtistSummary {
  aliases: string[];
  mergedIds: string[];
}

function isSingleArtistEntry(name: string): boolean {
  const parts = name
    .trim()
    .split(ARTIST_SPLIT_RE)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length <= 1;
}

function isLatinPreferredName(name: string): boolean {
  return /[a-z]/i.test(name) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(name);
}

/**
 * Merges duplicate / translated single-artist entries in the Artists library
 * (e.g. "初音ミク" + "Hatsune Miku", "星野源" + "Gen Hoshino", "Ohmama Takashi" + "Takashi Ohmama")
 * into a single canonical artist card, preferring the Latin/English display name when available.
 */
export function mergeTranslatedArtistSummaries(
  artists: readonly ArtistSummary[]
): MergedArtistSummary[] {
  if (artists.length === 0) return [];

  const groups: Array<{
    members: ArtistSummary[];
    keys: Set<string>;
  }> = [];
  const keyToGroupIdx = new Map<string, number>();

  for (const artist of artists) {
    const canMerge = isSingleArtistEntry(artist.name);
    const keys = canMerge ? resolveCanonicalArtistKeys(artist.name, artist.id) : [];

    let targetIdx = -1;
    if (canMerge) {
      for (const k of keys) {
        const hit = keyToGroupIdx.get(k);
        if (hit !== undefined) {
          targetIdx = hit;
          break;
        }
      }
    }

    if (targetIdx === -1) {
      const idx = groups.length;
      const keySet = new Set(keys);
      groups.push({ members: [artist], keys: keySet });
      for (const k of keySet) {
        keyToGroupIdx.set(k, idx);
      }
    } else {
      const grp = groups[targetIdx];
      grp.members.push(artist);
      for (const k of keys) {
        grp.keys.add(k);
        keyToGroupIdx.set(k, targetIdx);
      }
    }
  }

  return groups.map(({ members }) => {
    // Pick primary display entry: prefer Latin/English name, then higher albumCount
    const sorted = [...members].sort((a, b) => {
      const aLat = isLatinPreferredName(a.name) ? 1 : 0;
      const bLat = isLatinPreferredName(b.name) ? 1 : 0;
      if (aLat !== bLat) return bLat - aLat;
      if ((b.albumCount ?? 0) !== (a.albumCount ?? 0)) {
        return (b.albumCount ?? 0) - (a.albumCount ?? 0);
      }
      return a.name.localeCompare(b.name);
    });
    const primary = sorted[0];
    const aliases = sorted
      .slice(1)
      .map((m) => m.name)
      .filter((n) => n.toLowerCase() !== primary.name.toLowerCase());
    const mergedIds = Array.from(new Set(members.map((m) => m.id)));
    const totalAlbums = members.reduce((sum, m) => sum + (m.albumCount ?? 0), 0);
    const coverArtUrl =
      primary.coverArtUrl || members.find((m) => Boolean(m.coverArtUrl))?.coverArtUrl;

    return {
      ...primary,
      albumCount: totalAlbums,
      coverArtUrl,
      aliases,
      mergedIds,
    };
  });
}

/**
 * Normalizes artist + title into a base song key so alternate versions of the same song
 * (e.g. "Bully (Lofi Ver.)" vs "Bully (Lofi Ver. Instrumental)", "RASEN Anime Size" vs "RASEN Acoustic Ver.")
 * deduplicate cleanly within the same radio session.
 */
export function normalizeBaseSongKey(artist: string | undefined, title: string | undefined): string {
  const artistKeys = resolveCanonicalArtistKeys(artist);
  const normArtist =
    artistKeys.find((k) => !k.startsWith("id:") && !k.startsWith("name:")) ??
    (artist || "").trim().toLowerCase();
  let normTitle = (title || "").trim().toLowerCase();
  // Strip version qualifiers repeatedly (handles chained tags like "(Lofi Ver.) - Instrumental")
  for (let pass = 0; pass < 3; pass++) {
    const next = normTitle.replace(VERSION_BRACKET_RE, "").replace(VERSION_SUFFIX_RE, "").trim();
    if (next === normTitle) break;
    normTitle = next;
  }
  normTitle = normTitle.replace(/[\s\-–—_.,!?:;'"]+$/g, "").replace(/\s+/g, " ").trim();
  if (!normTitle) normTitle = (title || "").trim().toLowerCase();
  return `${normArtist}::${normTitle}`;
}

/**
 * Deterministic seeded PRNG (`mulberry32`) returning values in `[0, 1)`.
 */
export function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeedInput(input: number | string): number {
  if (typeof input === "number" && Number.isFinite(input)) {
    return (Math.floor(input) ^ 0x9e3779b9) >>> 0;
  }
  const str = String(input);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Computes the sonic centroid of an album (mean energy, BPM, year, and dominant genres/moods)
 * used to anchor Album Radio recommendations cleanly around the record's overall vibe.
 */
export function computeAlbumCentroid(tracks: readonly Track[]): AlbumCentroid {
  if (!tracks || tracks.length === 0) {
    return {
      avgEnergy: 50,
      avgBpm: null,
      genres: [],
      moods: [],
      avgYear: null,
      trackCount: 0,
    };
  }
  let energySum = 0;
  let bpmSum = 0;
  let bpmCount = 0;
  let yearSum = 0;
  let yearCount = 0;
  const genreCounts = new Map<string, number>();
  const moodCounts = new Map<string, number>();

  for (const t of tracks) {
    energySum += estimateTrackEnergy(t);
    if (typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm >= 40 && t.bpm <= 260) {
      bpmSum += t.bpm;
      bpmCount += 1;
    }
    if (typeof t.year === "number" && Number.isFinite(t.year) && t.year > 1900) {
      yearSum += t.year;
      yearCount += 1;
    }
    const tags = extractTrackTags(t);
    for (const g of tags.genres) {
      genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1);
    }
    for (const m of tags.moods) {
      moodCounts.set(m, (moodCounts.get(m) ?? 0) + 1);
    }
  }

  const topKeys = (map: Map<string, number>, limit: number): string[] =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([k]) => k);

  return {
    avgEnergy: Math.round((energySum / tracks.length) * 10) / 10,
    avgBpm: bpmCount > 0 ? Math.round((bpmSum / bpmCount) * 10) / 10 : null,
    genres: topKeys(genreCounts, 4),
    moods: topKeys(moodCounts, 4),
    avgYear: yearCount > 0 ? Math.round(yearSum / yearCount) : null,
    trackCount: tracks.length,
  };
}

/**
 * Selects up to `maxAnchors` (default 5) representative tracks from a playlist using
 * deterministic farthest-point vibe sampling so multi-vibe playlists keep all moods alive.
 */
export function samplePlaylistAnchors(
  tracks: readonly Track[],
  maxAnchors = FLOW_PLAYLIST_RADIO_MAX_ANCHORS
): Track[] {
  const limit = Math.max(1, Math.floor(maxAnchors));
  if (!tracks || tracks.length === 0) return [];

  const deduped: Track[] = [];
  const seen = new Set<string>();
  for (const t of tracks) {
    if (!t?.id || seen.has(t.id)) continue;
    seen.add(t.id);
    deduped.push(t);
  }
  if (deduped.length <= limit) return deduped;

  // Cap scan pool deterministically for very large playlists so sampling stays instant
  let pool = deduped;
  if (deduped.length > 100) {
    const stride = deduped.length / 100;
    pool = [];
    for (let i = 0; i < 100; i++) {
      pool.push(deduped[Math.floor(i * stride)]);
    }
  }

  const chosen: Track[] = [pool[0]];
  const chosenIds = new Set<string>([pool[0].id]);

  while (chosen.length < limit) {
    let bestCand: Track | null = null;
    let lowestMaxSim = Infinity;

    for (const cand of pool) {
      if (chosenIds.has(cand.id)) continue;
      let maxSim = -Infinity;
      for (const anchor of chosen) {
        const sim = computeTrackSimilarity(cand, anchor, { relaxLanguage: true });
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim < lowestMaxSim) {
        lowestMaxSim = maxSim;
        bestCand = cand;
      }
    }

    if (!bestCand) break;
    chosen.push(bestCand);
    chosenIds.add(bestCand.id);
  }

  return chosen;
}

export interface ArtistCooldownStats {
  isFavorite?: boolean;
  playCount?: number;
  rating?: number;
  albumCount?: number;
}

/**
 * Dynamically computes the artist cooldown gap (in tracks) before the same artist may repeat.
 * - Favorited, top-listened (`playCount >= 15`), high-rated (`rating >= 4`), or large-catalog
 *   (`albumCount >= 4`) artists relax down to **3–4 tracks** (never back-to-back!).
 * - Minor / unrated artists hold **6–8 track** cooldowns.
 */
export function computeAdaptiveArtistCooldown(
  _artistName: string,
  stats: ArtistCooldownStats = {}
): number {
  const isFavorite = stats.isFavorite === true;
  const playCount =
    typeof stats.playCount === "number" && Number.isFinite(stats.playCount)
      ? Math.max(0, stats.playCount)
      : 0;
  const rating =
    typeof stats.rating === "number" && Number.isFinite(stats.rating)
      ? Math.max(0, Math.min(5, stats.rating))
      : 0;
  const albumCount =
    typeof stats.albumCount === "number" && Number.isFinite(stats.albumCount)
      ? Math.max(0, Math.floor(stats.albumCount))
      : 0;

  let relaxation = 0;
  if (isFavorite) relaxation += 2;
  if (rating >= 5) relaxation += 2.5;
  else if (rating >= 4) relaxation += 2;
  if (playCount >= 15) relaxation += 2;
  else if (playCount >= 8) relaxation += 1;
  if (albumCount >= 8) relaxation += 2.5;
  else if (albumCount >= 4) relaxation += 2;

  if (relaxation >= 2) {
    // Favored / high-rated / top-listened / large-catalog -> 3 to 4 tracks (never < 3)
    const relaxed = Math.round(FLOW_BASE_ARTIST_COOLDOWN - relaxation);
    return Math.max(3, Math.min(4, relaxed));
  }

  // Minor / unrated / low-rated artists -> hold 6 to 8 tracks
  if (rating > 0 && rating <= 2) {
    return 8;
  }
  if (playCount === 0 && albumCount <= 1 && !isFavorite) {
    return 7;
  }
  return FLOW_BASE_ARTIST_COOLDOWN;
}

export function deriveArtistStatsMap(
  catalog: Track[],
  artists?: ArtistSummary[]
): Map<string, ArtistCooldownStats> {
  const map = new Map<
    string,
    { isFavorite: boolean; playCount: number; rating: number; albums: Set<string>; albumCountOverride: number }
  >();

  const ensure = (rawName: string) => {
    const key = rawName.trim().toLowerCase();
    let entry = map.get(key);
    if (!entry) {
      entry = { isFavorite: false, playCount: 0, rating: 0, albums: new Set(), albumCountOverride: 0 };
      map.set(key, entry);
    }
    return entry;
  };

  if (artists) {
    for (const a of artists) {
      if (!a.name?.trim()) continue;
      const entry = ensure(a.name);
      if ((a as { starred?: boolean }).starred) entry.isFavorite = true;
      if (typeof a.albumCount === "number" && a.albumCount > entry.albumCountOverride) {
        entry.albumCountOverride = a.albumCount;
      }
    }
  }

  for (const t of catalog) {
    if (!t.artist?.trim()) continue;
    const entry = ensure(t.artist);
    if (t.starred) entry.isFavorite = true;
    if (typeof t.plays === "number" && Number.isFinite(t.plays)) {
      entry.playCount += Math.max(0, t.plays);
    }
    if (typeof t.rating === "number" && Number.isFinite(t.rating) && t.rating > entry.rating) {
      entry.rating = t.rating;
    }
    const albKey = (t.albumId || t.album || "").trim().toLowerCase();
    if (albKey) entry.albums.add(albKey);
  }

  const out = new Map<string, ArtistCooldownStats>();
  for (const [key, v] of map.entries()) {
    out.set(key, {
      isFavorite: v.isFavorite,
      playCount: v.playCount,
      rating: v.rating,
      albumCount: Math.max(v.albumCountOverride, v.albums.size),
    });
  }
  return out;
}

/**
 * Computes a 72-hour recency decay penalty map (`trackId -> 0..52`) from timestamped play history.
 */
export function build72hFreshnessPenaltyMap(nowMs = Date.now()): Map<string, number> {
  const penalties = new Map<string, number>();
  const cutoff = nowMs - FLOW_FRESHNESS_WINDOW_HOURS * 3_600_000;
  const history = getPlayHistory(cutoff);
  for (const ev of history) {
    const ageHours = Math.max(0, (nowMs - ev.playedAt) / 3_600_000);
    if (ageHours > FLOW_FRESHNESS_WINDOW_HOURS) continue;
    // Smooth exponential-like decay over 72h: ~52 (<2h), ~32 (6h), ~20 (24h), ~10 (48h), ~4 (72h)
    let penalty: number;
    if (ageHours <= 2) penalty = 52;
    else if (ageHours <= 12) penalty = Math.round(44 - ((ageHours - 2) / 10) * 16);
    else if (ageHours <= 36) penalty = Math.round(28 - ((ageHours - 12) / 24) * 14);
    else penalty = Math.round(14 - ((ageHours - 36) / 36) * 10);

    const prev = penalties.get(ev.trackId) ?? 0;
    if (penalty > prev) {
      penalties.set(ev.trackId, Math.max(0, penalty));
    }
  }
  return penalties;
}

function countSetOverlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const item of a) {
    if (b.has(item)) n++;
  }
  return n;
}

function isMultiLanguageContext(tracks: Array<Track | null | undefined>): boolean {
  const langs = new Set<string>();
  for (const t of tracks) {
    if (!t) continue;
    langs.add(detectTrackLanguage(t));
    if (langs.size >= 2) return true;
  }
  return false;
}

/**
 * Single-anchor similarity score between `candidate` and `reference` track.
 */
export function computeTrackSimilarity(
  candidate: Track,
  reference: Track,
  options?: { relaxLanguage?: boolean; deferBpmBoost?: boolean }
): number {
  let score = 0;
  const refTags = extractTrackTags(reference);
  const candTags = extractTrackTags(candidate);

  const moodOverlap = countSetOverlap(refTags.moods, candTags.moods);
  if (moodOverlap > 0) score += Math.min(26, moodOverlap * 16);

  const genreOverlap = countSetOverlap(refTags.genres, candTags.genres);
  if (genreOverlap > 0) score += Math.min(28, genreOverlap * 16);

  const customOverlap = countSetOverlap(refTags.custom, candTags.custom);
  if (customOverlap > 0) score += Math.min(20, customOverlap * 12);

  // Energy proximity
  const energyDiff = Math.abs(estimateTrackEnergy(reference) - estimateTrackEnergy(candidate));
  score += Math.max(-14, Math.round(22 - energyDiff * 0.55));

  // Harmonic compatibility
  const harmonic = camelotCompatibility(inferCamelotKey(reference), inferCamelotKey(candidate));
  if (harmonic === "exact") score += 14;
  else if (harmonic === "adjacent") score += 11;
  else if (harmonic === "relative") score += 8;

  // Tempo proximity (folded for half/double-time)
  const bpmDiff = foldedBpmDistance(reference.bpm, candidate.bpm);
  const bpmScale = options?.deferBpmBoost ? 0.5 : 1.0;
  if (bpmDiff <= 12) {
    score += Math.round((14 - bpmDiff * 0.5) * bpmScale);
  } else if (bpmDiff > 25) {
    score -= Math.round(14 * bpmScale);
  }

  // Era cohesion
  if (reference.year && candidate.year && reference.year > 1900 && candidate.year > 1900) {
    const yearDiff = Math.abs(reference.year - candidate.year);
    if (yearDiff <= 5) score += 8;
    else if (yearDiff <= 12) score += 4;
    else if (yearDiff >= 25) score -= 4;
  }

  // Language cohesion (auto-relaxed for multi-language sessions)
  if (!options?.relaxLanguage) {
    const refLang = detectTrackLanguage(reference);
    const candLang = detectTrackLanguage(candidate);
    if (refLang === candLang) score += 18;
    else score -= 18;
  }

  return score;
}

/**
 * Dual-Anchor Blending:
 * `seedWeight * sim(candidate, originalSeed) + liveWeight * sim(candidate, currentTrack)`
 */
export function computeDualAnchorSimilarity(
  candidate: Track,
  originalSeed: Track | null,
  currentTrack: Track | null,
  anchorMode: FlowAnchorMode = loadFlowAnchorMode(),
  options?: { relaxLanguage?: boolean; deferBpmBoost?: boolean; smartQueueMode?: SmartQueueMode }
): {
  blended: number;
  seedSim: number;
  liveSim: number;
  seedWeight: number;
  liveWeight: number;
} {
  const { seedWeight, liveWeight } = getFlowAnchorWeights(anchorMode, options?.smartQueueMode);
  if (!originalSeed && !currentTrack) {
    return { blended: 0, seedSim: 0, liveSim: 0, seedWeight, liveWeight };
  }
  const effSeed = originalSeed ?? currentTrack!;
  const effLive = currentTrack ?? originalSeed!;
  const seedSim = computeTrackSimilarity(candidate, effSeed, options);
  const liveSim =
    effLive.id === effSeed.id ? seedSim : computeTrackSimilarity(candidate, effLive, options);
  const blended = seedWeight * seedSim + liveWeight * liveSim;
  return { blended, seedSim, liveSim, seedWeight, liveWeight };
}

export interface FlowStaircaseStepResult {
  score: number;
  bpmDiff: number;
  energyDiff: number;
  harmonic: ReturnType<typeof camelotCompatibility>;
  mixPlusDelta?: number;
}

function isMyxerTransitionActive(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem("gamify_transition_mode_v1") === "myxer";
  } catch {
    return false;
  }
}

/**
 * Pairwise Harmonic & Tempo Staircase step scorer:
 * - Rewards Camelot exact / ±1 adjacent / relative harmonic bridges
 * - Rewards smooth `<= 12 BPM` transitions and strongly penalizes `> 25 BPM` whiplash
 * - Rewards AudioMuse-AI sonic bridge links and era/language cohesion (auto-relaxed when multi-language)
 * - When Gamify Mix+ is enabled AND engine is `gamify_flow`, adds bounded `[-10, +12]` boundary compatibility
 */
export function scoreFlowStaircaseStep(
  prev: Track,
  candidate: Track,
  options?: {
    prevSonicIds?: ReadonlySet<string>;
    relaxLanguage?: boolean;
    deferBpmBoost?: boolean;
    myxerActive?: boolean;
  }
): FlowStaircaseStepResult {
  let score = 0;
  const bpmDiff = foldedBpmDistance(prev.bpm, candidate.bpm);
  const energyDiff = Math.abs(estimateTrackEnergy(prev) - estimateTrackEnergy(candidate));
  const harmonic = camelotCompatibility(inferCamelotKey(prev), inferCamelotKey(candidate));

  // Harmonic Camelot wheel continuity
  if (harmonic === "exact") score += 18;
  else if (harmonic === "adjacent") score += 16;
  else if (harmonic === "relative") score += 11;
  else score -= 6;

  // Tempo staircase: reward <= 12 BPM smooth steps, penalize > 25 BPM whiplash
  const bpmScale = options?.deferBpmBoost ? 0.6 : 1.0;
  if (bpmDiff <= 6) score += Math.round(24 * bpmScale);
  else if (bpmDiff <= 12) score += Math.round(18 * bpmScale);
  else if (bpmDiff <= 18) score += Math.round(4 * bpmScale);
  else if (bpmDiff <= 25) score -= Math.round(8 * bpmScale);
  else score -= Math.round(34 * bpmScale);

  // Energy continuity
  if (energyDiff <= 14) score += 14;
  else if (energyDiff <= 24) score += 6;
  else if (energyDiff > 36) score -= 14;

  // AudioMuse-AI sonic bridge directly from previous track
  if (options?.prevSonicIds?.has(candidate.id)) {
    score += 34;
  }

  // Era proximity
  if (prev.year && candidate.year && prev.year > 1900 && candidate.year > 1900) {
    const yearDiff = Math.abs(prev.year - candidate.year);
    if (yearDiff <= 5) score += 8;
    else if (yearDiff <= 12) score += 4;
  }

  // Language cohesion (auto-relaxed when multi-language)
  if (!options?.relaxLanguage) {
    const prevLang = detectTrackLanguage(prev);
    const candLang = detectTrackLanguage(candidate);
    if (prevLang === candLang) score += 16;
    else score -= 18;
  }

  // Gamify Mix+ boundary compatibility — strictly gated by Mix+ ON and Gamify Flow mode
  if (isGamifyMixPlusEnabled() && loadQueueEngineMode() === "gamify_flow") {
    const prevProfile = getCachedGamifaiProfile(prev.id);
    const candProfile = getCachedGamifaiProfile(candidate.id);
    const mixPlus = scoreMixPlusBoundaryCompatibility(prevProfile, candProfile, {
      myxerActive: options?.myxerActive ?? isMyxerTransitionActive(),
    });
    score += mixPlus.delta;
    return { score, bpmDiff, energyDiff, harmonic, mixPlusDelta: mixPlus.delta };
  }

  return { score, bpmDiff, energyDiff, harmonic };
}

function computeModeBonus(candidate: Track, mode: SmartQueueMode): number {
  const plays = typeof candidate.plays === "number" && Number.isFinite(candidate.plays) ? candidate.plays : 0;
  switch (mode) {
    case "familiar":
      return Math.min(22, plays * 1.6) + (candidate.starred ? 10 : 0);
    case "discover":
      return (plays === 0 ? 30 : plays <= 2 ? 20 : plays >= 8 ? -16 : 0) + (candidate.starred ? -6 : 0);
    case "deep_cuts":
      return (plays <= 4 ? 26 : -Math.min(18, (plays - 4) * 1.5)) + (candidate.starred ? -4 : 0);
    case "balanced":
    default:
      return (plays <= 3 ? 8 : plays >= 20 ? -4 : 0) + (candidate.starred ? 3 : 0);
  }
}

export interface FlowQueueOptions {
  originalSeed?: Track | null;
  anchorMode?: FlowAnchorMode;
  artists?: ArtistSummary[];
  energyCurve?: EnergyCurveProfile | null;
  sessionFeedback?: SessionFeedbackState | null;
  sessionDepth?: number;
  nowMs?: number;
  jitter?: number;
  seedContext?: FlowSeedContext | null;
  rolloutSeed?: number | string;
  rolloutPasses?: number;
  playHistory?: readonly PlayHistoryEvent[];
}

interface ScoredFlowCandidate {
  track: Track;
  normArtist: string;
  artistKeys: string[];
  normAlbum: string;
  baseSongKey: string;
  isSeedArtistInArtistRadio: boolean;
  baseScore: number;
  artistCooldown: number;
  albumCooldown: number;
  appliedFreshnessPenalty: number;
  lastScore: number;
  dominantReason: { reasonCode: QueueRejectionReasonCode; detail: string } | null;
}

export interface FlowSequenceScore {
  totalScore: number;
  meanSmoothness: number;
  worstJumpDelta: number | null;
  worstJumpMagnitude: number;
  energyFit: number;
  diversityScore: number;
}

function normalizeKey(val: string | null | undefined): string {
  return (val || "").trim().toLowerCase();
}

function matchesSeedAlbum(cand: Track, ctx: FlowSeedContext): boolean {
  const ctxAlbumId = normalizeKey(ctx.albumId);
  const candAlbumId = normalizeKey(cand.albumId);
  if (ctxAlbumId && candAlbumId && ctxAlbumId === candAlbumId) return true;
  const ctxAlbumName = normalizeKey(ctx.albumName);
  const candAlbumName = normalizeKey(cand.album);
  return Boolean(ctxAlbumName && candAlbumName && ctxAlbumName === candAlbumName);
}

function computeAlbumCentroidFitBonus(cand: Track, centroid: AlbumCentroid | null | undefined): number {
  if (!centroid || centroid.trackCount <= 0) return 0;
  let bonus = 0;
  const energyDiff = Math.abs(estimateTrackEnergy(cand) - centroid.avgEnergy);
  if (energyDiff <= 12) bonus += 6;
  else if (energyDiff <= 22) bonus += 3;

  if (centroid.avgBpm !== null && cand.bpm && cand.bpm >= 40) {
    const bpmDiff = foldedBpmDistance(cand.bpm, centroid.avgBpm);
    if (bpmDiff <= 10) bonus += 4;
    else if (bpmDiff <= 18) bonus += 2;
  }

  const tags = extractTrackTags(cand);
  if (centroid.genres.some((g) => tags.genres.has(g))) bonus += 4;
  if (centroid.moods.some((m) => tags.moods.has(m))) bonus += 3;
  return Math.min(14, bonus);
}

function computeBehaviorPriorBonus(cand: Track, prior: FlowBehaviorPrior | null): number {
  if (!prior || prior.confidence <= 0) return 0;
  let bonus = 0;
  const tags = extractTrackTags(cand);
  let bestGenreBonus = 0;
  for (const g of tags.genres) {
    const val = prior.preferredGenres[g];
    if (typeof val === "number" && val > bestGenreBonus) {
      bestGenreBonus = val;
    }
  }
  bonus += bestGenreBonus;

  if (prior.targetEnergy !== null && prior.energyBonus > 0) {
    const diff = Math.abs(estimateTrackEnergy(cand) - prior.targetEnergy);
    if (diff <= 15) bonus += prior.energyBonus;
    else if (diff <= 25) bonus += Math.round(prior.energyBonus * 0.5);
  }
  return Math.max(0, Math.min(10, Math.round(bonus)));
}

/**
 * Caps combined positive boost from SeedContext + Log Affinity + Session Boost at `+42`
 * while preserving negative penalties (skips / discover inversions) unclipped.
 */
export function applyPerDimensionBoostCap(
  seedContextBoost: number,
  affinityBoost: number,
  sessionBoost: number,
  cap = FLOW_MAX_COMBINED_BOOST
): number {
  const positive =
    Math.max(0, seedContextBoost) +
    Math.max(0, affinityBoost) +
    Math.max(0, sessionBoost);
  const negative =
    Math.min(0, seedContextBoost) +
    Math.min(0, affinityBoost) +
    Math.min(0, sessionBoost);
  return Math.min(cap, positive) + negative;
}

/**
 * Judges an entire candidate rollout sequence by:
 * - Mean pairwise staircase smoothness
 * - `-1.5x` worst single transition jump penalty (BPM / energy whiplash)
 * - Energy-curve fit across sequence slots
 * - Artist diversity + gentle base relevance anchor
 */
export function scoreFlowSequence(
  sequence: readonly Track[],
  options: {
    initialPrev?: Track | null;
    baseScoresById?: ReadonlyMap<string, number>;
    activeCurve?: EnergyCurveProfile | null;
    baseDepth?: number;
    relaxLanguage?: boolean;
    deferBpmBoost?: boolean;
  } = {}
): FlowSequenceScore {
  if (sequence.length === 0) {
    return {
      totalScore: -Infinity,
      meanSmoothness: 0,
      worstJumpDelta: null,
      worstJumpMagnitude: 0,
      energyFit: 0,
      diversityScore: 0,
    };
  }

  const {
    initialPrev = null,
    baseScoresById,
    activeCurve = null,
    baseDepth = 0,
    relaxLanguage = false,
    deferBpmBoost = false,
  } = options;

  let smoothnessSum = 0;
  let transitionCount = 0;
  let worstBpmDelta: number | null = null;
  let worstJumpMagnitude = 0;
  let backToBackArtistPen = 0;

  let prev = initialPrev;
  for (let i = 0; i < sequence.length; i++) {
    const curr = sequence[i];
    if (prev) {
      const prevSonicIds = new Set(getCachedSonicMatches(prev.id).map((t) => t.id));
      const step = scoreFlowStaircaseStep(prev, curr, {
        prevSonicIds,
        relaxLanguage,
        deferBpmBoost,
      });
      smoothnessSum += step.score;
      transitionCount += 1;

      const hasBothBpms =
        Boolean(prev.bpm && prev.bpm >= 40) && Boolean(curr.bpm && curr.bpm >= 40);
      const bpmDelta = hasBothBpms ? Math.round(step.bpmDiff * 10) / 10 : null;
      if (bpmDelta !== null) {
        worstBpmDelta = worstBpmDelta === null ? bpmDelta : Math.max(worstBpmDelta, bpmDelta);
      }
      const jumpMag = Math.max(bpmDelta ?? 0, step.energyDiff * 0.75);
      if (jumpMag > worstJumpMagnitude) {
        worstJumpMagnitude = jumpMag;
      }

      const prevArt = normalizeKey(prev.artist);
      const currArt = normalizeKey(curr.artist);
      if (prevArt && currArt && prevArt === currArt) {
        backToBackArtistPen += 30;
      }
    }
    prev = curr;
  }

  const meanSmoothness = transitionCount > 0 ? smoothnessSum / transitionCount : 0;

  let energyFitSum = 0;
  if (activeCurve) {
    for (let i = 0; i < sequence.length; i++) {
      energyFitSum += computeEnergyCurveScore(sequence[i], activeCurve, baseDepth + i);
    }
  }
  const energyFit = activeCurve ? energyFitSum / sequence.length : 0;

  const uniqueArtists = new Set(sequence.map((t) => normalizeKey(t.artist)).filter(Boolean));
  const diversityScore = (uniqueArtists.size / sequence.length) * 24 - backToBackArtistPen;

  let baseRelevance = 0;
  if (baseScoresById && baseScoresById.size > 0) {
    let baseSum = 0;
    for (const t of sequence) {
      baseSum += baseScoresById.get(t.id) ?? 0;
    }
    baseRelevance = (baseSum / sequence.length) * 0.35;
  }

  const totalScore =
    Math.round(
      (meanSmoothness - 1.5 * worstJumpMagnitude + energyFit + diversityScore + baseRelevance) * 100
    ) / 100;

  return {
    totalScore,
    meanSmoothness: Math.round(meanSmoothness * 100) / 100,
    worstJumpDelta: worstBpmDelta !== null ? Math.round(worstBpmDelta * 10) / 10 : null,
    worstJumpMagnitude: Math.round(worstJumpMagnitude * 10) / 10,
    energyFit: Math.round(energyFit * 100) / 100,
    diversityScore: Math.round(diversityScore * 100) / 100,
  };
}

/**
 * Executes a single sequencing pass over `scoredPool`:
 * - Pass 1 (`stochastic: false`): deterministic greedy pick
 * - Passes 2..3 (`stochastic: true`): top-3 softmax temperature sampling with seeded PRNG
 */
export function runFlowSequencePass(
  scoredPool: readonly ScoredFlowCandidate[],
  initialTimeline: readonly Track[],
  count: number,
  params: {
    baseDepth: number;
    activeCurve: EnergyCurveProfile | null;
    relaxLanguage: boolean;
    deferBpmBoost: boolean;
    stochastic: boolean;
    temperature?: number;
    rng?: () => number;
  }
): { picked: Track[]; remaining: ScoredFlowCandidate[] } {
  const remaining: ScoredFlowCandidate[] = scoredPool.map((item) => ({ ...item }));
  const picked: Track[] = [];
  const timeline: Track[] = [...initialTimeline];
  const timelineArtistKeys: string[][] = initialTimeline.map((t) =>
    resolveCanonicalArtistKeys(t?.artist, t?.artistId)
  );
  const batchArtistCounts = new Map<string, number>();
  const usedBaseSongKeys = new Set<string>();
  for (const t of initialTimeline) {
    const key = normalizeBaseSongKey(t?.artist, t?.title);
    if (key && key !== "::") usedBaseSongKeys.add(key);
  }
  const maxNonSeedPerBatch = Math.max(2, Math.ceil(count / 12));
  const maxSeedArtistRadioPerBatch = Math.max(4, Math.ceil(count * 0.16));

  const {
    baseDepth,
    activeCurve,
    relaxLanguage,
    deferBpmBoost,
    stochastic,
    temperature = 14,
    rng = Math.random,
  } = params;

  while (picked.length < count && remaining.length > 0) {
    const prev = timeline[timeline.length - 1] ?? null;
    const prevSonicIds = new Set((prev ? getCachedSonicMatches(prev.id) : []).map((t) => t.id));
    const slotDepth = baseDepth + picked.length;

    const topKIndices: number[] = [];
    const topKScores: number[] = [];
    const TOP_K = stochastic ? 5 : 1;

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const { track: cand, baseScore, artistCooldown, albumCooldown, isSeedArtistInArtistRadio } = item;
      let score = baseScore;
      let reason: { reasonCode: QueueRejectionReasonCode; detail: string } | null =
        item.appliedFreshnessPenalty >= 18
          ? {
              reasonCode: "RECENT_72H_DECAY",
              detail: `Played within 72h (-${item.appliedFreshnessPenalty} pts)`,
            }
          : null;

      // Same-song alternate-version deduplication (e.g. Lofi + Instrumental, Anime Size + Acoustic)
      if (item.baseSongKey && usedBaseSongKeys.has(item.baseSongKey)) {
        score -= 240;
        reason = {
          reasonCode: "DUPLICATE_IN_QUEUE",
          detail: `Alternate version of "${cand.title}" already in session (-240 pts)`,
        };
      }

      if (prev) {
        const step = scoreFlowStaircaseStep(prev, cand, {
          prevSonicIds,
          relaxLanguage,
          deferBpmBoost,
        });
        score += step.score;
        if (step.bpmDiff > 25 && !reason) {
          reason = {
            reasonCode: "BPM_WHIPLASH",
            detail: `Δ${Math.round(step.bpmDiff)} BPM jump exceeds 25 BPM staircase limit`,
          };
        }
      }

      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotDepth);
      }

      // Strict Artist Spacing + Per-Batch Diversity Caps (cross-script / translated artist aware)
      const candArtistKeys = item.artistKeys;
      if (candArtistKeys.length > 0) {
        const effectiveMinSpacing = isSeedArtistInArtistRadio
          ? artistCooldown
          : Math.max(artistCooldown, FLOW_HARD_MIN_NON_SEED_ARTIST_SPACING);
        for (let dist = 1; dist <= effectiveMinSpacing && timelineArtistKeys.length - dist >= 0; dist++) {
          const histKeys = timelineArtistKeys[timelineArtistKeys.length - dist];
          if (histKeys && artistsShareIdentity(candArtistKeys, histKeys)) {
            let penalty: number;
            if (dist === 1) {
              penalty = 200;
            } else if (!isSeedArtistInArtistRadio && dist < FLOW_HARD_MIN_NON_SEED_ARTIST_SPACING) {
              // Hard minimum 5-track spacing for non-seed artists (cannot be overpowered by sonic/affinity boosts)
              penalty = 180;
            } else {
              penalty = Math.round(28 + (1 - (dist - 1) / effectiveMinSpacing) * 62);
            }
            score -= penalty;
            reason = {
              reasonCode: "ARTIST_COOLDOWN",
              detail: `Artist "${cand.artist}" played ${dist} track${dist === 1 ? "" : "s"} ago (spacing ${effectiveMinSpacing}t, -${penalty} pts)`,
            };
            break;
          }
        }

        // Per-batch appearance cap + escalating repeat penalty across all canonical/translated keys
        let artistAppearances = 0;
        for (const k of candArtistKeys) {
          const c = batchArtistCounts.get(k) ?? 0;
          if (c > artistAppearances) artistAppearances = c;
        }
        if (artistAppearances > 0) {
          const maxAllowed = isSeedArtistInArtistRadio
            ? maxSeedArtistRadioPerBatch
            : maxNonSeedPerBatch;
          if (artistAppearances >= maxAllowed) {
            score -= 220;
            reason = {
              reasonCode: "ARTIST_COOLDOWN",
              detail: `Artist "${cand.artist}" reached batch cap (${maxAllowed}x, -220 pts)`,
            };
          } else {
            const repeatPenalty = isSeedArtistInArtistRadio
              ? artistAppearances === 1
                ? 10
                : 24
              : artistAppearances === 1
                ? 22
                : 55;
            score -= repeatPenalty;
          }
        }
      }

      // Album Cooldown (4t for seed album in Album Radio, 10t base otherwise)
      const candAlbum = item.normAlbum;
      if (candAlbum) {
        for (let dist = 1; dist <= albumCooldown && timeline.length - dist >= 0; dist++) {
          const histTrack = timeline[timeline.length - dist];
          const histAlbum = normalizeKey(histTrack?.albumId || histTrack?.album);
          if (histAlbum === candAlbum) {
            const ratio = 1 - (dist - 1) / albumCooldown;
            const penalty = Math.round(18 + ratio * 52);
            score -= penalty;
            if (!reason) {
              reason = {
                reasonCode: "ALBUM_COOLDOWN",
                detail: `Album "${cand.album || candAlbum}" played ${dist} track${dist === 1 ? "" : "s"} ago (-${penalty} pts)`,
              };
            }
            break;
          }
        }
      }

      item.lastScore = score;
      if (reason) item.dominantReason = reason;

      // Maintain top-K candidates in descending score order
      if (topKScores.length < TOP_K || score > topKScores[topKScores.length - 1]) {
        let insertAt = topKScores.length;
        while (insertAt > 0 && score > topKScores[insertAt - 1]) {
          insertAt--;
        }
        topKScores.splice(insertAt, 0, score);
        topKIndices.splice(insertAt, 0, i);
        if (topKScores.length > TOP_K) {
          topKScores.pop();
          topKIndices.pop();
        }
      }
    }

    let chosenIdx = topKIndices[0] ?? 0;
    if (stochastic && topKIndices.length >= 2) {
      const top1Score = topKScores[0];
      const safeTemp = Math.max(1, temperature);
      const weights = topKScores.map((s) => Math.exp((s - top1Score) / safeTemp));
      const totalW = weights.reduce((a, b) => a + b, 0);
      let roll = rng() * totalW;
      chosenIdx = topKIndices[topKIndices.length - 1];
      for (let k = 0; k < topKIndices.length; k++) {
        roll -= weights[k];
        if (roll <= 0) {
          chosenIdx = topKIndices[k];
          break;
        }
      }
    }

    const [chosen] = remaining.splice(chosenIdx, 1);
    picked.push(chosen.track);
    timeline.push(chosen.track);
    timelineArtistKeys.push(chosen.artistKeys);
    for (const k of chosen.artistKeys) {
      batchArtistCounts.set(k, (batchArtistCounts.get(k) ?? 0) + 1);
    }
    if (chosen.baseSongKey) {
      usedBaseSongKeys.add(chosen.baseSongKey);
    }
  }

  return { picked, remaining };
}

/**
 * Builds a Gamify Flow queue batch using Context-Aware Seed Boosts, Dual-Anchor blending,
 * Mode-Scaled Logarithmic Affinity, Daily/Weekly Behavior Priors, Per-Dimension Boost Cap (+42),
 * Adaptive Artist/Album Cooldowns, 72h Freshness Decay, and 3-Pass Stochastic Rollouts.
 */
export function buildFlowQueueBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  mode: SmartQueueMode = "balanced",
  count = 12,
  options: FlowQueueOptions = {}
): Track[] {
  if (catalog.length === 0 || count <= 0) return [];

  const dontRec = loadDontRecommend();
  const existingIds = new Set(existingQueue.slice(-48).map((t) => t.id));
  if (seed) existingIds.add(seed.id);
  clearQueueRejectionLog();

  const nowMs = options.nowMs ?? Date.now();
  const originalSeed = options.originalSeed !== undefined ? options.originalSeed : (flowSessionSeed ?? seed);
  const seedContext = options.seedContext !== undefined ? options.seedContext : flowSeedContext;
  const anchorMode = options.anchorMode ?? loadFlowAnchorMode();
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const baseDepth = options.sessionDepth ?? feedback?.sessionTrackDepth ?? 0;
  const deferBpmBoost =
    isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";

  const rolloutPrng = createMulberry32(
    hashSeedInput(
      options.rolloutSeed !== undefined
        ? options.rolloutSeed
        : `${seed?.id ?? "none"}:${flowSessionRolloutSeed}`
    )
  );

  const combinedSonic = mergeSonicMatches(
    relatedTracks,
    getCachedSonicMatches(seed?.id),
    originalSeed && originalSeed.id !== seed?.id ? getCachedSonicMatches(originalSeed.id) : []
  );
  const sonicMatchRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!sonicMatchRanks.has(t.id)) sonicMatchRanks.set(t.id, idx);
  });
  const relatedArtistNames = new Set(combinedSonic.map((t) => (t.artist || "").toLowerCase()));

  const recordDuplicate = (t: Track) => {
    recordQueueRejection({
      trackId: t.id,
      title: t.title,
      artist: t.artist,
      bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) ? t.bpm : null,
      key: inferCamelotKey(t),
      score: 0,
      reasonCode: "DUPLICATE_IN_QUEUE",
      detail: "Already present in recent queue window",
    });
  };

  const candidatesRaw: Track[] = [
    ...combinedSonic.filter((t) => {
      if (existingIds.has(t.id)) {
        recordDuplicate(t);
        return false;
      }
      return true;
    }),
    ...catalog.filter((t) => {
      if (existingIds.has(t.id)) {
        if (!seed || t.id !== seed.id) recordDuplicate(t);
        return false;
      }
      return true;
    }),
  ];
  const seenIds = new Set<string>();
  const uniquePool: Track[] = [];
  for (const t of candidatesRaw) {
    if (seenIds.has(t.id)) continue;
    const dontRecRejection = classifyDontRecommendRejection(t, dontRec);
    if (dontRecRejection || getDontRecommendPenalty(t, dontRec) > 0) {
      recordQueueRejection({
        trackId: t.id,
        title: t.title,
        artist: t.artist,
        bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) ? t.bpm : null,
        key: inferCamelotKey(t),
        score: -1000,
        reasonCode: dontRecRejection?.reasonCode ?? "DONT_RECOMMEND_TRACK",
        detail: dontRecRejection?.detail ?? "Filtered by Don't Recommend list",
      });
      seenIds.add(t.id);
      continue;
    }
    seenIds.add(t.id);
    uniquePool.push(t);
  }
  if (uniquePool.length === 0) return [];

  const artistStatsMap = deriveArtistStatsMap(catalog, options.artists);
  const freshnessMap = build72hFreshnessPenaltyMap(nowMs);
  const playHistory = options.playHistory ?? getPlayHistory();
  const affinityIndex = buildEntityAffinityIndex(playHistory);
  const behaviorProfile = computeListenerBehaviorProfile(playHistory, new Date(nowMs));
  const behaviorPrior = getFlowBehaviorPrior(behaviorProfile, new Date(nowMs));
  const relaxLanguage = isMultiLanguageContext([
    originalSeed,
    seed,
    ...(seedContext?.playlistAnchors ?? []),
    ...existingQueue.slice(-4),
  ]);

  const seedArtistKeys =
    seedContext?.kind === "artist"
      ? resolveCanonicalArtistKeys(
          seedContext.artistName || originalSeed?.artist || seed?.artist,
          originalSeed?.artistId || seed?.artistId
        )
      : [];
  const playlistAnchors =
    seedContext?.kind === "playlist" && seedContext.playlistAnchors?.length
      ? seedContext.playlistAnchors.slice(0, FLOW_PLAYLIST_RADIO_MAX_ANCHORS)
      : [];

  const jitterScale =
    typeof options.jitter === "number" ? options.jitter : getDefaultFlowJitter(mode);
  const seedIsShort = isShortInterludeTrack(seed);
  const seedIsInstrumental = isInstrumentalVariantTrack(seed);
  const baseScoresById = new Map<string, number>();

  const scoredPool: ScoredFlowCandidate[] = uniquePool.map((cand) => {
    const dual = computeDualAnchorSimilarity(cand, originalSeed, seed, anchorMode, {
      relaxLanguage,
      deferBpmBoost,
      smartQueueMode: mode,
    });

    // Playlist Radio: 5-anchor max similarity keeps multi-vibe playlists cohesive across all moods
    let effectiveAnchorSim = dual.blended;
    let seedContextBoost = 0;

    const candArtistKeys = resolveCanonicalArtistKeys(cand.artist, cand.artistId);
    const matchesSeedArtistInRadio = Boolean(
      seedContext?.kind === "artist" &&
        seedArtistKeys.length > 0 &&
        artistsShareIdentity(candArtistKeys, seedArtistKeys)
    );

    if (seedContext?.kind === "playlist" && playlistAnchors.length > 0) {
      let maxAnchorSim = -Infinity;
      for (const anchor of playlistAnchors) {
        const sim = computeTrackSimilarity(cand, anchor, { relaxLanguage, deferBpmBoost });
        if (sim > maxAnchorSim) maxAnchorSim = sim;
      }
      const multiAnchorBlend = dual.seedWeight * maxAnchorSim + dual.liveWeight * dual.liveSim;
      effectiveAnchorSim = Math.max(dual.blended, multiAnchorBlend);
      if (maxAnchorSim > 10) {
        seedContextBoost = Math.min(24, Math.round((maxAnchorSim - 10) * 0.45));
      }
    } else if (matchesSeedArtistInRadio) {
      seedContextBoost = FLOW_ARTIST_RADIO_SEED_BOOST;
    } else if (seedContext?.kind === "album") {
      if (matchesSeedAlbum(cand, seedContext)) {
        seedContextBoost += FLOW_ALBUM_RADIO_SEED_BOOST;
      }
      seedContextBoost += computeAlbumCentroidFitBonus(cand, seedContext.albumCentroid);
    }

    let baseScore =
      40 + effectiveAnchorSim + (jitterScale > 0 ? (rolloutPrng() * 2 - 1) * jitterScale : 0);

    // Penalize <60s OST interludes/skits and Instrumental/Off Vocal variants unless the seed itself is one
    if (!seedIsShort && isShortInterludeTrack(cand)) {
      baseScore -= FLOW_SHORT_INTERLUDE_PENALTY;
    }
    if (!seedIsInstrumental && isInstrumentalVariantTrack(cand)) {
      baseScore -= FLOW_INSTRUMENTAL_VARIANT_PENALTY;
    }

    // 30-min in-memory penalty on tracks from a recently generated Radio batch
    const recentRadioTs = recentRadioQueuedAt.get(cand.id);
    if (recentRadioTs !== undefined && nowMs - recentRadioTs <= FLOW_RECENT_RADIO_TTL_MS) {
      baseScore -= FLOW_RECENT_RADIO_PENALTY;
    }

    const sonicRank = sonicMatchRanks.get(cand.id);
    if (sonicRank !== undefined) {
      baseScore += Math.max(36, Math.round(68 - sonicRank * 1.3));
    } else if (relatedArtistNames.has((cand.artist || "").toLowerCase())) {
      baseScore += 18;
    }

    const normArtist = normalizeKey(cand.artist);
    const aStats = artistStatsMap.get(normArtist);
    let artistCooldown = computeAdaptiveArtistCooldown(cand.artist || "", aStats);
    const isSeedArtistInArtistRadio = matchesSeedArtistInRadio;
    if (isSeedArtistInArtistRadio) {
      // Artist Radio relaxes seed artist cooldown to 2-3 tracks (vs 5+ for others)
      artistCooldown =
        artistCooldown <= 4
          ? FLOW_ARTIST_RADIO_SEED_COOLDOWN
          : FLOW_ARTIST_RADIO_SEED_COOLDOWN_STANDARD;
    }

    const albumCooldown =
      seedContext?.kind === "album" && matchesSeedAlbum(cand, seedContext)
        ? FLOW_ALBUM_RADIO_SEED_COOLDOWN
        : FLOW_BASE_ALBUM_COOLDOWN;

    // 72h freshness decay (softened for favored / high-rated / large-catalog artists)
    const rawFreshness = freshnessMap.get(cand.id) ?? 0;
    const freshnessScale = artistCooldown <= 4 ? 0.55 : 1.0;
    const appliedFreshnessPenalty = Math.round(rawFreshness * freshnessScale);
    baseScore -= appliedFreshnessPenalty;

    // Mode-scaled logarithmic affinity + session feedback + seedContext under +42 positive cap
    const entityAffinity = lookupEntityAffinity(cand, affinityIndex);
    const affinityBoost = scoreModeScaledAffinity(entityAffinity.affinityScore, mode);
    const sessionBoost = feedback
      ? computeSessionFeedbackAdjustment(cand, feedback, {
          energyCurve: activeCurve ?? getEnergyCurveProfile(),
          mode,
        })
      : 0;
    baseScore += applyPerDimensionBoostCap(seedContextBoost, affinityBoost, sessionBoost);

    // Subtle Daily/Weekly circadian & weekday/weekend behavior prior (+0..+10)
    baseScore += computeBehaviorPriorBonus(cand, behaviorPrior);
    baseScore += computeQuickSteerAdjustment(cand);
    baseScore += computeModeBonus(cand, mode);

    baseScoresById.set(cand.id, baseScore);

    return {
      track: cand,
      normArtist,
      artistKeys: candArtistKeys,
      normAlbum: normalizeKey(cand.albumId || cand.album),
      baseSongKey: normalizeBaseSongKey(cand.artist, cand.title),
      isSeedArtistInArtistRadio,
      baseScore,
      artistCooldown,
      albumCooldown,
      appliedFreshnessPenalty,
      lastScore: baseScore,
      dominantReason: (appliedFreshnessPenalty >= 18
        ? {
            reasonCode: "RECENT_72H_DECAY" as QueueRejectionReasonCode,
            detail: `Played within 72h (-${appliedFreshnessPenalty} pts)`,
          }
        : null) as { reasonCode: QueueRejectionReasonCode; detail: string } | null,
    };
  });

  // Pre-prune rollout pool to top-K base-scored candidates so 3-pass rollouts stay <15ms even on 5,000+ track libraries
  const rolloutPoolCap = Math.max(180, count * 5);
  const rolloutPool =
    scoredPool.length > rolloutPoolCap
      ? [...scoredPool].sort((a, b) => b.baseScore - a.baseScore).slice(0, rolloutPoolCap)
      : scoredPool;

  const timeline: Track[] = [...existingQueue.slice(-16)];
  if (seed && timeline[timeline.length - 1]?.id !== seed.id) {
    timeline.push(seed);
  }
  const initialPrev = timeline[timeline.length - 1] ?? null;

  // 3-Pass Rollout: Pass 1 deterministic greedy, Passes 2-3 top-3 temperature sampling
  const desiredPasses = Math.max(1, Math.min(5, Math.floor(options.rolloutPasses ?? 3)));
  const effectivePasses = rolloutPool.length >= 2 && count >= 2 ? desiredPasses : 1;
  const passTemperatures = [0, 14, 22, 28, 34];

  let bestPassIdx = 0;
  let bestPassResult: { picked: Track[]; remaining: ScoredFlowCandidate[] } | null = null;
  let bestPassEval: FlowSequenceScore | null = null;
  const passScores: number[] = [];

  for (let p = 0; p < effectivePasses; p++) {
    const passResult = runFlowSequencePass(rolloutPool, timeline, count, {
      baseDepth,
      activeCurve,
      relaxLanguage,
      deferBpmBoost,
      stochastic: p > 0,
      temperature: passTemperatures[p] ?? 22,
      rng: rolloutPrng,
    });
    const evalScore = scoreFlowSequence(passResult.picked, {
      initialPrev,
      baseScoresById,
      activeCurve,
      baseDepth,
      relaxLanguage,
      deferBpmBoost,
    });
    passScores.push(evalScore.totalScore);

    if (!bestPassEval || evalScore.totalScore > bestPassEval.totalScore) {
      bestPassIdx = p;
      bestPassResult = passResult;
      bestPassEval = evalScore;
    }
  }

  lastFlowRolloutSummary = {
    passCount: effectivePasses,
    winnerPass: bestPassIdx + 1,
    passScores,
    worstJumpDelta: bestPassEval?.worstJumpDelta ?? null,
  };

  const winning = bestPassResult ?? { picked: [], remaining: scoredPool };

  // Record unpicked candidates (cooldown, 72h decay, BPM whiplash, or below cutoff)
  const sortedRemaining = [...winning.remaining].sort((a, b) => b.lastScore - a.lastScore);
  for (const item of sortedRemaining) {
    const reason = item.dominantReason ?? {
      reasonCode: "BELOW_CUTOFF" as QueueRejectionReasonCode,
      detail: `Scored ${Math.round(item.lastScore)} — below top ${count} Flow cutoff`,
    };
    recordQueueRejection({
      trackId: item.track.id,
      title: item.track.title,
      artist: item.track.artist,
      bpm: typeof item.track.bpm === "number" && Number.isFinite(item.track.bpm) ? item.track.bpm : null,
      key: inferCamelotKey(item.track),
      score: Math.round(item.lastScore),
      reasonCode: reason.reasonCode,
      detail: reason.detail,
    });
  }

  return winning.picked;
}

export interface RerankFlowTailOptions {
  manualTrackIds?: ReadonlySet<string>;
  sonicMatches?: Track[];
  originalSeed?: Track | null;
  seedContext?: FlowSeedContext | null;
  anchorMode?: FlowAnchorMode;
  artists?: ArtistSummary[];
  catalog?: Track[];
  sessionFeedback?: SessionFeedbackState;
  energyCurve?: EnergyCurveProfile;
  sessionDepth?: number;
  frozenBufferCount?: number;
  maxRerankWindow?: number;
  mode?: SmartQueueMode;
}

/**
 * Re-ranks steerable `#4+` tracks in Gamify Flow mode using Dual-Anchor blending,
 * Adaptive Artist/Album Cooldowns, and the Harmonic & Tempo Staircase Sequencer.
 * Strictly preserves `AUTO_QUEUE_FROZEN_BUFFER = 3` and `AUTO_QUEUE_RERANK_WINDOW = 24`.
 */
export interface ContextWindowAnalysis {
  isOutlier: boolean;
  reason: string | null;
  neighborCohesion: number;
  currentFit: number;
  lookbackCount: number;
  lookaheadCount: number;
  cohesiveAnchor: Track | null;
}

/**
 * Inspects a ±2 track context window around `currentIndex` to detect if the current track
 * is an odd-one-out outlier compared to its surrounding neighbors.
 */
export function detectContextOutlier(
  queue: Track[],
  currentIndex: number
): ContextWindowAnalysis {
  if (!queue.length || currentIndex < 0 || currentIndex >= queue.length) {
    return {
      isOutlier: false,
      reason: null,
      neighborCohesion: 0,
      currentFit: 0,
      lookbackCount: 0,
      lookaheadCount: 0,
      cohesiveAnchor: null,
    };
  }
  const current = queue[currentIndex];
  const back: Track[] = [];
  for (let i = Math.max(0, currentIndex - 2); i < currentIndex; i++) {
    if (queue[i]) back.push(queue[i]);
  }
  const ahead: Track[] = [];
  for (let i = currentIndex + 1; i <= Math.min(queue.length - 1, currentIndex + 2); i++) {
    if (queue[i]) ahead.push(queue[i]);
  }
  const neighbors = [...back, ...ahead];
  if (neighbors.length < 2) {
    return {
      isOutlier: false,
      reason: null,
      neighborCohesion: 0,
      currentFit: 0,
      lookbackCount: back.length,
      lookaheadCount: ahead.length,
      cohesiveAnchor: back[back.length - 1] ?? null,
    };
  }

  let pairSum = 0;
  let pairCount = 0;
  for (let i = 0; i < neighbors.length; i++) {
    for (let j = i + 1; j < neighbors.length; j++) {
      pairSum += computeTrackSimilarity(neighbors[i], neighbors[j]);
      pairCount += 1;
    }
  }
  const neighborCohesion = pairCount > 0 ? Math.round((pairSum / pairCount) * 10) / 10 : 0;

  let fitSum = 0;
  for (const n of neighbors) {
    fitSum += computeTrackSimilarity(current, n);
  }
  const currentFit = Math.round((fitSum / neighbors.length) * 10) / 10;

  const avgNeighborBpm = (() => {
    const bpms = neighbors.map((n) => n.bpm).filter((b): b is number => Boolean(b && b >= 40));
    return bpms.length > 0 ? bpms.reduce((a, b) => a + b, 0) / bpms.length : null;
  })();
  const largeBpmJump =
    Boolean(current.bpm && current.bpm >= 40 && avgNeighborBpm !== null) &&
    foldedBpmDistance(current.bpm, avgNeighborBpm!) > 30;

  const isLowFitOutlier = neighborCohesion >= 24 && currentFit < neighborCohesion * 0.55;
  const isBpmOutlier = largeBpmJump && currentFit < 18;
  const isOutlier = isLowFitOutlier || isBpmOutlier;
  const reason = isLowFitOutlier
    ? `Fit ${currentFit} vs neighbor cohesion ${neighborCohesion}`
    : isBpmOutlier
      ? `Large BPM jump (${Math.round(current.bpm ?? 0)} vs ~${Math.round(avgNeighborBpm ?? 0)} BPM)`
      : null;

  const cohesiveAnchor = back[back.length - 1] ?? ahead[0] ?? null;

  return {
    isOutlier,
    reason,
    neighborCohesion,
    currentFit,
    lookbackCount: back.length,
    lookaheadCount: ahead.length,
    cohesiveAnchor,
  };
}

function scoreLookaheadBridge(prev: Track | null, cand: Track, nextPinned: Track | null): number {
  if (!prev || !nextPinned) return 0;
  let bonus = 0;
  if (prev.bpm && prev.bpm >= 40 && cand.bpm && cand.bpm >= 40 && nextPinned.bpm && nextPinned.bpm >= 40) {
    const lo = Math.min(prev.bpm, nextPinned.bpm);
    const hi = Math.max(prev.bpm, nextPinned.bpm);
    if (cand.bpm >= lo - 6 && cand.bpm <= hi + 6) {
      bonus += 10;
    } else if (foldedBpmDistance(cand.bpm, nextPinned.bpm) > 25) {
      bonus -= 8;
    }
  }
  const nextHarmonic = camelotCompatibility(inferCamelotKey(cand), inferCamelotKey(nextPinned));
  if (nextHarmonic === "exact" || nextHarmonic === "adjacent") bonus += 8;
  else if (nextHarmonic === "relative") bonus += 5;
  return bonus;
}

export function rerankFlowQueueTail(
  queue: Track[],
  activeIndex: number,
  options: RerankFlowTailOptions = {}
): Track[] {
  if (activeIndex < -1 || queue.length <= activeIndex + 2) return [...queue];

  const safeActiveIdx = Math.max(-1, Math.min(queue.length - 1, activeIndex));
  const frozenCount =
    typeof options.frozenBufferCount === "number" && Number.isFinite(options.frozenBufferCount)
      ? Math.max(0, Math.floor(options.frozenBufferCount))
      : AUTO_QUEUE_FROZEN_BUFFER;
  const maxMovableWindow =
    typeof options.maxRerankWindow === "number" && Number.isFinite(options.maxRerankWindow)
      ? Math.max(1, Math.floor(options.maxRerankWindow))
      : AUTO_QUEUE_RERANK_WINDOW;

  const head = queue.slice(0, safeActiveIdx + 1);
  const frozenStart = safeActiveIdx + 1;
  const frozenEnd = Math.min(queue.length, frozenStart + frozenCount);
  const frozenSlice = queue.slice(frozenStart, frozenEnd);

  const movableStart = frozenEnd;
  const movableEnd = Math.min(queue.length, movableStart + maxMovableWindow);
  const tail = queue.slice(movableStart, movableEnd);
  const afterWindow = queue.slice(movableEnd);
  if (tail.length <= 1) return [...queue];

  const manualIds = options.manualTrackIds;
  const pinnedBySlot = new Map<number, Track>();
  const autoTracks: Track[] = [];
  for (let i = 0; i < tail.length; i++) {
    const t = tail[i];
    if (manualIds?.has(t.id)) {
      pinnedBySlot.set(i, t);
    } else {
      autoTracks.push(t);
    }
  }
  if (autoTracks.length <= 1) return [...queue];

  const currentTrack = safeActiveIdx >= 0 ? (queue[safeActiveIdx] ?? null) : null;
  const originalSeed =
    options.originalSeed !== undefined ? options.originalSeed : (flowSessionSeed ?? currentTrack);
  const seedContext = options.seedContext !== undefined ? options.seedContext : flowSeedContext;
  const seedArtistNorm =
    seedContext?.kind === "artist"
      ? normalizeKey(seedContext.artistName || originalSeed?.artist || currentTrack?.artist)
      : "";
  const anchorMode = options.anchorMode ?? loadFlowAnchorMode();
  const feedback = options.sessionFeedback ?? getSessionFeedbackState();
  const curve = options.energyCurve ?? getEnergyCurveProfile();
  const baseDepth = options.sessionDepth ?? feedback.sessionTrackDepth;
  const mode = options.mode;
  const deferBpmBoost =
    isNonFlatEnergyCurve(curve) || mode === "discover" || mode === "deep_cuts";

  const combinedSonic = mergeSonicMatches(
    options.sonicMatches ?? [],
    getCachedSonicMatches(currentTrack?.id)
  );
  const anchorSonicRanks = new Map<string, number>();
  combinedSonic.forEach((t, idx) => {
    if (!anchorSonicRanks.has(t.id)) anchorSonicRanks.set(t.id, idx);
  });

  const artistStatsMap = deriveArtistStatsMap(options.catalog ?? queue, options.artists);
  const relaxLanguage = isMultiLanguageContext([
    originalSeed,
    currentTrack,
    ...frozenSlice,
  ]);
  const dontRec = loadDontRecommend();

  const remaining = [...autoTracks];
  const resultTail: Track[] = [];
  const timeline: Track[] = [...(currentTrack ? [currentTrack] : []), ...frozenSlice];

  const contextAnalysis = detectContextOutlier(queue, safeActiveIdx);
  const effectiveLiveAnchor =
    contextAnalysis.isOutlier && contextAnalysis.cohesiveAnchor
      ? contextAnalysis.cohesiveAnchor
      : currentTrack;

  for (let slot = 0; slot < tail.length; slot++) {
    const pinned = pinnedBySlot.get(slot);
    if (pinned) {
      resultTail.push(pinned);
      timeline.push(pinned);
      continue;
    }

    const prev = timeline[timeline.length - 1] ?? null;
    const prev2 = timeline.length >= 2 ? timeline[timeline.length - 2] : null;
    const nextPinned = pinnedBySlot.get(slot + 1) ?? pinnedBySlot.get(slot + 2) ?? null;
    const prevSonicIds = new Set((prev ? getCachedSonicMatches(prev.id) : []).map((t) => t.id));
    const slotDepth = baseDepth + frozenSlice.length + slot;

    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const dual = computeDualAnchorSimilarity(cand, originalSeed, effectiveLiveAnchor, anchorMode, {
        relaxLanguage,
        deferBpmBoost,
        smartQueueMode: mode,
      });
      let score = dual.blended * 0.65;
      if (contextAnalysis.isOutlier && currentTrack && effectiveLiveAnchor !== currentTrack) {
        score += computeTrackSimilarity(cand, currentTrack, { relaxLanguage, deferBpmBoost }) * 0.15;
      }

      if (prev) {
        score += scoreFlowStaircaseStep(prev, cand, {
          prevSonicIds,
          relaxLanguage,
          deferBpmBoost,
        }).score;
      }
      if (prev2) {
        score +=
          scoreFlowStaircaseStep(prev2, cand, {
            relaxLanguage,
            deferBpmBoost,
          }).score * 0.28;
      }
      if (nextPinned) {
        score += scoreLookaheadBridge(prev, cand, nextPinned);
      }

      const anchorRank = anchorSonicRanks.get(cand.id);
      if (anchorRank !== undefined) {
        score += Math.max(14, Math.round(36 - anchorRank * 1.2));
      }

      const normArtist = (cand.artist || "").trim().toLowerCase();
      let artistCooldown = computeAdaptiveArtistCooldown(
        cand.artist || "",
        artistStatsMap.get(normArtist)
      );
      if (seedContext?.kind === "artist" && seedArtistNorm && normArtist === seedArtistNorm) {
        artistCooldown =
          artistCooldown <= 4
            ? FLOW_ARTIST_RADIO_SEED_COOLDOWN
            : FLOW_ARTIST_RADIO_SEED_COOLDOWN_STANDARD;
      }
      if (normArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          if ((timeline[timeline.length - dist]?.artist || "").trim().toLowerCase() === normArtist) {
            score -= dist === 1 ? 140 : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 56);
            break;
          }
        }
      }

      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      const albumCooldown =
        seedContext?.kind === "album" && matchesSeedAlbum(cand, seedContext)
          ? FLOW_ALBUM_RADIO_SEED_COOLDOWN
          : FLOW_BASE_ALBUM_COOLDOWN;
      if (candAlbum) {
        for (let dist = 1; dist <= albumCooldown && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / albumCooldown) * 44);
            break;
          }
        }
      }

      score -= getDontRecommendPenalty(cand, dontRec);
      score += computeSessionFeedbackAdjustment(cand, feedback, { energyCurve: curve, mode });
      score += computeQuickSteerAdjustment(cand);
      score += computeEnergyCurveScore(cand, curve, slotDepth);

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    resultTail.push(chosen);
    timeline.push(chosen);
  }

  return [...head, ...frozenSlice, ...resultTail, ...afterWindow];
}

/**
 * `server_native` Mode Helper:
 * Uses Navidrome `getSimilarSongs2` / AudioMuse-AI sonic matches directly in exact server order,
 * filtering out `DontRecommend` bans and duplicates while preserving the Frozen Next-3 buffer.
 */
export function buildServerNativeBatch(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  count = 12
): Track[] {
  if (count <= 0) return [];

  const dontRec = loadDontRecommend();
  const excludedIds = new Set(existingQueue.slice(-48).map((t) => t.id));
  if (seed) excludedIds.add(seed.id);
  clearQueueRejectionLog();

  // Preserve exact server order from relatedTracks / cached getSimilarSongs2 sonic matches
  const serverOrdered = mergeSonicMatches(relatedTracks, getCachedSonicMatches(seed?.id));
  const picked: Track[] = [];
  const seen = new Set<string>(excludedIds);

  const tryPush = (track: Track): boolean => {
    if (seen.has(track.id)) {
      if (!seed || track.id !== seed.id) {
        recordQueueRejection({
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : null,
          key: inferCamelotKey(track),
          score: 0,
          reasonCode: "DUPLICATE_IN_QUEUE",
          detail: "Already present in queue",
        });
      }
      return false;
    }
    const dontRecRej = classifyDontRecommendRejection(track, dontRec);
    if (dontRecRej || getDontRecommendPenalty(track, dontRec) > 0) {
      recordQueueRejection({
        trackId: track.id,
        title: track.title,
        artist: track.artist,
        bpm: typeof track.bpm === "number" && Number.isFinite(track.bpm) ? track.bpm : null,
        key: inferCamelotKey(track),
        score: -1000,
        reasonCode: dontRecRej?.reasonCode ?? "DONT_RECOMMEND_TRACK",
        detail: dontRecRej?.detail ?? "Filtered by Don't Recommend list",
      });
      seen.add(track.id);
      return false;
    }
    seen.add(track.id);
    picked.push(track);
    return true;
  };

  for (const track of serverOrdered) {
    if (picked.length >= count) break;
    tryPush(track);
  }

  // Only pad from catalog if server matches didn't fill `count`
  if (picked.length < count) {
    for (const track of catalog) {
      if (picked.length >= count) break;
      tryPush(track);
    }
  }

  return picked;
}

export interface SmartShuffleOptions {
  artists?: ArtistSummary[];
  energyCurve?: EnergyCurveProfile | null;
  sessionFeedback?: SessionFeedbackState | null;
  nowMs?: number;
  /** Optional deterministic RNG returning [0, 1) for testing; defaults to Math.random. */
  rng?: () => number;
  /** Controlled randomness jitter scale so repeated shuffles never produce identical order (default 10). */
  jitter?: number;
  mode?: SmartQueueMode;
}

/**
 * Computes a normalized 0..1 familiarity score for a track using playCount, starred, rating, and local playHistory.
 */
export function computeTrackFamiliarityScore(
  track: Track,
  historyCounts?: ReadonlyMap<string, number>
): number {
  const localPlays = historyCounts?.get(track.id) ?? 0;
  const totalPlays = (track.plays ?? 0) + localPlays;
  let score = Math.min(0.65, Math.log2(1 + totalPlays) * 0.16);
  if (track.starred) score += 0.25;
  if (track.rating && track.rating >= 4) score += 0.15;
  else if (track.rating && track.rating >= 3) score += 0.06;
  return Math.max(0, Math.min(1, Math.round(score * 100) / 100));
}

/**
 * Stratified familiarity pacing for Smart Shuffle tied to Discovery Mode:
 * - `familiar`: leads with familiar tracks and evenly distributes familiar songs across the playlist
 * - `discover` / `deep_cuts`: reverses it — leads with fresh/unplayed tracks while spacing familiar anchors
 * - `balanced`: neutral familiarity pacing
 */
function scoreSmartShuffleFamiliarityPacing(
  familiarity: number,
  slotIdx: number,
  mode: SmartQueueMode
): number {
  if (mode === "balanced") return 0;
  const wave = 0.5 + 0.5 * Math.cos((slotIdx * 2 * Math.PI) / 3);
  if (mode === "familiar") {
    const target = slotIdx <= 1 ? 0.92 : 0.45 + wave * 0.5;
    return Math.round((1 - Math.abs(familiarity - target)) * 28 - 10 + familiarity * 12);
  }
  const target =
    slotIdx <= 1
      ? 0.08
      : mode === "deep_cuts"
        ? 0.05 + (1 - wave) * 0.35
        : 0.12 + (1 - wave) * 0.45;
  return Math.round((1 - Math.abs(familiarity - target)) * 28 - 10 + (1 - familiarity) * 12);
}

/**
 * Builds a Smart Shuffle permutation strictly over indices `0..tracks.length - 1` of the given playlist.
 * - **Strict Playlist Pool**: Zero outside tracks injected mid-playlist.
 * - **Fresh Seed + 72h Freshness Jitter**: When `anchorIndex < 0`, selects an opening seed weighted
 *   toward tracks not played in the last 72 hours, plus controlled jitter so repeated shuffles vary.
 * - **Full Flow Integration**: Maps active 4-point Energy Curve linearly `0..1` across `tracks.length`,
 *   applies Adaptive Artist/Album Cooldowns, Harmonic & Tempo Staircase (`Camelot ±1` + `<= 12 BPM`),
 *   and live session skip-steering.
 */
export function buildSmartShuffleOrder(
  tracks: Track[],
  anchorIndex: number,
  options: SmartShuffleOptions = {}
): number[] {
  const total = tracks.length;
  if (total === 0) return [];
  if (total === 1) return [0];

  const rng = options.rng ?? Math.random;
  const mode: SmartQueueMode = options.mode ?? "balanced";
  const jitterScale = typeof options.jitter === "number" && Number.isFinite(options.jitter) ? options.jitter : 10;
  const freshnessMap = build72hFreshnessPenaltyMap(options.nowMs ?? Date.now());
  const artistStatsMap = deriveArtistStatsMap(tracks, options.artists);
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const dontRec = loadDontRecommend();
  const relaxLanguage = isMultiLanguageContext(tracks.slice(0, 8));
  const deferBpmBoost = isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";

  const historyCounts = new Map<string, number>();
  for (const ev of getPlayHistory()) {
    historyCounts.set(ev.trackId, (historyCounts.get(ev.trackId) ?? 0) + 1);
  }
  const candFamiliarity = new Float64Array(total);
  for (let i = 0; i < total; i++) {
    candFamiliarity[i] = computeTrackFamiliarityScore(tracks[i], historyCounts);
  }

  // Pick opening seed (respects Familiar vs Discover/Deep Cuts)
  let openingIdx: number;
  if (anchorIndex >= 0 && anchorIndex < total) {
    openingIdx = anchorIndex;
  } else {
    const weights: number[] = new Array(total);
    let totalWeight = 0;
    for (let i = 0; i < total; i++) {
      const pen = freshnessMap.get(tracks[i].id) ?? 0;
      let w = Math.max(0.08, 1 - pen / 58);
      if (mode === "familiar") {
        w *= 0.25 + candFamiliarity[i] * 2.2;
      } else if (mode === "discover" || mode === "deep_cuts") {
        w *= 0.25 + (1 - candFamiliarity[i]) * 2.2;
      }
      weights[i] = w;
      totalWeight += w;
    }
    let roll = rng() * totalWeight;
    openingIdx = total - 1;
    for (let i = 0; i < total; i++) {
      roll -= weights[i];
      if (roll <= 0) {
        openingIdx = i;
        break;
      }
    }
  }

  // Precompute per-track jitter and cooldown metadata
  const remaining: number[] = [];
  const candJitter = new Float64Array(total);
  const candArtistCooldown = new Int32Array(total);
  const candFreshnessPen = new Int32Array(total);
  const candFeedbackAdj = new Int32Array(total);
  const candDontRecPen = new Int32Array(total);

  for (let i = 0; i < total; i++) {
    if (i !== openingIdx) remaining.push(i);
    candJitter[i] = jitterScale > 0 ? (rng() - 0.5) * jitterScale : 0;
    const t = tracks[i];
    const normArtist = (t.artist || "").trim().toLowerCase();
    const cooldown = computeAdaptiveArtistCooldown(t.artist || "", artistStatsMap.get(normArtist));
    candArtistCooldown[i] = cooldown;
    const rawFresh = freshnessMap.get(t.id) ?? 0;
    candFreshnessPen[i] = Math.round(rawFresh * (cooldown <= 4 ? 0.45 : 0.75));
    candFeedbackAdj[i] = feedback
      ? computeSessionFeedbackAdjustment(t, feedback, {
          energyCurve: activeCurve ?? getEnergyCurveProfile(),
        })
      : 0;
    candDontRecPen[i] = getDontRecommendPenalty(t, dontRec);
  }

  // Shuffle remaining array first so bounded candidate sampling on huge playlists (>80 tracks) is unbiased
  for (let i = remaining.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
  }

  const picked: number[] = [openingIdx];
  const timeline: Track[] = [tracks[openingIdx]];
  // Bound per-slot scan window for very large playlists (>80 tracks) so 1500-track stress queues stay instant
  const maxEvalWindow = total > 80 ? 48 : remaining.length;

  while (remaining.length > 0) {
    const prev = timeline[timeline.length - 1];
    const slotIdx = picked.length;
    const evalLimit = Math.min(remaining.length, maxEvalWindow);

    let bestPos = 0;
    let bestScore = -Infinity;

    for (let p = 0; p < evalLimit; p++) {
      const idx = remaining[p];
      const cand = tracks[idx];
      let score = candJitter[idx] + candFeedbackAdj[idx] - candFreshnessPen[idx] - candDontRecPen[idx];

      // Harmonic & Tempo Staircase + Familiarity-Stratified Discovery Pacing
      score += scoreFlowStaircaseStep(prev, cand, {
        relaxLanguage,
        deferBpmBoost,
      }).score;
      score += scoreSmartShuffleFamiliarityPacing(candFamiliarity[idx], slotIdx, mode);

      // 4-point Energy Curve mapped linearly 0..1 across playlist length
      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotIdx, total);
      }

      // Adaptive Artist Cooldown
      const artistCooldown = candArtistCooldown[idx];
      const candArtist = (cand.artist || "").trim().toLowerCase();
      if (candArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          const histArtist = (timeline[timeline.length - dist]?.artist || "").trim().toLowerCase();
          if (histArtist === candArtist) {
            score -=
              dist === 1
                ? 140
                : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 58);
            break;
          }
        }
      }

      // 10-track Album Cooldown
      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN) * 44);
            break;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPos = p;
      }
    }

    const chosenIdx = remaining[bestPos];
    // O(1) swap-pop for large arrays when order of remaining doesn't matter
    remaining[bestPos] = remaining[remaining.length - 1];
    remaining.pop();
    picked.push(chosenIdx);
    timeline.push(tracks[chosenIdx]);
  }

  return picked;
}

/**
 * Live re-ranks the remaining `#4+` tracks of a Smart-Shuffled playlist order on early skip
 * or Energy Curve change while strictly locking history (`0..currentCursor`) and the
 * **Frozen Next-3 Buffer** (`currentCursor + 1 .. currentCursor + 3`).
 */
export function rerankSmartShuffleOrder(
  tracks: Track[],
  currentOrder: number[],
  currentCursor: number,
  options: SmartShuffleOptions & { frozenBufferCount?: number } = {}
): number[] {
  const total = tracks.length;
  if (total <= 1 || currentOrder.length !== total) return [...currentOrder];

  const safeCursor = Math.max(0, Math.min(total - 1, currentCursor));
  const frozenCount =
    typeof options.frozenBufferCount === "number" && Number.isFinite(options.frozenBufferCount)
      ? Math.max(0, Math.floor(options.frozenBufferCount))
      : AUTO_QUEUE_FROZEN_BUFFER;

  const lockedEnd = Math.min(total, safeCursor + 1 + frozenCount);
  const lockedPrefix = currentOrder.slice(0, lockedEnd);
  const movableIndices = currentOrder.slice(lockedEnd);
  if (movableIndices.length <= 1) return [...currentOrder];

  const mode: SmartQueueMode = options.mode ?? "balanced";
  const activeCurve =
    options.energyCurve !== undefined ? options.energyCurve : getEnergyCurveProfile();
  const feedback =
    options.sessionFeedback !== undefined ? options.sessionFeedback : getSessionFeedbackState();
  const artistStatsMap = deriveArtistStatsMap(tracks, options.artists);
  const freshnessMap = build72hFreshnessPenaltyMap(options.nowMs ?? Date.now());
  const dontRec = loadDontRecommend();
  const timeline: Track[] = lockedPrefix.slice(-16).map((idx) => tracks[idx]).filter(Boolean);
  const relaxLanguage = isMultiLanguageContext(timeline.slice(-6));
  const deferBpmBoost = isNonFlatEnergyCurve(activeCurve) || mode === "discover" || mode === "deep_cuts";
  const historyCounts = new Map<string, number>();
  for (const ev of getPlayHistory()) {
    historyCounts.set(ev.trackId, (historyCounts.get(ev.trackId) ?? 0) + 1);
  }

  const remaining = [...movableIndices];
  const rerankedTail: number[] = [];

  while (remaining.length > 0) {
    const prev = timeline[timeline.length - 1] ?? null;
    const slotIdx = lockedPrefix.length + rerankedTail.length;

    let bestPos = 0;
    let bestScore = -Infinity;

    for (let p = 0; p < remaining.length; p++) {
      const idx = remaining[p];
      const cand = tracks[idx];
      let score = 0;

      if (prev) {
        score += scoreFlowStaircaseStep(prev, cand, {
          relaxLanguage,
          deferBpmBoost,
        }).score;
      }
      score += scoreSmartShuffleFamiliarityPacing(
        computeTrackFamiliarityScore(cand, historyCounts),
        slotIdx,
        mode
      );

      if (activeCurve) {
        score += computeEnergyCurveScore(cand, activeCurve, slotIdx, total);
      }

      if (feedback) {
        score += computeSessionFeedbackAdjustment(cand, feedback, {
          energyCurve: activeCurve ?? getEnergyCurveProfile(),
        });
      }

      const normArtist = (cand.artist || "").trim().toLowerCase();
      const artistCooldown = computeAdaptiveArtistCooldown(
        cand.artist || "",
        artistStatsMap.get(normArtist)
      );
      const rawFresh = freshnessMap.get(cand.id) ?? 0;
      score -= Math.round(rawFresh * (artistCooldown <= 4 ? 0.45 : 0.75));
      score -= getDontRecommendPenalty(cand, dontRec);

      if (normArtist) {
        for (let dist = 1; dist <= artistCooldown && timeline.length - dist >= 0; dist++) {
          const histArtist = (timeline[timeline.length - dist]?.artist || "").trim().toLowerCase();
          if (histArtist === normArtist) {
            score -=
              dist === 1
                ? 140
                : Math.round(24 + (1 - (dist - 1) / artistCooldown) * 58);
            break;
          }
        }
      }

      const candAlbum = (cand.albumId || cand.album || "").trim().toLowerCase();
      if (candAlbum) {
        for (let dist = 1; dist <= FLOW_BASE_ALBUM_COOLDOWN && timeline.length - dist >= 0; dist++) {
          const hist = timeline[timeline.length - dist];
          if ((hist?.albumId || hist?.album || "").trim().toLowerCase() === candAlbum) {
            score -= Math.round(16 + (1 - (dist - 1) / FLOW_BASE_ALBUM_COOLDOWN) * 44);
            break;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPos = p;
      }
    }

    const [chosenIdx] = remaining.splice(bestPos, 1);
    rerankedTail.push(chosenIdx);
    timeline.push(tracks[chosenIdx]);
  }

  return [...lockedPrefix, ...rerankedTail];
}

export interface FlowDiagnosticsSnapshot {
  engineMode: QueueEngineMode;
  engineLabel: string;
  dualAnchorActive: boolean;
  discoveryMode: SmartQueueMode;
  anchorMode: FlowAnchorMode;
  anchorLabel: string;
  seedWeight: number;
  liveWeight: number;
  originalSeed: { id: string; title: string; artist: string } | null;
  adaptiveCooldowns: Array<{ artist: string; cooldown: number; relaxed: boolean }>;
  staircaseSteps: Array<{
    index: number;
    trackId: string;
    title: string;
    bpmDelta: number | null;
    harmonic: ReturnType<typeof camelotCompatibility> | null;
    mixPlusDelta?: number | null;
  }>;
  mixPlusEnabled?: boolean;
  avgBpmDelta: number | null;
  maxBpmDelta: number | null;
  contextWindow: {
    isOutlier: boolean;
    reason: string | null;
    neighborCohesion: number;
    currentFit: number;
    lookbackCount: number;
    lookaheadCount: number;
  };
  seedContext: {
    kind: FlowSeedContextKind;
    label: string | null;
    artistName: string | null;
    albumName: string | null;
    playlistId: string | null;
    anchorCount: number;
    centroidEnergy: number | null;
    centroidBpm: number | null;
  };
  rollout: FlowRolloutSummary | null;
  sessionSeedHex: string;
  dynamicSkip: {
    consecutiveEarlySkips: number;
    lastSkipIntent: SkipIntentKind | null;
    lastArtistAffinityMultiplier: number;
    rapidBrowseActive: boolean;
  };
  behaviorPrior: {
    windowLabel: string;
    dayContext: "weekday" | "weekend";
    topGenres: Array<{ genre: string; bonus: number }>;
    targetEnergy: number | null;
    energyBonus: number;
    confidence: number;
  } | null;
}

/**
 * Live Flow engine telemetry snapshot:
 * active Queue Engine Subsystem, Dual-Anchor weights, Adaptive Artist Cooldowns,
 * Staircase BPM step deltas, SeedContext, 3-pass Rollout summary, Dynamic Skip state,
 * and active Daily/Weekly Behavior Prior.
 */
export function getFlowEngineDiagnostics(
  queue: Track[],
  queueIndex: number,
  catalog: Track[] = [],
  artists?: ArtistSummary[],
  smartQueueMode: SmartQueueMode = "balanced"
): FlowDiagnosticsSnapshot {
  const engineMode = loadQueueEngineMode();
  const dualAnchorActive = engineMode === "gamify_flow";
  const mixPlusEnabled = engineMode === "gamify_flow" && isGamifyMixPlusEnabled();
  const myxerActive = mixPlusEnabled ? isMyxerTransitionActive() : false;
  const anchorMode = loadFlowAnchorMode();
  const { seedWeight, liveWeight } = getFlowAnchorWeights(anchorMode, smartQueueMode);
  const artistStatsMap = deriveArtistStatsMap(catalog.length > 0 ? catalog : queue, artists);

  const safeIdx = Math.max(0, Math.min(queue.length - 1, queueIndex));
  const upcomingSlice = queue.length > 0 ? queue.slice(safeIdx + 1, safeIdx + 16) : [];
  const sampleArtists = queue.length > 0 ? queue.slice(safeIdx, safeIdx + 10) : [];

  const seenArtists = new Set<string>();
  const adaptiveCooldowns: Array<{ artist: string; cooldown: number; relaxed: boolean }> = [];
  for (const t of sampleArtists) {
    const rawName = (t.artist || "").trim();
    const norm = rawName.toLowerCase();
    if (!norm || seenArtists.has(norm)) continue;
    seenArtists.add(norm);
    const cooldown = computeAdaptiveArtistCooldown(rawName, artistStatsMap.get(norm));
    adaptiveCooldowns.push({
      artist: rawName,
      cooldown,
      relaxed: cooldown <= 4,
    });
    if (adaptiveCooldowns.length >= 6) break;
  }

  const staircaseSteps: FlowDiagnosticsSnapshot["staircaseSteps"] = [];
  let deltaSum = 0;
  let deltaCount = 0;
  let maxBpmDelta: number | null = null;

  for (let offset = 0; offset < upcomingSlice.length; offset++) {
    const track = upcomingSlice[offset];
    const index = safeIdx + 1 + offset;
    const prev = index > 0 ? queue[index - 1] : null;
    const hasBothBpms =
      Boolean(prev?.bpm && prev.bpm >= 40) && Boolean(track.bpm && track.bpm >= 40);
    const bpmDelta = hasBothBpms ? Math.round(foldedBpmDistance(prev!.bpm, track.bpm)) : null;
    const harmonic = prev
      ? camelotCompatibility(inferCamelotKey(prev), inferCamelotKey(track))
      : null;

    if (bpmDelta !== null) {
      deltaSum += bpmDelta;
      deltaCount += 1;
      maxBpmDelta = maxBpmDelta === null ? bpmDelta : Math.max(maxBpmDelta, bpmDelta);
    }

    const mixPlusDelta =
      mixPlusEnabled && prev
        ? scoreMixPlusBoundaryCompatibility(
            getCachedGamifaiProfile(prev.id),
            getCachedGamifaiProfile(track.id),
            { myxerActive }
          ).delta
        : null;

    staircaseSteps.push({
      index,
      trackId: track.id,
      title: track.title,
      bpmDelta,
      harmonic,
      ...(mixPlusEnabled ? { mixPlusDelta } : {}),
    });
  }

  const contextAnalysis = detectContextOutlier(queue, safeIdx);
  const activeSeedCtx = flowSeedContext;
  const feedback = getSessionFeedbackState();
  const playHistory = getPlayHistory();
  const behaviorProfile = computeListenerBehaviorProfile(playHistory);
  const prior = getFlowBehaviorPrior(behaviorProfile);
  const topGenres = Object.entries(prior.preferredGenres)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([genre, bonus]) => ({ genre, bonus }));

  return {
    engineMode,
    engineLabel: QUEUE_ENGINE_LABELS[engineMode].label,
    dualAnchorActive,
    discoveryMode: smartQueueMode,
    anchorMode,
    anchorLabel: FLOW_ANCHOR_WEIGHTS[anchorMode].label,
    seedWeight,
    liveWeight,
    originalSeed: flowSessionSeed
      ? { id: flowSessionSeed.id, title: flowSessionSeed.title, artist: flowSessionSeed.artist }
      : null,
    adaptiveCooldowns,
    staircaseSteps,
    mixPlusEnabled,
    avgBpmDelta: deltaCount > 0 ? Math.round((deltaSum / deltaCount) * 10) / 10 : null,
    maxBpmDelta,
    contextWindow: {
      isOutlier: contextAnalysis.isOutlier,
      reason: contextAnalysis.reason,
      neighborCohesion: contextAnalysis.neighborCohesion,
      currentFit: contextAnalysis.currentFit,
      lookbackCount: contextAnalysis.lookbackCount,
      lookaheadCount: contextAnalysis.lookaheadCount,
    },
    seedContext: {
      kind: activeSeedCtx?.kind ?? "song",
      label: activeSeedCtx?.label ?? flowSessionSeed?.title ?? null,
      artistName: activeSeedCtx?.artistName ?? flowSessionSeed?.artist ?? null,
      albumName: activeSeedCtx?.albumName ?? flowSessionSeed?.album ?? null,
      playlistId: activeSeedCtx?.playlistId ?? null,
      anchorCount: activeSeedCtx?.playlistAnchors?.length ?? 0,
      centroidEnergy: activeSeedCtx?.albumCentroid?.avgEnergy ?? null,
      centroidBpm: activeSeedCtx?.albumCentroid?.avgBpm ?? null,
    },
    rollout: lastFlowRolloutSummary
      ? { ...lastFlowRolloutSummary, passScores: [...lastFlowRolloutSummary.passScores] }
      : null,
    sessionSeedHex: getFlowSessionRolloutSeedHex(),
    dynamicSkip: {
      consecutiveEarlySkips: feedback.consecutiveEarlySkips,
      lastSkipIntent: feedback.lastSkipIntent,
      lastArtistAffinityMultiplier: feedback.lastArtistAffinityMultiplier,
      rapidBrowseActive: feedback.rapidBrowseActive,
    },
    behaviorPrior:
      prior.confidence > 0 || topGenres.length > 0 || prior.targetEnergy !== null
        ? {
            windowLabel: prior.windowLabel,
            dayContext: prior.dayContext,
            topGenres,
            targetEnergy: prior.targetEnergy,
            energyBonus: prior.energyBonus,
            confidence: prior.confidence,
          }
        : null,
  };
}

// ============================================================================
// Upgrade #5: "Why This Track?" Live Flow Breakdown & 1-Tap Quick Steer
// ============================================================================

export type FlowScoreReasonKind =
  | "harmonic"
  | "energy"
  | "affinity"
  | "sonic"
  | "seed"
  | "unplayed"
  | "tempo"
  | "quick_steer";

export interface FlowScoreReason {
  kind: FlowScoreReasonKind;
  label: string;
  scoreDelta: number;
}

export interface FlowQuickSteerState {
  boostedMoods: Record<string, number>;
  boostedGenres: Record<string, number>;
  preferredEnergy: number | null;
  penalizedMoods: Record<string, number>;
  penalizedGenres: Record<string, number>;
  avoidedEnergy: number | null;
  steeredTrackIds: Record<string, number>;
  updatedAt: number;
}

function createEmptyQuickSteerState(): FlowQuickSteerState {
  return {
    boostedMoods: {},
    boostedGenres: {},
    preferredEnergy: null,
    penalizedMoods: {},
    penalizedGenres: {},
    avoidedEnergy: null,
    steeredTrackIds: {},
    updatedAt: 0,
  };
}

let flowQuickSteerState: FlowQuickSteerState = createEmptyQuickSteerState();

export function getFlowQuickSteerState(): FlowQuickSteerState {
  return {
    boostedMoods: { ...flowQuickSteerState.boostedMoods },
    boostedGenres: { ...flowQuickSteerState.boostedGenres },
    preferredEnergy: flowQuickSteerState.preferredEnergy,
    penalizedMoods: { ...flowQuickSteerState.penalizedMoods },
    penalizedGenres: { ...flowQuickSteerState.penalizedGenres },
    avoidedEnergy: flowQuickSteerState.avoidedEnergy,
    steeredTrackIds: { ...flowQuickSteerState.steeredTrackIds },
    updatedAt: flowQuickSteerState.updatedAt,
  };
}

export function resetFlowQuickSteer(): void {
  flowQuickSteerState = createEmptyQuickSteerState();
  notifyFlowListeners();
}

/**
 * Applies a 1-tap Quick Steer vibe nudge without recording a skip strike:
 * - `"more"`: boosts the track's moods, genres, and energy band for upcoming tail slots
 * - `"less"`: applies a soft session vibe nudge away from that mood/genre/energy band
 */
export function applyFlowQuickSteer(
  track: Track,
  direction: "more" | "less"
): FlowQuickSteerState {
  const tags = extractTrackTags(track);
  const energy = estimateTrackEnergy(track);
  const next = getFlowQuickSteerState();
  next.updatedAt = Date.now();

  if (direction === "more") {
    for (const m of tags.moods) {
      next.boostedMoods[m] = Math.min(36, (next.boostedMoods[m] ?? 0) + 22);
      delete next.penalizedMoods[m];
    }
    for (const g of tags.genres) {
      next.boostedGenres[g] = Math.min(34, (next.boostedGenres[g] ?? 0) + 20);
      delete next.penalizedGenres[g];
    }
    next.preferredEnergy =
      next.preferredEnergy === null ? energy : Math.round(next.preferredEnergy * 0.3 + energy * 0.7);
    next.steeredTrackIds[track.id] = 1;
  } else {
    for (const m of tags.moods) {
      next.penalizedMoods[m] = Math.min(32, (next.penalizedMoods[m] ?? 0) + 18);
      delete next.boostedMoods[m];
    }
    for (const g of tags.genres) {
      next.penalizedGenres[g] = Math.min(28, (next.penalizedGenres[g] ?? 0) + 16);
      delete next.boostedGenres[g];
    }
    next.avoidedEnergy =
      next.avoidedEnergy === null ? energy : Math.round(next.avoidedEnergy * 0.3 + energy * 0.7);
    next.steeredTrackIds[track.id] = -1;
  }

  flowQuickSteerState = next;
  notifyFlowListeners();
  return getFlowQuickSteerState();
}

export function computeQuickSteerAdjustment(
  track: Track,
  state: FlowQuickSteerState = flowQuickSteerState
): number {
  if (!state.updatedAt) return 0;
  let delta = 0;
  const tags = extractTrackTags(track);
  const energy = estimateTrackEnergy(track);

  let bestMoodBoost = 0;
  for (const m of tags.moods) {
    const b = state.boostedMoods[m] ?? 0;
    if (b > bestMoodBoost) bestMoodBoost = b;
  }
  delta += bestMoodBoost;

  let bestGenreBoost = 0;
  for (const g of tags.genres) {
    const b = state.boostedGenres[g] ?? 0;
    if (b > bestGenreBoost) bestGenreBoost = b;
  }
  delta += bestGenreBoost;

  if (state.preferredEnergy !== null) {
    const diff = Math.abs(energy - state.preferredEnergy);
    if (diff <= 14) delta += 16;
    else if (diff <= 24) delta += 8;
  }

  let worstMoodPen = 0;
  for (const m of tags.moods) {
    const p = state.penalizedMoods[m] ?? 0;
    if (p > worstMoodPen) worstMoodPen = p;
  }
  delta -= worstMoodPen;

  let worstGenrePen = 0;
  for (const g of tags.genres) {
    const p = state.penalizedGenres[g] ?? 0;
    if (p > worstGenrePen) worstGenrePen = p;
  }
  delta -= worstGenrePen;

  if (state.avoidedEnergy !== null) {
    const diff = Math.abs(energy - state.avoidedEnergy);
    if (diff <= 12) delta -= 16;
    else if (diff <= 20) delta -= 8;
  }

  const direct = state.steeredTrackIds[track.id];
  if (direct === 1) delta += 10;
  else if (direct === -1) delta -= 18;

  return Math.max(-56, Math.min(56, Math.round(delta)));
}

/**
 * Applies 1-tap Quick Steer (`+ More like this` or `- Less of this vibe`) and immediately
 * re-ranks unplayed tail slots `4..27` while strictly preserving the Frozen Next-3 buffer
 * (or Next-1 when `< 4` upcoming tracks exist so small queues still visibly react).
 */
export function quickSteerAndRerankFlowTail(
  queue: Track[],
  activeIndex: number,
  targetTrack: Track,
  direction: "more" | "less",
  options: RerankFlowTailOptions = {}
): Track[] {
  applyFlowQuickSteer(targetTrack, direction);
  const safeActiveIdx =
    queue.length > 0 ? Math.max(-1, Math.min(queue.length - 1, activeIndex)) : -1;
  const upcomingCount = Math.max(0, queue.length - (safeActiveIdx + 1));
  const defaultFrozenBuffer = upcomingCount < 4 ? 1 : AUTO_QUEUE_FROZEN_BUFFER;
  return rerankFlowQueueTail(queue, activeIndex, {
    ...options,
    frozenBufferCount: options.frozenBufferCount ?? defaultFrozenBuffer,
    maxRerankWindow: options.maxRerankWindow ?? AUTO_QUEUE_RERANK_WINDOW,
  });
}

export interface ExplainFlowTrackOptions {
  prevTrack?: Track | null;
  originalSeed?: Track | null;
  seedContext?: FlowSeedContext | null;
  sonicMatchIds?: ReadonlySet<string>;
  playHistory?: readonly PlayHistoryEvent[];
  nowMs?: number;
  maxReasons?: number;
}

/**
 * Computes top 2–3 human-readable `FlowScoreReason` badges explaining why a queued
 * track was placed in its slot (e.g. `8A Harmonic Match`, `Evening Energy 64%`,
 * `94% Full-Listen Affinity`, `Sonic Match`, `Artist Seed +35`, `Unplayed Gem`).
 */
export function explainFlowTrackReasons(
  track: Track,
  options: ExplainFlowTrackOptions = {}
): FlowScoreReason[] {
  const reasons: FlowScoreReason[] = [];
  const prev = options.prevTrack ?? null;
  const seedCtx = options.seedContext !== undefined ? options.seedContext : flowSeedContext;
  const nowMs = options.nowMs ?? Date.now();
  const maxReasons = Math.max(1, Math.min(5, options.maxReasons ?? 3));

  // 1. Seed context match
  if (seedCtx?.kind === "artist") {
    const seedKeys = resolveCanonicalArtistKeys(
      seedCtx.artistName || options.originalSeed?.artist,
      options.originalSeed?.artistId
    );
    const candKeys = resolveCanonicalArtistKeys(track.artist, track.artistId);
    if (seedKeys.length > 0 && artistsShareIdentity(seedKeys, candKeys)) {
      reasons.push({
        kind: "seed",
        label: `Artist Seed +${FLOW_ARTIST_RADIO_SEED_BOOST}`,
        scoreDelta: FLOW_ARTIST_RADIO_SEED_BOOST,
      });
    }
  } else if (seedCtx?.kind === "album" && matchesSeedAlbum(track, seedCtx)) {
    reasons.push({
      kind: "seed",
      label: `Album Seed +${FLOW_ALBUM_RADIO_SEED_BOOST}`,
      scoreDelta: FLOW_ALBUM_RADIO_SEED_BOOST,
    });
  } else if (seedCtx?.kind === "playlist" && seedCtx.playlistAnchors?.length) {
    let bestAnchorSim = -Infinity;
    for (const anchor of seedCtx.playlistAnchors) {
      const sim = computeTrackSimilarity(track, anchor, { relaxLanguage: true });
      if (sim > bestAnchorSim) bestAnchorSim = sim;
    }
    if (bestAnchorSim >= 18) {
      reasons.push({
        kind: "seed",
        label: "Playlist Anchor Match",
        scoreDelta: Math.min(24, Math.round(bestAnchorSim * 0.45)),
      });
    }
  }

  // 2. AudioMuse-AI / OpenSubsonic Sonic Match
  const isSonic =
    Boolean(options.sonicMatchIds?.has(track.id)) ||
    Boolean(prev && getCachedSonicMatches(prev.id).some((m) => m.id === track.id)) ||
    Boolean(options.originalSeed && getCachedSonicMatches(options.originalSeed.id).some((m) => m.id === track.id));
  if (isSonic) {
    reasons.push({
      kind: "sonic",
      label: "Sonic Match",
      scoreDelta: 34,
    });
  }

  // 3. Quick Steer active influence
  const steerDelta = computeQuickSteerAdjustment(track);
  if (steerDelta >= 10) {
    reasons.push({
      kind: "quick_steer",
      label: "Quick Steer Boost",
      scoreDelta: steerDelta,
    });
  }

  // 4. Harmonic Camelot key match against previous track
  const candKey = inferCamelotKey(track);
  if (prev) {
    const compat = camelotCompatibility(inferCamelotKey(prev), candKey);
    if (compat === "exact") {
      reasons.push({
        kind: "harmonic",
        label: `${candKey} Harmonic Match`,
        scoreDelta: 18,
      });
    } else if (compat === "adjacent") {
      reasons.push({
        kind: "harmonic",
        label: `${candKey} Harmonic Bridge`,
        scoreDelta: 16,
      });
    } else if (compat === "relative") {
      reasons.push({
        kind: "harmonic",
        label: `${candKey} Relative Key`,
        scoreDelta: 11,
      });
    }
  }

  // 5. Full-listen affinity
  const history = options.playHistory ?? getPlayHistory();
  if (history.length > 0) {
    const affinityIdx = buildEntityAffinityIndex(history);
    const aff = lookupEntityAffinity(track, affinityIdx);
    if (aff.artistPlays >= 2 && aff.completionRate >= 0.7) {
      const pct = Math.round(aff.completionRate * 100);
      reasons.push({
        kind: "affinity",
        label: `${pct}% Full-Listen Affinity`,
        scoreDelta: Math.max(12, Math.round(aff.affinityScore * 24)),
      });
    }
  }

  // 6. Smooth tempo match
  if (prev?.bpm && prev.bpm >= 40 && track.bpm && track.bpm >= 40) {
    const bpmDiff = foldedBpmDistance(prev.bpm, track.bpm);
    if (bpmDiff <= 8) {
      reasons.push({
        kind: "tempo",
        label: `${Math.round(track.bpm)} BPM Lock`,
        scoreDelta: 16,
      });
    }
  }

  // 7. Unplayed gem
  if ((track.plays ?? 0) === 0) {
    reasons.push({
      kind: "unplayed",
      label: "Unplayed Gem",
      scoreDelta: 15,
    });
  }

  // 8. Circadian / Energy fit (always provides a clean contextual signal)
  const energy = Math.round(estimateTrackEnergy(track));
  const bucketLabel = getTimeOfDayBucketLabel(getTimeOfDayBucket(new Date(nowMs)));
  reasons.push({
    kind: "energy",
    label: `${bucketLabel} Energy ${energy}%`,
    scoreDelta: 13,
  });

  // Sort highest impact first and return top 2–3 distinct kinds
  reasons.sort((a, b) => b.scoreDelta - a.scoreDelta);
  const picked: FlowScoreReason[] = [];
  const seenKinds = new Set<FlowScoreReasonKind>();
  for (const r of reasons) {
    if (seenKinds.has(r.kind)) continue;
    seenKinds.add(r.kind);
    picked.push(r);
    if (picked.length >= maxReasons) break;
  }
  return picked;
}

// ============================================================================
// Upgrade #9: Non-Destructive Queue "Flow Lenses"
// ============================================================================

export type FlowLensId = "harmonic_reorder" | "vibe_freeze" | "twin_spin";

export interface FlowLensState {
  harmonic_reorder: boolean;
  vibe_freeze: boolean;
  twin_spin: boolean;
}

export const DEFAULT_FLOW_LENS_STATE: FlowLensState = {
  harmonic_reorder: false,
  vibe_freeze: false,
  twin_spin: false,
};

export interface FlowLensApplyOptions {
  /** Number of tracks immediately after `activeIndex` kept untouched (default: 1). */
  frozenBufferCount?: number;
}

export function hasAnyFlowLensActive(lenses: FlowLensState): boolean {
  return Boolean(lenses.harmonic_reorder || lenses.vibe_freeze || lenses.twin_spin);
}

function parseCamelot(key: string): { num: number; mode: "A" | "B" } | null {
  const m = /^(\d{1,2})([AB])$/i.exec(key.trim());
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isInteger(num) || num < 1 || num > 12) return null;
  return { num, mode: m[2].toUpperCase() as "A" | "B" };
}

function camelotWheelDistance(keyA: string, keyB: string): number {
  const a = parseCamelot(keyA);
  const b = parseCamelot(keyB);
  if (!a || !b) return 6;
  const rawDiff = Math.abs(a.num - b.num);
  const ringDiff = Math.min(rawDiff, 12 - rawDiff);
  return ringDiff + (a.mode === b.mode ? 0 : 0.75);
}

function reorderTailHarmonically(tail: Track[], anchor: Track | null): Track[] {
  if (tail.length <= 1) return [...tail];
  const remaining = [...tail];
  const ordered: Track[] = [];
  let prev = anchor;

  if (!prev) {
    ordered.push(remaining.shift()!);
    prev = ordered[0];
  }

  while (remaining.length > 0) {
    const prevKey = inferCamelotKey(prev!);
    let bestIdx = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const candKey = inferCamelotKey(cand);
      const compat = camelotCompatibility(prevKey, candKey);
      let score = 0;
      if (compat === "exact") score += 40;
      else if (compat === "adjacent") score += 34;
      else if (compat === "relative") score += 28;
      else score -= camelotWheelDistance(prevKey, candKey) * 6;

      // Tie-break with smooth BPM proximity
      if (prev!.bpm && prev!.bpm >= 40 && cand.bpm && cand.bpm >= 40) {
        score -= foldedBpmDistance(prev!.bpm, cand.bpm) * 0.25;
      }

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    ordered.push(chosen);
    prev = chosen;
  }

  return ordered;
}

function applyVibeFreezeLens(tail: Track[], currentTrack: Track | null): Track[] {
  if (!currentTrack || tail.length <= 1) return [...tail];
  const refBpm =
    typeof currentTrack.bpm === "number" && Number.isFinite(currentTrack.bpm) && currentTrack.bpm >= 40
      ? currentTrack.bpm
      : null;
  const refEnergy = estimateTrackEnergy(currentTrack);

  const withinLock: Track[] = [];
  const scoredFallback: Array<{ track: Track; dist: number }> = [];

  for (const cand of tail) {
    const candEnergy = estimateTrackEnergy(cand);
    const energyDiff = Math.abs(candEnergy - refEnergy);
    const hasCandBpm = typeof cand.bpm === "number" && Number.isFinite(cand.bpm) && cand.bpm >= 40;
    const bpmDiff = refBpm !== null && hasCandBpm ? foldedBpmDistance(refBpm, cand.bpm!) : 0;
    const bpmOk = refBpm === null || !hasCandBpm || bpmDiff <= 5;
    const energyOk = energyDiff <= 12;

    if (bpmOk && energyOk) {
      withinLock.push(cand);
    }
    scoredFallback.push({
      track: cand,
      dist: bpmDiff * 1.5 + energyDiff,
    });
  }

  if (withinLock.length > 0) {
    return withinLock;
  }
  // If zero tracks fall inside ±5 BPM / ±12% energy, re-rank closest vibe first so queue stays playable
  return scoredFallback.sort((a, b) => a.dist - b.dist).map((x) => x.track);
}

function applyTwinSpinLens(tail: Track[]): Track[] {
  if (tail.length <= 2) return [...tail];
  const remaining = tail.map((track) => ({
    track,
    artistKeys: resolveCanonicalArtistKeys(track.artist, track.artistId),
  }));
  const result: Track[] = [];

  while (remaining.length > 0) {
    const first = remaining.shift()!;
    result.push(first.track);

    // Pull at most 1 matching second track by the same artist to form a 2-track Twin Spin mini-set
    const pairIdx = remaining.findIndex((cand) =>
      artistsShareIdentity(first.artistKeys, cand.artistKeys)
    );
    if (pairIdx >= 0) {
      const [second] = remaining.splice(pairIdx, 1);
      result.push(second.track);
    }
  }

  return result;
}

/**
 * Pure, non-destructive Queue Flow Lens transform over `baseQueue`.
 * Preserves played history (`0..activeIndex`) and `frozenBufferCount` upcoming tracks.
 * When all lenses are `false`, returns an exact shallow copy of `baseQueue`.
 */
export function applyFlowLensesToQueue(
  baseQueue: readonly Track[],
  activeIndex: number,
  lenses: FlowLensState,
  options: FlowLensApplyOptions = {}
): Track[] {
  if (!hasAnyFlowLensActive(lenses) || baseQueue.length <= 1) {
    return [...baseQueue];
  }

  const safeActiveIdx = Math.max(-1, Math.min(baseQueue.length - 1, activeIndex));
  const frozenCount =
    typeof options.frozenBufferCount === "number" && Number.isFinite(options.frozenBufferCount)
      ? Math.max(0, Math.floor(options.frozenBufferCount))
      : 1;

  const headEnd = safeActiveIdx + 1;
  const frozenEnd = Math.min(baseQueue.length, headEnd + frozenCount);

  const head = baseQueue.slice(0, headEnd);
  const frozenSlice = baseQueue.slice(headEnd, frozenEnd);
  let tail = baseQueue.slice(frozenEnd);

  if (tail.length <= 1) {
    return [...baseQueue];
  }

  const currentTrack = safeActiveIdx >= 0 ? (baseQueue[safeActiveIdx] ?? null) : null;
  const anchorTrack = frozenSlice[frozenSlice.length - 1] ?? currentTrack;

  if (lenses.vibe_freeze) {
    tail = applyVibeFreezeLens(tail, currentTrack);
  }
  if (lenses.harmonic_reorder) {
    tail = reorderTailHarmonically(tail, anchorTrack);
  }
  if (lenses.twin_spin) {
    tail = applyTwinSpinLens(tail);
  }

  return [...head, ...frozenSlice, ...tail];
}

// Stateful session lens manager backed by an immutable `preLensQueueSnapshot`
let activeFlowLenses: FlowLensState = { ...DEFAULT_FLOW_LENS_STATE };
let preLensQueueSnapshot: Track[] | null = null;
let lastLensEmittedQueue: Track[] | null = null;
let lensHiddenTrackIds = new Set<string>();

export function getActiveFlowLenses(): FlowLensState {
  return { ...activeFlowLenses };
}

export function getPreLensQueueSnapshot(): Track[] | null {
  return preLensQueueSnapshot ? [...preLensQueueSnapshot] : null;
}

/**
 * Computes the Longest Increasing Subsequence (LIS) of `ranks` and returns the set of
 * indices in `ranks` belonging to the LIS. Used to distinguish snapshot tracks sitting in
 * the lens's emitted order from snapshot tracks that the user manually dragged/Play-Next'd.
 */
function computeLisIndexSet(ranks: readonly number[]): Set<number> {
  const n = ranks.length;
  if (n === 0) return new Set();
  const dp = new Int32Array(n).fill(1);
  const prev = new Int32Array(n).fill(-1);
  let bestLen = 1;
  let bestEnd = 0;

  for (let i = 1; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (ranks[j] < ranks[i] && dp[j] + 1 > dp[i]) {
        dp[i] = dp[j] + 1;
        prev[i] = j;
      }
    }
    if (dp[i] > bestLen) {
      bestLen = dp[i];
      bestEnd = i;
    }
  }

  const out = new Set<number>();
  let cur = bestEnd;
  while (cur >= 0) {
    out.add(cur);
    cur = prev[cur];
  }
  return out;
}

/**
 * Reconciles `preLensQueueSnapshot` with any live queue mutations that happened while
 * Flow Lenses were active:
 * - Preserves `lockedHead = currentQueue[0..safeActiveIdx]` and `activeIndex = safeActiveIdx`
 *   so already-played tracks are NEVER resurrected into the tail and `currentIndex` never shifts.
 * - Drops tracks that were visible in `lastLensEmittedQueue` and deleted/removed by the user,
 *   while restoring unplayed tracks that were temporarily hidden by `vibe_freeze`.
 * - Preserves newly inserted Play Next tracks at the front of the tail, Infinite Queue /
 *   Add-to-Queue tracks at the end of the tail, and user manual reorders in place.
 */
function reconcilePreLensBaseQueue(
  currentQueue: readonly Track[],
  activeIndex: number
): { baseQueue: Track[]; activeIndex: number } {
  if (currentQueue.length === 0) {
    return { baseQueue: [], activeIndex: -1 };
  }
  const safeActiveIdx = Math.max(0, Math.min(currentQueue.length - 1, activeIndex));
  if (!preLensQueueSnapshot || preLensQueueSnapshot.length === 0) {
    return { baseQueue: [...currentQueue], activeIndex: safeActiveIdx };
  }

  const snapAllIds = new Set(preLensQueueSnapshot.map((t) => t.id));
  if (!currentQueue.some((t) => snapAllIds.has(t.id))) {
    // Completely new session queue replaced the active queue while lenses were on
    return { baseQueue: [...currentQueue], activeIndex: safeActiveIdx };
  }

  const lockedHead = currentQueue.slice(0, safeActiveIdx + 1);
  const currentTail = currentQueue.slice(safeActiveIdx + 1);
  const headIds = new Set(lockedHead.map((t) => t.id));

  const currentTailById = new Map<string, Track>();
  for (const t of currentTail) {
    if (!currentTailById.has(t.id)) {
      currentTailById.set(t.id, t);
    }
  }

  // Detect any snapshot tracks in `currentTail` that the user manually dragged / Play-Next'd
  // relative to `lastLensEmittedQueue`
  const emittedRef = lastLensEmittedQueue ?? preLensQueueSnapshot;
  const emittedRankById = new Map<string, number>();
  emittedRef.forEach((t, idx) => {
    if (!emittedRankById.has(t.id)) emittedRankById.set(t.id, idx);
  });

  const snapInCurrentTail: Array<{ id: string; rank: number }> = [];
  for (const t of currentTail) {
    if (snapAllIds.has(t.id) && emittedRankById.has(t.id)) {
      snapInCurrentTail.push({ id: t.id, rank: emittedRankById.get(t.id)! });
    }
  }
  const lisPositions = computeLisIndexSet(snapInCurrentTail.map((x) => x.rank));
  const userReorderedIds = new Set<string>();
  for (let i = 0; i < snapInCurrentTail.length; i++) {
    if (!lisPositions.has(i)) {
      userReorderedIds.add(snapInCurrentTail[i].id);
    }
  }

  const dontRec = loadDontRecommend();
  const restoredSnapshotTail: Track[] = [];
  const seenRestoredSnapIds = new Set<string>();

  for (const snapTrack of preLensQueueSnapshot) {
    if (seenRestoredSnapIds.has(snapTrack.id)) continue;
    if (headIds.has(snapTrack.id)) continue;
    if (userReorderedIds.has(snapTrack.id)) continue;

    const liveTrack = currentTailById.get(snapTrack.id);
    if (liveTrack) {
      seenRestoredSnapIds.add(snapTrack.id);
      restoredSnapshotTail.push(liveTrack);
    } else if (
      lensHiddenTrackIds.has(snapTrack.id) &&
      !classifyDontRecommendRejection(snapTrack, dontRec) &&
      getDontRecommendPenalty(snapTrack, dontRec) === 0
    ) {
      seenRestoredSnapIds.add(snapTrack.id);
      restoredSnapshotTail.push(snapTrack);
    }
  }

  // Weave user-inserted (Play Next / Add to Queue / Infinite Queue) & user-reordered tracks
  // around the restored snapshot tail
  const visibleUnmovedPositions: number[] = [];
  for (let i = 0; i < currentTail.length; i++) {
    if (seenRestoredSnapIds.has(currentTail[i].id)) {
      visibleUnmovedPositions.push(i);
    }
  }
  const firstUnmovedPos =
    visibleUnmovedPositions.length > 0 ? visibleUnmovedPositions[0] : Infinity;
  const lastUnmovedPos =
    visibleUnmovedPositions.length > 0
      ? visibleUnmovedPositions[visibleUnmovedPositions.length - 1]
      : -1;

  const prefixTracks: Track[] = [];
  const suffixTracks: Track[] = [];
  const afterAnchorMap = new Map<string, Track[]>();
  let lastSeenUnmovedId: string | null = null;
  const consumedRestoredIds = new Set<string>();

  for (let i = 0; i < currentTail.length; i++) {
    const t = currentTail[i];
    if (seenRestoredSnapIds.has(t.id) && !consumedRestoredIds.has(t.id)) {
      consumedRestoredIds.add(t.id);
      lastSeenUnmovedId = t.id;
      continue;
    }
    if (visibleUnmovedPositions.length === 0 || i < firstUnmovedPos) {
      prefixTracks.push(t);
    } else if (i > lastUnmovedPos || !lastSeenUnmovedId) {
      suffixTracks.push(t);
    } else {
      const bucket = afterAnchorMap.get(lastSeenUnmovedId) ?? [];
      bucket.push(t);
      afterAnchorMap.set(lastSeenUnmovedId, bucket);
    }
  }

  const reconciledTail: Track[] = [...prefixTracks];
  for (const st of restoredSnapshotTail) {
    reconciledTail.push(st);
    const attached = afterAnchorMap.get(st.id);
    if (attached) {
      reconciledTail.push(...attached);
    }
  }
  reconciledTail.push(...suffixTracks);

  return {
    baseQueue: [...lockedHead, ...reconciledTail],
    activeIndex: safeActiveIdx,
  };
}

/**
 * Toggles a Flow Lens on/off non-destructively:
 * - Captures an immutable `preLensQueueSnapshot` on first lens activation
 * - Recomputes combined active lenses from reconciled `preLensQueueSnapshot`
 * - Untoggling all lenses restores only still-unplayed snapshot tail tracks while keeping
 *   locked played history (`0..activeIndex`), Play Next / Infinite Queue additions, and deletions
 */
export function toggleFlowLens(
  lensId: FlowLensId,
  currentQueue: readonly Track[],
  activeIndex: number,
  options: FlowLensApplyOptions = {}
): {
  lenses: FlowLensState;
  queue: Track[];
  activeIndex: number;
  restored: boolean;
} {
  const wasActive = hasAnyFlowLensActive(activeFlowLenses);
  const nextLenses: FlowLensState = {
    ...activeFlowLenses,
    [lensId]: !activeFlowLenses[lensId],
  };
  const nowActive = hasAnyFlowLensActive(nextLenses);

  if (!wasActive && nowActive) {
    preLensQueueSnapshot = [...currentQueue];
    lastLensEmittedQueue = [...currentQueue];
    lensHiddenTrackIds = new Set<string>();
  }

  activeFlowLenses = nextLenses;

  if (currentQueue.length === 0) {
    if (!nowActive) {
      preLensQueueSnapshot = null;
      lastLensEmittedQueue = null;
      lensHiddenTrackIds.clear();
    }
    notifyFlowListeners();
    return {
      lenses: { ...activeFlowLenses },
      queue: [],
      activeIndex: -1,
      restored: !nowActive,
    };
  }

  const { baseQueue, activeIndex: baseActiveIdx } = wasActive
    ? reconcilePreLensBaseQueue(currentQueue, activeIndex)
    : {
        baseQueue: [...currentQueue],
        activeIndex: Math.max(0, Math.min(currentQueue.length - 1, activeIndex)),
      };

  if (!nowActive) {
    preLensQueueSnapshot = null;
    lastLensEmittedQueue = null;
    lensHiddenTrackIds.clear();
    notifyFlowListeners();
    return {
      lenses: { ...activeFlowLenses },
      queue: baseQueue,
      activeIndex: baseQueue.length > 0 ? baseActiveIdx : -1,
      restored: true,
    };
  }

  if (wasActive) {
    preLensQueueSnapshot = [...baseQueue];
  }
  const transformed = applyFlowLensesToQueue(baseQueue, baseActiveIdx, nextLenses, options);
  const transformedTailIds = new Set(transformed.slice(baseActiveIdx + 1).map((t) => t.id));
  lensHiddenTrackIds = new Set(
    baseQueue
      .slice(baseActiveIdx + 1)
      .filter((t) => !transformedTailIds.has(t.id))
      .map((t) => t.id)
  );
  lastLensEmittedQueue = [...transformed];

  notifyFlowListeners();
  return {
    lenses: { ...activeFlowLenses },
    queue: transformed,
    activeIndex: transformed.length > 0 ? baseActiveIdx : -1,
    restored: false,
  };
}

export function resetFlowLenses(): Track[] | null {
  const snap = preLensQueueSnapshot ? [...preLensQueueSnapshot] : null;
  activeFlowLenses = { ...DEFAULT_FLOW_LENS_STATE };
  preLensQueueSnapshot = null;
  lastLensEmittedQueue = null;
  lensHiddenTrackIds.clear();
  notifyFlowListeners();
  return snap;
}

