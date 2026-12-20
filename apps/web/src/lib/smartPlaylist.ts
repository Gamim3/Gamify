import type { Track } from "../types/music";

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
  | "album";

export type SmartRuleOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "not_contains";

export interface SmartRule {
  id: string;
  field: SmartRuleField;
  operator: SmartRuleOperator;
  value: string;
}

export type SmartSortField = "plays" | "rating" | "year" | "bpm" | "title" | "durationSecs" | "random";

export interface SmartPlaylistDefinition {
  id: string;
  name: string;
  description?: string;
  match: "all" | "any";
  rules: SmartRule[];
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
];

function evaluateSingleRule(rule: SmartRule, track: Track): boolean {
  const rawVal = rule.value.trim();
  const lowerVal = rawVal.toLowerCase();

  switch (rule.field) {
    case "bpm":
    case "year":
    case "rating":
    case "plays":
    case "durationSecs": {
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
            ? track.genre ?? ""
            : rule.field === "artist"
              ? track.artist ?? ""
              : rule.field === "title"
                ? track.title ?? ""
                : track.album ?? ""
      ).toLowerCase();
      switch (rule.operator) {
        case "eq":
          return actual === lowerVal;
        case "neq":
          return actual !== lowerVal;
        case "not_contains":
          return !actual.includes(lowerVal);
        case "contains":
        default:
          return actual.includes(lowerVal);
      }
    }
  }
}

export function evaluateSmartPlaylist(
  def: SmartPlaylistDefinition,
  tracks: Track[]
): Track[] {
  const validRules = def.rules.filter((r) => r.value.trim() !== "");
  let matched =
    validRules.length === 0
      ? [...tracks]
      : tracks.filter((track) =>
          def.match === "all"
            ? validRules.every((rule) => evaluateSingleRule(rule, track))
            : validRules.some((rule) => evaluateSingleRule(rule, track))
        );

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
 * Exports a Gamify Smart Playlist into Navidrome's native `.nsp` JSON format.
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
  };

  const conditions = def.rules
    .filter((r) => r.value.trim() !== "")
    .map((r) => {
      const nspOp = opMap[r.operator] ?? "is";
      const nspField = fieldMap[r.field] ?? r.field;
      const numeric = ["bpm", "year", "rating", "plays", "durationSecs"].includes(r.field);
      const boolField = r.field === "starred" || r.field === "offline";
      let parsedVal: string | number | boolean = r.value.trim();
      if (numeric) {
        const n = Number(r.value);
        parsedVal = Number.isFinite(n) ? (r.operator === "gte" ? n - 1 : r.operator === "lte" ? n + 1 : n) : 0;
      } else if (boolField) {
        parsedVal = r.value.trim().toLowerCase() === "true";
      }
      return { [nspOp]: { [nspField]: parsedVal } };
    });

  const payload = {
    name: def.name,
    comment: def.description || "Created with Gamify Smart Playlist Builder",
    [def.match]: conditions,
    sort: def.sortBy === "plays" ? "playCount" : def.sortBy === "durationSecs" ? "duration" : def.sortBy,
    order: def.sortDir,
    limit: def.limit > 0 ? def.limit : 100,
  };
  return JSON.stringify(payload, null, 2);
}

export function loadLocalSmartPlaylists(): SmartPlaylistDefinition[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SMART_PLAYLIST_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SmartPlaylistDefinition[]) : [];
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
