import { APP_VERSION } from "../lib/appFlavor";
import { gamifyPluginRegistry, type GamifyPluginRegistry } from "../lib/pluginRegistry";
import type { Album, Track } from "../types/music";

export const PICARD_TAGGER_PLUGIN_ID = "picard-tagger";

export interface SplitAlbumGroup {
  normalizedTitle: string;
  displayTitle: string;
  albums: Album[];
  tracks: Track[];
  distinctArtists: string[];
  suggestedAlbumArtist: string;
  suggestedCompilation: boolean;
}

const GENERIC_ALBUM_NAMES = new Set([
  "",
  "singles",
  "uploads",
  "unknown album",
  "[unknown album]",
  "standalone recordings",
  "[standalone recordings]",
  "non album tracks",
  "non-album tracks",
  "[non-album tracks]",
  "na",
]);

export function normalizeAlbumKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\s*\((deluxe|expanded|remaster(ed)?|explicit|clean|single|ep)\)\s*/gi, "")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function extractPrimaryArtistName(raw: string): string {
  const cleaned = raw.trim().replace(/\s*-\s*topic$/i, "");
  const parts = cleaned.split(/\s+(?:feat\.?|ft\.?|featuring|with|&|×|x|•|\/)\s+|,\s*/i);
  return (parts[0] || cleaned).trim();
}

/**
 * Scan library albums & tracks to detect multi-artist / collab albums that got split into
 * multiple separate album entries because their ALBUMARTIST tags diverged.
 */
export function detectSplitAlbums(albums: Album[], tracks: Track[]): SplitAlbumGroup[] {
  const albumsByKey = new Map<string, Album[]>();
  for (const alb of albums) {
    const rawLower = (alb.name || "").trim().toLowerCase();
    const key = normalizeAlbumKey(alb.name || "");
    if (!key || GENERIC_ALBUM_NAMES.has(rawLower) || GENERIC_ALBUM_NAMES.has(key)) continue;
    const list = albumsByKey.get(key) ?? [];
    list.push(alb);
    albumsByKey.set(key, list);
  }

  const tracksByAlbumId = new Map<string, Track[]>();
  const tracksByAlbumKey = new Map<string, Track[]>();
  for (const tr of tracks) {
    if (tr.albumId) {
      const list = tracksByAlbumId.get(tr.albumId) ?? [];
      list.push(tr);
      tracksByAlbumId.set(tr.albumId, list);
    }
    const rawLower = (tr.album || "").trim().toLowerCase();
    const key = normalizeAlbumKey(tr.album || "");
    if (key && !GENERIC_ALBUM_NAMES.has(rawLower) && !GENERIC_ALBUM_NAMES.has(key)) {
      const list = tracksByAlbumKey.get(key) ?? [];
      list.push(tr);
      tracksByAlbumKey.set(key, list);
    }
  }

  const groups: SplitAlbumGroup[] = [];

  for (const [normKey, groupAlbums] of albumsByKey.entries()) {
    const distinctArtists = Array.from(
      new Set(groupAlbums.map((a) => (a.artist || "").trim()).filter(Boolean))
    );
    if (groupAlbums.length < 2 || distinctArtists.length < 2) continue;

    // Collect tracks belonging to any of the split album IDs (fallback to normalized album name + matching artist)
    const seenTrackIds = new Set<string>();
    const groupTracks: Track[] = [];
    const groupArtistsLower = new Set(distinctArtists.map((a) => a.toLowerCase()));
    for (const alb of groupAlbums) {
      for (const tr of tracksByAlbumId.get(alb.id) ?? []) {
        if (!seenTrackIds.has(tr.id)) {
          seenTrackIds.add(tr.id);
          groupTracks.push(tr);
        }
      }
    }
    if (groupTracks.length === 0) {
      for (const tr of tracksByAlbumKey.get(normKey) ?? []) {
        const trAA = (tr.albumArtist || tr.artist || "").trim().toLowerCase();
        const trArt = (tr.artist || "").trim().toLowerCase();
        if (
          !seenTrackIds.has(tr.id) &&
          (groupArtistsLower.has(trAA) || groupArtistsLower.has(trArt))
        ) {
          seenTrackIds.add(tr.id);
          groupTracks.push(tr);
        }
      }
    }

    // Suggest unified ALBUMARTIST: dominant primary artist if strictly > 50% (or shared across >= 2 sub-albums),
    // otherwise "Various Artists" (prevents 1-vs-1 ties between unrelated artists like Utsu-P vs JR JR from picking JR JR!).
    const subAlbumPrimaryCounts = new Map<string, number>();
    for (const alb of groupAlbums) {
      const prim = extractPrimaryArtistName(alb.artist || "").toLowerCase();
      if (prim) {
        subAlbumPrimaryCounts.set(prim, (subAlbumPrimaryCounts.get(prim) ?? 0) + 1);
      }
    }
    const artistSources =
      groupTracks.length > 0
        ? groupTracks.map((t) => extractPrimaryArtistName(t.albumArtist || t.artist || ""))
        : distinctArtists.map((a) => extractPrimaryArtistName(a));
    const counts = new Map<string, { count: number; label: string; key: string }>();
    for (const name of artistSources) {
      if (!name) continue;
      const k = name.toLowerCase();
      const prev = counts.get(k);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(k, { count: 1, label: name, key: k });
      }
    }

    let suggestedAlbumArtist = "Various Artists";
    let suggestedCompilation = true;
    const total = Math.max(1, artistSources.filter(Boolean).length);
    const ranked = Array.from(counts.values()).sort((a, b) => b.count - a.count);
    const top = ranked[0];
    const sharedAcrossSubAlbums = top ? (subAlbumPrimaryCounts.get(top.key) ?? 0) >= 2 : false;
    if (top && (top.count * 2 > total || (top.count * 2 >= total && sharedAcrossSubAlbums))) {
      suggestedAlbumArtist = top.label;
      suggestedCompilation = suggestedAlbumArtist.toLowerCase() === "various artists";
    }

    groups.push({
      normalizedTitle: normKey,
      displayTitle: groupAlbums[0].name,
      albums: groupAlbums,
      tracks: groupTracks,
      distinctArtists,
      suggestedAlbumArtist,
      suggestedCompilation,
    });
  }

  return groups.sort((a, b) => b.albums.length - a.albums.length || a.displayTitle.localeCompare(b.displayTitle));
}

/**
 * Built-in Picard-style Tag Studio plugin.
 * Enabled by default (`defaultEnabled: true`) and toggleable in Settings -> Plugins.
 */
export function registerPicardTaggerPlugin(
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return registry.registerPlugin({
    id: PICARD_TAGGER_PLUGIN_ID,
    name: "Tag Studio (Picard)",
    version: APP_VERSION,
    author: "Gamify",
    description:
      "MusicBrainz Picard-style album matcher, split multi-artist album unifier, and batch BPM/genre tagger",
    defaultEnabled: true,
    builtin: true,
    source: "builtin",
    permissions: ["ui-slots", "companion-proxy"],
    navTabId: "tagger",
    iconName: "Tag",
    onActivate(api) {
      api.registerUiSlot({
        id: "picard-tagger-nav",
        slot: "sidebar-nav",
        label: "Tag Studio",
        order: 82,
        navTabId: "tagger",
        iconName: "Tag",
        description: "Unify split multi-artist albums, match MusicBrainz/Apple releases, and batch-tag BPM & genres",
        badge: "Picard",
      });
    },
  });
}
