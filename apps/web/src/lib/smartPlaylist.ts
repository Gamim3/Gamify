import type { Track } from "../types/music";
import { camelotCompatibility, inferCamelotKey } from "./deepMixEngine";
import {
  detectTrackLanguage,
  estimateTrackEnergy,
  extractTrackTags,
} from "./smartQueueEngine";

export type SmartRuleField =
  | "bpm"
  | "year"
  | "codec"
  | "rating"
  | "plays"
  | "genre"
  | "durationSecs"
  | "starred"
  | "offline"
  | "artist"
  | "title"
  | "album"
  // Smart Playlists v2 fields
  | "created"
  | "lastPlayed"
  | "starredAt"
  | "mood"
  | "mirEnergy"
  | "camelotKey"
  | "language"
  | "bitDepth";

export type SmartRuleOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "not_contains"
  // Smart Playlists v2 operators
  | "inLastDays"
  | "notInLastDays"
  | "harmonic_compatible";

export interface SmartRule {
  id: string;
  field: SmartRuleField;
  operator: SmartRuleOperator;
  value: string;
}

export type SmartGroupOperator = "AND" | "OR";

export interface SmartRuleGroup {
  id: string;
  operator: SmartGroupOperator;
  rules: SmartRule[];
  groups: SmartRuleGroup[];
}

export type SmartPlaylistRuleSet = SmartRuleGroup;

export type SmartSortField =
  | "plays"
  | "rating"
  | "year"
  | "bpm"
  | "title"
  | "durationSecs"
  | "random";

export interface SmartPlaylistDefinition {
  id: string;
  name: string;
  description?: string;
  match: "all" | "any";
  rules: SmartRule[];
  /** Smart Playlists v2 recursive AND/OR rule tree (seamless v1 fallback when absent). */
  rootGroup?: SmartRuleGroup;
  sortBy: SmartSortField;
  sortDir: "asc" | "desc";
  limit: number;
  updatedAt: number;
}

export const SMART_PLAYLIST_STORAGE_KEY = "emify_smart_playlists_v1";

export const SMART_PLAYLIST_PRESETS: Omit<SmartPlaylistDefinition, "id" | "updatedAt">[] = [
  {
    name: "High-BPM Workout",
    description: "Energetic tracks 125+ BPM",
    match: "all",
    rules: [{ id: "r1", field: "bpm", operator: "gte", value: "125" }],
    sortBy: "bpm",
    sortDir: "desc",
    limit: 50,
  },
  {
    name: "Lossless Favorites",
    description: "Starred FLAC tracks in your library",
    match: "all",
    rules: [
      { id: "r1", field: "codec", operator: "contains", value: "flac" },
      { id: "r2", field: "starred", operator: "eq", value: "true" },
    ],
    sortBy: "rating",
    sortDir: "desc",
    limit: 100,
  },
  {
    name: "Unplayed Gems",
    description: "Zero-play tracks waiting to be discovered",
    match: "all",
    rules: [{ id: "r1", field: "plays", operator: "eq", value: "0" }],
    sortBy: "random",
    sortDir: "desc",
    limit: 40,
  },
  {
    name: "Hi-Res Night Drift",
    description: "24-bit mellow or harmonic late-night cuts added recently",
    match: "all",
    rules: [],
    rootGroup: {
      id: "grp-root-hires",
      operator: "AND",
      rules: [
        { id: "r-bits", field: "bitDepth", operator: "gte", value: "24" },
        { id: "r-energy", field: "mirEnergy", operator: "lte", value: "58" },
      ],
      groups: [
        {
          id: "grp-sub-1",
          operator: "OR",
          rules: [
            { id: "r-recent", field: "created", operator: "inLastDays", value: "90" },
            { id: "r-starred", field: "starred", operator: "eq", value: "true" },
          ],
          groups: [],
        },
      ],
    },
    sortBy: "rating",
    sortDir: "desc",
    limit: 60,
  },
];

function coerceRuleValue(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "";
  return String(raw);
}

function normalizeSmartRule(raw: Partial<SmartRule> | null | undefined, idx: number): SmartRule | null {
  if (!raw || typeof raw !== "object" || typeof raw.field !== "string") return null;
  return {
    id:
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : `rule-${idx + 1}-${Math.random().toString(36).slice(2, 6)}`,
    field: raw.field as SmartRuleField,
    operator: (typeof raw.operator === "string" ? raw.operator : "eq") as SmartRuleOperator,
    value: coerceRuleValue(raw.value),
  };
}

