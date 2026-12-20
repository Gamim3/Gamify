import { useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  Disc3,
  EyeOff,
  GitMerge,
  HeartPulse,
  Image as ImageIcon,
  ImageOff,
  Loader2,
  Music2,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Tag,
  Users,
  Wand2,
  X,
} from "lucide-react";
import type { ForensicsResponse } from "../components/TrackInspectorModal";
import {
  detectDuplicateArtists,
  loadIgnoredDuplicateArtists,
  mergeMultiAlbumsRemote,
  picardAlbumLookupRemote,
  saveIgnoredDuplicateArtists,
  tagTracksRemote,
  writeTrackTagsRemote,
  type DuplicateArtistGroup,
  type PicardReleaseCandidate,
  type WriteTrackTagsItem,
} from "../lib/libraryTools";
import { detectSplitAlbums, type SplitAlbumGroup } from "../plugins/picardTaggerPlugin";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import {
  detectCombinedMultiArtists,
  type CombinedMultiArtistGroup,
} from "../lib/artistSplitter";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, MoodFilter, Track } from "../types/music";

type StudioTab = "split" | "artists" | "multi_artist" | "picard" | "batch" | "health";
export type TagSyncStage = "idle" | "writing" | "scanning" | "done";

export interface OptimisticTagPatch {
  path?: string;
  trackId?: string;
  albumId?: string;
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  mood?: Exclude<MoodFilter, "All">;
  bpm?: number;
  year?: number;
}

export interface WaitForScanOptions {
  initialDelayMs?: number;
  pollIntervalMs?: number;
  getScanStatus?: () => Promise<{ scanning: boolean; count?: number }>;
  onStage?: (stage: "scanning" | "resyncing" | "done") => void;
}

export async function waitForNavidromeScanAndResync(
  resyncLibrary: (opts?: { fullScan?: boolean; triggerServerScan?: boolean }) => Promise<void>,
  maxWaitMs = 12_000,
  options?: WaitForScanOptions
): Promise<{ timedOut: boolean; polls: number }> {
  const initialDelayMs = options?.initialDelayMs ?? 600;
  const pollIntervalMs = options?.pollIntervalMs ?? 800;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const getScanStatus =
    options?.getScanStatus ??
    (() => {
      const client = getActiveSubsonicClient();
      if (!client) return Promise.resolve({ scanning: false });
      return client.getScanStatus();
    });

  options?.onStage?.("scanning");

  const deadline = Date.now() + maxWaitMs;
  if (initialDelayMs > 0) {
    await sleep(Math.min(initialDelayMs, maxWaitMs));
  }

  let polls = 0;
  let timedOut = false;

  while (true) {
    polls += 1;
    try {
      const status = await getScanStatus();
      if (!status.scanning) {
        break;
      }
    } catch {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  options?.onStage?.("resyncing");
  await resyncLibrary({ triggerServerScan: false });
  options?.onStage?.("done");
  return { timedOut, polls };
}

export function applyOptimisticTrackTagUpdates(
  state: { tracks: Track[]; albums: Album[] },
  patches: OptimisticTagPatch[]
): { tracks: Track[]; albums: Album[] } {
  if (patches.length === 0) return state;

  const byPath = new Map<string, OptimisticTagPatch>();
  const byTrackId = new Map<string, OptimisticTagPatch>();
  const albumUpdates = new Map<
    string,
    { name?: string; artist?: string; genre?: string; year?: number }
  >();

  const recordAlbumPatch = (albumId: string | undefined, patch: OptimisticTagPatch) => {
    if (!albumId) return;
    const prev = albumUpdates.get(albumId) ?? {};
    albumUpdates.set(albumId, {
      name: patch.album ?? prev.name,
      artist: patch.albumArtist ?? prev.artist,
      genre: patch.genre ?? prev.genre,
      year: patch.year ?? prev.year,
    });
  };

  for (const patch of patches) {
    if (patch.path?.trim()) byPath.set(patch.path.trim(), patch);
    if (patch.trackId?.trim()) byTrackId.set(patch.trackId.trim(), patch);
    if (patch.albumId) recordAlbumPatch(patch.albumId, patch);
  }

  const nextTracks = state.tracks.map((track) => {
    const match =
      (track.path ? byPath.get(track.path.trim()) : undefined) ?? byTrackId.get(track.id);
    if (!match) return track;
    recordAlbumPatch(track.albumId, match);
    return {
      ...track,
      title: match.title ?? track.title,
      artist: match.artist ?? track.artist,
      album: match.album ?? track.album,
      albumArtist: match.albumArtist ?? track.albumArtist,
      genre: match.genre ?? track.genre,
      mood: match.mood ?? track.mood,
      bpm: match.bpm ?? track.bpm,
      year: match.year ?? track.year,
    };
  });

  const nextAlbums =
    albumUpdates.size === 0
      ? state.albums
      : state.albums.map((alb) => {
          const upd = albumUpdates.get(alb.id);
          if (!upd) return alb;
          return {
            ...alb,
            name: upd.name ?? alb.name,
            artist: upd.artist ?? alb.artist,
            genre: upd.genre ?? alb.genre,
            year: upd.year ?? alb.year,
          };
        });

  return { tracks: nextTracks, albums: nextAlbums };
}

export const IGNORED_SPLIT_ALBUMS_STORAGE_KEY = "gamify_ignored_split_albums_v1";

export function loadIgnoredSplitAlbums(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0))
    );
  } catch {
    return [];
  }
}

export function saveIgnoredSplitAlbums(keys: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const clean = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
    if (clean.length === 0) {
      localStorage.removeItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY);
    } else {
      localStorage.setItem(IGNORED_SPLIT_ALBUMS_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore storage quota errors
  }
}

