import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Disc3,
  Eye,
  Fingerprint,
  Image,
  Loader2,
  Mic2,
  Music2,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Upload,
  Users,
  Wand2,
  X,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  detectCombinedMultiArtists,
  isCompoundBandName,
  splitArtistString,
} from "../lib/artistSplitter";
import {
  acoustIdLookupRemote,
  detectDuplicateArtists,
  normalizeArtistFingerprint,
  picardAlbumLookupRemote,
  writeTrackTagsRemote,
  type AcoustIdCandidate,
  type PicardReleaseCandidate,
  type TagDiffEntry,
  type WriteTrackTagsItem,
} from "../lib/libraryTools";
import { detectSplitAlbums } from "../plugins/picardTaggerPlugin";
import { bumpCoverArtCacheVersion } from "../lib/subsonic";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, ArtistSummary, Track } from "../types/music";

export interface QuickPicardModalProps {
  open: boolean;
  onClose: () => void;
  mode: "album" | "track" | "artist";
  initialAlbumTab?: "picard" | "bulk";
  album?: Album | null;
  track?: Track | null;
  artist?: ArtistSummary | null;
  tracks: Track[];
}

function resolveCompanionBase(companionUrl?: string, navidromeUrl?: string): string {
  const raw = (companionUrl ?? "").trim().replace(/\/+$/, "");
  if (raw) {
    if (raw === "same-origin" && typeof window !== "undefined") {
      return window.location.origin;
    }
    return raw;
  }
  const nav = (navidromeUrl ?? "").trim().replace(/\/+$/, "");
  if (nav && typeof window !== "undefined" && nav === window.location.origin) {
    return window.location.origin;
  }
  return "";
}

function makeQuickBatchId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `qp-${prefix}-${rand}`.slice(0, 96);
}

function parseMultiArtistsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/\s*[;,]\s*/)) {
    const clean = part.trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(clean);
    }
  }
  return out;
}

function formatDiffValue(val: unknown): string {
  if (val === undefined || val === null || val === "") return "—";
  if (Array.isArray(val)) return val.join("; ");
  if (typeof val === "boolean") return val ? "Yes" : "No";
  return String(val);
}

function extractChangedFields(diff: TagDiffEntry): Array<{
  field: string;
  before: string;
  after: string;
}> {
  const keys = [
    "title",
    "artist",
    "artistsList",
    "album",
    "albumArtist",
    "genre",
    "year",
    "bpm",
    "compilation",
  ] as const;
  const rows: Array<{ field: string; before: string; after: string }> = [];
  for (const k of keys) {
    const b = formatDiffValue(diff.before[k]);
    const a = formatDiffValue(diff.after[k]);
    if (b !== a) {
      rows.push({ field: k, before: b, after: a });
    }
  }
  return rows;
}

async function resyncAfterQuickWrite(
  resyncLibrary: (opts?: { fullScan?: boolean; triggerServerScan?: boolean }) => Promise<void>
): Promise<void> {
  const client = getActiveSubsonicClient();
  if (client) {
    const deadline = Date.now() + 2_500;
    await new Promise<void>((r) => setTimeout(r, 250));
    while (Date.now() < deadline) {
      try {
        const status = await client.getScanStatus();
        if (!status.scanning) break;
      } catch {
        break;
      }
      await new Promise<void>((r) => setTimeout(r, 400));
    }
  }
  // Kick off background catalog resync without stalling the modal for large libraries
  void Promise.resolve(resyncLibrary({ triggerServerScan: false })).catch(() => {
    // non-fatal
  });
}

function optimizeCoverDataUrl(rawDataUrl: string, maxDim = 1400): Promise<string> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(rawDataUrl);
  }
  // Already small enough (< 900 KB base64) — keep original bytes untouched
  if (rawDataUrl.length < 900_000) {
    return Promise.resolve(rawDataUrl);
  }
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || maxDim) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || maxDim) * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const compressed = canvas.toDataURL("image/jpeg", 0.92);
        resolve(compressed && compressed.length < rawDataUrl.length ? compressed : rawDataUrl);
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

