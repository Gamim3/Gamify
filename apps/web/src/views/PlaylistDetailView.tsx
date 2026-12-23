import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  Check,
  Clock,
  CloudDownload,
  Disc3,
  Download,
  Edit3,
  EyeOff,
  FileSpreadsheet,
  FileText,
  HardDrive,
  Headphones,
  Heart,
  Layers,
  ListMusic,
  ListPlus,
  ListStart,
  MoreHorizontal,
  MoreVertical,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Share2,
  Shuffle,
  Sparkles,
  Trash2,
  User,
  X,
} from "lucide-react";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { PlayingEqBars } from "../components/PlayingEqBars";
import { UnifiedTrackTable } from "../components/UnifiedTrackTable";
import { useViewportProfile } from "../hooks/useViewportProfile";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { camelotCompatibility, inferCamelotKey } from "../lib/deepMixEngine";
import {
  buildMagicEnhancedPlaylist,
  getLocalPlaylistById,
  getLocalPlaylistsAccountKey,
  getPlaylistTransitionPref,
  registerPlaylistPlaybackQueue,
  removeLocalPlaylist,
  renameLocalPlaylist,
  resolveLocalPlaylistTracks,
  setLocalPlaylistCoverArt,
  setPlaylistTransitionPref,
  subscribeLocalPlaylists,
  syncPlaylistsWithCompanion,
  toPlaylistSummary,
  updateLocalPlaylist,
  type LocalPlaylist,
  type PlaylistTransitionPref,
} from "../lib/localPlaylists";
import {
  exportCsvPlaylist,
  exportM3u,
  findPlaylistDuplicates,
} from "../lib/playlistFormats";
import {
  isPlaylistExcludedFromFlow,
  togglePlaylistExcludedFromFlow,
} from "../lib/playHistory";
import { samplePlaylistAnchors } from "../lib/smartQueueFlowEngine";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, Track } from "../types/music";

type DetailTab = "tracks" | "artists" | "albums" | "insights";

const LOSSLESS_SUFFIXES = new Set([
  "flac",
  "alac",
  "wav",
  "aiff",
  "aif",
  "ape",
  "wv",
  "dsf",
  "dff",
  "pcm",
]);

function isLosslessTrack(track: Track): boolean {
  const suffix = (track.suffix ?? "").trim().toLowerCase();
  if (LOSSLESS_SUFFIXES.has(suffix)) return true;
  if (track.bitDepth && track.bitDepth >= 16 && (!track.bitrateKbps || track.bitrateKbps >= 500)) {
    return true;
  }
  return false;
}

function formatTotalDuration(secs: number): string {
  const mins = Math.round(secs / 60);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").trim() || "playlist";
}

function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface ArtistBucket {
  key: string;
  name: string;
  artistId?: string;
  tracks: Track[];
  totalSecs: number;
  coverArtUrl?: string;
}

interface AlbumBucket {
  key: string;
  id: string;
  name: string;
  artist: string;
  artistId?: string;
  year?: number;
  tracks: Track[];
  coverArtUrl?: string;
  palette: [string, string, string];
}

interface RecommendedTrackItem {
  track: Track;
  score: number;
  tag: string;
}

function scoreRecommendedTracks(
  allTracks: Track[],
  playlistTracks: Track[]
): RecommendedTrackItem[] {
  const existingIds = new Set(playlistTracks.map((t) => t.id));
  const candidates = allTracks.filter((t) => !existingIds.has(t.id));
  if (candidates.length === 0) return [];

  if (playlistTracks.length === 0) {
    return candidates
      .map((cand) => {
        let score = 0;
        let tag = cand.genre?.trim() || (cand.bpm ? `${Math.round(cand.bpm)} BPM` : "Library Pick");
        if (cand.starred) {
          score += 35;
          tag = "Favorite";
        }
        if (cand.rating && cand.rating > 0) {
          score += cand.rating * 6;
        }
        if (cand.plays && cand.plays > 0) {
          score += Math.min(20, cand.plays);
          if (!cand.starred && cand.plays >= 3) tag = "Top Played";
        }
        if (cand.dateAdded) {
          const ts = Date.parse(cand.dateAdded);
          if (Number.isFinite(ts)) score += 6;
        }
        if (cand.year && cand.year >= 2020) score += 3;
        return { track: cand, score, tag };
      })
      .sort((a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title));
  }

  const artistSet = new Set<string>();
  const genreSet = new Set<string>();
  const moodSet = new Set<string>();
  const camelotSet = new Set<string>();
  const bpms: number[] = [];

  for (const t of playlistTracks) {
    if (t.artist?.trim()) artistSet.add(t.artist.trim().toLowerCase());
    const genres = t.genres && t.genres.length > 0 ? t.genres : t.genre ? [t.genre] : [];
    for (const g of genres) {
      if (g.trim()) genreSet.add(g.trim().toLowerCase());
    }
    const moods = t.moods && t.moods.length > 0 ? t.moods : t.mood ? [t.mood] : [];
    for (const m of moods) {
      if (m.trim()) moodSet.add(m.trim().toLowerCase());
    }
    if (typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm > 0) {
      bpms.push(t.bpm);
    }
    camelotSet.add(inferCamelotKey(t));
  }

  bpms.sort((a, b) => a - b);
  const medianBpm =
    bpms.length > 0
      ? bpms.length % 2 === 1
        ? bpms[Math.floor(bpms.length / 2)]
        : (bpms[bpms.length / 2 - 1] + bpms[bpms.length / 2]) / 2
      : null;

  return candidates
    .map((cand) => {
      let score = 0;
      let tag = "";

      const candArtist = cand.artist?.trim().toLowerCase() || "";
      if (candArtist && artistSet.has(candArtist)) {
        score += 40;
        tag = "Same Artist";
      }

      const candGenres =
        cand.genres && cand.genres.length > 0 ? cand.genres : cand.genre ? [cand.genre] : [];
      for (const g of candGenres) {
        if (genreSet.has(g.trim().toLowerCase())) {
          score += 24;
          if (!tag) tag = g.trim();
          break;
        }
      }

      const candMoods =
        cand.moods && cand.moods.length > 0 ? cand.moods : cand.mood ? [cand.mood] : [];
      for (const m of candMoods) {
        if (moodSet.has(m.trim().toLowerCase())) {
          score += 18;
          if (!tag) tag = m.trim();
          break;
        }
      }

      if (
        medianBpm !== null &&
        typeof cand.bpm === "number" &&
        Number.isFinite(cand.bpm) &&
        cand.bpm > 0
      ) {
        const diff = Math.abs(cand.bpm - medianBpm);
        if (diff <= 8) {
          score += 18;
          if (!tag) tag = `${Math.round(cand.bpm)} BPM`;
        } else if (diff <= 16) {
          score += 10;
          if (!tag) tag = `${Math.round(cand.bpm)} BPM`;
        }
      }

      const candKey = inferCamelotKey(cand);
      let bestHarmonic: "exact" | "adjacent" | "relative" | "neutral" = "neutral";
      for (const pk of camelotSet) {
        const compat = camelotCompatibility(pk, candKey);
        if (compat === "exact") {
          bestHarmonic = "exact";
          break;
        }
        if (compat === "adjacent" || compat === "relative") {
          bestHarmonic = compat;
        }
      }
      if (bestHarmonic === "exact") {
        score += 14;
        if (!tag) tag = `Key ${candKey}`;
      } else if (bestHarmonic === "adjacent" || bestHarmonic === "relative") {
        score += 9;
        if (!tag) tag = `Harmonic ${candKey}`;
      }

      if (cand.starred) score += 8;
      if (cand.rating && cand.rating > 0) score += cand.rating * 2;
      if (cand.plays && cand.plays > 0) score += Math.min(6, Math.floor(cand.plays / 4));

      if (!tag) {
        tag = cand.bpm
          ? `${Math.round(cand.bpm)} BPM`
          : cand.genre?.trim() || (cand.starred ? "Favorite" : "Similar Vibe");
      }

      return { track: cand, score, tag };
    })
    .sort((a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title));
}