/**
 * Seamlessly migrates a v1 flat `{ match, rules }` Smart Playlist definition
 * into a v2 recursive `SmartRuleGroup`. Preserves existing `rootGroup` if present,
 * falling back to legacy `rules` if `rootGroup` is missing or empty while `rules` is populated.
 */
export function migrateSmartPlaylistToRuleGroup(
  def: Pick<SmartPlaylistDefinition, "match" | "rules" | "rootGroup">
): SmartRuleGroup {
  const legacyRules = Array.isArray(def.rules)
    ? def.rules
        .map((r, i) => normalizeSmartRule(r, i))
        .filter((r): r is SmartRule => r !== null)
    : [];

  if (def.rootGroup && typeof def.rootGroup === "object") {
    const normalizedRoot = normalizeRuleGroup(def.rootGroup);
    const hasRootContent =
      normalizedRoot.rules.length > 0 || normalizedRoot.groups.length > 0;
    if (hasRootContent || legacyRules.length === 0) {
      return normalizedRoot;
    }
  }

  return {
    id: "grp-root",
    operator: def.match === "any" ? "OR" : "AND",
    rules: legacyRules,
    groups: [],
  };
}

function normalizeRuleGroup(raw: SmartRuleGroup): SmartRuleGroup {
  return {
    id:
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : `grp-${Math.random().toString(36).slice(2, 7)}`,
    operator: raw.operator === "OR" ? "OR" : "AND",
    rules: Array.isArray(raw.rules)
      ? raw.rules
          .map((r, i) => normalizeSmartRule(r, i))
          .filter((r): r is SmartRule => r !== null)
      : [],
    groups: Array.isArray(raw.groups) ? raw.groups.map(normalizeRuleGroup) : [],
  };
}

/**
 * Normalizes a track timestamp from ISO-8601 strings, numeric strings, epoch seconds (`< 1e12`),
 * or epoch milliseconds into epoch milliseconds.
 */
export function parseTrackTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e12 ? num * 1000 : num;
      }
      return null;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function evaluateRelativeDateRule(
  track: Track,
  field: "created" | "lastPlayed" | "starredAt",
  operator: SmartRuleOperator,
  rawVal: string,
  nowMs: number
): boolean {
  const days = Number(rawVal);
  if (!Number.isFinite(days) || days < 0) return true;
  const windowMs = days * 86_400_000;

  const ext = track as Track & {
    created?: unknown;
    played?: unknown;
    starredAt?: unknown;
  };

  let ts: number | null = null;
  if (field === "created") {
    ts = parseTrackTimestampMs(track.dateAdded ?? ext.created);
  } else if (field === "lastPlayed") {
    ts = parseTrackTimestampMs(track.lastPlayed ?? ext.played);
  } else {
    const rawStarredField = (track as unknown as { starred?: unknown }).starred;
    const directStarredTs =
      parseTrackTimestampMs(ext.starredAt) ??
      (typeof rawStarredField === "string" || typeof rawStarredField === "number"
        ? parseTrackTimestampMs(rawStarredField)
        : null);
    ts =
      directStarredTs ??
      (track.starred ? parseTrackTimestampMs(track.dateAdded ?? ext.created) : null);
  }

  // Allow up to 60s of server/client clock skew while rejecting far-future bogus dates
  const ageMs = ts !== null ? nowMs - ts : Infinity;
  const isWithin = ts !== null && ageMs >= -60_000 && ageMs <= windowMs;
  if (operator === "notInLastDays") {
    return !isWithin;
  }
  return isWithin;
}