export function QuickPicardModal({
  open,
  onClose,
  mode,
  initialAlbumTab = "picard",
  album,
  track,
  artist,
  tracks,
}: QuickPicardModalProps) {
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const allTracks = useEmifyStore((s) => s.tracks);
  const allAlbums = useEmifyStore((s) => s.albums);
  const allArtists = useEmifyStore((s) => s.artists);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);

  // Active sub-album when user picks an album from Artist Mode
  const [pickedArtistAlbum, setPickedArtistAlbum] = useState<Album | null>(null);
  const effectiveMode: "album" | "track" | "artist" =
    mode === "artist" && pickedArtistAlbum ? "album" : mode;
  const activeAlbum = mode === "artist" ? pickedArtistAlbum : (album ?? null);
  const activeTrack = track ?? tracks[0] ?? null;

  // Album mode state
  const [albumTab, setAlbumTab] = useState<"picard" | "bulk">(initialAlbumTab);
  const [albumTracks, setAlbumTracks] = useState<Track[]>([]);
  const [albumQueryTitle, setAlbumQueryTitle] = useState("");
  const [albumQueryArtist, setAlbumQueryArtist] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [candidates, setCandidates] = useState<PicardReleaseCandidate[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [embedCoverOnApply, setEmbedCoverOnApply] = useState(true);
  const [splitArtistsOnApply, setSplitArtistsOnApply] = useState(false);

  // Bulk Album Editor state
  const [bulkAlbumTitle, setBulkAlbumTitle] = useState("");
  const [bulkAlbumArtist, setBulkAlbumArtist] = useState("");
  const [bulkArtistMode, setBulkArtistMode] = useState<"keep" | "add" | "replace">("keep");
  const [bulkTrackArtist, setBulkTrackArtist] = useState("");
  const [bulkYear, setBulkYear] = useState("");
  const [bulkGenre, setBulkGenre] = useState("");

  // Custom Cover Art (upload / drop / Ctrl+V paste)
  const [customCoverDataUrl, setCustomCoverDataUrl] = useState<string | null>(null);
  const [customCoverName, setCustomCoverName] = useState<string | null>(null);
  const coverFileInputRef = useRef<HTMLInputElement>(null);

  // Track mode state
  const [trackTitle, setTrackTitle] = useState("");
  const [trackArtist, setTrackArtist] = useState("");
  const [trackMultiArtists, setTrackMultiArtists] = useState("");
  const [trackAlbum, setTrackAlbum] = useState("");
  const [trackAlbumArtist, setTrackAlbumArtist] = useState("");
  const [trackYear, setTrackYear] = useState("");
  const [trackGenre, setTrackGenre] = useState("");
  const [trackBpm, setTrackBpm] = useState("");
  const [selectedTrackCoverUrl, setSelectedTrackCoverUrl] = useState<string | null>(null);
  const [acoustIdRunning, setAcoustIdRunning] = useState(false);
  const [acoustIdAvailable, setAcoustIdAvailable] = useState<boolean | null>(null);
  const [acoustIdMessage, setAcoustIdMessage] = useState<string | null>(null);
  const [acoustIdCandidates, setAcoustIdCandidates] = useState<AcoustIdCandidate[]>([]);
  const [resolvedTrackPath, setResolvedTrackPath] = useState<string | null>(null);

  // Artist mode state
  const [targetArtistName, setTargetArtistName] = useState("");

  // Shared write / dry-run state
  const [previewingDiff, setPreviewingDiff] = useState(false);
  const [dryRunDiffs, setDryRunDiffs] = useState<TagDiffEntry[] | null>(null);
  const [applying, setApplying] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  const autoLookupKeyRef = useRef<string>("");

  const artistName = (artist?.name || tracks[0]?.artist || "").trim();

  // Resolve tracks for the active album
  useEffect(() => {
    if (!open || IS_GAMIFY_LITE) return;
    if (effectiveMode !== "album" || !activeAlbum) {
      setAlbumTracks([]);
      return;
    }
    const fromProp = tracks.filter(
      (t) =>
        (activeAlbum.id && t.albumId === activeAlbum.id) ||
        t.album.trim().toLowerCase() === activeAlbum.name.trim().toLowerCase()
    );
    if (fromProp.length > 0) {
      setAlbumTracks(fromProp);
      return;
    }
    const fromStore = allTracks.filter(
      (t) =>
        (activeAlbum.id && t.albumId === activeAlbum.id) ||
        t.album.trim().toLowerCase() === activeAlbum.name.trim().toLowerCase()
    );
    setAlbumTracks(fromStore.length > 0 ? fromStore : tracks);
  }, [open, effectiveMode, activeAlbum, tracks, allTracks]);

  // Reset state whenever modal opens or target changes
  useEffect(() => {
    if (!open || IS_GAMIFY_LITE) {
      autoLookupKeyRef.current = "";
      setPickedArtistAlbum(null);
      return;
    }
    setDryRunDiffs(null);
    setErrors([]);
    setStatusMessage(null);
    setCandidates([]);
    setSelectedCandidateId(null);
    setAcoustIdCandidates([]);
    setAcoustIdMessage(null);
    setAcoustIdAvailable(null);
    setSelectedTrackCoverUrl(null);
    setCustomCoverDataUrl(null);
    setCustomCoverName(null);
    setAlbumTab(initialAlbumTab);

    if (mode === "track" && activeTrack) {
      setTrackTitle(activeTrack.title ?? "");
      setTrackArtist(activeTrack.artist ?? "");
      const initialMulti =
        Array.isArray(activeTrack.artists) && activeTrack.artists.length > 0
          ? activeTrack.artists.map((a) => a.name).filter(Boolean).join("; ")
          : splitArtistString(activeTrack.artist).join("; ");
      setTrackMultiArtists(initialMulti);
      setTrackAlbum(activeTrack.album ?? "");
      setTrackAlbumArtist(activeTrack.albumArtist ?? activeTrack.artist ?? "");
      setTrackYear(activeTrack.year ? String(activeTrack.year) : "");
      setTrackGenre(activeTrack.genre ?? "");
      setTrackBpm(activeTrack.bpm ? String(Math.round(activeTrack.bpm)) : "");
      setResolvedTrackPath(activeTrack.path ?? null);
    }

    if (mode === "artist") {
      setTargetArtistName(artistName);
    }
  }, [open, mode, activeTrack?.id, artistName]);

  // Sync album query fields, bulk editor fields & auto-run Picard lookup in Album Mode
  useEffect(() => {
    if (!open || IS_GAMIFY_LITE || effectiveMode !== "album" || !activeAlbum) return;
    setAlbumQueryTitle(activeAlbum.name);
    setAlbumQueryArtist(activeAlbum.artist);
    setBulkAlbumTitle(activeAlbum.name ?? "");
    setBulkAlbumArtist(activeAlbum.artist ?? "");
    setBulkArtistMode("keep");
    setBulkTrackArtist("");
    setBulkYear(activeAlbum.year ? String(activeAlbum.year) : "");
    setBulkGenre(activeAlbum.genre ?? "");
    setDryRunDiffs(null);
    setErrors([]);
    setStatusMessage(null);

    const lookupKey = `${activeAlbum.id}::${activeAlbum.name}::${activeAlbum.artist}`;
    if (autoLookupKeyRef.current === lookupKey) return;
    autoLookupKeyRef.current = lookupKey;

    if (!companionConnected) return;
    let cancelled = false;
    setLookingUp(true);
    void picardAlbumLookupRemote(
      serverConfig,
      activeAlbum.name,
      activeAlbum.artist,
      activeAlbum.songCount || tracks.length || undefined
    )
      .then((results) => {
        if (cancelled) return;
        const list = Array.isArray(results) ? results : [];
        setCandidates(list);
        setSelectedCandidateId(list[0]?.id ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrors([err instanceof Error ? err.message : "Picard lookup failed"]);
      })
      .finally(() => {
        if (!cancelled) setLookingUp(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, effectiveMode, activeAlbum?.id, activeAlbum?.name, activeAlbum?.artist, companionConnected, serverConfig]);

  // Escape key to close
  useEffect(() => {
    if (!open || IS_GAMIFY_LITE) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.id === selectedCandidateId) ?? candidates[0] ?? null,
    [candidates, selectedCandidateId]
  );

  // Album mode: unsplit multi-artist groups in this album
  const albumMultiArtistGroups = useMemo(
    () => (effectiveMode === "album" ? detectCombinedMultiArtists(albumTracks) : []),
    [effectiveMode, albumTracks]
  );

  // Artist mode: catalog tracks, albums, duplicate variants, unsplit collabs, split albums
  const artistCatalogTracks = useMemo(() => {
    if (mode !== "artist" || !artistName) return [];
    const targetFp = normalizeArtistFingerprint(artistName);
    const byId = new Map<string, Track>();
    for (const t of tracks) byId.set(t.id, t);
    for (const t of allTracks) {
      if (byId.has(t.id)) continue;
      const matchesId = Boolean(artist?.id && t.artistId === artist.id);
      const matchesArtist =
        normalizeArtistFingerprint(t.artist) === targetFp ||
        splitArtistString(t.artist).some((p) => normalizeArtistFingerprint(p) === targetFp);
      const matchesAA =
        Boolean(t.albumArtist) &&
        (normalizeArtistFingerprint(t.albumArtist!) === targetFp ||
          splitArtistString(t.albumArtist!).some((p) => normalizeArtistFingerprint(p) === targetFp));
      const matchesStructured =
        Array.isArray(t.artists) &&
        t.artists.some((ref) => normalizeArtistFingerprint(ref.name) === targetFp);
      if (matchesId || matchesArtist || matchesAA || matchesStructured) {
        byId.set(t.id, t);
      }
    }
    return Array.from(byId.values());
  }, [mode, artistName, artist?.id, tracks, allTracks]);

  const artistDuplicateGroup = useMemo(() => {
    if (mode !== "artist" || !artistName) return null;
    const targetFp = normalizeArtistFingerprint(artistName);
    const combinedTracks = allTracks.length > 0 ? allTracks : tracks;
    const groups = detectDuplicateArtists(combinedTracks, allArtists);
    return (
      groups.find(
        (g) =>
          g.key === targetFp ||
          g.variants.some((v) => normalizeArtistFingerprint(v.name) === targetFp)
      ) ?? null
    );
  }, [mode, artistName, allTracks, tracks, allArtists]);

  const artistMultiArtistGroups = useMemo(
    () => (mode === "artist" ? detectCombinedMultiArtists(artistCatalogTracks) : []),
    [mode, artistCatalogTracks]
  );

  const artistAlbumsList = useMemo(() => {
    if (mode !== "artist" || !artistName) return [];
    const targetFp = normalizeArtistFingerprint(artistName);
    const albumIdsFromTracks = new Set(
      artistCatalogTracks.map((t) => t.albumId).filter((id): id is string => Boolean(id))
    );
    const seen = new Set<string>();
    const list: Album[] = [];
    for (const alb of allAlbums) {
      if (
        (artist?.id && alb.artistId === artist.id) ||
        normalizeArtistFingerprint(alb.artist) === targetFp ||
        albumIdsFromTracks.has(alb.id)
      ) {
        if (!seen.has(alb.id)) {
          seen.add(alb.id);
          list.push(alb);
        }
      }
    }
    // Synthesize album entries from tracks if allAlbums is empty (e.g. unit tests or local-only)
    if (list.length === 0) {
      const byAlbKey = new Map<string, Track[]>();
      for (const t of artistCatalogTracks) {
        const key = t.albumId || t.album;
        if (!key) continue;
        const arr = byAlbKey.get(key) ?? [];
        arr.push(t);
        byAlbKey.set(key, arr);
      }
      for (const [key, listTracks] of byAlbKey.entries()) {
        const first = listTracks[0];
        list.push({
          id: first.albumId || key,
          name: first.album || "Unknown Album",
          artist: first.albumArtist || first.artist || artistName,
          artistId: first.artistId,
          year: first.year,
          genre: first.genre,
          songCount: listTracks.length,
          coverArtUrl: first.coverArtUrl,
          palette: first.palette ?? ["#1f2937", "#111827", "#030712"],
        });
      }
    }
    return list.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.name.localeCompare(b.name));
  }, [mode, artistName, artist?.id, allAlbums, artistCatalogTracks]);

  const artistSplitAlbumIds = useMemo(() => {
    if (mode !== "artist" || artistAlbumsList.length < 2) return new Set<string>();
    const splitGroups = detectSplitAlbums(artistAlbumsList, artistCatalogTracks);
    const ids = new Set<string>();
    for (const g of splitGroups) {
      for (const a of g.albums) ids.add(a.id);
    }
    return ids;
  }, [mode, artistAlbumsList, artistCatalogTracks]);

  const handleCustomCoverFile = (file: File) => {
    if (!file.type.startsWith("image/")) {
      notify("Please choose a JPEG, PNG, or WebP image file", { tone: "warning" });
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      notify("Cover image must be 8 MB or smaller", { tone: "warning" });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        void optimizeCoverDataUrl(reader.result).then((optimized) => {
          setCustomCoverDataUrl(optimized);
          setCustomCoverName(file.name || "Pasted image");
          notify(`Loaded cover art: ${file.name || "Clipboard image"}`, { tone: "success" });
        });
      }
    };
    reader.readAsDataURL(file);
  };

  // Support Ctrl+V clipboard image paste anywhere while the modal is open
  useEffect(() => {
    if (!open || IS_GAMIFY_LITE) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            handleCustomCoverFile(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [open]);

  if (!open || IS_GAMIFY_LITE) return null;

  const companionBase = resolveCompanionBase(serverConfig.companionUrl, serverConfig.navidromeUrl);

  const buildAlbumApplyItems = (): WriteTrackTagsItem[] => {
    if (!selectedCandidate) return [];
    return albumTracks
      .filter((t) => Boolean(t.path && t.path.trim()))
      .map((t, idx) => {
        const matchedTrack =
          selectedCandidate.tracks.find((pt) => pt.position === (t.trackNumber || idx + 1)) ??
          selectedCandidate.tracks[idx];
        const nextArtistRaw = matchedTrack?.artist || t.artist || "";
        const splitParts =
          splitArtistsOnApply && !isCompoundBandName(nextArtistRaw)
            ? splitArtistString(nextArtistRaw)
            : [];
        return {
          path: t.path!,
          title: matchedTrack?.title || undefined,
          artist:
            splitParts.length > 1
              ? splitParts.join("; ")
              : matchedTrack?.artist || undefined,
          ...(splitParts.length > 1 ? { artistsList: splitParts, clearArtistMbid: true } : {}),
          album: selectedCandidate.title,
          albumArtist: selectedCandidate.albumArtist,
          genre: selectedCandidate.genre || undefined,
          year: selectedCandidate.year,
          compilation: selectedCandidate.isCompilation,
        };
      });
  };

  const buildTrackWriteItem = (): WriteTrackTagsItem | null => {
    const path = (resolvedTrackPath || activeTrack?.path || "").trim();
    if (!path) return null;
    const parsedYear = trackYear.trim() ? Number.parseInt(trackYear.trim(), 10) : undefined;
    const parsedBpm = trackBpm.trim() ? Number.parseInt(trackBpm.trim(), 10) : undefined;
    const multiList = parseMultiArtistsInput(trackMultiArtists);
    const cleanArtist = trackArtist.trim();
    return {
      path,
      title: trackTitle.trim() || undefined,
      artist: cleanArtist || (multiList.length > 0 ? multiList.join("; ") : undefined),
      ...(multiList.length > 1 ? { artistsList: multiList, clearArtistMbid: true } : {}),
      album: trackAlbum.trim() || undefined,
      albumArtist: trackAlbumArtist.trim() || undefined,
      year: Number.isFinite(parsedYear) ? parsedYear : undefined,
      genre: trackGenre.trim() || undefined,
      bpm: Number.isFinite(parsedBpm) ? parsedBpm : undefined,
    };
  };

  const buildArtistUnifyItems = (): WriteTrackTagsItem[] => {
    const target = targetArtistName.trim();
    if (!target) return [];
    const variantNames = artistDuplicateGroup
      ? artistDuplicateGroup.variants.map((v) => v.name)
      : artistName
        ? [artistName]
        : [];
    const variantSet = new Set(variantNames.map((n) => n.toLowerCase()));
    if (artistName) variantSet.add(artistName.toLowerCase());
    const sourceTracks = artistDuplicateGroup ? artistDuplicateGroup.tracks : artistCatalogTracks;

    const items: WriteTrackTagsItem[] = [];
    for (const t of sourceTracks) {
      if (!t.path || !t.path.trim()) continue;
      const parts = isCompoundBandName(t.artist) ? [t.artist] : splitArtistString(t.artist);
      const replacedParts = parts.map((p) => (variantSet.has(p.toLowerCase()) ? target : p));
      const dedupedParts = Array.from(new Set(replacedParts.filter(Boolean)));
      const nextArtist = dedupedParts.length > 0 ? dedupedParts.join("; ") : target;
      const rawAA = (t.albumArtist || "").trim();
      const aaMatches =
        Boolean(rawAA) &&
        (variantSet.has(rawAA.toLowerCase()) ||
          splitArtistString(rawAA).some((p) => variantSet.has(p.toLowerCase())));
      const nextAA = aaMatches
        ? splitArtistString(rawAA)
            .map((p) => (variantSet.has(p.toLowerCase()) ? target : p))
            .join("; ")
        : undefined;

      items.push({
        path: t.path,
        artist: nextArtist,
        artistsList: dedupedParts.length > 0 ? dedupedParts : [target],
        ...(nextAA ? { albumArtist: nextAA } : {}),
        clearArtistMbid: true,
        replaceAliases: Array.from(new Set([...variantNames, artistName].filter(Boolean))),
      });
    }
    return items;
  };

  const buildMultiArtistSplitItems = (
    groups: ReturnType<typeof detectCombinedMultiArtists>,
    sourceTracks: Track[]
  ): WriteTrackTagsItem[] => {
    const byId = new Map(sourceTracks.map((t) => [t.id, t]));
    const seenPaths = new Set<string>();
    const items: WriteTrackTagsItem[] = [];
    for (const g of groups) {
      const rawLower = g.rawArtist.toLowerCase();
      for (const tid of g.trackIds) {
        const t = byId.get(tid);
        if (!t?.path || !t.path.trim() || seenPaths.has(t.path)) continue;
        seenPaths.add(t.path);
        const rawAA = (t.albumArtist || "").trim();
        const aaIsCombined =
          rawAA.toLowerCase() === rawLower ||
          (rawAA.length > 0 && splitArtistString(rawAA).length > 1);
        items.push({
          path: t.path,
          artist: g.proposedArtists.join("; "),
          artistsList: g.proposedArtists,
          ...(aaIsCombined ? { albumArtist: g.proposedArtists[0] } : {}),
          clearArtistMbid: true,
        });
      }
    }
    return items;
  };

  const handleManualAlbumLookup = async () => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to search MusicBrainz & Apple Music", { tone: "warning" });
      return;
    }
    const qAlbum = (effectiveMode === "track" ? trackAlbum || trackTitle : albumQueryTitle).trim();
    const qArtist = (effectiveMode === "track" ? trackArtist : albumQueryArtist).trim();
    if (!qAlbum) {
      notify("Enter an album or title to search", { tone: "warning" });
      return;
    }
    setLookingUp(true);
    setErrors([]);
    try {
      const results = await picardAlbumLookupRemote(
        serverConfig,
        qAlbum,
        qArtist || undefined,
        effectiveMode === "album" ? albumTracks.length || activeAlbum?.songCount : 1
      );
      const list = Array.isArray(results) ? results : [];
      setCandidates(list);
      setSelectedCandidateId(list[0]?.id ?? null);
      if (list.length === 0) {
        notify("No matching releases found on MusicBrainz or Apple Music", { tone: "default" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Picard lookup failed";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setLookingUp(false);
    }
  };

  const runDryRunPreview = async (items: WriteTrackTagsItem[]) => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to preview tag diffs", { tone: "warning" });
      return;
    }
    if (items.length === 0) {
      notify("No tracks with server file paths available to preview", { tone: "warning" });
      return;
    }
    setPreviewingDiff(true);
    setErrors([]);
    try {
      const res = await writeTrackTagsRemote(serverConfig, items, { dryRun: true });
      setDryRunDiffs(res.diffs ?? []);
      if (!res.diffs || res.diffs.length === 0) {
        notify("No tag changes detected in dry-run preview", { tone: "default" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Dry-run preview failed";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setPreviewingDiff(false);
    }
  };

  const embedCoverArt = async (
    source: { imageUrl?: string; imageDataUrl?: string },
    trackPaths: string[]
  ) => {
    if (!companionBase || (!source.imageUrl && !source.imageDataUrl) || trackPaths.length === 0) {
      return 0;
    }
    const res = await fetch(`${companionBase}/api/v1/library/embed-cover`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(serverConfig),
      },
      body: JSON.stringify({
        ...(source.imageDataUrl ? { imageDataUrl: source.imageDataUrl } : { imageUrl: source.imageUrl }),
        trackPaths,
      }),
    });
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `Cover embed HTTP ${res.status}`);
    }
    const data = (await res.json()) as { updated?: number };
    const count = data.updated ?? trackPaths.length;
    if (count > 0) {
      bumpCoverArtCacheVersion();
    }
    return count;
  };

  const buildBulkAlbumItems = (): WriteTrackTagsItem[] => {
    const cleanTitle = bulkAlbumTitle.trim();
    const cleanAlbumArtist = bulkAlbumArtist.trim();
    const albumArtistsList = parseMultiArtistsInput(cleanAlbumArtist);
    const normalizedAlbumArtist =
      albumArtistsList.length > 0 ? albumArtistsList.join("; ") : cleanAlbumArtist;
    const cleanGenre = bulkGenre.trim();
    const parsedYear = bulkYear.trim() ? Number.parseInt(bulkYear.trim(), 10) : undefined;
    const validYear = parsedYear !== undefined && Number.isFinite(parsedYear) ? parsedYear : undefined;
    const extraArtists = parseMultiArtistsInput(bulkTrackArtist);

    return albumTracks
      .filter((t) => Boolean(t.path && t.path.trim()))
      .map((t) => {
        const item: WriteTrackTagsItem = {
          path: t.path!,
          ...(cleanTitle ? { album: cleanTitle, clearAlbumMbid: true } : {}),
          ...(normalizedAlbumArtist
            ? {
                albumArtist: normalizedAlbumArtist,
                ...(albumArtistsList.length > 0 ? { albumArtistsList } : {}),
                clearAlbumMbid: true,
              }
            : {}),
          ...(cleanGenre ? { genre: cleanGenre } : {}),
          ...(validYear !== undefined ? { year: validYear } : {}),
        };

        if (bulkArtistMode === "replace" && extraArtists.length > 0) {
          item.artist = extraArtists.join("; ");
          item.artistsList = extraArtists;
          item.clearArtistMbid = true;
        } else if (bulkArtistMode === "add" && extraArtists.length > 0) {
          const existing =
            Array.isArray(t.artists) && t.artists.length > 0
              ? t.artists.map((a) => a.name).filter(Boolean)
              : splitArtistString(t.artist);
          const seen = new Set<string>();
          const merged: string[] = [];
          for (const name of [...existing, ...extraArtists]) {
            const clean = name.trim();
            if (!clean) continue;
            const low = clean.toLowerCase();
            if (!seen.has(low)) {
              seen.add(low);
              merged.push(clean);
            }
          }
          if (merged.length > 0) {
            item.artist = merged.join("; ");
            item.artistsList = merged;
            item.clearArtistMbid = true;
          }
        }
        return item;
      });
  };

  const handleApplyBulkAlbum = async () => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to write tags to disk", { tone: "warning" });
      return;
    }
    const items = buildBulkAlbumItems();
    const trackPaths = items.map((i) => i.path);
    if (trackPaths.length === 0) {
      notify("No tracks with server file paths available to write", { tone: "warning" });
      return;
    }
    const hasTagFields = Boolean(
      bulkAlbumTitle.trim() ||
        bulkAlbumArtist.trim() ||
        bulkGenre.trim() ||
        bulkYear.trim() ||
        (bulkArtistMode !== "keep" && bulkTrackArtist.trim())
    );
    if (!hasTagFields && !customCoverDataUrl) {
      notify("Enter at least one tag field or choose a cover image to apply", { tone: "warning" });
      return;
    }

    setApplying(true);
    setErrors([]);
    setStatusMessage(hasTagFields ? "Writing bulk album tags to disk…" : "Updating album cover art…");
    try {
      let updatedTracks = 0;
      let batchId = makeQuickBatchId("bulk-album");
      if (hasTagFields) {
        const summary = `Bulk Edit Album '${bulkAlbumTitle.trim() || activeAlbum?.name || "Album"}'`;
        const res = await writeTrackTagsRemote(serverConfig, items, { batchId, summary });
        updatedTracks = res.updated;
        if (res.batchId) batchId = res.batchId;
        if (res.errors.length > 0) setErrors(res.errors);
      }

      let coverEmbedded = 0;
      if (customCoverDataUrl) {
        setStatusMessage("Saving custom cover art…");
        try {
          coverEmbedded = await embedCoverArt({ imageDataUrl: customCoverDataUrl }, trackPaths);
        } catch (coverErr) {
          setErrors((prev) => [
            ...prev,
            coverErr instanceof Error ? coverErr.message : "Cover art save failed",
          ]);
        }
      }

      if (updatedTracks > 0 || coverEmbedded > 0) {
        setDryRunDiffs(null);
        // Optimistically update in-memory store so the album page reflects tag & cover changes immediately
        const itemByPath = new Map(items.map((it) => [it.path, it]));
        const nextAlbumName = bulkAlbumTitle.trim();
        const nextAlbumArtist = bulkAlbumArtist.trim();
        const nextGenre = bulkGenre.trim();
        const nextYear = bulkYear.trim() ? Number.parseInt(bulkYear.trim(), 10) : undefined;
        const nextCover = coverEmbedded > 0 && customCoverDataUrl ? customCoverDataUrl : undefined;
        useEmifyStore.setState((s) => ({
          albums: s.albums.map((a) =>
            activeAlbum && a.id === activeAlbum.id
              ? {
                  ...a,
                  ...(nextAlbumName ? { name: nextAlbumName } : {}),
                  ...(nextAlbumArtist ? { artist: nextAlbumArtist } : {}),
                  ...(nextGenre ? { genre: nextGenre } : {}),
                  ...(nextYear !== undefined && Number.isFinite(nextYear) ? { year: nextYear } : {}),
                  ...(nextCover ? { coverArtUrl: nextCover } : {}),
                }
              : a
          ),
          tracks: s.tracks.map((t) => {
            const patch = t.path ? itemByPath.get(t.path) : undefined;
            if (!patch) return t;
            return {
              ...t,
              ...(patch.album ? { album: patch.album } : {}),
              ...(patch.albumArtist ? { albumArtist: patch.albumArtist } : {}),
              ...(patch.artist ? { artist: patch.artist } : {}),
              ...(patch.artistsList
                ? { artists: patch.artistsList.map((name) => ({ name })) }
                : {}),
              ...(patch.genre ? { genre: patch.genre } : {}),
              ...(patch.year !== undefined ? { year: patch.year } : {}),
              ...(nextCover ? { coverArtUrl: nextCover } : {}),
            };
          }),
        }));

        setStatusMessage("Syncing Navidrome in background…");
        await resyncAfterQuickWrite(resyncLibrary);
        const msg =
          updatedTracks > 0 && coverEmbedded > 0
            ? `Updated ${updatedTracks} track(s) & saved custom cover art`
            : coverEmbedded > 0
              ? `Saved custom cover art for ${coverEmbedded} track(s)`
              : `Updated ${updatedTracks} track(s) (Undo batch ${batchId})`;
        setStatusMessage(msg);
        notify(msg, { tone: "success" });
      } else {
        setStatusMessage(null);
        notify("No changes written", { tone: "warning" });
      }
    } catch (err) {
      setStatusMessage(null);
      const msg = err instanceof Error ? err.message : "Failed to apply bulk album edits";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplying(false);
    }
  };

  const handleApplyAlbumMatch = async () => {
    if (!selectedCandidate) return;
    if (!companionConnected) {
      notify("Connect Gamify Companion to write tags to disk", { tone: "warning" });
      return;
    }
    const items = buildAlbumApplyItems();
    if (items.length === 0) {
      notify("No tracks with server file paths available to write", { tone: "warning" });
      return;
    }
    setApplying(true);
    setErrors([]);
    setStatusMessage("Writing tags to disk…");
    try {
      const batchId = makeQuickBatchId("album");
      const summary = `Quick Picard '${selectedCandidate.title}' (${selectedCandidate.albumArtist})`;
      const res = await writeTrackTagsRemote(serverConfig, items, { batchId, summary });
      if (res.errors.length > 0) setErrors(res.errors);

      let coverEmbedded = 0;
      if (customCoverDataUrl) {
        setStatusMessage("Saving custom cover art…");
        try {
          coverEmbedded = await embedCoverArt(
            { imageDataUrl: customCoverDataUrl },
            items.map((i) => i.path)
          );
        } catch (coverErr) {
          setErrors((prev) => [
            ...prev,
            coverErr instanceof Error ? coverErr.message : "Cover art embed failed",
          ]);
        }
      } else if (embedCoverOnApply && selectedCandidate.coverUrl) {
        setStatusMessage("Embedding high-res cover art…");
        try {
          coverEmbedded = await embedCoverArt(
            { imageUrl: selectedCandidate.coverUrl },
            items.map((i) => i.path)
          );
        } catch (coverErr) {
          setErrors((prev) => [
            ...prev,
            coverErr instanceof Error ? coverErr.message : "Cover art embed failed",
          ]);
        }
      }

      if (res.updated > 0 || coverEmbedded > 0) {
        setDryRunDiffs(null);
        setStatusMessage("Syncing Navidrome library…");
        await resyncAfterQuickWrite(resyncLibrary);
        const msg =
          coverEmbedded > 0
            ? `Updated ${res.updated} track(s) & embedded cover art (Undo batch ${res.batchId ?? batchId})`
            : `Updated ${res.updated} track(s) (Undo batch ${res.batchId ?? batchId})`;
        setStatusMessage(msg);
        notify(msg, { tone: "success" });
      } else {
        setStatusMessage(null);
        notify(res.errors[0] || "No tag changes written", { tone: "warning" });
      }
    } catch (err) {
      setStatusMessage(null);
      const msg = err instanceof Error ? err.message : "Failed to apply Picard match";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplying(false);
    }
  };

  const handleSplitMultiArtists = async (
    groups: ReturnType<typeof detectCombinedMultiArtists>,
    sourceTracks: Track[],
    label: string
  ) => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to split multi-artist tags", { tone: "warning" });
      return;
    }
    const items = buildMultiArtistSplitItems(groups, sourceTracks);
    if (items.length === 0) {
      notify("No unsplit multi-artist tracks with server paths found", { tone: "default" });
      return;
    }
    setApplying(true);
    setErrors([]);
    setStatusMessage(`Splitting multi-artist credits (${items.length} tracks)…`);
    try {
      const batchId = makeQuickBatchId("split");
      const res = await writeTrackTagsRemote(serverConfig, items, {
        batchId,
        summary: `Quick Split Multi-Artist Credits (${label})`,
      });
      if (res.errors.length > 0) setErrors(res.errors);
      if (res.updated > 0) {
        setDryRunDiffs(null);
        setStatusMessage("Syncing Navidrome library…");
        await resyncAfterQuickWrite(resyncLibrary);
        const msg = `Split multi-artist credits on ${res.updated} track(s)`;
        setStatusMessage(msg);
        notify(msg, { tone: "success" });
      } else {
        setStatusMessage(null);
      }
    } catch (err) {
      setStatusMessage(null);
      const msg = err instanceof Error ? err.message : "Failed to split multi-artist credits";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplying(false);
    }
  };

  const handleAcoustIdFingerprint = async () => {
    if (!companionConnected || !activeTrack) {
      notify("Connect Gamify Companion to run AcoustID audio fingerprinting", { tone: "warning" });
      return;
    }
    setAcoustIdRunning(true);
    setAcoustIdMessage(null);
    setAcoustIdCandidates([]);
    setErrors([]);
    try {
      const res = await acoustIdLookupRemote(serverConfig, {
        ...(activeTrack.path ? { path: activeTrack.path } : {}),
        ...(activeTrack.id ? { trackId: activeTrack.id } : {}),
        artist: trackArtist || activeTrack.artist || undefined,
        album: trackAlbum || activeTrack.album || undefined,
        title: trackTitle || activeTrack.title || undefined,
        durationSec: activeTrack.durationSecs || undefined,
      });
      if (res.resolvedPath) setResolvedTrackPath(res.resolvedPath);
      setAcoustIdAvailable(res.acoustidAvailable);
      setAcoustIdCandidates(res.candidates ?? []);
      setAcoustIdMessage(res.message ?? null);
      if (!res.acoustidAvailable) {
        notify(res.message || "fpcalc is not installed on the companion server", {
          tone: "warning",
        });
      } else if (res.candidates.length === 0) {
        notify(res.message || "No AcoustID matches found for this track", { tone: "default" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "AcoustID fingerprint lookup failed";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setAcoustIdRunning(false);
    }
  };

  const handleLoadAcoustIdCandidate = (cand: AcoustIdCandidate) => {
    if (cand.title) setTrackTitle(cand.title);
    if (cand.artist) {
      setTrackArtist(cand.artist);
      setTrackMultiArtists(splitArtistString(cand.artist).join("; "));
    }
    if (cand.album) setTrackAlbum(cand.album);
    if (cand.year) setTrackYear(String(cand.year));
    setDryRunDiffs(null);
    notify(`Loaded "${cand.title}" into fields — preview or write to disk`, { tone: "default" });
  };

  const handleLoadPicardReleaseToTrack = (rel: PicardReleaseCandidate) => {
    const matched =
      rel.tracks.find(
        (pt) =>
          pt.title.trim().toLowerCase() === (trackTitle || activeTrack?.title || "").trim().toLowerCase()
      ) ??
      (activeTrack?.trackNumber
        ? rel.tracks.find((pt) => pt.position === activeTrack.trackNumber)
        : undefined) ??
      rel.tracks[0];
    if (matched?.title) setTrackTitle(matched.title);
    if (matched?.artist) {
      setTrackArtist(matched.artist);
      setTrackMultiArtists(splitArtistString(matched.artist).join("; "));
    }
    if (rel.title) setTrackAlbum(rel.title);
    if (rel.albumArtist) setTrackAlbumArtist(rel.albumArtist);
    if (rel.year) setTrackYear(String(rel.year));
    if (rel.genre) setTrackGenre(rel.genre);
    if (rel.coverUrl) setSelectedTrackCoverUrl(rel.coverUrl);
    setDryRunDiffs(null);
  };

  const handleWriteSingleTrack = async () => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to write tags to disk", { tone: "warning" });
      return;
    }
    const item = buildTrackWriteItem();
    if (!item) {
      notify("Track has no server file path available to write", { tone: "warning" });
      return;
    }
    setApplying(true);
    setErrors([]);
    setStatusMessage("Writing track tags to disk…");
    try {
      const batchId = makeQuickBatchId("track");
      const res = await writeTrackTagsRemote(serverConfig, [item], {
        batchId,
        summary: `Quick Picard Track '${item.title || activeTrack?.title || "Track"}'`,
      });
      if (res.errors.length > 0) setErrors(res.errors);

      let coverEmbedded = 0;
      if (customCoverDataUrl) {
        try {
          coverEmbedded = await embedCoverArt({ imageDataUrl: customCoverDataUrl }, [item.path]);
        } catch (coverErr) {
          setErrors((prev) => [
            ...prev,
            coverErr instanceof Error ? coverErr.message : "Cover art embed failed",
          ]);
        }
      } else if (selectedTrackCoverUrl) {
        try {
          coverEmbedded = await embedCoverArt({ imageUrl: selectedTrackCoverUrl }, [item.path]);
        } catch (coverErr) {
          setErrors((prev) => [
            ...prev,
            coverErr instanceof Error ? coverErr.message : "Cover art embed failed",
          ]);
        }
      }

      if (res.updated > 0 || coverEmbedded > 0) {
        setDryRunDiffs(null);
        setStatusMessage("Syncing Navidrome library…");
        await resyncAfterQuickWrite(resyncLibrary);
        const msg = `Wrote tags for "${item.title || activeTrack?.title}"`;
        setStatusMessage(msg);
        notify(msg, { tone: "success" });
      } else {
        setStatusMessage(null);
        notify(res.errors[0] || "No tag changes written", { tone: "warning" });
      }
    } catch (err) {
      setStatusMessage(null);
      const msg = err instanceof Error ? err.message : "Failed to write track tags";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplying(false);
    }
  };

  const handleUnifyArtistName = async () => {
    if (!companionConnected) {
      notify("Connect Gamify Companion to unify artist tags", { tone: "warning" });
      return;
    }
    const items = buildArtistUnifyItems();
    if (items.length === 0) {
      notify("No tracks with server file paths found for this artist", { tone: "warning" });
      return;
    }
    setApplying(true);
    setErrors([]);
    setStatusMessage(`Unifying artist name to "${targetArtistName.trim()}"…`);
    try {
      const batchId = makeQuickBatchId("artist");
      const res = await writeTrackTagsRemote(serverConfig, items, {
        batchId,
        summary: `Quick Unify Artist '${targetArtistName.trim()}'`,
      });
      if (res.errors.length > 0) setErrors(res.errors);
      if (res.updated > 0) {
        setDryRunDiffs(null);
        setStatusMessage("Syncing Navidrome library…");
        await resyncAfterQuickWrite(resyncLibrary);
        const msg = `Unified ${res.updated} track(s) under "${targetArtistName.trim()}"`;
        setStatusMessage(msg);
        notify(msg, { tone: "success" });
      } else {
        setStatusMessage(null);
      }
    } catch (err) {
      setStatusMessage(null);
      const msg = err instanceof Error ? err.message : "Failed to unify artist name";
      setErrors([msg]);
      notify(msg, { tone: "warning" });
    } finally {
      setApplying(false);
    }
  };

  const renderCustomCoverPicker = (fallbackCoverUrl?: string) => (
    <div
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (file) handleCustomCoverFile(file);
      }}
      className="flex flex-wrap items-center gap-3 rounded-2xl border border-dashed border-white/15 bg-white/[0.025] p-3"
    >
      <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-zinc-900 ring-1 ring-white/10">
        {customCoverDataUrl ? (
          <img src={customCoverDataUrl} alt="Custom cover preview" className="h-full w-full object-cover" />
        ) : fallbackCoverUrl ? (
          <img src={fallbackCoverUrl} alt="Current cover" className="h-full w-full object-cover opacity-75" />
        ) : (
          <div className="flex h-full w-full items-center justify-center">
            <Image className="h-5 w-5 text-zinc-600" />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-white">
          {customCoverDataUrl ? `Custom Cover: ${customCoverName ?? "Pasted image"}` : "Custom Cover Art"}
        </div>
        <p className="text-[11px] text-zinc-400">
          Drop an image, upload a file, or press <kbd className="rounded bg-white/10 px-1 py-0.5 text-[10px] text-zinc-200">Ctrl+V</kbd> to paste from clipboard.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => coverFileInputRef.current?.click()}
          className="ui-pressable inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/[0.12]"
        >
          <Upload className="h-3.5 w-3.5 text-violet-300" />
          Upload
        </button>
        {customCoverDataUrl && (
          <button
            type="button"
            onClick={() => {
              setCustomCoverDataUrl(null);
              setCustomCoverName(null);
            }}
            className="ui-pressable inline-flex items-center rounded-xl border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-400 hover:bg-rose-500/15 hover:text-rose-200"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );

  const modalTitle =
    effectiveMode === "album"
      ? albumTab === "bulk"
        ? "Edit Album Tags"
        : "Quick Picard Album Fix"
      : effectiveMode === "track"
        ? "Quick Picard & Fingerprint Fix"
        : "Quick Artist Tag & Picard Fix";

  const modalSubtitle =
    effectiveMode === "album"
      ? activeAlbum
        ? `${activeAlbum.name} — ${activeAlbum.artist}`
        : "Album Matcher"
      : effectiveMode === "track"
        ? activeTrack
          ? `${activeTrack.title} — ${activeTrack.artist}`
          : "Track Matcher"
        : artistName || "Artist Health";

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      data-testid="quick-picard-modal"
      data-mode={effectiveMode}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9992] flex items-center justify-center bg-black/75 p-3 backdrop-blur-md"
    >
      <div className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-3xl border border-white/[0.12] bg-[#0f101a]/98 text-zinc-100 shadow-2xl shadow-black/90">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            {mode === "artist" && pickedArtistAlbum && (
              <button
                type="button"
                data-testid="quick-picard-back-artist"
                onClick={() => {
                  setPickedArtistAlbum(null);
                  setDryRunDiffs(null);
                  setCandidates([]);
                }}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.05] text-zinc-300 hover:bg-white/10 hover:text-white"
                title="Back to Artist Health"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/25">
              {effectiveMode === "track" ? (
                <Fingerprint className="h-5 w-5" />
              ) : effectiveMode === "artist" ? (
                <Mic2 className="h-5 w-5" />
              ) : (
                <Sparkles className="h-5 w-5" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-bold text-white">{modalTitle}</h2>
              <p className="truncate text-xs text-zinc-400">{modalSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Quick Picard Modal"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <input
            ref={coverFileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleCustomCoverFile(file);
              e.target.value = "";
            }}
          />
          {!companionConnected && (
            <div className="flex items-center gap-2 rounded-2xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
              <span>
                Connect Gamify Companion to run MusicBrainz / AcoustID lookups and write tags to disk.
              </span>
            </div>
          )}

          {/* ===================== ALBUM MODE ===================== */}
          {effectiveMode === "album" && activeAlbum && (
            <div className="space-y-4" data-testid="quick-picard-album-view">
              {/* Album Mode Tabs: Picard Match vs Bulk Edit Album */}
              <div className="flex items-center gap-1 rounded-xl border border-white/[0.08] bg-white/[0.03] p-1">
                <button
                  type="button"
                  onClick={() => {
                    setAlbumTab("picard");
                    setDryRunDiffs(null);
                  }}
                  className={`ui-pressable flex-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    albumTab === "picard"
                      ? "bg-violet-600 text-white shadow"
                      : "text-zinc-400 hover:bg-white/[0.06] hover:text-white"
                  }`}
                >
                  Picard Match
                </button>
                <button
                  type="button"
                  data-testid="quick-picard-bulk-tab"
                  onClick={() => {
                    setAlbumTab("bulk");
                    setDryRunDiffs(null);
                  }}
                  className={`ui-pressable flex-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    albumTab === "bulk"
                      ? "bg-violet-600 text-white shadow"
                      : "text-zinc-400 hover:bg-white/[0.06] hover:text-white"
                  }`}
                >
                  Bulk Edit Album ({albumTracks.length} tracks)
                </button>
              </div>

              {albumTab === "bulk" && (
                <div className="space-y-4" data-testid="quick-picard-bulk-album-editor">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Album Title</label>
                      <input
                        type="text"
                        aria-label="Bulk Album Title"
                        value={bulkAlbumTitle}
                        onChange={(e) => setBulkAlbumTitle(e.target.value)}
                        placeholder={activeAlbum.name}
                        className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Album Artist</label>
                      <input
                        type="text"
                        aria-label="Bulk Album Artist"
                        value={bulkAlbumArtist}
                        onChange={(e) => setBulkAlbumArtist(e.target.value)}
                        placeholder={activeAlbum.artist}
                        className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Track Artists Action</label>
                      <select
                        aria-label="Bulk Track Artists Action"
                        value={bulkArtistMode}
                        onChange={(e) => setBulkArtistMode(e.target.value as "keep" | "add" | "replace")}
                        className="w-full rounded-xl border border-white/10 bg-[#151624] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                      >
                        <option value="keep">Keep existing per-track artists</option>
                        <option value="add">Add artist(s) to every track (keep existing)</option>
                        <option value="replace">Replace artist on every track</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">
                        {bulkArtistMode === "add"
                          ? "Artist(s) to Add (semicolon-separated)"
                          : bulkArtistMode === "replace"
                            ? "New Track Artist(s) (semicolon-separated)"
                            : "Track Artist(s)"}
                      </label>
                      <input
                        type="text"
                        aria-label="Bulk Track Artist"
                        disabled={bulkArtistMode === "keep"}
                        value={bulkTrackArtist}
                        onChange={(e) => setBulkTrackArtist(e.target.value)}
                        placeholder={
                          bulkArtistMode === "keep"
                            ? "Select Add or Replace to edit track artists"
                            : "e.g. Indie Game OST; Composer Name"
                        }
                        className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400 disabled:opacity-40"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Year</label>
                      <input
                        type="number"
                        aria-label="Bulk Album Year"
                        value={bulkYear}
                        onChange={(e) => setBulkYear(e.target.value)}
                        placeholder="2024"
                        className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Genre</label>
                      <input
                        type="text"
                        aria-label="Bulk Album Genre"
                        value={bulkGenre}
                        onChange={(e) => setBulkGenre(e.target.value)}
                        placeholder="Soundtrack, Electronic, etc."
                        className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                      />
                    </div>
                  </div>

                  {renderCustomCoverPicker(activeAlbum.coverArtUrl)}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={previewingDiff || applying || !companionConnected}
                      onClick={() => void runDryRunPreview(buildBulkAlbumItems())}
                      className="ui-pressable inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-white/[0.12] disabled:opacity-40"
                    >
                      {previewingDiff ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Eye className="h-3.5 w-3.5 text-cyan-300" />
                      )}
                      Preview Diff
                    </button>
                    <button
                      type="button"
                      disabled={applying || !companionConnected}
                      onClick={() => void handleApplyBulkAlbum()}
                      data-testid="quick-picard-bulk-apply-btn"
                      className="ui-pressable inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 hover:bg-violet-500 disabled:opacity-40"
                    >
                      {applying ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      Apply to All {albumTracks.length} Tracks
                    </button>
                  </div>
                </div>
              )}

              {albumTab === "picard" && (
                <>
              {/* Search bar */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  type="text"
                  value={albumQueryTitle}
                  onChange={(e) => setAlbumQueryTitle(e.target.value)}
                  placeholder="Album title"
                  aria-label="Album search title"
                  className="rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                />
                <input
                  type="text"
                  value={albumQueryArtist}
                  onChange={(e) => setAlbumQueryArtist(e.target.value)}
                  placeholder="Artist"
                  aria-label="Album search artist"
                  className="rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                />
                <button
                  type="button"
                  disabled={lookingUp || !companionConnected}
                  onClick={() => void handleManualAlbumLookup()}
                  data-testid="quick-picard-album-search-btn"
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-40"
                >
                  {lookingUp ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5" />
                  )}
                  {lookingUp ? "Searching…" : "Lookup"}
                </button>
              </div>

              {/* Candidate releases */}
              {lookingUp && candidates.length === 0 ? (
                <div className="flex items-center justify-center gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] py-10 text-xs text-zinc-400">
                  <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
                  Searching MusicBrainz &amp; Apple Music…
                </div>
              ) : candidates.length > 0 ? (
                <div className="space-y-2.5" data-testid="quick-picard-candidates">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Release Candidates ({candidates.length})
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {candidates.slice(0, 6).map((cand) => {
                      const isSelected = selectedCandidate?.id === cand.id;
                      return (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => {
                            setSelectedCandidateId(cand.id);
                            setDryRunDiffs(null);
                          }}
                          data-testid={`quick-picard-candidate-${cand.id}`}
                          className={`flex items-center gap-3 rounded-2xl border p-2.5 text-left transition ${
                            isSelected
                              ? "border-violet-400/60 bg-violet-500/15 ring-1 ring-violet-400/30"
                              : "border-white/[0.08] bg-white/[0.03] hover:border-white/20 hover:bg-white/[0.06]"
                          }`}
                        >
                          <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-zinc-900 ring-1 ring-white/10">
                            {cand.coverUrl ? (
                              <img
                                src={cand.coverUrl}
                                alt={cand.title}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center">
                                <Disc3 className="h-6 w-6 text-zinc-600" />
                              </div>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-semibold text-white">
                                {cand.title}
                              </span>
                            </div>
                            <div className="truncate text-[11px] text-zinc-300">
                              {cand.albumArtist}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-400">
                              <span
                                className={`rounded-md px-1.5 py-0.5 font-semibold uppercase ${
                                  cand.source === "itunes"
                                    ? "bg-fuchsia-500/20 text-fuchsia-200"
                                    : "bg-amber-500/20 text-amber-200"
                                }`}
                              >
                                {cand.source === "itunes" ? "Apple Music" : "MusicBrainz"}
                              </span>
                              <span>{Math.round(cand.score)}%</span>
                              {cand.year && <span>· {cand.year}</span>}
                              {cand.genre && <span>· {cand.genre}</span>}
                              <span>· {cand.trackCount} tracks</span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-white/[0.08] bg-white/[0.02] px-4 py-6 text-center text-xs text-zinc-400">
                  No release candidates loaded yet. Adjust title/artist and click Lookup.
                </div>
              )}

              {/* Options & Action Row */}
              {selectedCandidate && (
                <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3.5">
                  <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-300">
                    {selectedCandidate.coverUrl && (
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={embedCoverOnApply}
                          onChange={(e) => setEmbedCoverOnApply(e.target.checked)}
                          className="accent-violet-500"
                        />
                        <Image className="h-3.5 w-3.5 text-violet-300" />
                        Embed High-Res Cover Art
                      </label>
                    )}
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={splitArtistsOnApply}
                        onChange={(e) => setSplitArtistsOnApply(e.target.checked)}
                        className="accent-violet-500"
                      />
                      <Users className="h-3.5 w-3.5 text-cyan-300" />
                      Split Multi-Artist Credits on Apply
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={previewingDiff || applying || !companionConnected}
                      onClick={() => void runDryRunPreview(buildAlbumApplyItems())}
                      data-testid="quick-picard-preview-diff-btn"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-40"
                    >
                      {previewingDiff ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Eye className="h-3.5 w-3.5 text-cyan-300" />
                      )}
                      Preview Diff (Dry-Run)
                    </button>

                    <button
                      type="button"
                      disabled={applying || !companionConnected}
                      onClick={() => void handleApplyAlbumMatch()}
                      data-testid="quick-picard-apply-album-btn"
                      className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500 disabled:opacity-40"
                    >
                      {applying ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      Apply Tags &amp; Cover Art to Disk
                    </button>
                  </div>
                </div>
              )}

              {/* Multi-Artist Split Quick Action for Album */}
              {albumMultiArtistGroups.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cyan-400/25 bg-cyan-500/10 p-3.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-cyan-100">
                      <Users className="h-3.5 w-3.5 text-cyan-300" />
                      Unsplit Multi-Artist Credits Detected ({albumMultiArtistGroups.length})
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-cyan-200/80">
                      {albumMultiArtistGroups
                        .slice(0, 3)
                        .map((g) => `${g.rawArtist} → ${g.proposedArtists.join(" · ")}`)
                        .join(" | ")}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={applying || !companionConnected}
                    onClick={() =>
                      void handleSplitMultiArtists(
                        albumMultiArtistGroups,
                        albumTracks,
                        activeAlbum.name
                      )
                    }
                    data-testid="quick-picard-split-multi-btn"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-cyan-400/40 bg-cyan-500/20 px-3 py-1.5 text-xs font-semibold text-cyan-100 transition hover:bg-cyan-500/30 disabled:opacity-40"
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    Split Multi-Artist Credits
                  </button>
                </div>
              )}
                </>
              )}
            </div>
          )}

          {/* ===================== TRACK MODE ===================== */}
          {effectiveMode === "track" && activeTrack && (
            <div className="space-y-4" data-testid="quick-picard-track-view">
              {/* 1-Click Identification Actions */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={acoustIdRunning || !companionConnected}
                  onClick={() => void handleAcoustIdFingerprint()}
                  data-testid="quick-picard-acoustid-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-100 transition hover:bg-emerald-500/25 disabled:opacity-40"
                >
                  {acoustIdRunning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Fingerprint className="h-3.5 w-3.5 text-emerald-300" />
                  )}
                  {acoustIdRunning ? "Fingerprinting…" : "Identify via Audio Fingerprint"}
                </button>

                <button
                  type="button"
                  disabled={lookingUp || !companionConnected}
                  onClick={() => void handleManualAlbumLookup()}
                  data-testid="quick-picard-track-lookup-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3.5 py-2 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/25 disabled:opacity-40"
                >
                  {lookingUp ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5 text-violet-300" />
                  )}
                  MusicBrainz / Apple Music Search
                </button>
              </div>

              {/* AcoustID Results */}
              {(acoustIdAvailable === false ||
                acoustIdCandidates.length > 0 ||
                acoustIdMessage) && (
                <div
                  data-testid="quick-picard-acoustid-results"
                  className="space-y-2 rounded-2xl border border-emerald-400/25 bg-emerald-500/5 p-3"
                >
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                    AcoustID Audio Fingerprint Results
                  </div>
                  {acoustIdMessage && (
                    <p className="text-xs text-zinc-300">{acoustIdMessage}</p>
                  )}
                  {acoustIdCandidates.length > 0 && (
                    <div className="space-y-1.5">
                      {acoustIdCandidates.slice(0, 5).map((cand) => (
                        <div
                          key={cand.recordingId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-white">
                              {cand.title}{" "}
                              <span className="font-normal text-zinc-400">— {cand.artist}</span>
                            </div>
                            <div className="truncate text-[11px] text-zinc-400">
                              {cand.album || "Unknown Album"}
                              {cand.year ? ` · ${cand.year}` : ""} ·{" "}
                              {Math.round(cand.score * 100)}% match
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleLoadAcoustIdCandidate(cand)}
                            data-testid={`quick-picard-load-acoustid-${cand.recordingId}`}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                          >
                            Load Fields
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* MusicBrainz / Apple Music Track Lookup Results */}
              {candidates.length > 0 && (
                <div className="space-y-1.5 rounded-2xl border border-violet-400/25 bg-violet-500/5 p-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-violet-300">
                    MusicBrainz / Apple Music Matches
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {candidates.slice(0, 4).map((rel) => (
                      <button
                        key={rel.id}
                        type="button"
                        onClick={() => handleLoadPicardReleaseToTrack(rel)}
                        className="flex items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.04] p-2 text-left hover:border-violet-400/40 hover:bg-violet-500/15"
                      >
                        {rel.coverUrl ? (
                          <img
                            src={rel.coverUrl}
                            alt={rel.title}
                            className="h-10 w-10 shrink-0 rounded-lg object-cover"
                          />
                        ) : (
                          <Music2 className="h-5 w-5 shrink-0 text-zinc-500" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-white">
                            {rel.title}
                          </div>
                          <div className="truncate text-[11px] text-zinc-400">
                            {rel.albumArtist}
                            {rel.year ? ` · ${rel.year}` : ""}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Editable Track Metadata Form */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] text-zinc-400">Title</label>
                  <input
                    type="text"
                    aria-label="Track Title"
                    value={trackTitle}
                    onChange={(e) => setTrackTitle(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Artist</label>
                  <input
                    type="text"
                    aria-label="Track Artist"
                    value={trackArtist}
                    onChange={(e) => setTrackArtist(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11px] text-zinc-400">
                      Multi-Artists (semicolon-separated)
                    </label>
                    {splitArtistString(trackArtist).length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setTrackMultiArtists(splitArtistString(trackArtist).join("; "))
                        }
                        className="text-[10px] font-semibold text-cyan-300 hover:underline"
                      >
                        Auto-Split
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    aria-label="Multi-Artists"
                    value={trackMultiArtists}
                    onChange={(e) => setTrackMultiArtists(e.target.value)}
                    placeholder="Artist A; Artist B"
                    className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Album</label>
                  <input
                    type="text"
                    aria-label="Track Album"
                    value={trackAlbum}
                    onChange={(e) => setTrackAlbum(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Album Artist</label>
                  <input
                    type="text"
                    aria-label="Track Album Artist"
                    value={trackAlbumArtist}
                    onChange={(e) => setTrackAlbumArtist(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                </div>
                <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Year</label>
                    <input
                      type="number"
                      aria-label="Track Year"
                      value={trackYear}
                      onChange={(e) => setTrackYear(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Genre</label>
                    <input
                      type="text"
                      aria-label="Track Genre"
                      value={trackGenre}
                      onChange={(e) => setTrackGenre(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">BPM</label>
                    <input
                      type="number"
                      aria-label="Track BPM"
                      value={trackBpm}
                      onChange={(e) => setTrackBpm(e.target.value)}
                      className="w-full rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                    />
                  </div>
                </div>
              </div>

              {renderCustomCoverPicker(selectedTrackCoverUrl ?? activeTrack.coverArtUrl)}

              {/* Track Action Buttons */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={previewingDiff || applying || !companionConnected}
                  onClick={() => {
                    const item = buildTrackWriteItem();
                    if (item) void runDryRunPreview([item]);
                  }}
                  data-testid="quick-picard-preview-diff-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-40"
                >
                  {previewingDiff ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Eye className="h-3.5 w-3.5 text-cyan-300" />
                  )}
                  Preview Diff (Dry-Run)
                </button>
                <button
                  type="button"
                  disabled={applying || !companionConnected}
                  onClick={() => void handleWriteSingleTrack()}
                  data-testid="quick-picard-write-track-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500 disabled:opacity-40"
                >
                  {applying ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  Write to Disk
                </button>
              </div>
            </div>
          )}

          {/* ===================== ARTIST MODE ===================== */}
          {effectiveMode === "artist" && (
            <div className="space-y-4" data-testid="quick-picard-artist-view">
              {/* (a) Unify Artist Name */}
              <div className="space-y-2.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Tag className="h-4 w-4 text-violet-300" />
                    Unify / Normalize Artist Name
                  </div>
                  <span className="text-[11px] text-zinc-400">
                    {(artistDuplicateGroup ? artistDuplicateGroup.tracks : artistCatalogTracks).length}{" "}
                    track(s)
                  </span>
                </div>
                {artistDuplicateGroup && (
                  <div
                    data-testid="quick-picard-duplicate-variants"
                    className="rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
                  >
                    <span className="font-semibold">Variants detected: </span>
                    {artistDuplicateGroup.variants
                      .map((v) => `${v.name} (${v.trackCount})`)
                      .join(" · ")}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    aria-label="Canonical Artist Name"
                    value={targetArtistName}
                    onChange={(e) => setTargetArtistName(e.target.value)}
                    placeholder="Canonical artist name"
                    className="min-w-[180px] flex-1 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs text-white outline-none focus:border-violet-400"
                  />
                  <button
                    type="button"
                    disabled={previewingDiff || applying || !companionConnected || !targetArtistName.trim()}
                    onClick={() => void runDryRunPreview(buildArtistUnifyItems())}
                    data-testid="quick-picard-unify-preview-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-white/[0.12] disabled:opacity-40"
                  >
                    <Eye className="h-3.5 w-3.5 text-cyan-300" />
                    Preview Diff
                  </button>
                  <button
                    type="button"
                    disabled={applying || !companionConnected || !targetArtistName.trim()}
                    onClick={() => void handleUnifyArtistName()}
                    data-testid="quick-picard-unify-artist-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
                  >
                    {applying ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    Unify Artist Name
                  </button>
                </div>
              </div>

              {/* (b) Split Multi-Artist Credits */}
              <div className="space-y-2.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Users className="h-4 w-4 text-cyan-300" />
                    Split Multi-Artist Credits
                  </div>
                  <span className="text-[11px] text-zinc-400">
                    {artistMultiArtistGroups.length} unsplit collab group(s)
                  </span>
                </div>
                {artistMultiArtistGroups.length > 0 ? (
                  <>
                    <div className="space-y-1">
                      {artistMultiArtistGroups.slice(0, 4).map((g) => (
                        <div
                          key={g.rawArtist}
                          className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.03] px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="truncate text-zinc-300">{g.rawArtist}</span>
                          <span className="shrink-0 font-medium text-cyan-300">
                            → {g.proposedArtists.join(" · ")} ({g.trackIds.length})
                          </span>
                        </div>
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={applying || !companionConnected}
                      onClick={() =>
                        void handleSplitMultiArtists(
                          artistMultiArtistGroups,
                          artistCatalogTracks,
                          artistName
                        )
                      }
                      data-testid="quick-picard-artist-split-btn"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/40 bg-cyan-500/20 px-3.5 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-40"
                    >
                      <Wand2 className="h-3.5 w-3.5" />
                      Split All Multi-Artist Credits
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-zinc-400">
                    No unsplit collaboration credits found for {artistName}.
                  </p>
                )}
              </div>

              {/* (c) Quick Picard Album Picker */}
              <div className="space-y-2.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Disc3 className="h-4 w-4 text-fuchsia-300" />
                    Quick Picard Album Picker
                  </div>
                  <span className="text-[11px] text-zinc-400">
                    {artistAlbumsList.length} album(s)
                  </span>
                </div>
                {artistAlbumsList.length > 0 ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {artistAlbumsList.map((alb) => (
                      <button
                        key={alb.id}
                        type="button"
                        onClick={() => {
                          autoLookupKeyRef.current = "";
                          setPickedArtistAlbum(alb);
                        }}
                        data-testid={`quick-picard-artist-album-${alb.id}`}
                        className="flex items-center gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.04] p-2 text-left transition hover:border-violet-400/45 hover:bg-violet-500/15"
                      >
                        <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10">
                          {alb.coverArtUrl ? (
                            <img
                              src={alb.coverArtUrl}
                              alt={alb.name}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center">
                              <Disc3 className="h-5 w-5 text-zinc-600" />
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-white">
                            {alb.name}
                          </div>
                          <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                            {alb.year && <span>{alb.year}</span>}
                            <span>· {alb.songCount} tracks</span>
                            {artistSplitAlbumIds.has(alb.id) && (
                              <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-200">
                                Split
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-zinc-400">No albums found for this artist.</p>
                )}
              </div>
            </div>
          )}

          {/* ===================== DRY-RUN DIFF PREVIEW ===================== */}
          {dryRunDiffs && dryRunDiffs.length > 0 && (
            <div
              data-testid="quick-picard-dry-run-diff"
              className="space-y-2 rounded-2xl border border-cyan-400/25 bg-cyan-500/5 p-3.5"
            >
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                <span>Dry-Run Diff Preview ({dryRunDiffs.length} file(s))</span>
                <button
                  type="button"
                  onClick={() => setDryRunDiffs(null)}
                  className="text-zinc-400 hover:text-white"
                >
                  Dismiss
                </button>
              </div>
              <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
                {dryRunDiffs.map((diff) => {
                  const changed = extractChangedFields(diff);
                  return (
                    <div
                      key={diff.filePath}
                      className="rounded-xl border border-white/[0.08] bg-black/30 p-2.5 text-[11px]"
                    >
                      <div className="mb-1 truncate font-mono text-[10px] text-zinc-400">
                        {diff.filePath}
                      </div>
                      {changed.length === 0 ? (
                        <div className="text-zinc-500">No field changes</div>
                      ) : (
                        <div className="space-y-0.5">
                          {changed.map((row) => (
                            <div key={row.field} className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-zinc-300">{row.field}:</span>
                              <span className="text-rose-300 line-through">{row.before}</span>
                              <span className="text-zinc-500">→</span>
                              <span className="font-medium text-emerald-300">{row.after}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Status & Errors */}
          {statusMessage && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" />
              <span>{statusMessage}</span>
            </div>
          )}

          {errors.length > 0 && (
            <div className="space-y-1 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {errors.map((err, i) => (
                <div key={i}>{err}</div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