function tokenizeArtistNames(raw: string): Set<string> {
  const cleaned = raw.trim().toLowerCase().replace(/\s*-\s*topic$/i, "");
  if (!cleaned) return new Set();
  const parts = cleaned
    .split(/\s+(?:feat\.?|ft\.?|featuring|with|and|&|×|x|•|\/)\s+|,\s*|;\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return new Set(parts.length > 0 ? parts : [cleaned]);
}

/**
 * Returns true when all sub-albums in a split group are 1-track releases with
 * different release years and zero overlapping artist names (e.g. unrelated covers
 * sharing a song title).
 */
export function isLikelySeparateCovers(group: SplitAlbumGroup): boolean {
  if (group.albums.length < 2) return false;
  if (!group.albums.every((alb) => alb.songCount === 1)) return false;

  const years = group.albums
    .map((alb) => alb.year)
    .filter((y): y is number => typeof y === "number" && y > 0);
  if (years.length !== group.albums.length || new Set(years).size < 2) {
    return false;
  }

  const seenArtists = new Set<string>();
  for (const alb of group.albums) {
    const tokens = tokenizeArtistNames(alb.artist || "");
    if (tokens.size === 0) return false;
    for (const token of tokens) {
      if (seenArtists.has(token)) {
        return false;
      }
    }
    for (const token of tokens) {
      seenArtists.add(token);
    }
  }
  return true;
}

export function detectBrokenCoverAlbums(
  albums: Album[],
  failedCoverIds?: ReadonlySet<string>
): Album[] {
  return albums.filter(
    (alb) => !alb.coverArtUrl?.trim() || Boolean(failedCoverIds?.has(alb.id))
  );
}

export function pickBestCoverUrl(candidates: PicardReleaseCandidate[]): string | null {
  const preferred = candidates.find(
    (c) => Boolean(c.coverUrl?.trim()) && /mzstatic\.com|coverartarchive\.org/i.test(c.coverUrl!)
  );
  if (preferred?.coverUrl) return preferred.coverUrl;
  const fallback = candidates.find((c) => Boolean(c.coverUrl?.trim()));
  return fallback?.coverUrl ?? null;
}

export function PicardTaggerView() {
  const albums = useEmifyStore((s) => s.albums);
  const tracks = useEmifyStore((s) => s.tracks);
  const artists = useEmifyStore((s) => s.artists);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);

  const [activeSubTab, setActiveSubTab] = useState<StudioTab>("split");
  const [searchQuery, setSearchQuery] = useState("");
  const [tagSyncStage, setTagSyncStage] = useState<TagSyncStage>("idle");
  const [tagErrors, setTagErrors] = useState<string[]>([]);

  // Duplicate artists state
  const [ignoredArtistKeys, setIgnoredArtistKeys] = useState<string[]>(() =>
    loadIgnoredDuplicateArtists()
  );
  const ignoredArtistSet = useMemo(() => new Set(ignoredArtistKeys), [ignoredArtistKeys]);
  const duplicateArtistGroups = useMemo(
    () => detectDuplicateArtists(tracks, artists, ignoredArtistSet),
    [tracks, artists, ignoredArtistSet]
  );

  // Combined multi-artist splitter state
  const multiArtistGroups = useMemo(
    () => detectCombinedMultiArtists(tracks, artists),
    [tracks, artists]
  );
  const [fixingMultiArtistKey, setFixingMultiArtistKey] = useState<string | null>(null);
  const [fixedMultiArtistKeys, setFixedMultiArtistKeys] = useState<Set<string>>(() => new Set());
  const [splitAllMultiArtistProgress, setSplitAllMultiArtistProgress] = useState<{
    done: number;
    total: number;
    updatedTracks: number;
    currentName: string;
  } | null>(null);
  const cancelSplitAllMultiArtistRef = useRef(false);

  const visibleMultiArtistGroups = useMemo(
    () => multiArtistGroups.filter((g) => !fixedMultiArtistKeys.has(g.rawArtist.toLowerCase())),
    [multiArtistGroups, fixedMultiArtistKeys]
  );

  const handleSplitAllMultiArtists = async () => {
    const cleanUrl = (serverConfig.companionUrl || "").trim().replace(/\/+$/, "");
    if (!cleanUrl || !companionConnected) {
      notify("Connect Gamify Link first to write multi-artist tags.", { tone: "warning" });
      return;
    }
    const pending = visibleMultiArtistGroups;
    if (pending.length === 0) return;

    cancelSplitAllMultiArtistRef.current = false;
    setSplitAllMultiArtistProgress({
      done: 0,
      total: pending.length,
      updatedTracks: 0,
      currentName: pending[0].rawArtist,
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(serverConfig.username && serverConfig.password
        ? {
            "x-emify-user": serverConfig.username,
            "x-emify-pass": serverConfig.password,
          }
        : {}),
    };

    let done = 0;
    let totalUpdatedTracks = 0;
    let failedGroups = 0;

    // Group into batches of <= 40 tracks per HTTP call so 792 groups finish quickly without timeouts
    type BatchItem = {
      group: CombinedMultiArtistGroup;
      payloadTracks: Array<{
        path: string;
        artist: string;
        artistsList: string[];
        clearArtistMbid: boolean;
      }>;
    };

    const batchQueue: BatchItem[] = pending.map((group) => {
      const matchingTracks = tracks.filter(
        (t) =>
          group.trackIds.includes(t.id) ||
          (t.artist || "").trim().toLowerCase() === group.rawArtist.toLowerCase()
      );
      return {
        group,
        payloadTracks: matchingTracks
          .filter((t) => Boolean(t.path))
          .map((t) => ({
            path: t.path!,
            artist: group.proposedArtists.join("; "),
            artistsList: group.proposedArtists,
            clearArtistMbid: true,
          })),
      };
    });

    let i = 0;
    while (i < batchQueue.length) {
      if (cancelSplitAllMultiArtistRef.current) break;

      const chunkGroups: BatchItem[] = [];
      const chunkPayloads: BatchItem["payloadTracks"] = [];
      while (i < batchQueue.length) {
        const next = batchQueue[i];
        if (chunkPayloads.length > 0 && chunkPayloads.length + next.payloadTracks.length > 40) {
          break;
        }
        chunkGroups.push(next);
        chunkPayloads.push(...next.payloadTracks);
        i++;
        if (chunkPayloads.length >= 40) break;
      }

      const lastLabel = chunkGroups[chunkGroups.length - 1]?.group.rawArtist ?? "";
      setSplitAllMultiArtistProgress({
        done,
        total: pending.length,
        updatedTracks: totalUpdatedTracks,
        currentName: lastLabel,
      });

      if (chunkPayloads.length === 0) {
        done += chunkGroups.length;
        continue;
      }

      try {
        const resp = await fetch(`${cleanUrl}/api/v1/library/write-tags`, {
          method: "POST",
          headers,
          body: JSON.stringify({ tracks: chunkPayloads }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { updated?: number };
          totalUpdatedTracks += data.updated ?? chunkPayloads.length;
          setFixedMultiArtistKeys((prev) => {
            const next = new Set(prev);
            for (const item of chunkGroups) {
              next.add(item.group.rawArtist.toLowerCase());
            }
            return next;
          });
        } else {
          failedGroups += chunkGroups.length;
        }
      } catch {
        failedGroups += chunkGroups.length;
      }

      done += chunkGroups.length;
      setSplitAllMultiArtistProgress({
        done,
        total: pending.length,
        updatedTracks: totalUpdatedTracks,
        currentName: lastLabel,
      });
    }

    const cancelled = cancelSplitAllMultiArtistRef.current;
    setSplitAllMultiArtistProgress(null);

    if (totalUpdatedTracks > 0) {
      notify(
        cancelled
          ? `Stopped early — split ${totalUpdatedTracks} track(s) across ${done} artist group(s). Triggering library rescan…`
          : `Split ${totalUpdatedTracks} track(s) across ${done} multi-artist group(s)${failedGroups > 0 ? ` (${failedGroups} failed)` : ""}. Triggering library rescan…`,
        { tone: failedGroups > 0 ? "warning" : "success" }
      );
      void resyncLibrary();
    } else if (failedGroups > 0) {
      notify(`Could not split multi-artist tags (${failedGroups} group(s) failed).`, {
        tone: "warning",
      });
    }
  };

  const handleFixMultiArtistGroup = async (group: CombinedMultiArtistGroup) => {
    const cleanUrl = (serverConfig.companionUrl || "").trim().replace(/\/+$/, "");
    if (!cleanUrl || !companionConnected) {
      notify("Connect Gamify Link first to write multi-artist tags.", { tone: "warning" });
      return;
    }
    const matchingTracks = tracks.filter(
      (t) =>
        group.trackIds.includes(t.id) ||
        (t.artist || "").trim().toLowerCase() === group.rawArtist.toLowerCase()
    );
    const payloadTracks = matchingTracks
      .filter((t) => Boolean(t.path))
      .map((t) => ({
        path: t.path!,
        artist: group.proposedArtists.join("; "),
        artistsList: group.proposedArtists,
        clearArtistMbid: true,
      }));
    if (payloadTracks.length === 0) {
      notify("No file paths available for these tracks.", { tone: "warning" });
      return;
    }
    setFixingMultiArtistKey(group.rawArtist);
    try {
      const resp = await fetch(`${cleanUrl}/api/v1/library/write-tags`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(serverConfig.username && serverConfig.password
            ? {
                "x-emify-user": serverConfig.username,
                "x-emify-pass": serverConfig.password,
              }
            : {}),
        },
        body: JSON.stringify({ tracks: payloadTracks }),
      });
      if (!resp.ok) {
        notify(`Multi-artist fix failed (${resp.status})`, { tone: "warning" });
        return;
      }
      const data = (await resp.json()) as { updated?: number };
      setFixedMultiArtistKeys((prev) => new Set(prev).add(group.rawArtist.toLowerCase()));
      notify(
        `Split "${group.rawArtist}" → ${group.proposedArtists.join(" + ")} on ${data.updated ?? payloadTracks.length} track(s)`,
        { tone: "success" }
      );
      void resyncLibrary();
    } catch {
      notify("Could not reach Gamify Link to write multi-artist tags.", { tone: "warning" });
    } finally {
      setFixingMultiArtistKey(null);
    }
  };
  const [artistEdits, setArtistEdits] = useState<Record<string, string>>({});
  const [unifyingArtistKey, setUnifyingArtistKey] = useState<string | null>(null);
  const [unifiedArtistKeys, setUnifiedArtistKeys] = useState<Record<string, boolean>>({});
  const [mergeAllArtistsProgress, setMergeAllArtistsProgress] = useState<{
    done: number;
    total: number;
    currentName: string;
  } | null>(null);
  const cancelMergeAllArtistsRef = useRef(false);

  const visibleDuplicateArtists = useMemo(
    () => duplicateArtistGroups.filter((g) => !unifiedArtistKeys[g.key]),
    [duplicateArtistGroups, unifiedArtistKeys]
  );

  const handleIgnoreDuplicateArtist = (key: string, label: string) => {
    const next = [...new Set([...ignoredArtistKeys, key])];
    setIgnoredArtistKeys(next);
    saveIgnoredDuplicateArtists(next);
    notify(`Ignored "${label}" from Duplicate Artists`, { tone: "default" });
  };

  const handleRestoreIgnoredArtists = () => {
    setIgnoredArtistKeys([]);
    saveIgnoredDuplicateArtists([]);
    notify("Restored ignored duplicate artists", { tone: "default" });
  };

  const handleUnifyDuplicateArtist = async (
    group: DuplicateArtistGroup,
    opts?: { skipResync?: boolean }
  ): Promise<boolean> => {
    if (!companionConnected || !serverConfig.companionUrl?.trim()) {
      notify("Connect Gamify Companion to unify duplicate artists on disk", { tone: "warning" });
      return false;
    }
    const targetName = (artistEdits[group.key] ?? group.suggestedName).trim();
    if (!targetName) {
      notify("Enter a unified artist name first", { tone: "warning" });
      return false;
    }
    const variantNamesLower = new Set(group.variants.map((v) => v.name.trim().toLowerCase()));
    const items: WriteTrackTagsItem[] = group.tracks
      .filter((t) => Boolean(t.path && t.path.trim()))
      .map((t) => {
        const albumArtistMatches =
          Boolean(t.albumArtist?.trim()) &&
          variantNamesLower.has(t.albumArtist!.trim().toLowerCase());
        return {
          path: t.path!,
          artist: targetName,
          albumArtist: albumArtistMatches ? targetName : undefined,
          clearArtistMbid: true,
        };
      });

    if (items.length === 0) {
      notify(`No server file paths found for "${targetName}"`, { tone: "warning" });
      return false;
    }

    if (!opts?.skipResync) {
      setUnifyingArtistKey(group.key);
      setTagSyncStage("writing");
      setTagErrors([]);
    }

    try {
      const res = await writeTrackTagsRemote(serverConfig, items);
      if (res.errors.length > 0 && res.updated === 0) {
        throw new Error(res.errors[0]);
      }

      // Optimistic store update
      const patchedIds = new Set(group.tracks.map((t) => t.id));
      useEmifyStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          patchedIds.has(t.id)
            ? {
                ...t,
                artist: targetName,
                albumArtist:
                  t.albumArtist && variantNamesLower.has(t.albumArtist.trim().toLowerCase())
                    ? targetName
                    : t.albumArtist,
              }
            : t
        ),
      }));
      setUnifiedArtistKeys((prev) => ({ ...prev, [group.key]: true }));

      if (!opts?.skipResync) {
        notify(`Unified "${targetName}" across ${res.updated} track(s)`, { tone: "success" });
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to unify artist";
      if (!opts?.skipResync) {
        setTagSyncStage("idle");
        setTagErrors([`${targetName}: ${msg}`]);
        notify(`${targetName}: ${msg}`, { tone: "warning" });
      }
      return false;
    } finally {
      if (!opts?.skipResync) {
        setUnifyingArtistKey(null);
      }
    }
  };

  const handleMergeAllDuplicateArtists = async () => {
    if (!companionConnected || !serverConfig.companionUrl?.trim()) {
      notify("Connect Gamify Companion to unify duplicate artists", { tone: "warning" });
      return;
    }
    const queue = visibleDuplicateArtists.slice();
    if (queue.length === 0) return;

    cancelMergeAllArtistsRef.current = false;
    setMergeAllArtistsProgress({ done: 0, total: queue.length, currentName: queue[0].suggestedName });
    setTagErrors([]);
    setTagSyncStage("writing");

    let unified = 0;
    let failed = 0;
    try {
      for (let i = 0; i < queue.length; i++) {
        if (cancelMergeAllArtistsRef.current) break;
        const g = queue[i];
        setMergeAllArtistsProgress({ done: i, total: queue.length, currentName: g.suggestedName });
        const ok = await handleUnifyDuplicateArtist(g, { skipResync: true });
        if (ok) unified += 1;
        else failed += 1;
      }
      if (unified > 0) {
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
        notify(
          `Unified ${unified} duplicate artist${unified === 1 ? "" : "s"}${failed > 0 ? ` (${failed} failed)` : ""}`,
          { tone: failed > 0 ? "warning" : "success" }
        );
      } else {
        setTagSyncStage("idle");
      }
    } finally {
      setMergeAllArtistsProgress(null);
    }
  };

  // Split albums state
  const splitGroups = useMemo(() => detectSplitAlbums(albums, tracks), [albums, tracks]);
  const [ignoredSplitKeys, setIgnoredSplitKeys] = useState<string[]>(() => loadIgnoredSplitAlbums());
  const ignoredSplitSet = useMemo(() => new Set(ignoredSplitKeys), [ignoredSplitKeys]);
  const [splitEdits, setSplitEdits] = useState<
    Record<string, { albumName: string; albumArtist: string; compilation: boolean }>
  >({});
  const [mergingKey, setMergingKey] = useState<string | null>(null);
  const [mergedKeys, setMergedKeys] = useState<Record<string, boolean>>({});
  const [mergeAllProgress, setMergeAllProgress] = useState<{
    done: number;
    total: number;
    currentTitle: string;
  } | null>(null);
  const cancelMergeAllRef = useRef(false);

  // Broken / missing cover art state
  const [failedCoverIds, setFailedCoverIds] = useState<Set<string>>(() => new Set());
  const [fixingArtAlbumId, setFixingArtAlbumId] = useState<string | null>(null);
  const [artFixStatus, setArtFixStatus] = useState<
    Record<string, { status: "fixing" | "done" | "error"; message: string }>
  >({});
  const [fixAllArtProgress, setFixAllArtProgress] = useState<{
    done: number;
    total: number;
    currentAlbum: string;
  } | null>(null);
  const cancelFixAllArtRef = useRef(false);

  // Picard matcher state
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);
  const [albumTracks, setAlbumTracks] = useState<Track[]>([]);
  const [loadingAlbumTracks, setLoadingAlbumTracks] = useState(false);
  const [lookupResults, setLookupResults] = useState<PicardReleaseCandidate[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [applyingPicard, setApplyingPicard] = useState(false);
  const [embeddingCover, setEmbeddingCover] = useState(false);

  // Batch BPM / Genre fixer state
  const [batchFilter, setBatchFilter] = useState<"missing_bpm" | "missing_genre">("missing_bpm");
  const [batchRunning, setBatchRunning] = useState(false);

  // Library Health / Audio Forensics state
  const [forensicsResult, setForensicsResult] = useState<ForensicsResponse | null>(null);
  const [forensicsRunning, setForensicsRunning] = useState(false);
  const [forensicsError, setForensicsError] = useState<string | null>(null);

  const selectedAlbum: Album | null = useMemo(
    () => albums.find((a) => a.id === selectedAlbumId) ?? null,
    [albums, selectedAlbumId]
  );

  const selectedCandidate: PicardReleaseCandidate | null = useMemo(
    () => lookupResults.find((c) => c.id === selectedCandidateId) ?? lookupResults[0] ?? null,
    [lookupResults, selectedCandidateId]
  );

  const filteredAlbums = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return albums
      .filter((a) => {
        if (!q) return true;
        return (
          (a.name || "").toLowerCase().includes(q) ||
          (a.artist || "").toLowerCase().includes(q) ||
          (a.genre || "").toLowerCase().includes(q)
        );
      })
      .slice(0, 120);
  }, [albums, searchQuery]);

  const batchTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tracks
      .filter((t) => {
        if (!t.path) return false;
        if (batchFilter === "missing_bpm" && t.bpm && t.bpm > 0) return false;
        if (batchFilter === "missing_genre" && t.genre && t.genre.trim().length > 0) return false;
        if (!q) return true;
        return (
          t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          t.album.toLowerCase().includes(q)
        );
      })
      .slice(0, 80);
  }, [tracks, batchFilter, searchQuery]);

  const getSplitEdit = (group: SplitAlbumGroup) =>
    splitEdits[group.normalizedTitle] ?? {
      albumName: group.displayTitle,
      albumArtist: group.suggestedAlbumArtist,
      compilation: group.suggestedCompilation,
    };

  const resolveTracksForSplitGroup = async (group: SplitAlbumGroup): Promise<Track[]> => {
    const withPaths = group.tracks.filter((t) => Boolean(t.path));
    if (withPaths.length > 0) return withPaths;
    const client = getActiveSubsonicClient();
    if (!client) return [];
    const fetched: Track[] = [];
    const seen = new Set<string>();
    for (const alb of group.albums) {
      try {
        const detail = await client.getAlbum(alb.id);
        for (const tr of detail.tracks) {
          if (!seen.has(tr.id)) {
            seen.add(tr.id);
            fetched.push(tr);
          }
        }
      } catch {
        // continue with remaining albums
      }
    }
    return fetched.filter((t) => Boolean(t.path));
  };

  const handleMergeSplitGroup = async (group: SplitAlbumGroup) => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to merge album tags on disk", { tone: "warning" });
      return;
    }
    const edit = getSplitEdit(group);
    if (!edit.albumName.trim() || !edit.albumArtist.trim()) {
      notify("Album name and Album Artist cannot be empty", { tone: "warning" });
      return;
    }
    setMergingKey(group.normalizedTitle);
    setTagErrors([]);
    setTagSyncStage("writing");
    try {
      const resolved = await resolveTracksForSplitGroup(group);
      const paths = Array.from(
        new Set(resolved.map((t) => t.path).filter((p): p is string => Boolean(p)))
      );
      if (paths.length === 0) {
        setTagSyncStage("idle");
        notify("Could not resolve server file paths for this album", { tone: "warning" });
        return;
      }
      const targetAlbum = edit.albumName.trim();
      const targetAlbumArtist = edit.albumArtist.trim();
      const res = await mergeMultiAlbumsRemote(
        serverConfig,
        targetAlbum,
        targetAlbumArtist,
        paths,
        edit.compilation
      );
      if (res.errors.length > 0) {
        setTagErrors(res.errors);
      }
      if (res.updated > 0) {
        const patches: OptimisticTagPatch[] = [
          ...paths.map((p) => ({ path: p, album: targetAlbum, albumArtist: targetAlbumArtist })),
          ...group.albums.map((alb) => ({
            albumId: alb.id,
            album: targetAlbum,
            albumArtist: targetAlbumArtist,
          })),
        ];
        useEmifyStore.setState((s) => applyOptimisticTrackTagUpdates(s, patches));
        setMergedKeys((prev) => ({ ...prev, [group.normalizedTitle]: true }));
        notify(
          `Unified ${res.updated} track${res.updated === 1 ? "" : "s"} into "${targetAlbum}" (${targetAlbumArtist}) & scanning Navidrome`,
          { tone: "success" }
        );
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      } else {
        setTagSyncStage("idle");
        notify(res.errors[0] || "No tracks were updated", { tone: "warning" });
      }
    } catch (err) {
      setTagSyncStage("idle");
      const msg = err instanceof Error ? err.message : "Failed to merge split album";
      setTagErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setMergingKey(null);
    }
  };

  const handleMergeAllSplitGroups = async () => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to merge album tags on disk", { tone: "warning" });
      return;
    }
    const queue = visibleSplitGroups.slice();
    if (queue.length === 0) return;

    cancelMergeAllRef.current = false;
    setMergeAllProgress({ done: 0, total: queue.length, currentTitle: queue[0].displayTitle });
    setTagErrors([]);
    setTagSyncStage("writing");

    let unifiedAlbums = 0;
    let updatedTracks = 0;
    let failedAlbums = 0;
    const collectedErrors: string[] = [];

    try {
      for (let i = 0; i < queue.length; i++) {
        if (cancelMergeAllRef.current) break;
        const group = queue[i];
        const edit = getSplitEdit(group);
        setMergeAllProgress({ done: i, total: queue.length, currentTitle: group.displayTitle });
        setMergingKey(group.normalizedTitle);

        const targetAlbum = edit.albumName.trim();
        const targetAlbumArtist = edit.albumArtist.trim();
        if (!targetAlbum || !targetAlbumArtist) {
          failedAlbums += 1;
          continue;
        }
        try {
          const resolved = await resolveTracksForSplitGroup(group);
          const paths = Array.from(
            new Set(resolved.map((t) => t.path).filter((p): p is string => Boolean(p)))
          );
          if (paths.length === 0) {
            failedAlbums += 1;
            collectedErrors.push(`${group.displayTitle}: no server file paths resolved`);
            continue;
          }
          const res = await mergeMultiAlbumsRemote(
            serverConfig,
            targetAlbum,
            targetAlbumArtist,
            paths,
            edit.compilation
          );
          if (res.errors.length > 0) {
            collectedErrors.push(...res.errors);
          }
          if (res.updated > 0) {
            unifiedAlbums += 1;
            updatedTracks += res.updated;
            const patches: OptimisticTagPatch[] = [
              ...paths.map((p) => ({ path: p, album: targetAlbum, albumArtist: targetAlbumArtist })),
              ...group.albums.map((alb) => ({
                albumId: alb.id,
                album: targetAlbum,
                albumArtist: targetAlbumArtist,
              })),
            ];
            useEmifyStore.setState((s) => applyOptimisticTrackTagUpdates(s, patches));
            setMergedKeys((prev) => ({ ...prev, [group.normalizedTitle]: true }));
          } else {
            failedAlbums += 1;
          }
        } catch (err) {
          failedAlbums += 1;
          collectedErrors.push(
            `${group.displayTitle}: ${err instanceof Error ? err.message : "merge failed"}`
          );
        }
      }

      if (collectedErrors.length > 0) {
        setTagErrors(collectedErrors);
      }

      if (unifiedAlbums > 0) {
        notify(
          `Unified ${unifiedAlbums} album${unifiedAlbums === 1 ? "" : "s"} (${updatedTracks} track${updatedTracks === 1 ? "" : "s"})${failedAlbums > 0 ? ` · ${failedAlbums} skipped` : ""} & scanning Navidrome`,
          { tone: "success" }
        );
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      } else {
        setTagSyncStage("idle");
        notify(
          cancelMergeAllRef.current
            ? "Merge All cancelled"
            : "No albums could be unified (check Companion logs or file paths)",
          { tone: "warning" }
        );
      }
    } finally {
      setMergingKey(null);
      setMergeAllProgress(null);
      cancelMergeAllRef.current = false;
    }
  };

  const handleSelectAlbum = async (alb: Album) => {
    setSelectedAlbumId(alb.id);
    setLookupResults([]);
    setSelectedCandidateId(null);
    setLoadingAlbumTracks(true);
    try {
      const local = tracks.filter((t) => t.albumId === alb.id && Boolean(t.path));
      if (local.length > 0) {
        setAlbumTracks(local);
      } else {
        const client = getActiveSubsonicClient();
        if (client) {
          const detail = await client.getAlbum(alb.id);
          setAlbumTracks(detail.tracks);
        } else {
          setAlbumTracks(tracks.filter((t) => t.albumId === alb.id));
        }
      }
    } catch {
      setAlbumTracks(tracks.filter((t) => t.albumId === alb.id));
    } finally {
      setLoadingAlbumTracks(false);
    }
  };

  const handlePicardLookup = async () => {
    if (!selectedAlbum) return;
    if (!companionConnected) {
      notify("Connect Gamify Companion to run MusicBrainz & Apple Music lookup", { tone: "warning" });
      return;
    }
    setLookingUp(true);
    try {
      const results = await picardAlbumLookupRemote(
        serverConfig,
        selectedAlbum.name,
        selectedAlbum.artist,
        albumTracks.length || selectedAlbum.songCount
      );
      setLookupResults(results);
      setSelectedCandidateId(results[0]?.id ?? null);
      if (results.length === 0) {
        notify("No matching releases found on MusicBrainz or Apple Music", { tone: "default" });
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "Picard lookup failed", { tone: "warning" });
    } finally {
      setLookingUp(false);
    }
  };

  const handleApplyPicardMatch = async () => {
    if (!selectedCandidate || albumTracks.length === 0) return;
    if (!companionConnected) {
      notify("Connect Gamify Companion to write tags to server files", { tone: "warning" });
      return;
    }
    setApplyingPicard(true);
    setTagErrors([]);
    setTagSyncStage("writing");
    try {
      const items = albumTracks
        .filter((t) => Boolean(t.path))
        .map((t, idx) => {
          const matchedTrack =
            selectedCandidate.tracks.find((pt) => pt.position === (t.trackNumber || idx + 1)) ??
            selectedCandidate.tracks[idx];
          return {
            path: t.path!,
            title: matchedTrack?.title || undefined,
            artist: matchedTrack?.artist || undefined,
            album: selectedCandidate.title,
            albumArtist: selectedCandidate.albumArtist,
            genre: selectedCandidate.genre || undefined,
            year: selectedCandidate.year,
            compilation: selectedCandidate.isCompilation,
          };
        });
      const res = await writeTrackTagsRemote(serverConfig, items);
      if (res.errors.length > 0) {
        setTagErrors(res.errors);
      }
      notify(
        res.updated > 0
          ? `Applied Picard match to ${res.updated} track${res.updated === 1 ? "" : "s"} & scanning Navidrome`
          : res.errors[0] || "No tracks updated",
        { tone: res.updated > 0 ? "success" : "warning" }
      );
      if (res.updated > 0) {
        const patches: OptimisticTagPatch[] = items.map((it) => ({
          path: it.path,
          albumId: selectedAlbum?.id,
          title: it.title,
          artist: it.artist,
          album: it.album,
          albumArtist: it.albumArtist,
          genre: it.genre,
          year: it.year,
        }));
        useEmifyStore.setState((s) => applyOptimisticTrackTagUpdates(s, patches));
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      } else {
        setTagSyncStage("idle");
      }
    } catch (err) {
      setTagSyncStage("idle");
      const msg = err instanceof Error ? err.message : "Failed to apply Picard match";
      setTagErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplyingPicard(false);
    }
  };

  const handleEmbedCandidateCover = async () => {
    if (!selectedCandidate?.coverUrl || albumTracks.length === 0) return;
    const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
    if (!base || !companionConnected) {
      notify("Connect Gamify Companion to embed cover art", { tone: "warning" });
      return;
    }
    const trackPaths = albumTracks.map((t) => t.path).filter((p): p is string => Boolean(p));
    if (trackPaths.length === 0) return;
    setEmbeddingCover(true);
    try {
      const res = await fetch(`${base}/api/v1/library/embed-cover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ imageUrl: selectedCandidate.coverUrl, trackPaths }),
      });
      if (!res.ok) throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
      const data = (await res.json()) as { updated: number };
      notify(`Embedded cover art on ${data.updated} track(s) & triggered rescan`, {
        tone: "success",
      });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to embed cover art", {
        tone: "warning",
      });
    } finally {
      setEmbeddingCover(false);
    }
  };

  const handleRunBatchTag = async (mode: "bpm" | "full") => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to tag tracks on disk", { tone: "warning" });
      return;
    }
    const slice = batchTracks.slice(0, 25);
    if (slice.length === 0) {
      notify("No matching tracks to tag", { tone: "default" });
      return;
    }
    setBatchRunning(true);
    setTagErrors([]);
    setTagSyncStage("writing");
    try {
      const res = await tagTracksRemote(serverConfig, mode, slice);
      const batchErrs = res.results
        .filter((r) => (r.status === "error" || r.status === "skipped") && r.message)
        .map((r) => `${r.path}: ${r.message}`);
      if (batchErrs.length > 0) {
        setTagErrors(batchErrs);
      }
      notify(
        mode === "bpm"
          ? `Detected & wrote BPM on ${res.tagged}/${slice.length} track(s) (Deezer + waveform fallback)`
          : `Enriched genre, mood, BPM & cover on ${res.tagged}/${slice.length} track(s)`,
        { tone: res.tagged > 0 ? "success" : "warning" }
      );
      if (res.tagged > 0) {
        const patches: OptimisticTagPatch[] = res.results
          .filter((r) => r.status === "tagged" && typeof r.bpm === "number")
          .map((r) => ({ path: r.path, bpm: r.bpm }));
        if (patches.length > 0) {
          useEmifyStore.setState((s) => applyOptimisticTrackTagUpdates(s, patches));
        }
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      } else {
        setTagSyncStage("idle");
      }
    } catch (err) {
      setTagSyncStage("idle");
      const msg = err instanceof Error ? err.message : "Batch tagging failed";
      setTagErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setBatchRunning(false);
    }
  };

  const handleRunForensics = async () => {
    const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
    if (!base || !companionConnected) {
      notify("Connect Gamify Companion to run Audio Forensics", { tone: "warning" });
      return;
    }
    const candidates = tracks
      .filter((t) => Boolean(t.path) && t.source !== "local_private")
      .slice(0, 50)
      .map((t) => ({
        id: t.id,
        path: t.path!,
        title: t.title,
        artist: t.artist,
        sampleRateHz: t.sampleRateHz,
        bitrateKbps: t.bitrateKbps,
      }));
    if (candidates.length === 0) {
      setForensicsError("No server-backed tracks with file paths are loaded yet.");
      return;
    }
    setForensicsRunning(true);
    setForensicsError(null);
    try {
      const res = await fetch(`${base}/api/v1/library/forensics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ tracks: candidates }),
      });
      if (!res.ok) {
        const msg = (await res.text().catch(() => "")) || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const data = (await res.json()) as ForensicsResponse;
      setForensicsResult(data);
      notify(
        `Scanned ${data.summary.total} track(s): ${data.summary.trueLossless} lossless, ${data.summary.suspectUpsample} suspect, ${data.summary.clippingAlerts} clipping`,
        { tone: data.summary.suspectUpsample > 0 || data.summary.clippingAlerts > 0 ? "warning" : "success" }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Audio Forensics scan failed";
      setForensicsError(message);
      notify(message, { tone: "warning" });
    } finally {
      setForensicsRunning(false);
    }
  };

  const handleIgnoreSplitGroup = (group: SplitAlbumGroup) => {
    setIgnoredSplitKeys((prev) => {
      if (prev.includes(group.normalizedTitle)) return prev;
      const next = [...prev, group.normalizedTitle];
      saveIgnoredSplitAlbums(next);
      return next;
    });
    notify(`Ignored "${group.displayTitle}" as separate albums`, { tone: "default" });
  };

  const handleResetIgnoredSplitAlbums = () => {
    setIgnoredSplitKeys([]);
    saveIgnoredSplitAlbums([]);
    notify("Restored ignored split albums", { tone: "default" });
  };

  const resolveTracksForAlbum = async (alb: Album): Promise<Track[]> => {
    const local = tracks.filter(
      (t) =>
        Boolean(t.path) &&
        (t.albumId === alb.id ||
          (t.album.trim().toLowerCase() === alb.name.trim().toLowerCase() &&
            t.artist.trim().toLowerCase() === alb.artist.trim().toLowerCase()))
    );
    if (local.length > 0) return local;
    const client = getActiveSubsonicClient();
    if (!client) return [];
    try {
      const detail = await client.getAlbum(alb.id);
      return detail.tracks.filter((t) => Boolean(t.path));
    } catch {
      return [];
    }
  };

  const handleFixAlbumArt = async (
    alb: Album,
    opts?: { skipResync?: boolean }
  ): Promise<boolean> => {
    const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
    if (!companionConnected || !base) {
      const msg = "Connect Gamify Companion to repair album cover art";
      setArtFixStatus((prev) => ({ ...prev, [alb.id]: { status: "error", message: msg } }));
      if (!opts?.skipResync) notify(msg, { tone: "warning" });
      return false;
    }

    setFixingArtAlbumId(alb.id);
    setArtFixStatus((prev) => ({
      ...prev,
      [alb.id]: { status: "fixing", message: "Looking up high-res art…" },
    }));
    if (!opts?.skipResync) {
      setTagErrors([]);
      setTagSyncStage("writing");
    }

    try {
      const albTracks = await resolveTracksForAlbum(alb);
      const trackPaths = Array.from(
        new Set(albTracks.map((t) => t.path).filter((p): p is string => Boolean(p)))
      );
      if (trackPaths.length === 0) {
        const msg = "No server file paths resolved for this album";
        setArtFixStatus((prev) => ({ ...prev, [alb.id]: { status: "error", message: msg } }));
        if (!opts?.skipResync) {
          setTagSyncStage("idle");
          notify(`${alb.name}: ${msg}`, { tone: "warning" });
        }
        return false;
      }

      const candidates = await picardAlbumLookupRemote(
        serverConfig,
        alb.name,
        alb.artist,
        albTracks.length || alb.songCount
      );
      const coverUrl = pickBestCoverUrl(candidates);
      if (!coverUrl) {
        const msg = "No cover art found on Apple Music / Cover Art Archive";
        setArtFixStatus((prev) => ({ ...prev, [alb.id]: { status: "error", message: msg } }));
        if (!opts?.skipResync) {
          setTagSyncStage("idle");
          notify(`${alb.name}: ${msg}`, { tone: "warning" });
        }
        return false;
      }

      setArtFixStatus((prev) => ({
        ...prev,
        [alb.id]: { status: "fixing", message: `Embedding into ${trackPaths.length} track(s)…` },
      }));

      const res = await fetch(`${base}/api/v1/library/embed-cover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ imageUrl: coverUrl, trackPaths }),
      });
      if (!res.ok) {
        const msg = (await res.text().catch(() => "")) || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const data = (await res.json()) as { updated?: number };
      const updatedCount = data.updated ?? trackPaths.length;

      // Optimistically update cover art URL in store and clear failed flag
      useEmifyStore.setState((s) => ({
        albums: s.albums.map((a) => (a.id === alb.id ? { ...a, coverArtUrl: coverUrl } : a)),
        tracks: s.tracks.map((t) =>
          t.albumId === alb.id || (t.path && trackPaths.includes(t.path))
            ? { ...t, coverArtUrl: coverUrl }
            : t
        ),
      }));
      setFailedCoverIds((prev) => {
        if (!prev.has(alb.id)) return prev;
        const next = new Set(prev);
        next.delete(alb.id);
        return next;
      });
      setArtFixStatus((prev) => ({
        ...prev,
        [alb.id]: {
          status: "done",
          message: `Embedded art on ${updatedCount} track${updatedCount === 1 ? "" : "s"}`,
        },
      }));

      if (!opts?.skipResync) {
        notify(`Repaired cover art for "${alb.name}" (${updatedCount} track(s))`, {
          tone: "success",
        });
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to repair cover art";
      setArtFixStatus((prev) => ({ ...prev, [alb.id]: { status: "error", message: msg } }));
      if (!opts?.skipResync) {
        setTagSyncStage("idle");
        setTagErrors([`${alb.name}: ${msg}`]);
        notify(`${alb.name}: ${msg}`, { tone: "warning" });
      }
      return false;
    } finally {
      if (!opts?.skipResync) {
        setFixingArtAlbumId(null);
      }
    }
  };

  const handleFixAllBrokenArt = async () => {
    const base = serverConfig.companionUrl?.trim().replace(/\/+$/, "");
    if (!companionConnected || !base) {
      notify("Connect Gamify Companion to repair album cover art", { tone: "warning" });
      return;
    }
    const queue = brokenCoverAlbums.slice();
    if (queue.length === 0) return;

    cancelFixAllArtRef.current = false;
    setFixAllArtProgress({ done: 0, total: queue.length, currentAlbum: queue[0].name });
    setTagErrors([]);
    setTagSyncStage("writing");

    let repaired = 0;
    let failed = 0;

    try {
      for (let i = 0; i < queue.length; i++) {
        if (cancelFixAllArtRef.current) break;
        const alb = queue[i];
        setFixAllArtProgress({ done: i, total: queue.length, currentAlbum: alb.name });
        const ok = await handleFixAlbumArt(alb, { skipResync: true });
        if (ok) repaired += 1;
        else failed += 1;
      }

      if (repaired > 0) {
        notify(
          `Repaired cover art for ${repaired} album${repaired === 1 ? "" : "s"}${failed > 0 ? ` · ${failed} failed` : ""} & scanning Navidrome`,
          { tone: failed > 0 ? "warning" : "success" }
        );
        await waitForNavidromeScanAndResync(resyncLibrary, 12_000, {
          onStage: (st) => setTagSyncStage(st === "done" ? "done" : "scanning"),
        });
      } else {
        setTagSyncStage("idle");
        notify(
          cancelFixAllArtRef.current
            ? "Fix All Broken Art cancelled"
            : "No broken album cover art could be repaired",
          { tone: "warning" }
        );
      }
    } finally {
      setFixingArtAlbumId(null);
      setFixAllArtProgress(null);
      cancelFixAllArtRef.current = false;
    }
  };

  const visibleSplitGroups = splitGroups.filter(
    (g) => !mergedKeys[g.normalizedTitle] && !ignoredSplitSet.has(g.normalizedTitle)
  );
  const brokenCoverAlbums = useMemo(
    () => detectBrokenCoverAlbums(albums, failedCoverIds),
    [albums, failedCoverIds]
  );
  const serverTrackCount = useMemo(
    () => tracks.filter((t) => Boolean(t.path) && t.source !== "local_private").length,
    [tracks]
  );
  const localDuplicateCount = useMemo(() => {
    const seen = new Set<string>();
    let dups = 0;
    for (const t of tracks) {
      const key = `${t.artist.trim().toLowerCase()}|${t.title.trim().toLowerCase()}`;
      if (key === "|") continue;
      if (seen.has(key)) dups += 1;
      else seen.add(key);
    }
    return dups;
  }, [tracks]);

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 pb-28 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Tag className="h-5 w-5 text-violet-400" />
            <h1 className="text-xl font-bold text-white">Tag Studio (Picard)</h1>
            <span className="rounded-full border border-violet-500/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-300">
              Plugin
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            Unify split multi-artist albums, match releases against MusicBrainz &amp; Apple Music,
            and auto-tag missing BPM &amp; genres directly on disk.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.03] p-1">
          <button
            type="button"
            onClick={() => setActiveSubTab("split")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "split"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <GitMerge className="h-3.5 w-3.5" />
            Split Albums ({visibleSplitGroups.length})
          </button>
          <button
            type="button"
            data-testid="tag-studio-duplicate-artists-tab"
            onClick={() => setActiveSubTab("artists")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "artists"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            Duplicate Artists ({visibleDuplicateArtists.length})
          </button>
          <button
            type="button"
            data-testid="tag-studio-multi-artist-tab"
            onClick={() => setActiveSubTab("multi_artist")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "multi_artist"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            Multi-Artist Fixer ({multiArtistGroups.filter((g) => !fixedMultiArtistKeys.has(g.rawArtist.toLowerCase())).length})
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab("picard")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "picard"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <Disc3 className="h-3.5 w-3.5" />
            Picard Matcher
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab("batch")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "batch"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            BPM &amp; Genre Fixer
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab("health")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeSubTab === "health"
                ? "bg-violet-600 text-white"
                : "text-zinc-300 hover:bg-white/5"
            }`}
          >
            <HeartPulse className="h-3.5 w-3.5" />
            Library Health
          </button>
        </div>
      </div>

      {!companionConnected && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          Gamify Companion (or GCI-Toolset) is offline. You can inspect split albums and missing
          tags here, and connect Companion to write tags to disk &amp; trigger Navidrome rescans.
        </div>
      )}

      {tagSyncStage !== "idle" && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/30 bg-violet-500/10 px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            {tagSyncStage === "done" ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
            )}
            <span className={tagSyncStage === "writing" ? "font-semibold text-white" : "text-emerald-300"}>
              Writing tags
            </span>
            <span className="text-zinc-500">&rarr;</span>
            <span
              className={
                tagSyncStage === "scanning"
                  ? "font-semibold text-white"
                  : tagSyncStage === "done"
                    ? "text-emerald-300"
                    : "text-zinc-400"
              }
            >
              Scanning Navidrome
            </span>
            <span className="text-zinc-500">&rarr;</span>
            <span className={tagSyncStage === "done" ? "font-semibold text-emerald-300" : "text-zinc-400"}>
              Done
            </span>
          </div>
          {tagSyncStage === "done" && (
            <button
              type="button"
              onClick={() => setTagSyncStage("idle")}
              className="text-[11px] text-zinc-400 hover:text-white"
              aria-label="Dismiss sync status"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {tagErrors.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-100"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {tagErrors.length} file tag error{tagErrors.length === 1 ? "" : "s"} reported
              </span>
            </div>
            <button
              type="button"
              onClick={() => setTagErrors([])}
              aria-label="Dismiss tag errors"
              className="rounded p-0.5 text-amber-200/70 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <ul className="mt-1.5 max-h-28 space-y-0.5 overflow-y-auto pl-6 text-[11px] text-amber-100/90 list-disc">
            {tagErrors.map((err, i) => (
              <li key={`${i}-${err}`} className="break-all">
                {err}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* TAB 1C: MULTI-ARTIST TAG NORMALIZER */}
      {activeSubTab === "multi_artist" && (
        <section data-testid="tag-studio-multi-artist-panel" className="space-y-3">
          <div className="glass-card rounded-2xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-bold text-white">Multi-Artist Tag Normalizer</h2>
                <p className="mt-0.5 text-xs text-zinc-400">
                  Detects combined artist tags using mixed separators (<code>,</code> <code>/</code>{" "}
                  <code>|</code> <code>feat.</code>) and writes true multi-valued <code>ARTISTS</code>{" "}
                  tags so Navidrome indexes each artist separately while protecting band names like
                  &ldquo;Tyler, The Creator&rdquo; &amp; &ldquo;AC/DC&rdquo;.
                </p>
              </div>
              {visibleMultiArtistGroups.length > 0 && (
                <div className="flex shrink-0 items-center gap-2">
                  {splitAllMultiArtistProgress ? (
                    <button
                      type="button"
                      onClick={() => {
                        cancelSplitAllMultiArtistRef.current = true;
                      }}
                      className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/20 px-3.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30"
                    >
                      <X className="h-3.5 w-3.5" />
                      Stop ({splitAllMultiArtistProgress.done}/{splitAllMultiArtistProgress.total})
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="split-all-multi-artists-btn"
                      onClick={() => void handleSplitAllMultiArtists()}
                      disabled={fixingMultiArtistKey !== null}
                      className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500 disabled:opacity-40"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Split All ({visibleMultiArtistGroups.length})
                    </button>
                  )}
                </div>
              )}
            </div>
            {splitAllMultiArtistProgress && (
              <div className="mt-3 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-zinc-300">
                  <span className="truncate">
                    Splitting: <span className="font-semibold text-white">{splitAllMultiArtistProgress.currentName}</span>
                  </span>
                  <span className="shrink-0 tabular-nums text-violet-300">
                    {splitAllMultiArtistProgress.done} / {splitAllMultiArtistProgress.total} groups ({splitAllMultiArtistProgress.updatedTracks} tracks)
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                  <div
                    className="h-full rounded-full bg-violet-500 transition-all duration-200"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          (splitAllMultiArtistProgress.done / Math.max(1, splitAllMultiArtistProgress.total)) * 100
                        )
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
          {visibleMultiArtistGroups.length === 0 ? (
            <div className="glass-card rounded-2xl p-6 text-center text-xs text-zinc-400">
              No combined multi-artist tags detected!
            </div>
          ) : (
            <div className="space-y-2.5">
              {visibleMultiArtistGroups
                .slice(0, 60)
                .map((group) => {
                  const busy = fixingMultiArtistKey === group.rawArtist;
                  return (
                    <div
                      key={group.rawArtist}
                      className="glass-card flex flex-col gap-3 rounded-2xl p-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1.5">
                        <div className="text-sm font-bold text-white">{group.rawArtist}</div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-zinc-400">Split into:</span>
                          {group.proposedArtists.map((a) => (
                            <span
                              key={a}
                              className="rounded-full border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-100"
                            >
                              {a}
                            </span>
                          ))}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {group.trackIds.length} track{group.trackIds.length === 1 ? "" : "s"}
                          {group.sampleTitles.length > 0
                            ? ` · e.g. ${group.sampleTitles.join(", ")}`
                            : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy || !companionConnected}
                        onClick={() => void handleFixMultiArtistGroup(group)}
                        className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
                      >
                        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                        {busy ? "Writing Tags…" : "Split Multi-Artist"}
                      </button>
                    </div>
                  );
                })}
            </div>
          )}
        </section>
      )}

      {activeSubTab === "artists" && (
        <div className="space-y-3" data-testid="duplicate-artists-panel">
          {(visibleDuplicateArtists.length > 0 || ignoredArtistKeys.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-violet-500/25 bg-violet-500/[0.07] px-4 py-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-white">
                  {visibleDuplicateArtists.length} duplicate artist
                  {visibleDuplicateArtists.length === 1 ? "" : "s"} detected
                </p>
                <p className="text-[11px] text-zinc-400">
                  Unifies subtle Unicode punctuation (e.g. · vs •), diacritics, case splits, and
                  clears conflicting MusicBrainz Artist IDs.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {ignoredArtistKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={handleRestoreIgnoredArtists}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restore {ignoredArtistKeys.length} Ignored
                  </button>
                )}
                {mergeAllArtistsProgress ? (
                  <button
                    type="button"
                    onClick={() => {
                      cancelMergeAllArtistsRef.current = true;
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25"
                  >
                    <X className="h-3.5 w-3.5" />
                    Stop ({mergeAllArtistsProgress.done}/{mergeAllArtistsProgress.total})
                  </button>
                ) : (
                  visibleDuplicateArtists.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleMergeAllDuplicateArtists()}
                      disabled={!companionConnected}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-45"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      Merge All ({visibleDuplicateArtists.length})
                    </button>
                  )
                )}
              </div>
            </div>
          )}

          {visibleDuplicateArtists.length === 0 ? (
            <div className="rounded-2xl border border-white/10 bg-white/[0.02] px-6 py-10 text-center">
              <ShieldCheck className="mx-auto mb-2.5 h-8 w-8 text-emerald-400" />
              <p className="text-sm font-semibold text-white">No duplicate artists detected</p>
              <p className="mt-1 text-xs text-zinc-400">
                All artists across your library have clean, consistent spellings and IDs.
              </p>
            </div>
          ) : (
            visibleDuplicateArtists.map((group) => {
              const targetName = artistEdits[group.key] ?? group.suggestedName;
              const isBusy = unifyingArtistKey === group.key;
              return (
                <div
                  key={group.key}
                  className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.025] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-white">{group.suggestedName}</span>
                        <span className="rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                          {group.variants.length} variant{group.variants.length === 1 ? "" : "s"} ·{" "}
                          {group.tracks.length} track{group.tracks.length === 1 ? "" : "s"}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-zinc-400">
                        {group.variants.map((v) => (
                          <span
                            key={v.name}
                            className="rounded-md border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-[11px] text-zinc-200"
                          >
                            {v.name} ({v.trackCount})
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleIgnoreDuplicateArtist(group.key, group.suggestedName)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        Not Same Artist (Ignore)
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || !companionConnected}
                        onClick={() => void handleUnifyDuplicateArtist(group)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-45"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitMerge className="h-3.5 w-3.5" />
                        )}
                        Unify Artist
                      </button>
                    </div>
                  </div>

                  <div className="max-w-md">
                    <label className="mb-1 block text-[11px] font-medium text-zinc-400">
                      Unified Artist Name
                    </label>
                    <input
                      type="text"
                      value={targetName}
                      onChange={(e) =>
                        setArtistEdits((prev) => ({ ...prev, [group.key]: e.target.value }))
                      }
                      className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-1.5 text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* TAB 1: SPLIT MULTI-ARTIST ALBUM UNIFIER */}
      {activeSubTab === "split" && (
        <div className="space-y-3">
          {(visibleSplitGroups.length > 0 || ignoredSplitKeys.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-violet-500/25 bg-violet-500/[0.07] px-4 py-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-white">
                  {mergeAllProgress
                    ? `Merging ${mergeAllProgress.done + 1} / ${mergeAllProgress.total}: ${mergeAllProgress.currentTitle}`
                    : `${visibleSplitGroups.length} split multi-artist album${visibleSplitGroups.length === 1 ? "" : "s"} ready to unify`}
                </p>
                <p className="text-[11px] text-zinc-400">
                  Writes unified Album Artist &amp; Compilation tags to disk while keeping per-track artist credits intact.
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {ignoredSplitKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={handleResetIgnoredSplitAlbums}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 underline decoration-zinc-500/70 underline-offset-2 transition hover:bg-white/5 hover:text-white"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Reset ignored ({ignoredSplitKeys.length})
                  </button>
                )}
                {visibleSplitGroups.length > 0 &&
                  (mergeAllProgress ? (
                    <button
                      type="button"
                      onClick={() => {
                        cancelMergeAllRef.current = true;
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/20 px-3.5 py-2 text-xs font-semibold text-rose-100 transition hover:bg-rose-500/30"
                    >
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={Boolean(mergingKey) || !companionConnected}
                      onClick={() => void handleMergeAllSplitGroups()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500 disabled:opacity-50"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      Merge All ({visibleSplitGroups.length})
                    </button>
                  ))}
              </div>
            </div>
          )}

          {visibleSplitGroups.length === 0 ? (
            <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-8 text-center">
              <Check className="mx-auto h-8 w-8 text-emerald-400" />
              <p className="mt-2 text-sm font-semibold text-white">No split albums detected</p>
              <p className="mt-1 text-xs text-zinc-400">
                All albums in your loaded library already have unified Album Artist tags.
              </p>
            </div>
          ) : (
            visibleSplitGroups.map((group) => {
              const edit = getSplitEdit(group);
              const isMerging = mergingKey === group.normalizedTitle;
              const separateCoversLikely = isLikelySeparateCovers(group);
              return (
                <div
                  key={group.normalizedTitle}
                  className="rounded-2xl border border-white/10 bg-white/[0.03] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-white">{group.displayTitle}</h3>
                        <span className="rounded-full border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                          Split into {group.albums.length} albums
                        </span>
                        {separateCoversLikely && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/35 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-200">
                            <AlertTriangle className="h-3 w-3" />
                            Likely separate covers (different years / artists)
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-zinc-400">
                        Divergent artists:{" "}
                        <span className="text-zinc-200">{group.distinctArtists.join(" · ")}</span>
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isMerging}
                        onClick={() => handleIgnoreSplitGroup(group)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.04] px-3 py-2 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        Not Same Album (Ignore)
                      </button>
                      <button
                        type="button"
                        disabled={isMerging || !companionConnected}
                        onClick={() => void handleMergeSplitGroup(group)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
                      >
                        {isMerging ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitMerge className="h-3.5 w-3.5" />
                        )}
                        {isMerging ? "Merging…" : "Unify Album"}
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <label className="block">
                      <span className="text-[11px] font-medium text-zinc-400">Target Album</span>
                      <input
                        type="text"
                        value={edit.albumName}
                        onChange={(e) =>
                          setSplitEdits((prev) => ({
                            ...prev,
                            [group.normalizedTitle]: { ...edit, albumName: e.target.value },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-xs text-white focus:border-violet-500 focus:outline-none"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[11px] font-medium text-zinc-400">
                        Unified Album Artist
                      </span>
                      <input
                        type="text"
                        value={edit.albumArtist}
                        onChange={(e) =>
                          setSplitEdits((prev) => ({
                            ...prev,
                            [group.normalizedTitle]: { ...edit, albumArtist: e.target.value },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-xs text-white focus:border-violet-500 focus:outline-none"
                      />
                    </label>
                    <label className="flex items-end gap-2 pb-1.5 text-xs text-zinc-300">
                      <input
                        type="checkbox"
                        checked={edit.compilation}
                        onChange={(e) =>
                          setSplitEdits((prev) => ({
                            ...prev,
                            [group.normalizedTitle]: { ...edit, compilation: e.target.checked },
                          }))
                        }
                        className="h-4 w-4 rounded border-white/20 bg-black/40 text-violet-500"
                      />
                      Mark as Compilation (TCMP=1)
                    </label>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* TAB 2: PICARD ALBUM MATCHER */}
      {activeSubTab === "picard" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left: Library Album Picker */}
          <div className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.02] p-3 lg:col-span-5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-zinc-500" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter albums by title, artist, genre..."
                className="w-full rounded-xl border border-white/10 bg-black/30 py-2 pl-8 pr-3 text-xs text-white placeholder-zinc-500 focus:border-violet-500 focus:outline-none"
              />
            </div>
            <div className="max-h-[460px] space-y-1 overflow-y-auto pr-1">
              {filteredAlbums.map((alb) => {
                const active = alb.id === selectedAlbumId;
                return (
                  <button
                    key={alb.id}
                    type="button"
                    onClick={() => void handleSelectAlbum(alb)}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                      active
                        ? "border border-violet-500/40 bg-violet-600/20 text-white"
                        : "border border-transparent hover:bg-white/5 text-zinc-300"
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold">{alb.name}</p>
                      <p className="truncate text-[11px] text-zinc-400">
                        {alb.artist} {alb.year ? `· ${alb.year}` : ""}{" "}
                        {alb.genre ? `· ${alb.genre}` : ""}
                      </p>
                    </div>
                    <span className="shrink-0 text-[10px] text-zinc-500">
                      {alb.songCount} trk
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right: MusicBrainz / Apple Music Match Workbench */}
          <div className="space-y-4 rounded-2xl border border-white/10 bg-white/[0.02] p-4 lg:col-span-7">
            {!selectedAlbum ? (
              <div className="flex h-64 flex-col items-center justify-center text-center text-zinc-400">
                <Disc3 className="h-9 w-9 text-zinc-600" />
                <p className="mt-2 text-sm font-medium text-zinc-200">
                  Select an album on the left
                </p>
                <p className="mt-1 text-xs">
                  Lookup canonical MusicBrainz &amp; Apple Music releases, preview tag diffs, and
                  write directly to disk.
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-white">{selectedAlbum.name}</h2>
                    <p className="text-xs text-zinc-400">
                      {selectedAlbum.artist} · {albumTracks.length || selectedAlbum.songCount}{" "}
                      tracks
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={lookingUp || loadingAlbumTracks || !companionConnected}
                    onClick={() => void handlePicardLookup()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
                  >
                    {lookingUp ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    {lookingUp ? "Matching…" : "Lookup MusicBrainz & Apple"}
                  </button>
                </div>

                {lookupResults.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Release Candidates
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {lookupResults.map((cand) => {
                        const isPicked = cand.id === selectedCandidate?.id;
                        return (
                          <button
                            key={cand.id}
                            type="button"
                            onClick={() => setSelectedCandidateId(cand.id)}
                            className={`flex items-center gap-2.5 rounded-xl border p-2 text-left transition ${
                              isPicked
                                ? "border-violet-400/60 bg-violet-500/15"
                                : "border-white/10 bg-black/20 hover:border-white/25"
                            }`}
                          >
                            {cand.coverUrl ? (
                              <img
                                src={cand.coverUrl}
                                alt=""
                                className="h-11 w-11 shrink-0 rounded-lg object-cover"
                              />
                            ) : (
                              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white/5">
                                <Music2 className="h-5 w-5 text-zinc-500" />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-semibold text-white">
                                {cand.title}
                              </p>
                              <p className="truncate text-[11px] text-zinc-400">
                                {cand.albumArtist}
                              </p>
                              <div className="mt-0.5 flex flex-wrap gap-1 text-[10px]">
                                <span className="rounded bg-white/10 px-1.5 py-0.2 text-zinc-200 uppercase">
                                  {cand.source}
                                </span>
                                {cand.year && (
                                  <span className="text-zinc-400">{cand.year}</span>
                                )}
                                {cand.genre && (
                                  <span className="text-emerald-300">{cand.genre}</span>
                                )}
                                {cand.trackCount > 0 && (
                                  <span className="text-zinc-400">{cand.trackCount} trk</span>
                                )}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedCandidate && (
                  <div className="space-y-3 rounded-xl border border-white/10 bg-black/25 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-white">
                        Proposed Tag Diff ({albumTracks.length} tracks)
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {selectedCandidate.coverUrl && (
                          <button
                            type="button"
                            disabled={embeddingCover || !companionConnected}
                            onClick={() => void handleEmbedCandidateCover()}
                            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-50"
                          >
                            {embeddingCover ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <ImageIcon className="h-3 w-3" />
                            )}
                            Embed Cover
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={applyingPicard || !companionConnected}
                          onClick={() => void handleApplyPicardMatch()}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                        >
                          {applyingPicard ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          Apply Tags to Disk
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px]">
                      <div className="rounded-lg bg-white/[0.03] p-2">
                        <span className="text-zinc-400">Album Artist:</span>{" "}
                        <span className="text-zinc-400 line-through">{selectedAlbum.artist}</span>{" "}
                        <span className="font-semibold text-emerald-300">
                          &rarr; {selectedCandidate.albumArtist}
                        </span>
                      </div>
                      <div className="rounded-lg bg-white/[0.03] p-2">
                        <span className="text-zinc-400">Genre / Year:</span>{" "}
                        <span className="font-semibold text-emerald-300">
                          {selectedCandidate.genre || "Keep existing"} ·{" "}
                          {selectedCandidate.year || "Keep existing"}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: BATCH BPM & GENRE FIXER */}
      {activeSubTab === "batch" && (
        <div className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.02] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setBatchFilter("missing_bpm")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  batchFilter === "missing_bpm"
                    ? "bg-violet-600 text-white"
                    : "bg-white/5 text-zinc-300 hover:bg-white/10"
                }`}
              >
                Missing BPM
              </button>
              <button
                type="button"
                onClick={() => setBatchFilter("missing_genre")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  batchFilter === "missing_genre"
                    ? "bg-violet-600 text-white"
                    : "bg-white/5 text-zinc-300 hover:bg-white/10"
                }`}
              >
                Missing Genre
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={batchRunning || batchTracks.length === 0 || !companionConnected}
                onClick={() => void handleRunBatchTag("bpm")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/35 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
              >
                {batchRunning ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Activity className="h-3.5 w-3.5" />
                )}
                Auto-Tag BPM (Top 25)
              </button>
              <button
                type="button"
                disabled={batchRunning || batchTracks.length === 0 || !companionConnected}
                onClick={() => void handleRunBatchTag("full")}
                className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                {batchRunning ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )}
                Enrich Genre + BPM + Cover (Top 25)
              </button>
            </div>
          </div>

          <div className="max-h-[420px] divide-y divide-white/5 overflow-y-auto rounded-xl border border-white/5">
            {batchTracks.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-400">
                No tracks matching this filter (all loaded tracks have tags!).
              </div>
            ) : (
              batchTracks.map((tr) => (
                <div key={tr.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-white">{tr.title}</p>
                    <p className="truncate text-[11px] text-zinc-400">
                      {tr.artist} · {tr.album}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[10px]">
                    <span className="rounded bg-white/5 px-2 py-0.5 text-zinc-300">
                      {tr.genre || "No genre"}
                    </span>
                    <span className="rounded bg-white/5 px-2 py-0.5 text-zinc-300">
                      {tr.bpm ? `${Math.round(tr.bpm)} BPM` : "No BPM"}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 4: LIBRARY HEALTH & AUDIO FORENSICS */}
      {activeSubTab === "health" && (
        <div className="space-y-4">
          {/* Broken / Missing Cover Art Scanner & Repair */}
          <div className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.02] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <ImageOff className="h-4 w-4 text-amber-300" />
                  <h2 className="text-sm font-semibold text-white">Broken / Missing Cover Art</h2>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      brokenCoverAlbums.length > 0
                        ? "border border-amber-400/35 bg-amber-500/15 text-amber-200"
                        : "border border-emerald-400/30 bg-emerald-500/15 text-emerald-300"
                    }`}
                  >
                    {brokenCoverAlbums.length} album{brokenCoverAlbums.length === 1 ? "" : "s"}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-zinc-400">
                  {fixAllArtProgress
                    ? `Repairing ${fixAllArtProgress.done + 1} / ${fixAllArtProgress.total}: ${fixAllArtProgress.currentAlbum}`
                    : "Detects albums with missing or failed cover art and embeds high-res artwork from Apple Music / Cover Art Archive."}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {fixAllArtProgress ? (
                  <button
                    type="button"
                    onClick={() => {
                      cancelFixAllArtRef.current = true;
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/40 bg-rose-500/20 px-3.5 py-2 text-xs font-semibold text-rose-100 transition hover:bg-rose-500/30"
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      brokenCoverAlbums.length === 0 ||
                      Boolean(fixingArtAlbumId) ||
                      !companionConnected
                    }
                    onClick={() => void handleFixAllBrokenArt()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500/90 px-3.5 py-2 text-xs font-semibold text-black transition hover:bg-amber-400 disabled:opacity-50"
                  >
                    <ImageIcon className="h-3.5 w-3.5" />
                    Fix All Broken Art ({brokenCoverAlbums.length})
                  </button>
                )}
              </div>
            </div>

            {brokenCoverAlbums.length === 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] px-3.5 py-2.5 text-xs text-emerald-200">
                <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                <span>All loaded albums have valid cover art.</span>
              </div>
            ) : (
              <div className="max-h-[300px] divide-y divide-white/5 overflow-y-auto rounded-xl border border-white/5">
                {brokenCoverAlbums.map((alb) => {
                  const st = artFixStatus[alb.id];
                  const isFixing = fixingArtAlbumId === alb.id;
                  return (
                    <div
                      key={alb.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {alb.coverArtUrl && !failedCoverIds.has(alb.id) ? (
                          <img
                            src={alb.coverArtUrl}
                            alt=""
                            onError={() =>
                              setFailedCoverIds((prev) => {
                                if (prev.has(alb.id)) return prev;
                                const next = new Set(prev);
                                next.add(alb.id);
                                return next;
                              })
                            }
                            className="h-9 w-9 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                          />
                        ) : (
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/25">
                            <ImageOff className="h-4 w-4" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold text-white">{alb.name}</p>
                          <p className="truncate text-[11px] text-zinc-400">
                            {alb.artist} · {alb.songCount} trk
                            {failedCoverIds.has(alb.id) ? " · Broken image URL" : " · Missing cover"}
                          </p>
                          {st && (
                            <p
                              className={`mt-0.5 truncate text-[11px] ${
                                st.status === "error"
                                  ? "text-rose-300"
                                  : st.status === "done"
                                    ? "text-emerald-300"
                                    : "text-violet-300"
                              }`}
                            >
                              {st.message}
                            </p>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(fixingArtAlbumId) || !companionConnected}
                        onClick={() => void handleFixAlbumArt(alb)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-3 py-1.5 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/25 disabled:opacity-50"
                      >
                        {isFixing ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <ImageIcon className="h-3 w-3" />
                        )}
                        {isFixing ? "Fixing…" : "Fix Art"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.02] p-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                <h2 className="text-sm font-semibold text-white">
                  Library Health &amp; Audio Forensics
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-zinc-400">
                Detect fake-FLAC upsamples (&lt;16 kHz spectral shelf), clipping peaks (&ge;0.0 dBFS),
                incomplete albums, and duplicate tracks via Companion.
              </p>
            </div>
            <button
              type="button"
              disabled={forensicsRunning || !companionConnected || serverTrackCount === 0}
              onClick={() => void handleRunForensics()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
            >
              {forensicsRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <HeartPulse className="h-3.5 w-3.5" />
              )}
              {forensicsRunning ? "Scanning…" : "Run Forensics"}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-2xl border border-emerald-400/25 bg-emerald-500/10 p-3.5">
              <p className="text-[11px] font-medium text-emerald-200">True Lossless</p>
              <p className="mt-1 text-2xl font-bold text-white">
                {forensicsResult ? forensicsResult.summary.trueLossless : "—"}
              </p>
            </div>
            <div className="rounded-2xl border border-rose-400/25 bg-rose-500/10 p-3.5">
              <p className="text-[11px] font-medium text-rose-200">
                Suspect Upsample / Fake-FLAC
              </p>
              <p className="mt-1 text-2xl font-bold text-white">
                {forensicsResult ? forensicsResult.summary.suspectUpsample : "—"}
              </p>
            </div>
            <div className="rounded-2xl border border-amber-400/25 bg-amber-500/10 p-3.5">
              <p className="text-[11px] font-medium text-amber-200">Clipping Alerts</p>
              <p className="mt-1 text-2xl font-bold text-white">
                {forensicsResult ? forensicsResult.summary.clippingAlerts : "—"}
              </p>
            </div>
            <div className="rounded-2xl border border-violet-400/25 bg-violet-500/10 p-3.5">
              <p className="text-[11px] font-medium text-violet-200">Incomplete / Duplicates</p>
              <p className="mt-1 text-2xl font-bold text-white">
                {forensicsResult
                  ? forensicsResult.summary.incompleteAlbums + forensicsResult.summary.duplicates
                  : visibleSplitGroups.length + localDuplicateCount}
              </p>
            </div>
          </div>

          {forensicsError && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{forensicsError}</span>
            </div>
          )}

          {!forensicsResult ? (
            <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-8 text-center">
              <ShieldCheck className="mx-auto h-8 w-8 text-zinc-500" />
              <p className="mt-2 text-sm font-semibold text-white">
                {companionConnected
                  ? "Ready to run Audio Forensics"
                  : "Companion offline — local summary shown"}
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                {companionConnected
                  ? `Will inspect up to ${Math.min(50, serverTrackCount)} server-backed track(s) inside your music library.`
                  : "Connect Gamify Companion to probe lossless spectral purity and peak clipping on disk."}
              </p>
            </div>
          ) : (
            <div className="space-y-2 rounded-2xl border border-white/10 bg-white/[0.02] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-zinc-400">
                <span>
                  Scanned {forensicsResult.summary.total} track(s) ·{" "}
                  {forensicsResult.ffmpegAvailable
                    ? "FFmpeg spectral probe active"
                    : "FFmpeg unavailable (container-only check)"}
                </span>
              </div>
              <div className="max-h-[420px] divide-y divide-white/5 overflow-y-auto rounded-xl border border-white/5">
                {forensicsResult.reports.map((rep) => {
                  const badgeTone =
                    rep.purity === "true_lossless"
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-400/30"
                      : rep.purity === "suspect_upsample"
                        ? "bg-rose-500/15 text-rose-200 border-rose-400/35"
                        : rep.purity === "lossy_transcode"
                          ? "bg-sky-500/15 text-sky-200 border-sky-400/30"
                          : "bg-white/10 text-zinc-300 border-white/15";
                  const label =
                    rep.purity === "true_lossless"
                      ? "True Lossless"
                      : rep.purity === "suspect_upsample"
                        ? "Suspect Upsample"
                        : rep.purity === "lossy_transcode"
                          ? "Lossy"
                          : "Unverified";
                  return (
                    <div
                      key={`${rep.trackId ?? ""}:${rep.path}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-white">{rep.path}</p>
                        {rep.warnings.length > 0 && (
                          <p className="truncate text-[11px] text-amber-300">{rep.warnings[0]}</p>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[10px]">
                        <span className={`rounded border px-2 py-0.5 font-semibold ${badgeTone}`}>
                          {label}
                        </span>
                        {typeof rep.highFreqRolloffHz === "number" && (
                          <span className="rounded bg-white/5 px-2 py-0.5 text-zinc-300">
                            {(rep.highFreqRolloffHz / 1000).toFixed(1)} kHz
                          </span>
                        )}
                        {typeof rep.maxVolumeDb === "number" && (
                          <span className="rounded bg-white/5 px-2 py-0.5 text-zinc-300">
                            {rep.maxVolumeDb.toFixed(1)} dBFS
                          </span>
                        )}
                        {rep.clippingAlert && (
                          <span className="rounded border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-200">
                            Clipping
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