function evaluateSingleRule(rule: SmartRule, track: Track, nowMs: number): boolean {
  const rawVal = coerceRuleValue(rule.value).trim();
  const lowerVal = rawVal.toLowerCase();

  switch (rule.field) {
    case "bpm":
    case "year":
    case "rating":
    case "plays":
    case "durationSecs":
    case "mirEnergy":
    case "bitDepth": {
      const target = Number(rawVal);
      if (!Number.isFinite(target)) return true;
      const actual = Number(
        rule.field === "bpm"
          ? track.bpm ?? 0
          : rule.field === "year"
            ? track.year ?? 0
            : rule.field === "rating"
              ? track.rating ?? 0
              : rule.field === "plays"
                ? track.plays ?? 0
                : rule.field === "mirEnergy"
                  ? estimateTrackEnergy(track)
                  : rule.field === "bitDepth"
                    ? track.bitDepth ?? 0
                    : track.durationSecs ?? 0
      );
      switch (rule.operator) {
        case "eq":
          return actual === target;
        case "neq":
          return actual !== target;
        case "gt":
          return actual > target;
        case "gte":
          return actual >= target;
        case "lt":
          return actual < target;
        case "lte":
          return actual <= target;
        default:
          return actual === target;
      }
    }
    case "created":
    case "lastPlayed":
    case "starredAt": {
      return evaluateRelativeDateRule(track, rule.field, rule.operator, rawVal, nowMs);
    }
    case "camelotKey": {
      const targetKey = rawVal.toUpperCase();
      const actualKey = inferCamelotKey(track).toUpperCase();
      if (rule.operator === "harmonic_compatible") {
        const compat = camelotCompatibility(targetKey, actualKey);
        return compat === "exact" || compat === "adjacent" || compat === "relative";
      }
      if (rule.operator === "neq") return actualKey !== targetKey;
      if (rule.operator === "contains") return actualKey.includes(targetKey);
      if (rule.operator === "not_contains") return !actualKey.includes(targetKey);
      return actualKey === targetKey;
    }
    case "mood": {
      const tags = extractTrackTags(track);
      const moodList = [
        ...(track.mood ? [track.mood.toLowerCase()] : []),
        ...(track.moods ?? []).map((m) => m.toLowerCase()),
        ...Array.from(tags.moods),
      ];
      switch (rule.operator) {
        case "eq":
          return moodList.some((m) => m === lowerVal);
        case "neq":
          return !moodList.some((m) => m === lowerVal);
        case "not_contains":
          return !moodList.some((m) => m.includes(lowerVal));
        case "contains":
        default:
          return moodList.some((m) => m.includes(lowerVal));
      }
    }
    case "language": {
      const actual = (track.language?.trim() || detectTrackLanguage(track)).toLowerCase();
      switch (rule.operator) {
        case "neq":
          return actual !== lowerVal;
        case "not_contains":
          return !actual.includes(lowerVal);
        case "contains":
          return actual.includes(lowerVal);
        case "eq":
        default:
          return actual === lowerVal;
      }
    }
    case "starred": {
      const want = lowerVal === "true" || lowerVal === "1" || lowerVal === "yes";
      const actual = Boolean(track.starred);
      return rule.operator === "neq" ? actual !== want : actual === want;
    }
    case "offline": {
      const want = lowerVal === "true" || lowerVal === "1" || lowerVal === "yes";
      const actual = track.source === "downloaded" || track.source === "local_private";
      return rule.operator === "neq" ? actual !== want : actual === want;
    }
    case "codec":
    case "genre":
    case "artist":
    case "title":
    case "album": {
      const actual = String(
        rule.field === "codec"
          ? track.suffix ?? ""
          : rule.field === "genre"
            ? [track.genre ?? "", ...(track.genres ?? [])].join(" ")
            : rule.field === "artist"
              ? track.artist ?? ""
              : rule.field === "title"
                ? track.title ?? ""
                : track.album ?? ""
      ).toLowerCase();
      switch (rule.operator) {
        case "eq":
          return rule.field === "genre"
            ? (track.genre ?? "").trim().toLowerCase() === lowerVal ||
                (track.genres ?? []).some((g) => g.trim().toLowerCase() === lowerVal)
            : actual === lowerVal;
        case "neq":
          return rule.field === "genre"
            ? (track.genre ?? "").trim().toLowerCase() !== lowerVal &&
                !(track.genres ?? []).some((g) => g.trim().toLowerCase() === lowerVal)
            : actual !== lowerVal;
        case "not_contains":
          return !actual.includes(lowerVal);
        case "contains":
        default:
          return actual.includes(lowerVal);
      }
    }
  }
}

function hasAnyValidCondition(group: SmartRuleGroup): boolean {
  if (group.rules.some((r) => coerceRuleValue(r.value).trim() !== "")) return true;
  return group.groups.some(hasAnyValidCondition);
}

/**
 * Recursively evaluates a v2 `SmartRuleGroup` (`AND` / `OR` tree) against a single track.
 */
export function evaluateRuleGroup(
  group: SmartRuleGroup,
  track: Track,
  nowMs = Date.now()
): boolean {
  const activeRules = group.rules.filter((r) => coerceRuleValue(r.value).trim() !== "");
  const activeGroups = group.groups.filter(hasAnyValidCondition);

  if (activeRules.length === 0 && activeGroups.length === 0) {
    return true;
  }

  if (group.operator === "OR") {
    return (
      activeRules.some((r) => evaluateSingleRule(r, track, nowMs)) ||
      activeGroups.some((g) => evaluateRuleGroup(g, track, nowMs))
    );
  }

  return (
    activeRules.every((r) => evaluateSingleRule(r, track, nowMs)) &&
    activeGroups.every((g) => evaluateRuleGroup(g, track, nowMs))
  );
}

