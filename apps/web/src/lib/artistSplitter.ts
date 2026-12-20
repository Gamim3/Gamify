import type { ArtistSummary, Track } from "../types/music";

export interface ResolvedArtistCredit {
  name: string;
  id?: string;
}

/**
 * Compound band/artist names containing `,`, `/`, `&`, `+`, or `and` that must NEVER be split.
 */
const COMPOUND_ARTIST_ALLOWLIST = new Set([
  "tyler, the creator",
  "earth, wind & fire",
  "earth, wind and fire",
  "ac/dc",
  "simon & garfunkel",
  "simon and garfunkel",
  "florence + the machine",
  "florence and the machine",
  "above & beyond",
  "crosby, stills & nash",
  "crosby, stills, nash & young",
  "peter, bjorn and john",
  "mumford & sons",
  "hall & oates",
  "daryl hall & john oates",
  "of monsters and men",
  "tears for fears",
  "panic! at the disco",
  "foster the people",
  "coheed and cambria",
  "emerson, lake & palmer",
  "blood, sweat & tears",
  "kool & the gang",
  "sly & the family stone",
  "echo & the bunnymen",
  "siouxsie and the banshees",
  "tom petty and the heartbreakers",
  "nick cave & the bad seeds",
  "nick cave and the bad seeds",
  "king gizzard & the lizard wizard",
  "king gizzard and the lizard wizard",
  "black country, new road",
  "kero kero bonito",
  "lovejoy",
  "twenty one pilots",
  "half·alive",
  "half•alive",
  "the mamas & the papas",
  "brooks & dunn",
  "chvrches",
  "o/s",
]);

export function isCompoundBandName(name: string): boolean {
  const norm = name.trim().toLowerCase().replace(/\s+/g, " ");
  return COMPOUND_ARTIST_ALLOWLIST.has(norm);
}

/**
 * Splits a raw multi-artist string (handling `,`, `/`, `|`, `;`, `feat.`, `ft.`, `featuring`, `×`, `vs.`)
 * while strictly protecting known compound band names like "Tyler, The Creator" or "AC/DC".
 */
export function splitArtistString(raw: string | undefined | null): string[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return [];
  if (isCompoundBandName(trimmed)) return [trimmed];

  // Protect allowlisted names temporarily if they appear inside a collab string
  // e.g. "Tyler, The Creator feat. Kali Uchis"
  const placeholders = new Map<string, string>();
  let working = trimmed;
  let tokenIdx = 0;
  for (const band of COMPOUND_ARTIST_ALLOWLIST) {
    const escaped = band.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "ig");
    if (re.test(working)) {
      working = working.replace(re, (match) => {
        const key = `__BAND_${tokenIdx++}__`;
        placeholders.set(key, match);
        return key;
      });
    }
  }

  // Split on standard multi-artist delimiters:
  // `;`, `|`, `/`, `, ` (comma + space), ` feat. `, ` ft. `, ` featuring `, ` × `, ` vs. `
  const parts = working
    .split(
      /\s*(?:;|\||\s\/\s|(?<![A-Z])\/(?![A-Z])|,\s+|\s+(?:feat\.?|ft\.?|featuring|with|×|vs\.?)\s+)\s*/i
    )
    .map((p) => {
      let restored = p.trim();
      for (const [k, v] of placeholders.entries()) {
        restored = restored.replace(k, v);
      }
      return restored.replace(/^[\s,;/|]+|[\s,;/|]+$/g, "").trim();
    })
    .filter(Boolean);

  // Deduplicate case-insensitively preserving first casing
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of parts) {
    const low = p.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      unique.push(p);
    }
  }
  return unique.length > 0 ? unique : [trimmed];
}

/**
 * Resolves individual artist credits for a track:
 * 1. Authoritative OpenSubsonic `track.artists` array if > 1 artist or non-combined
 * 2. OpenSubsonic `track.contributors` (performers / artists) if available
 * 3. Smart separator parser (`splitArtistString`) on `track.artist`
 */
export function resolveTrackArtists(track: Track | null | undefined): ResolvedArtistCredit[] {
  if (!track) return [];

  const ext = track as Track & {
    artists?: Array<{ id?: string; name?: string }>;
    contributors?: Array<{ role?: string; artist?: { id?: string; name?: string } }>;
  };

  // Tier 1: Structured OpenSubsonic `artists` array
  if (Array.isArray(ext.artists) && ext.artists.length > 1) {
    const valid = ext.artists
      .filter((a) => typeof a?.name === "string" && a.name.trim().length > 0)
      .map((a) => ({ name: a.name!.trim(), id: a.id }));
    if (valid.length > 1) return valid;
  }

  // Tier 2: Structured performers from `contributors`
  if (Array.isArray(ext.contributors) && ext.contributors.length > 0) {
    const performers: ResolvedArtistCredit[] = [];
    const seen = new Set<string>();
    for (const c of ext.contributors) {
      const role = (c?.role ?? "").toLowerCase();
      if (role && !/(artist|performer|vocal|feat|main)/.test(role)) continue;
      const name = c?.artist?.name?.trim();
      if (!name) continue;
      const low = name.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        performers.push({ name, id: c.artist?.id });
      }
    }
    if (performers.length > 1) return performers;
  }

  // Tier 3: Smart separator splitting on `track.artist`
  const split = splitArtistString(track.artist);
  if (split.length === 1) {
    return [{ name: split[0], id: track.artistId }];
  }
  return split.map((name, idx) => ({
    name,
    id: idx === 0 && split[0].toLowerCase() === (track.artist || "").trim().toLowerCase()
      ? track.artistId
      : undefined,
  }));
}

export interface CombinedMultiArtistGroup {
  rawArtist: string;
  proposedArtists: string[];
  trackIds: string[];
  sampleTitles: string[];
}

/**
 * Scans library tracks & artist summaries for combined multi-artist strings
 * like "NAOKI, Arc System Works", "Artist A / Artist B", or "A | B".
 */
export function detectCombinedMultiArtists(
  tracks: Track[],
  artists?: ArtistSummary[]
): CombinedMultiArtistGroup[] {
  const byRaw = new Map<string, CombinedMultiArtistGroup>();

  for (const t of tracks) {
    const raw = (t.artist || "").trim();
    if (!raw) continue;
    const resolved = resolveTrackArtists(t).map((a) => a.name);
    if (resolved.length <= 1) continue;

    const key = raw.toLowerCase();
    const existing = byRaw.get(key);
    if (existing) {
      existing.trackIds.push(t.id);
      if (existing.sampleTitles.length < 3) existing.sampleTitles.push(t.title);
    } else {
      byRaw.set(key, {
        rawArtist: raw,
        proposedArtists: resolved,
        trackIds: [t.id],
        sampleTitles: [t.title],
      });
    }
  }

  // Also include combined artist summaries even if their tracks aren't all loaded in memory
  if (Array.isArray(artists)) {
    for (const ar of artists) {
      const raw = (ar.name || "").trim();
      if (!raw) continue;
      const key = raw.toLowerCase();
      if (byRaw.has(key)) continue;
      const split = splitArtistString(raw);
      if (split.length > 1) {
        byRaw.set(key, {
          rawArtist: raw,
          proposedArtists: split,
          trackIds: [],
          sampleTitles: [],
        });
      }
    }
  }

  return Array.from(byRaw.values()).sort((a, b) => b.trackIds.length - a.trackIds.length);
}