export function PlaylistDetailView() {
  const viewport = useViewportProfile();
  const isPhone = (viewport.width || 1280) < 768;

  const playlistId = useEmifyStore((s) => s.selectedPlaylistId);
  const serverPlaylists = useEmifyStore((s) => s.playlists);
  const allTracks = useEmifyStore((s) => s.tracks);
  const allAlbums = useEmifyStore((s) => s.albums);
  const storeSelectedTracks = useEmifyStore((s) => s.selectedPlaylistTracks);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  const goBack = useEmifyStore((s) => s.goBack);
  const navigate = useEmifyStore((s) => s.navigate);
  const historyIndex = useEmifyStore((s) => s.historyIndex);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const applyPlaylistTransitionOverride = useEmifyStore((s) => s.applyPlaylistTransitionOverride);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const addTracksToPlaylist = useEmifyStore((s) => s.addTracksToPlaylist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const removeOfflineTracksBatch = useEmifyStore((s) => s.removeOfflineTracksBatch);
  const removeTrackFromPlaylist = useEmifyStore((s) => s.removeTrackFromPlaylist);
  const deletePlaylist = useEmifyStore((s) => s.deletePlaylist);
  const favoritePlaylistIds = useEmifyStore((s) => s.favoritePlaylistIds);
  const toggleFavoritePlaylist = useEmifyStore((s) => s.toggleFavoritePlaylist);

  const accountKey = useMemo(() => getLocalPlaylistsAccountKey(serverConfig), [serverConfig]);

  const [localPlaylist, setLocalPlaylist] = useState<LocalPlaylist | null>(() =>
    playlistId ? getLocalPlaylistById(accountKey, playlistId) : null
  );
  const [activeTab, setActiveTab] = useState<DetailTab>("tracks");
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [addPickerOpen, setAddPickerOpen] = useState(false);
  const [addSearch, setAddSearch] = useState("");
  const [recOffset, setRecOffset] = useState(0);
  const [mobileRowMenuId, setMobileRowMenuId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [excludedFromFlow, setExcludedFromFlow] = useState<boolean>(() =>
    isPlaylistExcludedFromFlow(playlistId)
  );
  const [magicEnhanceEnabled, setMagicEnhanceEnabled] = useState(false);
  const [dismissedMagicIds, setDismissedMagicIds] = useState<Set<string>>(() => new Set());
  const [transitionPref, setTransitionPref] = useState<PlaylistTransitionPref>(() =>
    getPlaylistTransitionPref(playlistId)
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const offlineSet = useMemo(() => new Set(offlineTrackIds), [offlineTrackIds]);

  useEffect(() => {
    setLocalPlaylist(playlistId ? getLocalPlaylistById(accountKey, playlistId) : null);
    setExcludedFromFlow(isPlaylistExcludedFromFlow(playlistId));
    setTransitionPref(getPlaylistTransitionPref(playlistId));
    setMagicEnhanceEnabled(false);
    setDismissedMagicIds(new Set());
    setConfirmDelete(false);
    setMenuOpen(false);
    setRecOffset(0);
    setMobileRowMenuId(null);
    return subscribeLocalPlaylists(() => {
      setLocalPlaylist(playlistId ? getLocalPlaylistById(accountKey, playlistId) : null);
    });
  }, [accountKey, playlistId]);

  useEffect(() => {
    if (!mobileRowMenuId) return;
    const onDown = () => setMobileRowMenuId(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileRowMenuId(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [mobileRowMenuId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const triggerSync = useCallback(() => {
    const base = serverConfig.companionUrl?.trim();
    if (!base) return;
    void syncPlaylistsWithCompanion(base, companionAuthHeaders(serverConfig), accountKey);
  }, [serverConfig, accountKey]);

  const serverPlaylist = useMemo(
    () => serverPlaylists.find((p) => p.id === playlistId) ?? null,
    [serverPlaylists, playlistId]
  );

  const isLocalFirst = localPlaylist !== null;

  const tracks = useMemo<Track[]>(() => {
    const resolved = localPlaylist
      ? resolveLocalPlaylistTracks(localPlaylist, allTracks)
      : storeSelectedTracks;
    if (playlistId && resolved.length > 0) {
      registerPlaylistPlaybackQueue(resolved, playlistId);
    }
    return resolved;
  }, [localPlaylist, allTracks, storeSelectedTracks, playlistId]);

  const playlist = useMemo(() => {
    if (localPlaylist) {
      return toPlaylistSummary(localPlaylist, allTracks);
    }
    return serverPlaylist;
  }, [localPlaylist, allTracks, serverPlaylist]);

  const filteredTracks = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return tracks;
    return tracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q)
    );
  }, [tracks, filterText]);

  const magicEnhancedEntries = useMemo(() => {
    if (IS_GAMIFY_LITE || !magicEnhanceEnabled) return null;
    return buildMagicEnhancedPlaylist(filteredTracks, allTracks, {
      dismissedIds: dismissedMagicIds,
      everyN: 3,
      playlistId,
    });
  }, [magicEnhanceEnabled, filteredTracks, allTracks, dismissedMagicIds, playlistId]);

  const pickerCandidates = useMemo(() => {
    const existing = new Set(tracks.map((t) => t.id));
    const q = addSearch.trim().toLowerCase();
    return allTracks
      .filter((t) => !existing.has(t.id))
      .filter((t) =>
        !q
          ? true
          : t.title.toLowerCase().includes(q) ||
            t.artist.toLowerCase().includes(q) ||
            t.album.toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [allTracks, tracks, addSearch]);

  const allScoredRecs = useMemo(
    () => scoreRecommendedTracks(allTracks, tracks),
    [allTracks, tracks]
  );

  const recommendedItems = useMemo(() => {
    const PAGE_SIZE = 7;
    if (allScoredRecs.length === 0) return [];
    const count = Math.min(PAGE_SIZE, allScoredRecs.length);
    const start = recOffset % allScoredRecs.length;
    const out: RecommendedTrackItem[] = [];
    for (let i = 0; i < count; i++) {
      out.push(allScoredRecs[(start + i) % allScoredRecs.length]);
    }
    return out;
  }, [allScoredRecs, recOffset]);

  const artistBuckets = useMemo<ArtistBucket[]>(() => {
    const map = new Map<string, ArtistBucket>();
    for (const t of tracks) {
      const name = t.artist?.trim() || "Unknown Artist";
      const key = name.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.tracks.push(t);
        existing.totalSecs += t.durationSecs || 0;
        if (!existing.coverArtUrl && t.coverArtUrl) existing.coverArtUrl = t.coverArtUrl;
        if (!existing.artistId && t.artistId) existing.artistId = t.artistId;
      } else {
        map.set(key, {
          key,
          name,
          artistId: t.artistId,
          tracks: [t],
          totalSecs: t.durationSecs || 0,
          coverArtUrl: t.coverArtUrl,
        });
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => b.tracks.length - a.tracks.length || a.name.localeCompare(b.name)
    );
  }, [tracks]);

  const albumBuckets = useMemo<AlbumBucket[]>(() => {
    const map = new Map<string, AlbumBucket>();
    for (const t of tracks) {
      const albumName = t.album?.trim() || "Unknown Album";
      const albumArtist = (t.albumArtist || t.artist || "Unknown Artist").trim();
      const key = t.albumId || `${albumName.toLowerCase()}::${albumArtist.toLowerCase()}`;
      const existing = map.get(key);
      if (existing) {
        existing.tracks.push(t);
        if (!existing.coverArtUrl && t.coverArtUrl) existing.coverArtUrl = t.coverArtUrl;
        if (!existing.year && t.year) existing.year = t.year;
      } else {
        map.set(key, {
          key,
          id: t.albumId || key,
          name: albumName,
          artist: albumArtist,
          artistId: t.artistId,
          year: t.year,
          tracks: [t],
          coverArtUrl: t.coverArtUrl,
          palette: t.palette ?? ["#6366f1", "#4c1d95", "#0f1018"],
        });
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => b.tracks.length - a.tracks.length || a.name.localeCompare(b.name)
    );
  }, [tracks]);

  const insights = useMemo(() => {
    const totalSecs = tracks.reduce((sum, t) => sum + (t.durationSecs || 0), 0);
    const losslessCount = tracks.filter(isLosslessTrack).length;
    const losslessPct = tracks.length > 0 ? Math.round((losslessCount / tracks.length) * 100) : 0;

    // BPM range & median
    const bpms = tracks
      .map((t) => t.bpm)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
    let bpmMin: number | null = null;
    let bpmMax: number | null = null;
    let bpmMedian: number | null = null;
    if (bpms.length > 0) {
      bpmMin = Math.round(bpms[0]);
      bpmMax = Math.round(bpms[bpms.length - 1]);
      const mid = Math.floor(bpms.length / 2);
      bpmMedian = Math.round(
        bpms.length % 2 === 1 ? bpms[mid] : (bpms[mid - 1] + bpms[mid]) / 2
      );
    }

    // Codec breakdown
    const codecCounts = new Map<string, number>();
    for (const t of tracks) {
      const label = (t.suffix?.trim() || "Unknown").toUpperCase();
      codecCounts.set(label, (codecCounts.get(label) ?? 0) + 1);
    }
    const codecs = Array.from(codecCounts.entries())
      .map(([codec, count]) => ({
        codec,
        count,
        pct: tracks.length > 0 ? Math.round((count / tracks.length) * 100) : 0,
        lossless: LOSSLESS_SUFFIXES.has(codec.toLowerCase()),
      }))
      .sort((a, b) => b.count - a.count || a.codec.localeCompare(b.codec));

    // Top genres
    const genreCounts = new Map<string, number>();
    for (const t of tracks) {
      const list = t.genres && t.genres.length > 0 ? t.genres : t.genre ? [t.genre] : [];
      for (const g of list) {
        const clean = g.trim();
        if (!clean) continue;
        genreCounts.set(clean, (genreCounts.get(clean) ?? 0) + 1);
      }
    }
    const topGenres = Array.from(genreCounts.entries())
      .map(([genre, count]) => ({ genre, count }))
      .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre))
      .slice(0, 6);

    // Top eras (decades)
    const eraCounts = new Map<string, number>();
    for (const t of tracks) {
      if (typeof t.year === "number" && t.year >= 1900 && t.year <= 2100) {
        const decade = `${Math.floor(t.year / 10) * 10}s`;
        eraCounts.set(decade, (eraCounts.get(decade) ?? 0) + 1);
      }
    }
    const topEras = Array.from(eraCounts.entries())
      .map(([era, count]) => ({ era, count }))
      .sort((a, b) => b.count - a.count || b.era.localeCompare(a.era))
      .slice(0, 5);

    const duplicateCount = findPlaylistDuplicates(tracks).duplicateIndices.length;

    return {
      totalSecs,
      losslessCount,
      losslessPct,
      bpmMin,
      bpmMax,
      bpmMedian,
      bpmCount: bpms.length,
      codecs,
      topGenres,
      topEras,
      duplicateCount,
    };
  }, [tracks]);

  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const coverUploadInputRef = useRef<HTMLInputElement | null>(null);

  const distinctTrackCovers = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const t of tracks) {
      if (t.coverArtUrl && !seen.has(t.coverArtUrl)) {
        seen.add(t.coverArtUrl);
        out.push(t.coverArtUrl);
        if (out.length >= 12) break;
      }
    }
    return out;
  }, [tracks]);

  if (!playlist) {
    return <div className="py-16 text-center text-sm text-zinc-500">Playlist not found.</div>;
  }

  const durationDisplay =
    tracks.length > 0 ? formatTotalDuration(insights.totalSecs) : playlist.durationLabel;
  const heroCover =
    localPlaylist?.customCoverArt ||
    playlist.coverArtUrl ||
    tracks.find((t) => t.coverArtUrl)?.coverArtUrl ||
    "";

  const applyPlaylistCover = (coverUrl: string | null) => {
    if (!isLocalFirst) {
      notify("Import this server playlist first to customize its artwork.", { tone: "warning" });
      return;
    }
    setLocalPlaylistCoverArt(accountKey, playlist.id, coverUrl);
    const base = serverConfig.companionUrl?.trim();
    if (base) {
      void syncPlaylistsWithCompanion(base, companionAuthHeaders(serverConfig), accountKey);
    }
    setCoverPickerOpen(false);
    notify(coverUrl ? "Updated playlist cover art" : "Reset playlist cover art to default", {
      tone: "success",
    });
  };

  const handleCoverImageUpload = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 512;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const minDim = Math.min(img.width, img.height);
        const sx = (img.width - minDim) / 2;
        const sy = (img.height - minDim) / 2;
        ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        applyPlaylistCover(dataUrl);
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  };

  const handleRenameSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = draftName.trim();
    if (!clean) return;
    if (localPlaylist) {
      const updated = renameLocalPlaylist(accountKey, localPlaylist.id, clean);
      if (updated) {
        setLocalPlaylist(updated);
        triggerSync();
      }
      setEditingName(false);
      return;
    }
    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client && !playlist.id.startsWith("pl-")) {
      await client.updatePlaylist(playlist.id, { name: clean }).catch(() => {});
    }
    useEmifyStore.setState((s) => ({
      playlists: s.playlists.map((p) => (p.id === playlist.id ? { ...p, name: clean } : p)),
    }));
    setEditingName(false);
  };

  const handleAddTrack = async (cand: Track) => {
    if (localPlaylist) {
      if (localPlaylist.trackIds.includes(cand.id)) return;
      const nextTracks = [...tracks, cand];
      const nextIds = [...localPlaylist.trackIds, cand.id];
      const updated = updateLocalPlaylist(accountKey, localPlaylist.id, {
        trackIds: nextIds,
        tracksSnapshot: nextTracks,
      });
      if (updated) {
        setLocalPlaylist(updated);
        useEmifyStore.setState({ selectedPlaylistTracks: nextTracks });
        triggerSync();
      }
      return;
    }
    await addTracksToPlaylist(playlist.id, [cand.id]);
  };

  const handleRemoveTrack = (trackId: string) => {
    if (localPlaylist) {
      const nextTracks = tracks.filter((t) => t.id !== trackId);
      const nextIds = localPlaylist.trackIds.filter((id) => id !== trackId);
      const updated = updateLocalPlaylist(accountKey, localPlaylist.id, {
        trackIds: nextIds,
        tracksSnapshot: nextTracks,
      });
      if (updated) {
        setLocalPlaylist(updated);
        useEmifyStore.setState({ selectedPlaylistTracks: nextTracks });
        triggerSync();
      }
      return;
    }
    removeTrackFromPlaylist(playlist.id, trackId);
  };

  const handleMoveTrack = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= tracks.length) return;
    const nextTracks = [...tracks];
    const [moved] = nextTracks.splice(index, 1);
    nextTracks.splice(targetIdx, 0, moved);
    const nextIds = nextTracks.map((t) => t.id);

    if (localPlaylist) {
      const updated = updateLocalPlaylist(accountKey, localPlaylist.id, {
        trackIds: nextIds,
        tracksSnapshot: nextTracks,
      });
      if (updated) {
        setLocalPlaylist(updated);
        useEmifyStore.setState({ selectedPlaylistTracks: nextTracks });
        triggerSync();
      }
      return;
    }

    useEmifyStore.setState((s) => ({
      selectedPlaylistTracks: nextTracks,
      playlists: s.playlists.map((p) =>
        p.id === playlist.id ? { ...p, trackIds: nextIds, songCount: nextIds.length } : p
      ),
    }));

    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client && !playlist.id.startsWith("pl-")) {
      await client.replacePlaylistTracks(playlist.id, playlist.name, nextIds).catch(() => {});
    }
  };

  const handleExport = (format: "m3u8" | "csv") => {
    if (tracks.length === 0) {
      notify(`"${playlist.name}" has no tracks to export`, { tone: "warning" });
      return;
    }
    const baseName = sanitizeFilename(playlist.name);
    if (format === "m3u8") {
      triggerFileDownload(
        `${baseName}.m3u8`,
        exportM3u(playlist.name, tracks),
        "application/vnd.apple.mpegurl;charset=utf-8"
      );
    } else {
      triggerFileDownload(
        `${baseName}.csv`,
        exportCsvPlaylist(tracks),
        "text/csv;charset=utf-8"
      );
    }
    notify(`Exported "${playlist.name}" as ${format.toUpperCase()}`, { tone: "success" });
    setMenuOpen(false);
  };

  const handleDeduplicate = async () => {
    const report = findPlaylistDuplicates(tracks);
    if (report.duplicateIndices.length === 0) {
      notify(`No duplicate tracks found in "${playlist.name}"`, { tone: "default" });
      return;
    }
    const uniqueIds = report.uniqueTracks.map((t) => t.id);
    if (localPlaylist) {
      const updated = updateLocalPlaylist(accountKey, localPlaylist.id, {
        trackIds: uniqueIds,
        tracksSnapshot: report.uniqueTracks,
      });
      if (updated) {
        setLocalPlaylist(updated);
        useEmifyStore.setState({ selectedPlaylistTracks: report.uniqueTracks });
        triggerSync();
      }
    } else {
      const client = getActiveSubsonicClient();
      if (
        client &&
        !serverConfig.demoMode &&
        !playlist.id.startsWith("pl-") &&
        typeof client.updatePlaylist === "function"
      ) {
        await client
          .updatePlaylist(playlist.id, { songIndexToRemove: report.duplicateIndices })
          .catch(() => {});
      }
      useEmifyStore.setState((s) => ({
        selectedPlaylistTracks: report.uniqueTracks,
        playlists: s.playlists.map((p) =>
          p.id === playlist.id
            ? { ...p, trackIds: uniqueIds, songCount: report.uniqueTracks.length }
            : p
        ),
      }));
    }
    notify(
      `Removed ${report.duplicateIndices.length} duplicate track${report.duplicateIndices.length === 1 ? "" : "s"}`,
      { tone: "success" }
    );
  };

  const handleDeleteConfirm = async () => {
    if (localPlaylist) {
      removeLocalPlaylist(accountKey, localPlaylist.id);
      triggerSync();
      notify(`Removed "${localPlaylist.name}" from My Playlists`, { tone: "default" });
      if (historyIndex > 0) {
        goBack();
      } else {
        navigate("playlists");
      }
      return;
    }
    await deletePlaylist(playlist.id);
  };

  const handleOpenAlbumBucket = (bucket: AlbumBucket) => {
    const matched = allAlbums.find(
      (a) =>
        a.id === bucket.id ||
        (a.name.toLowerCase() === bucket.name.toLowerCase() &&
          a.artist.toLowerCase() === bucket.artist.toLowerCase())
    );
    const albumObj: Album = matched ?? {
      id: bucket.id,
      name: bucket.name,
      artist: bucket.artist,
      artistId: bucket.artistId,
      year: bucket.year,
      songCount: bucket.tracks.length,
      coverArtUrl: bucket.coverArtUrl,
      palette: bucket.palette,
    };
    void openAlbum(albumObj);
  };

  const handleToggleExcludeFromFlow = () => {
    const next = togglePlaylistExcludedFromFlow(playlist.id);
    setExcludedFromFlow(next);
    notify(
      next
        ? `Excluded "${playlist.name}" from Flow & Lookback learning`
        : `Included "${playlist.name}" in Flow & Lookback learning`,
      { tone: "default" }
    );
  };

  const originLabel = localPlaylist
    ? localPlaylist.origin === "imported_server"
      ? "Imported from Server"
      : "Local Playlist"
    : "Server Playlist";

  const originEyebrow = localPlaylist
    ? localPlaylist.origin === "imported_server"
      ? "IMPORTED"
      : "LOCAL"
    : "SERVER";

  const isFavoritePlaylist = favoritePlaylistIds.includes(playlist.id);
  const totalPlays = tracks.reduce((sum, t) => sum + (t.plays ?? 0), 0);
  const eyebrowParts = [
    "PLAYLIST",
    originEyebrow,
    `${tracks.length} TRACK${tracks.length === 1 ? "" : "S"}`,
    durationDisplay ? durationDisplay.toUpperCase() : null,
  ].filter(Boolean);

  const startEndlessQueue = () => {
    const seed = tracks[0];
    if (!seed) return;
    const st = useEmifyStore.getState();
    st.startRadio(seed, "Blend", {
      seedContext: {
        kind: "playlist",
        label: playlist.name,
        playlistId: playlist.id,
        playlistAnchors: samplePlaylistAnchors(tracks),
        seedTrackId: seed.id,
      },
      artists: st.artists,
      fallbackTracks: tracks,
      label: playlist.name,
    });
  };

  return (
    <div className="@container min-w-0 space-y-4 pb-24 md:space-y-5 md:pb-8">
      <button
        type="button"
        onClick={goBack}
        className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100 xl:min-h-0"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Back
      </button>

      {/* Editorial Playlist Hero with Ambient Cover Tint */}
      <section
        data-testid="playlist-hero"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuOpen(true);
          setConfirmDelete(false);
        }}
        className="glass-panel relative overflow-visible rounded-2xl border border-white/[0.08] p-4 sm:rounded-3xl sm:p-6"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl sm:rounded-3xl"
        >
          {heroCover ? (
            <img
              src={heroCover}
              alt=""
              className="h-full w-full scale-125 object-cover opacity-20 blur-3xl saturate-150"
            />
          ) : (
            <div className="h-full w-full bg-gradient-to-br from-violet-600/20 via-fuchsia-600/10 to-transparent" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/25 to-transparent" />
        </div>

        <div className="relative z-10 flex min-w-0 flex-col items-center gap-4 text-center @lg:flex-row @lg:items-center @lg:gap-6 @lg:text-left">
          <div className="group/cover relative h-36 w-36 shrink-0 @lg:h-36 @lg:w-36 @2xl:h-44 @2xl:w-44">
            <button
              type="button"
              data-testid="playlist-cover-edit-btn"
              onClick={() => setCoverPickerOpen(true)}
              title="Change playlist cover art"
              className="group relative h-full w-full overflow-hidden rounded-2xl bg-zinc-900 shadow-2xl shadow-black/60 ring-1 ring-white/15"
            >
              {heroCover ? (
                <img
                  src={heroCover}
                  alt={playlist.name}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/80 to-zinc-900">
                  <ListMusic className="h-12 w-12 text-violet-300/45" />
                </div>
              )}
              <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/55 text-[11px] font-semibold text-white opacity-0 transition group-hover:opacity-100">
                <Camera className="h-4 w-4" />
                Change Art
              </span>
            </button>
            <button
              type="button"
              data-testid="playlist-favorite-btn"
              onClick={(e) => {
                e.stopPropagation();
                toggleFavoritePlaylist(playlist.id);
                notify(
                  isFavoritePlaylist
                    ? `Removed "${playlist.name}" from Favorite Playlists`
                    : `Pinned "${playlist.name}" to Favorite Playlists`
                );
              }}
              aria-label={isFavoritePlaylist ? `Unfavorite ${playlist.name}` : `Favorite ${playlist.name}`}
              title={isFavoritePlaylist ? "Remove from Favorite Playlists" : "Pin to Favorite Playlists"}
              className={`absolute bottom-2 right-2 z-10 flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md transition ${
                isFavoritePlaylist
                  ? "border-violet-400/50 bg-black/70 text-violet-400"
                  : "border-white/15 bg-black/55 text-zinc-200 opacity-85 hover:bg-black/80 hover:text-white group-hover/cover:opacity-100"
              }`}
            >
              <Heart
                className={`h-4 w-4 ${
                  isFavoritePlaylist ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
                }`}
              />
            </button>
          </div>

          {coverPickerOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
              onClick={() => setCoverPickerOpen(false)}
            >
              <div
                data-testid="playlist-cover-picker-modal"
                onClick={(e) => e.stopPropagation()}
                className="glass-card w-full max-w-md space-y-4 rounded-2xl border border-white/15 bg-[#12131f] p-5 shadow-2xl"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white">Change Playlist Art</h3>
                  <button
                    type="button"
                    onClick={() => setCoverPickerOpen(false)}
                    className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  <input
                    ref={coverUploadInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => handleCoverImageUpload(e.target.files?.[0] ?? null)}
                  />
                  <button
                    type="button"
                    onClick={() => coverUploadInputRef.current?.click()}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-violet-500"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    Upload Image
                  </button>
                  {localPlaylist?.customCoverArt && (
                    <button
                      type="button"
                      onClick={() => applyPlaylistCover(null)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                    >
                      Reset Default
                    </button>
                  )}
                </div>

                {distinctTrackCovers.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Or Pick from Playlist Tracks
                    </div>
                    <div className="grid grid-cols-4 gap-2">
                      {distinctTrackCovers.map((url, idx) => (
                        <button
                          key={`${url}-${idx}`}
                          type="button"
                          onClick={() => applyPlaylistCover(url)}
                          className="aspect-square overflow-hidden rounded-lg border border-white/10 transition hover:scale-105 hover:border-violet-400"
                        >
                          <img src={url} alt="" className="h-full w-full object-cover" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="flex min-w-0 w-full flex-1 flex-col items-center space-y-2.5 @lg:items-start">
            {/* Uppercase Eyebrow + Optional Excluded Pill */}
            <div className="flex flex-wrap items-center justify-center gap-2 @lg:justify-start">
              <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-zinc-400">
                {eyebrowParts.join(" · ")}
              </span>
              {excludedFromFlow && (
                <span
                  data-testid="playlist-excluded-flow-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200"
                >
                  <EyeOff className="h-2.5 w-2.5" />
                  Excluded from Flow
                </span>
              )}
            </div>

            {editingName ? (
              <form onSubmit={(e) => void handleRenameSave(e)} className="flex w-full flex-wrap items-center gap-2">
                <input
                  type="text"
                  autoFocus
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  aria-label="Playlist name"
                  className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-violet-400/50 bg-white/[0.06] px-3 py-1.5 text-lg font-bold text-white outline-none xl:min-h-[38px]"
                />
                <button
                  type="submit"
                  aria-label="Save playlist name"
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 xl:min-h-[38px]"
                >
                  <Check className="h-3.5 w-3.5" /> Save
                </button>
                <button
                  type="button"
                  onClick={() => setEditingName(false)}
                  className="inline-flex min-h-[44px] items-center rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/10 xl:min-h-[38px]"
                >
                  Cancel
                </button>
              </form>
            ) : (
              <div className="flex min-w-0 flex-wrap items-center justify-center gap-2 @lg:justify-start">
                <h1 className="line-clamp-2 text-2xl font-black leading-tight tracking-tight text-white @xl:text-3xl @3xl:text-4xl">
                  {playlist.name}
                </h1>
                <button
                  type="button"
                  aria-label="Rename playlist"
                  title="Rename playlist"
                  onClick={() => {
                    setDraftName(playlist.name);
                    setEditingName(true);
                  }}
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white xl:min-h-0 xl:min-w-0"
                >
                  <Edit3 className="h-4 w-4" />
                </button>
              </div>
            )}

            {/* Compact Metadata Pill Row (Origin + Transition Preference) */}
            <div className="flex flex-wrap items-center justify-center gap-2 @lg:justify-start">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                  localPlaylist?.origin === "imported_server"
                    ? "border-sky-400/30 bg-sky-500/10 text-sky-200"
                    : isLocalFirst
                      ? "border-violet-400/30 bg-violet-500/10 text-violet-200"
                      : "border-white/12 bg-white/[0.05] text-zinc-300"
                }`}
              >
                {localPlaylist?.origin === "imported_server" ? (
                  <CloudDownload className="h-3 w-3" />
                ) : isLocalFirst ? (
                  <HardDrive className="h-3 w-3" />
                ) : (
                  <Server className="h-3 w-3" />
                )}
                {originLabel}
              </span>

              {!IS_GAMIFY_LITE && (
                <select
                  aria-label="Playlist transition mode"
                  data-testid="playlist-transition-pref-select"
                  value={transitionPref}
                  onChange={(e) => {
                    const next = setPlaylistTransitionPref(
                      playlist.id,
                      e.target.value as PlaylistTransitionPref
                    );
                    setTransitionPref(next);
                    if (useEmifyStore.getState().activeFlowPlaylistId === playlist.id) {
                      applyPlaylistTransitionOverride(playlist.id);
                    }
                    notify(
                      `Playlist transition: ${
                        next === "flowmix"
                          ? "Always FlowMix"
                          : next === "gapless"
                            ? "Strict Gapless"
                            : "Default"
                      }`,
                      { tone: "success" }
                    );
                  }}
                  title="Per-playlist transition memory (auto-applies on playback)"
                  className="h-7 shrink-0 rounded-full border border-white/15 bg-white/[0.06] px-2.5 text-[11px] font-semibold text-zinc-200 outline-none transition hover:border-violet-400/45 focus:border-violet-400/60"
                >
                  <option value="default" className="bg-[#151621]">Transition: Default</option>
                  <option value="flowmix" className="bg-[#151621]">Always FlowMix</option>
                  <option value="gapless" className="bg-[#151621]">Strict Gapless</option>
                </select>
              )}
            </div>

            {/* Single-Row Container-Adaptive Action Bar (uniform neutral glass secondary buttons, Play-only violet accent) */}
            <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5 @lg:justify-start">
              <button
                type="button"
                onClick={() => {
                  const playList =
                    !IS_GAMIFY_LITE && magicEnhancedEntries
                      ? magicEnhancedEntries.map((e) => e.track)
                      : tracks;
                  registerPlaylistPlaybackQueue(playList, playlist.id);
                  if (playList[0]) playTrack(playList[0], playList);
                }}
                disabled={tracks.length === 0}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-4 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Play
              </button>
              <button
                type="button"
                aria-label="Shuffle"
                title="Shuffle playlist"
                onClick={() => {
                  const shuffled = [...tracks].sort(() => Math.random() - 0.5);
                  registerPlaylistPlaybackQueue(shuffled, playlist.id);
                  if (shuffled[0]) playTrack(shuffled[0], shuffled);
                }}
                disabled={tracks.length === 0}
                className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50 @2xl:px-3.5"
              >
                <Shuffle className="h-3.5 w-3.5 text-zinc-400" />
                <span className="hidden @2xl:inline">Shuffle</span>
              </button>
              <button
                type="button"
                aria-label="Endless Queue"
                title="Start Endless Queue seeded from this playlist"
                onClick={startEndlessQueue}
                disabled={tracks.length === 0}
                className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50 @2xl:px-3.5"
              >
                <Radio className="h-3.5 w-3.5 text-zinc-400" />
                <span className="hidden @2xl:inline">Endless Queue</span>
              </button>
              {!IS_GAMIFY_LITE && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={magicEnhanceEnabled}
                  data-testid="playlist-magic-enhance-toggle"
                  disabled={tracks.length === 0}
                  onClick={() => {
                    const next = !magicEnhanceEnabled;
                    setMagicEnhanceEnabled(next);
                    notify(
                      next
                        ? "Magic Enhance on — weaving 1 Flow suggestion every 3 tracks"
                        : "Magic Enhance off — showing original playlist",
                      { tone: next ? "success" : "default" }
                    );
                  }}
                  title="Non-destructively weave 1 Gamify Flow suggestion every 3 tracks"
                  className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition disabled:opacity-40 @2xl:px-3.5 ${
                    magicEnhanceEnabled
                      ? "border-violet-400/50 bg-violet-500/20 text-violet-100"
                      : "border-white/10 bg-white/[0.04] text-zinc-200 hover:bg-white/[0.1] hover:text-white"
                  }`}
                >
                  <Sparkles className={`h-3.5 w-3.5 ${magicEnhanceEnabled ? "text-violet-300" : "text-zinc-400"}`} />
                  <span className="hidden @3xl:inline">Magic Enhance</span>
                </button>
              )}
              <button
                type="button"
                aria-label="Add Tracks"
                title="Add Tracks"
                onClick={() => setAddPickerOpen((v) => !v)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white @2xl:px-3.5"
              >
                <Plus className="h-3.5 w-3.5 text-zinc-400" />
                <span className="hidden @2xl:inline">Add Tracks</span>
              </button>

              {/* Compact Overflow Menu (⋯) */}
              <div className="relative" ref={menuRef}>
                <button
                  type="button"
                  aria-label="More playlist actions"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    setMenuOpen((v) => !v);
                    setConfirmDelete(false);
                  }}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-200 transition hover:bg-white/[0.1] hover:text-white"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>

                {menuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 z-30 mt-2 w-56 max-w-[calc(100vw-2rem)] rounded-xl border border-white/12 bg-zinc-950/95 p-1.5 shadow-2xl backdrop-blur-xl"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        for (let i = tracks.length - 1; i >= 0; i--) {
                          playNext(tracks[i]);
                        }
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <ListStart className="h-3.5 w-3.5 text-zinc-400" />
                      Play Next
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        tracks.forEach((t) => addToQueue(t));
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <ListPlus className="h-3.5 w-3.5 text-zinc-400" />
                      Add to Queue
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        useEmifyStore.getState().openShareModal({
                          kind: "playlist",
                          id: playlist.id,
                          title: playlist.name,
                          subtitle: `${tracks.length} tracks`,
                          coverArtUrl: heroCover,
                          tracks,
                        });
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <Share2 className="h-3.5 w-3.5 text-violet-300" />
                      Share Playlist
                    </button>
                    {jamSession && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={tracks.length === 0}
                        onClick={() => {
                          useEmifyStore.getState().jamAddTracksBatch(tracks);
                          setMenuOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-violet-200 transition hover:bg-violet-500/15 disabled:opacity-40"
                      >
                        <Plus className="h-3.5 w-3.5 text-violet-300" />
                        Add to Jam
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        downloadTracksBatch(tracks);
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <Download className="h-3.5 w-3.5 text-violet-300" />
                      Download Playlist
                    </button>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={excludedFromFlow}
                      data-testid="playlist-exclude-flow-menuitem"
                      onClick={() => {
                        handleToggleExcludeFromFlow();
                        setMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition ${
                        excludedFromFlow
                          ? "bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                          : "text-zinc-200 hover:bg-white/[0.08]"
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <EyeOff className="h-3.5 w-3.5 text-amber-300" />
                        Exclude from Flow &amp; Lookback
                      </span>
                      {excludedFromFlow && <Check className="h-3.5 w-3.5 text-amber-300" />}
                    </button>
                    <div className="my-1 border-t border-white/[0.08]" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        void handleDeduplicate();
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <Layers className="h-3.5 w-3.5 text-emerald-300" />
                      Deduplicate{insights.duplicateCount > 0 ? ` (${insights.duplicateCount})` : ""}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => handleExport("m3u8")}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <FileText className="h-3.5 w-3.5 text-zinc-400" />
                      Export M3U8
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => handleExport("csv")}
                      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/[0.08] disabled:opacity-40"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5 text-zinc-400" />
                      Export CSV
                    </button>
                    <div className="my-1 border-t border-white/[0.08]" />
                    {!confirmDelete ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => setConfirmDelete(true)}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-rose-300 transition hover:bg-rose-500/15"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {isLocalFirst ? "Remove from My Playlists" : "Delete Playlist"}
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5 px-2 py-1.5">
                        <button
                          type="button"
                          onClick={() => void handleDeleteConfirm()}
                          className="flex-1 rounded-lg bg-rose-500/25 px-2.5 py-1.5 text-xs font-semibold text-rose-200 ring-1 ring-rose-400/40 hover:bg-rose-500/35"
                        >
                          Confirm {isLocalFirst ? "Remove" : "Delete"}?
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(false)}
                          className="rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1.5 text-xs text-zinc-300"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Inline Editorial Stats Strip */}
            <div
              data-testid="playlist-stats-pill"
              className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 pt-0.5 text-[11px] font-medium text-zinc-400 sm:justify-start"
            >
              <span className="inline-flex items-center gap-1 tabular-nums text-zinc-300">
                <Headphones className="h-3 w-3 text-violet-300" />
                {totalPlays} Plays
              </span>
              <span className="text-zinc-600">·</span>
              <span className="tabular-nums text-zinc-300">
                {tracks.length} {tracks.length === 1 ? "track" : "tracks"}
              </span>
              <span className="text-zinc-600">·</span>
              <span className="inline-flex items-center gap-1 tabular-nums text-zinc-300">
                <Clock className="h-3 w-3 text-violet-300" />
                {durationDisplay}
              </span>
              <span className="text-zinc-600">·</span>
              <span className="tabular-nums text-zinc-300">
                {artistBuckets.length} {artistBuckets.length === 1 ? "artist" : "artists"}
              </span>
              <span className="text-zinc-600">·</span>
              <span className="tabular-nums text-zinc-300">
                {albumBuckets.length} {albumBuckets.length === 1 ? "album" : "albums"}
              </span>
              {tracks.length > 0 && (
                <>
                  <span className="text-zinc-600">·</span>
                  <span className="tabular-nums text-emerald-300">
                    {insights.losslessPct}% lossless
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Collapsible Add Tracks Picker */}
      {addPickerOpen && (
        <div className="glass-card space-y-3 rounded-xl p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-200">Add Tracks from Library</span>
            <button
              type="button"
              onClick={() => setAddPickerOpen(false)}
              className="rounded p-1 text-zinc-400 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <input
            type="text"
            value={addSearch}
            onChange={(e) => setAddSearch(e.target.value)}
            placeholder="Search library tracks to add…"
            className="w-full rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-500/50"
          />
          <div className="max-h-56 space-y-1 overflow-y-auto">
            {pickerCandidates.map((cand) => (
              <div
                key={cand.id}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs hover:bg-white/[0.05]"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-zinc-100">{cand.title}</div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {cand.artist} · {cand.album}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleAddTrack(cand)}
                  className="inline-flex items-center gap-1 rounded-md bg-violet-600/80 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-violet-500"
                >
                  <Plus className="h-3 w-3" /> Add
                </button>
              </div>
            ))}
            {pickerCandidates.length === 0 && (
              <div className="py-4 text-center text-xs text-zinc-500">
                No matching tracks available to add.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sleek Editorial Underline Tab Bar (All 4 Views + Right-Aligned Filter on Tracks) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08]">
        <div
          role="tablist"
          aria-label="Playlist detail views"
          className="flex items-center gap-4 overflow-x-auto sm:gap-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "tracks"}
            onClick={() => setActiveTab("tracks")}
            className={`-mb-px shrink-0 border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
              activeTab === "tracks"
                ? "border-violet-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Tracks ({tracks.length})
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "artists"}
            aria-label={`Artists (${artistBuckets.length})`}
            onClick={() => setActiveTab("artists")}
            className={`-mb-px shrink-0 border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
              activeTab === "artists"
                ? "border-violet-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Artists ({artistBuckets.length})
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "albums"}
            aria-label={`Albums (${albumBuckets.length})`}
            onClick={() => setActiveTab("albums")}
            className={`-mb-px shrink-0 border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
              activeTab === "albums"
                ? "border-violet-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Albums ({albumBuckets.length})
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "insights"}
            aria-label="Details & Insights"
            onClick={() => setActiveTab("insights")}
            className={`-mb-px shrink-0 border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
              activeTab === "insights"
                ? "border-violet-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Details &amp; Insights
          </button>
        </div>

        {activeTab === "tracks" && tracks.length > 0 && (
          <div className="relative mb-2 w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter playlist tracks…"
              className="w-full rounded-full border border-white/[0.08] bg-white/[0.04] py-1 pl-8 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-500/50"
            />
          </div>
        )}
      </div>

      {/* TAB 1: TRACKS */}
      {activeTab === "tracks" && (
        <div className="space-y-5" role="tabpanel" aria-label="Tracks">

          {isPhone ? (
            filteredTracks.length === 0 ? (
              <div className="glass-panel rounded-2xl px-6 py-12 text-center text-xs text-zinc-500">
                {tracks.length === 0
                  ? "This playlist is empty. Tap Add above or pick from recommendations below."
                  : "No tracks in this playlist match your filter."}
              </div>
            ) : (
              <div
                data-testid="mobile-playlist-track-list"
                className="glass-panel divide-y divide-white/[0.05] rounded-2xl border border-white/[0.06]"
              >
                {filteredTracks.map((track, idx) => {
                  const active = currentTrackId === track.id;
                  const isOffline = offlineSet.has(track.id) || track.source === "downloaded";
                  const rowMenuOpen = mobileRowMenuId === `${track.id}-${idx}`;
                  const canReorder = !filterText.trim();
                  return (
                    <div
                      key={`${track.id}-${idx}`}
                      onClick={() => {
                        registerPlaylistPlaybackQueue(tracks, playlist.id);
                        playTrack(track, tracks);
                      }}
                      className={`relative flex items-center gap-3 px-3 py-2.5 transition active:bg-white/[0.08] ${
                        active ? "bg-violet-500/[0.1]" : ""
                      }`}
                    >
                      <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10">
                        {track.coverArtUrl ? (
                          <img
                            src={track.coverArtUrl}
                            alt={track.title}
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center bg-violet-950/60">
                            <ListMusic className="h-4 w-4 text-violet-300/60" />
                          </div>
                        )}
                        {active && isPlaying && (
                          <div className="absolute inset-0 flex items-center justify-center bg-black/55">
                            <PlayingEqBars />
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div
                          className={`truncate text-sm font-medium ${
                            active ? "text-violet-300" : "text-zinc-100"
                          }`}
                        >
                          {track.title}
                        </div>
                        <div className="truncate text-xs text-zinc-400">{track.artist}</div>
                      </div>

                      <button
                        type="button"
                        aria-label={track.starred ? `Unfavorite ${track.title}` : `Favorite ${track.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void toggleStar(track.id);
                        }}
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
                          track.starred
                            ? "text-violet-400"
                            : "text-zinc-500 hover:bg-white/10 hover:text-zinc-200"
                        }`}
                      >
                        <Heart
                          className={`h-4 w-4 ${track.starred ? "fill-violet-400 text-violet-400" : ""}`}
                        />
                      </button>

                      <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          aria-label={`More actions for ${track.title}`}
                          aria-haspopup="menu"
                          aria-expanded={rowMenuOpen}
                          onClick={() =>
                            setMobileRowMenuId(rowMenuOpen ? null : `${track.id}-${idx}`)
                          }
                          className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
                        >
                          <MoreVertical className="h-4 w-4" />
                        </button>

                        {rowMenuOpen && (
                          <div
                            role="menu"
                            onMouseDown={(e) => e.stopPropagation()}
                            className="absolute right-0 top-full z-40 mt-1 w-48 rounded-xl border border-white/12 bg-zinc-950/95 p-1.5 shadow-2xl backdrop-blur-xl"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                playNext(track);
                                notify(`Playing "${track.title}" next`);
                                setMobileRowMenuId(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                            >
                              <ListStart className="h-3.5 w-3.5 text-zinc-400" />
                              Play Next
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                addToQueue(track);
                                notify(`Added "${track.title}" to queue`);
                                setMobileRowMenuId(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                            >
                              <ListPlus className="h-3.5 w-3.5 text-zinc-400" />
                              Add to Queue
                            </button>
                            {canReorder && idx > 0 && (
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  void handleMoveTrack(idx, -1);
                                  setMobileRowMenuId(null);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                              >
                                <ArrowUp className="h-3.5 w-3.5 text-zinc-400" />
                                Move Up
                              </button>
                            )}
                            {canReorder && idx < filteredTracks.length - 1 && (
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  void handleMoveTrack(idx, 1);
                                  setMobileRowMenuId(null);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                              >
                                <ArrowDown className="h-3.5 w-3.5 text-zinc-400" />
                                Move Down
                              </button>
                            )}
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                if (isOffline) {
                                  void removeOfflineTracksBatch([track.id]);
                                  notify(`Removed "${track.title}" from offline cache`);
                                } else {
                                  void downloadTracksBatch([track]);
                                  notify(`Downloading "${track.title}"…`);
                                }
                                setMobileRowMenuId(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                            >
                              <Download className="h-3.5 w-3.5 text-violet-300" />
                              {isOffline ? "Remove Offline" : "Download"}
                            </button>
                            <div className="my-1 border-t border-white/[0.08]" />
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                handleRemoveTrack(track.id);
                                setMobileRowMenuId(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-rose-300 hover:bg-rose-500/15"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Remove
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : !IS_GAMIFY_LITE && magicEnhancedEntries ? (
            <div
              data-testid="playlist-magic-enhance-list"
              className="overflow-hidden rounded-2xl border border-violet-400/20 bg-black/20 divide-y divide-white/[0.05]"
            >
              {magicEnhancedEntries.map((entry, idx) => {
                const t = entry.track;
                const isCurrent = t.id === currentTrackId;
                const fullList = magicEnhancedEntries.map((e) => e.track);
                return (
                  <div
                    key={`${entry.isMagicSuggestion ? "magic" : "pl"}-${t.id}-${idx}`}
                    data-magic-suggestion={entry.isMagicSuggestion ? "true" : "false"}
                    className={`flex items-center gap-3 px-3 py-2 transition ${
                      entry.isMagicSuggestion
                        ? "bg-violet-500/[0.09] hover:bg-violet-500/[0.15]"
                        : "hover:bg-white/[0.04]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        registerPlaylistPlaybackQueue(fullList, playlist.id);
                        playTrack(t, fullList);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <span className="w-6 shrink-0 text-right text-xs tabular-nums text-zinc-500">
                        {entry.isMagicSuggestion ? (
                          <Sparkles className="ml-auto h-3.5 w-3.5 text-violet-300" />
                        ) : (
                          entry.playlistIndex + 1
                        )}
                      </span>
                      {t.coverArtUrl ? (
                        <img
                          src={t.coverArtUrl}
                          alt={t.title}
                          className="h-9 w-9 shrink-0 rounded-lg object-cover"
                        />
                      ) : (
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
                          <Disc3 className="h-4 w-4 text-zinc-500" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`truncate text-xs font-semibold ${
                              isCurrent ? "text-violet-300" : "text-white"
                            }`}
                          >
                            {t.title}
                          </span>
                          {entry.isMagicSuggestion && (
                            <span className="shrink-0 rounded-full border border-violet-400/40 bg-violet-500/20 px-1.5 py-0.5 text-[9px] font-bold text-violet-200">
                              ✦ Flow Pick
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[11px] text-zinc-400">
                          {t.artist} · {t.album}
                        </div>
                      </div>
                    </button>
                    {entry.isMagicSuggestion && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`magic-keep-${t.id}`}
                          onClick={() => {
                            void handleAddTrack(t);
                            notify(`Kept "${t.title}" in "${playlist.name}"`, { tone: "success" });
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/30"
                        >
                          <Plus className="h-3 w-3" />
                          <span>Keep</span>
                        </button>
                        <button
                          type="button"
                          data-testid={`magic-swap-${t.id}`}
                          aria-label="Swap suggestion"
                          title="Dismiss & swap suggestion"
                          onClick={() => {
                            setDismissedMagicIds((prev) => {
                              const next = new Set(prev);
                              next.add(t.id);
                              return next;
                            });
                          }}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-white/[0.05] text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-200"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <UnifiedTrackTable
              tracks={filteredTracks}
              contextList={tracks}
              showCover
              showAlbum
              playlistId={playlist.id}
              canReorder={!filterText.trim()}
              onMoveTrack={(idx, delta) => void handleMoveTrack(idx, delta)}
              onRemoveFromPlaylist={handleRemoveTrack}
              onOpenContextMenu={(menu) => setContextMenu(menu)}
              emptyMessage={
                tracks.length === 0
                  ? "This playlist is empty. Click Add Tracks above or pick from recommendations below."
                  : "No tracks in this playlist match your filter."
              }
            />
          )}

          {/* Recommended for this playlist — Smart Quick-Add */}
          {recommendedItems.length > 0 && (
            <section
              data-testid="playlist-recommendations"
              className="glass-panel space-y-3 rounded-2xl border border-white/[0.07] p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Sparkles className="h-4 w-4 shrink-0 text-violet-400" />
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-bold text-white">
                      Recommended for this playlist
                    </h2>
                    <p className="truncate text-[11px] text-zinc-400">
                      {tracks.length > 0
                        ? "Matched by artist, genre, mood, BPM & harmonic key"
                        : "Top favorites and highlights from your library"}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Refresh recommendations"
                  disabled={allScoredRecs.length <= 1}
                  onClick={() =>
                    setRecOffset((n) => n + (allScoredRecs.length > 7 ? 7 : Math.max(1, Math.floor(allScoredRecs.length / 2))))
                  }
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.12] hover:text-white disabled:opacity-40"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Refresh
                </button>
              </div>

              <div className="divide-y divide-white/[0.05]">
                {recommendedItems.map((rec) => (
                  <div
                    key={rec.track.id}
                    className="flex items-center gap-3 py-2 first:pt-1 last:pb-0"
                  >
                    <button
                      type="button"
                      onClick={() => playTrack(rec.track, [rec.track, ...tracks])}
                      aria-label={`Preview ${rec.track.title}`}
                      className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10 transition hover:ring-violet-400/50"
                    >
                      {rec.track.coverArtUrl ? (
                        <img
                          src={rec.track.coverArtUrl}
                          alt={rec.track.title}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-violet-950/60">
                          <ListMusic className="h-4 w-4 text-violet-300/60" />
                        </div>
                      )}
                    </button>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-zinc-100 sm:text-sm">
                          {rec.track.title}
                        </span>
                        <span className="hidden shrink-0 rounded-full border border-violet-400/25 bg-violet-500/10 px-2 py-0.5 text-[10px] font-medium text-violet-200 sm:inline-block">
                          {rec.tag}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 truncate text-[11px] text-zinc-400">
                        <span className="truncate">{rec.track.artist}</span>
                        {rec.track.album && (
                          <>
                            <span className="hidden text-zinc-600 sm:inline">·</span>
                            <span className="hidden truncate sm:inline">{rec.track.album}</span>
                          </>
                        )}
                        <span className="shrink-0 text-violet-300/90 sm:hidden">· {rec.tag}</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      aria-label={`Add ${rec.track.title} to playlist`}
                      onClick={() => {
                        void handleAddTrack(rec.track);
                        notify(`Added "${rec.track.title}" to ${playlist.name}`, {
                          tone: "success",
                        });
                      }}
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/30 hover:text-white"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 2: ARTISTS */}
      {activeTab === "artists" && (
        <div role="tabpanel" aria-label="Artists">
          {artistBuckets.length === 0 ? (
            <div className="glass-panel rounded-2xl px-6 py-14 text-center text-xs text-zinc-500">
              No artists in this playlist yet.
            </div>
          ) : (
            <div className="glass-panel overflow-hidden rounded-2xl border border-white/[0.06]">
              <div className="divide-y divide-white/[0.05]">
                {artistBuckets.map((artist) => (
                  <div
                    key={artist.key}
                    onClick={() => void openArtist(artist.name, artist.artistId)}
                    className="group flex cursor-pointer items-center gap-3 px-4 py-3 transition hover:bg-white/[0.05]"
                  >
                    <div className="h-11 w-11 shrink-0 overflow-hidden rounded-full bg-zinc-900 ring-1 ring-white/10">
                      {artist.coverArtUrl ? (
                        <img
                          src={artist.coverArtUrl}
                          alt={artist.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-violet-950/60">
                          <User className="h-4 w-4 text-violet-300/60" />
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-white group-hover:text-violet-200">
                        {artist.name}
                      </div>
                      <div className="text-[11px] tabular-nums text-zinc-400">
                        {artist.tracks.length}{" "}
                        {artist.tracks.length === 1 ? "track" : "tracks"} ·{" "}
                        {formatTotalDuration(artist.totalSecs)}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Play ${artist.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (artist.tracks[0]) playTrack(artist.tracks[0], artist.tracks, 0);
                      }}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500"
                    >
                      <Play className="h-3 w-3 fill-current" />
                      Play Artist
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: ALBUMS */}
      {activeTab === "albums" && (
        <div role="tabpanel" aria-label="Albums">
          {albumBuckets.length === 0 ? (
            <div className="glass-panel rounded-2xl px-6 py-14 text-center text-xs text-zinc-500">
              No albums in this playlist yet.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              {albumBuckets.map((alb) => (
                <button
                  key={alb.key}
                  type="button"
                  onClick={() => handleOpenAlbumBucket(alb)}
                  className="group flex flex-col rounded-2xl border border-white/[0.07] bg-white/[0.025] p-2.5 text-left transition hover:border-white/[0.15] hover:bg-white/[0.06]"
                >
                  <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-zinc-900 ring-1 ring-white/10">
                    {alb.coverArtUrl ? (
                      <img
                        src={alb.coverArtUrl}
                        alt={alb.name}
                        loading="lazy"
                        className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/70 to-zinc-900">
                        <Disc3 className="h-9 w-9 text-violet-300/40" />
                      </div>
                    )}
                    <span className="absolute bottom-2 right-2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-white backdrop-blur-md">
                      {alb.tracks.length} {alb.tracks.length === 1 ? "track" : "tracks"}
                    </span>
                  </div>
                  <div className="mt-2.5 min-w-0">
                    <div className="truncate text-xs font-semibold text-white group-hover:text-violet-200">
                      {alb.name}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-zinc-400">
                      {alb.artist}
                      {alb.year ? ` · ${alb.year}` : ""}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: DETAILS & INSIGHTS */}
      {activeTab === "insights" && (
        <div role="tabpanel" aria-label="Details & Insights" className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {/* Audio Purity & Codec Breakdown */}
          <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-emerald-400" />
                <h2 className="text-sm font-bold text-white">Codec &amp; Lossless Purity</h2>
              </div>
              <span className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-emerald-300">
                {insights.losslessPct}% Lossless
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.08]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all"
                style={{ width: `${insights.losslessPct}%` }}
              />
            </div>

            {insights.codecs.length === 0 ? (
              <p className="text-xs text-zinc-500">Add tracks to inspect audio codec breakdown.</p>
            ) : (
              <div className="space-y-1.5">
                {insights.codecs.map((c) => (
                  <div key={c.codec} className="flex items-center justify-between text-xs">
                    <span className="font-medium text-zinc-200">
                      {c.codec}
                      {c.lossless && (
                        <span className="ml-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                          Lossless
                        </span>
                      )}
                    </span>
                    <span className="tabular-nums text-zinc-400">
                      {c.count} ({c.pct}%)
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Tempo / BPM Insights */}
          <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-violet-400" />
              <h2 className="text-sm font-bold text-white">Tempo &amp; BPM Profile</h2>
            </div>
            {insights.bpmCount > 0 ? (
              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.03] p-3 text-center">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Min BPM
                  </div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {insights.bpmMin}
                  </div>
                </div>
                <div className="rounded-xl border border-violet-400/25 bg-violet-500/10 p-3 text-center">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-300">
                    Median BPM
                  </div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {insights.bpmMedian}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.03] p-3 text-center">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Max BPM
                  </div>
                  <div className="mt-1 text-lg font-bold tabular-nums text-white">
                    {insights.bpmMax}
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-zinc-500">
                No BPM metadata available on tracks in this playlist yet.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-zinc-400">
              <span>Origin:</span>
              <span className="rounded-full border border-white/10 bg-white/[0.06] px-2.5 py-0.5 font-semibold text-zinc-200">
                {originLabel}
              </span>
              {excludedFromFlow && (
                <span
                  data-testid="playlist-excluded-flow-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200"
                >
                  <EyeOff className="h-2.5 w-2.5" />
                  Excluded from Flow &amp; Lookback
                </span>
              )}
            </div>
          </div>

          {/* Top Genres & Eras */}
          <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
            <h2 className="text-sm font-bold text-white">Top Genres &amp; Eras</h2>
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Genres
              </div>
              {insights.topGenres.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {insights.topGenres.map((g) => (
                    <span
                      key={g.genre}
                      className="rounded-full border border-violet-400/25 bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-200"
                    >
                      {g.genre} · {g.count}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-zinc-500">No genre tags found.</p>
              )}
            </div>

            <div className="space-y-2 pt-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Eras
              </div>
              {insights.topEras.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {insights.topEras.map((e) => (
                    <span
                      key={e.era}
                      className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-1 text-xs font-medium tabular-nums text-zinc-200"
                    >
                      {e.era} · {e.count}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-zinc-500">No release years found.</p>
              )}
            </div>
          </div>

          {/* Quick Tools */}
          <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
            <h2 className="text-sm font-bold text-white">Quick Tools</h2>
            <p className="text-xs text-zinc-400">
              Clean up duplicates or export a portable copy of this playlist.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={tracks.length === 0}
                onClick={() => void handleDeduplicate()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/20 disabled:opacity-40"
              >
                <Layers className="h-3.5 w-3.5" />
                Remove Duplicates
                {insights.duplicateCount > 0 ? ` (${insights.duplicateCount})` : ""}
              </button>
              <button
                type="button"
                disabled={tracks.length === 0}
                onClick={() => handleExport("m3u8")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.06] px-3.5 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-40"
              >
                <FileText className="h-3.5 w-3.5 text-violet-300" />
                Export M3U8
              </button>
              <button
                type="button"
                disabled={tracks.length === 0}
                onClick={() => handleExport("csv")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.06] px-3.5 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-40"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-violet-300" />
                Export CSV
              </button>
            </div>
          </div>
        </div>
      )}

      <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
    </div>
  );
}