export function evaluateSmartPlaylist(
  def: SmartPlaylistDefinition,
  tracks: Track[],
  options?: { nowMs?: number }
): Track[] {
  const nowMs = options?.nowMs ?? Date.now();
  const rootGroup = migrateSmartPlaylistToRuleGroup(def);
  let matched = !hasAnyValidCondition(rootGroup)
    ? [...tracks]
    : tracks.filter((track) => evaluateRuleGroup(rootGroup, track, nowMs));

  const dir = def.sortDir === "asc" ? 1 : -1;
  if (def.sortBy === "random") {
    // Deterministic Fisher-Yates seeded by playlist ID so preview doesn't jitter on every keystroke
    let seed = 0x1337;
    for (let i = 0; i < def.id.length; i++) {
      seed = (Math.imul(seed, 31) + def.id.charCodeAt(i)) >>> 0;
    }
    for (let i = matched.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [matched[i], matched[j]] = [matched[j], matched[i]];
    }
  } else {
    matched.sort((a, b) => {
      switch (def.sortBy) {
        case "plays":
          return ((a.plays ?? 0) - (b.plays ?? 0)) * dir;
        case "rating":
          return ((a.rating ?? 0) - (b.rating ?? 0)) * dir;
        case "year":
          return ((a.year ?? 0) - (b.year ?? 0)) * dir;
        case "bpm":
          return ((a.bpm ?? 0) - (b.bpm ?? 0)) * dir;
        case "durationSecs":
          return ((a.durationSecs ?? 0) - (b.durationSecs ?? 0)) * dir;
        case "title":
        default:
          return a.title.localeCompare(b.title) * dir;
      }
    });
  }

  if (Number.isFinite(def.limit) && def.limit > 0) {
    matched = matched.slice(0, Math.floor(def.limit));
  }
  return matched;
}

/**
 * Exports a Gamify Smart Playlist (v1 or v2 recursive groups) into Navidrome's native `.nsp` JSON format.
 */
export function exportToNavidromeNsp(def: SmartPlaylistDefinition): string {
  const opMap: Record<SmartRuleOperator, string> = {
    eq: "is",
    neq: "isNot",
    gt: "gt",
    gte: "gt",
    lt: "lt",
    lte: "lt",
    contains: "contains",
    not_contains: "notContains",
    inLastDays: "inTheLast",
    notInLastDays: "notInTheLast",
    harmonic_compatible: "is",
  };
  const fieldMap: Record<SmartRuleField, string> = {
    bpm: "bpm",
    year: "year",
    codec: "filetype",
    rating: "rating",
    plays: "playCount",
    genre: "genre",
    durationSecs: "duration",
    starred: "loved",
    offline: "filepath",
    artist: "artist",
    title: "title",
    album: "album",
    created: "dateAdded",
    lastPlayed: "lastPlayed",
    starredAt: "dateLoved",
    mood: "mood",
    mirEnergy: "energy",
    camelotKey: "key",
    language: "language",
    bitDepth: "bitDepth",
  };

  const serializeRule = (r: SmartRule) => {
    const nspOp = opMap[r.operator] ?? "is";
    const nspField = fieldMap[r.field] ?? r.field;
    const numeric = [
      "bpm",
      "year",
      "rating",
      "plays",
      "durationSecs",
      "mirEnergy",
      "bitDepth",
      "created",
      "lastPlayed",
      "starredAt",
    ].includes(r.field);
    const boolField = r.field === "starred" || r.field === "offline";
    let parsedVal: string | number | boolean = r.value.trim();
    if (numeric) {
      const n = Number(r.value);
      parsedVal = Number.isFinite(n)
        ? r.operator === "gte"
          ? n - 1
          : r.operator === "lte"
            ? n + 1
            : n
        : 0;
    } else if (boolField) {
      parsedVal = r.value.trim().toLowerCase() === "true";
    }
    return { [nspOp]: { [nspField]: parsedVal } };
  };

  const serializeGroup = (group: SmartRuleGroup): Record<string, unknown> => {
    const key = group.operator === "OR" ? "any" : "all";
    const items: Record<string, unknown>[] = [
      ...group.rules.filter((r) => coerceRuleValue(r.value).trim() !== "").map(serializeRule),
      ...group.groups.filter(hasAnyValidCondition).map(serializeGroup),
    ];
    return { [key]: items };
  };

  const root = migrateSmartPlaylistToRuleGroup(def);
  const rootSerialized = serializeGroup(root);
  const payload = {
    name: def.name,
    comment: def.description || "Created with Gamify Smart Playlist Builder",
    ...rootSerialized,
    sort:
      def.sortBy === "plays"
        ? "playCount"
        : def.sortBy === "durationSecs"
          ? "duration"
          : def.sortBy,
    order: def.sortDir,
    limit: def.limit > 0 ? def.limit : 100,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Normalizes a v1 or v2 Smart Playlist definition from `localStorage` or Companion SQLite
 * (`{ id, name, definitionJson, updatedAtMs }` or direct JSON) without losing any rules.
 */
export function normalizeSmartPlaylistDefinition(raw: unknown): SmartPlaylistDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;

  let defObj: Record<string, unknown> = record;
  if (record.definitionJson !== undefined) {
    if (typeof record.definitionJson === "string") {
      try {
        const parsedInner = JSON.parse(record.definitionJson) as unknown;
        if (parsedInner && typeof parsedInner === "object") {
          defObj = { ...(parsedInner as Record<string, unknown>) };
        }
      } catch {
        return null;
      }
    } else if (record.definitionJson && typeof record.definitionJson === "object") {
      defObj = { ...(record.definitionJson as Record<string, unknown>) };
    }
  }

  const id =
    (typeof record.id === "string" && record.id.trim()) ||
    (typeof defObj.id === "string" && defObj.id.trim()) ||
    "";
  if (!id) return null;

  const name =
    (typeof record.name === "string" && record.name.trim()) ||
    (typeof defObj.name === "string" && defObj.name.trim()) ||
    "Untitled Smart Playlist";

  const match: "all" | "any" =
    defObj.match === "any" ||
    (defObj.rootGroup &&
      typeof defObj.rootGroup === "object" &&
      (defObj.rootGroup as { operator?: unknown }).operator === "OR")
      ? "any"
      : "all";

  const rawRules = Array.isArray(defObj.rules)
    ? defObj.rules
        .map((r, i) => normalizeSmartRule(r as Partial<SmartRule>, i))
        .filter((r): r is SmartRule => r !== null)
    : [];

  const rootGroup = migrateSmartPlaylistToRuleGroup({
    match,
    rules: rawRules,
    rootGroup:
      defObj.rootGroup && typeof defObj.rootGroup === "object"
        ? (defObj.rootGroup as SmartRuleGroup)
        : undefined,
  });

  const validSorts: ReadonlySet<SmartSortField> = new Set([
    "plays",
    "rating",
    "year",
    "bpm",
    "title",
    "durationSecs",
    "random",
  ]);
  const sortBy: SmartSortField =
    typeof defObj.sortBy === "string" && validSorts.has(defObj.sortBy as SmartSortField)
      ? (defObj.sortBy as SmartSortField)
      : "plays";
  const sortDir: "asc" | "desc" = defObj.sortDir === "asc" ? "asc" : "desc";
  const rawLimit = Number(defObj.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 50;
  const rawUpdated = record.updatedAtMs ?? defObj.updatedAt ?? record.updatedAt;
  const updatedAt = parseTrackTimestampMs(rawUpdated) ?? Date.now();

  return {
    id,
    name,
    ...(typeof defObj.description === "string" && defObj.description.trim()
      ? { description: defObj.description.trim() }
      : {}),
    match: rootGroup.operator === "OR" ? "any" : "all",
    rules: rawRules.length > 0 && rootGroup.groups.length === 0 ? rootGroup.rules : rootGroup.rules,
    ...(defObj.rootGroup || rootGroup.groups.length > 0 ? { rootGroup } : {}),
    sortBy,
    sortDir,
    limit,
    updatedAt,
  };
}

export function loadLocalSmartPlaylists(): SmartPlaylistDefinition[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SMART_PLAYLIST_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeSmartPlaylistDefinition)
      .filter((item): item is SmartPlaylistDefinition => item !== null);
  } catch {
    return [];
  }
}

export function saveLocalSmartPlaylists(playlists: SmartPlaylistDefinition[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SMART_PLAYLIST_STORAGE_KEY, JSON.stringify(playlists));
  } catch {
    // ignore quota errors
  }
}
