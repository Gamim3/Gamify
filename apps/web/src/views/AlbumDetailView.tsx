import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Ban,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Database,
  Disc3,
  Download,
  Headphones,
  Heart,
  ListPlus,
  ListStart,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  Play,
  Plug,
  Plus,
  Radio,
  RefreshCw,
  Share2,
  Shuffle,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Trophy,
  User,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { AlbumContextMenu, type AlbumContextMenuState } from "../components/AlbumContextMenu";
import { ContextMenu, type ContextMenuState } from "../components/ContextMenu";
import { ContextualCutsShelf } from "../components/ContextualCutsShelf";
import { ExternalMusicLinks } from "../components/ExternalMusicLinks";
import {
  buildContextualCutsForAlbum,
  loadOrGenerateDailyMixes,
  loadOrGenerateWeeklyMonthlyMixes,
  subscribeDailyMixes,
} from "../lib/dailyMixEngine";
import { PdfBookletModal } from "../components/PdfBookletModal";
import { PlayingEqBars } from "../components/PlayingEqBars";
import { usePluginEnabled } from "../components/PluginSlotRenderer";
import { QuickPicardModal } from "../components/QuickPicardModal";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { extractCreditsFromTracks } from "../components/TrackInspectorModal";
import { UnifiedTrackTable } from "../components/UnifiedTrackTable";
import { useViewportProfile } from "../hooks/useViewportProfile";
import {
  analyzeAlbumCompletionLocal,
  checkAlbumCompletionRemote,
  extractEditionLabel,
  fixOvercompleteAlbumRemote,
  formatAlbumCodecBadge,
  getAlbumMaxQualityScore,
  groupAlbumEditions,
  tagTracksRemote,
  type AlbumCompletionReport,
} from "../lib/libraryTools";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { gamifyPluginRegistry } from "../lib/pluginRegistry";
import { runDeclarativePluginAction } from "../lib/pluginSidecarClient";
import { sortTracks, type TrackSortField } from "../lib/trackQuery";
import {
  isDontRecommendAlbum,
  toggleDontRecommendAlbum,
} from "../lib/smartQueueEngine";
import { computeAlbumCentroid } from "../lib/smartQueueFlowEngine";
import {
  companionAuthHeaders as getCompanionAuthHeaders,
  getActiveSubsonicClient,
} from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { ArtistLinks } from "../components/ArtistLinks";
import { LocalizedText } from "../components/LocalizedText";
import { notify } from "../store/useToastStore";

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatTotalDuration(secs: number): string {
  const mins = Math.round(secs / 60);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem} min`;
}

export function AlbumDetailView() {
  const viewport = useViewportProfile();
  const isPhone = (viewport.width || 1280) < 768;

  const album = useEmifyStore((s) => s.selectedAlbum);
  const albums = useEmifyStore((s) => s.albums);
  const selectedArtistAlbums = useEmifyStore((s) => s.selectedArtistAlbums);
  const artists = useEmifyStore((s) => s.artists);
  const allTracks = useEmifyStore((s) => s.tracks);
  const tracks = useEmifyStore((s) => s.selectedAlbumTracks);
  const currentTrackId = useEmifyStore((s) => s.currentTrack?.id);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const loading = useEmifyStore((s) => s.loadingDetail);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const downloadProgress = useEmifyStore((s) => s.downloadProgress);
  const playlists = useEmifyStore((s) => s.playlists);

  const goBack = useEmifyStore((s) => s.goBack);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const loadAlbumAndPlay = useEmifyStore((s) => s.loadAlbumAndPlay);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const playNext = useEmifyStore((s) => s.playNext);
  const addToQueue = useEmifyStore((s) => s.addToQueue);
  const toggleStar = useEmifyStore((s) => s.toggleStar);
  const addTracksToPlaylist = useEmifyStore((s) => s.addTracksToPlaylist);
  const createServerPlaylist = useEmifyStore((s) => s.createServerPlaylist);
  const downloadTracksBatch = useEmifyStore((s) => s.downloadTracksBatch);
  const cancelDownloads = useEmifyStore((s) => s.cancelDownloads);
  const removeOfflineTracksBatch = useEmifyStore((s) => s.removeOfflineTracksBatch);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const manualOfflineTrackIds = useEmifyStore((s) => s.manualOfflineTrackIds);

  const [sortBy, setSortBy] = useState<TrackSortField>("trackNumber");
  const [detailTab, setDetailTab] = useState<"tracks" | "details">("tracks");
  const [creditsExpanded, setCreditsExpanded] = useState(false);
  const [editionsOpen, setEditionsOpen] = useState(false);
  const [mobileRowMenuId, setMobileRowMenuId] = useState<string | null>(null);
  const [manualCompleteOverride, setManualCompleteOverride] = useState<"complete" | "incomplete" | null>(null);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const albumPluginActions = useMemo(
    () => gamifyPluginRegistry.getEnabledActionsForSlot("album-menu"),
    [pluginSnapshot]
  );
  const [dontRecVersion, setDontRecVersion] = useState(0);
  const [playlistMenuOpen, setPlaylistMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [albumToolsExpanded, setAlbumToolsExpanded] = useState(false);
  const [newPlName, setNewPlName] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [albumMenu, setAlbumMenu] = useState<AlbumContextMenuState | null>(null);
  const [albumStarred, setAlbumStarred] = useState(false);
  const [albumRating, setAlbumRating] = useState(0);
  const [holdingPlay, setHoldingPlay] = useState(false);
  const [completionPanelOpen, setCompletionPanelOpen] = useState(false);
  const [remoteReport, setRemoteReport] = useState<AlbumCompletionReport | null>(null);
  const [checkingCompletion, setCheckingCompletion] = useState(false);
  const [fixingAction, setFixingAction] = useState<string | null>(null);
  const [refreshingAlbum, setRefreshingAlbum] = useState(false);
  const [bookletOpen, setBookletOpen] = useState(false);
  const [quickPicardOpen, setQuickPicardOpen] = useState(false);
  const [quickPicardInitialTab, setQuickPicardInitialTab] = useState<"picard" | "bulk">("picard");
  const [remoteBookletUrl, setRemoteBookletUrl] = useState<string | null>(null);
  const picardPluginEnabled = usePluginEnabled(PICARD_TAGGER_PLUGIN_ID);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const refreshAlbums = useEmifyStore((s) => s.refreshAlbums);
  const holdTimerRef = useRef<number | null>(null);
  const didHoldShuffleRef = useRef(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const playlistMenuRef = useRef<HTMLDivElement>(null);
  const editionsMenuRef = useRef<HTMLDivElement>(null);
  const [coverImgFailed, setCoverImgFailed] = useState(false);
  const [dailyMixTick, setDailyMixTick] = useState(0);
  useEffect(() => subscribeDailyMixes(() => setDailyMixTick((n) => n + 1)), []);

  useEffect(() => {
    setCoverImgFailed(false);
  }, [album?.id, album?.coverArtUrl]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!playlistMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (playlistMenuRef.current && !playlistMenuRef.current.contains(e.target as Node)) {
        setPlaylistMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPlaylistMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [playlistMenuOpen]);

  useEffect(() => {
    if (!editionsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (editionsMenuRef.current && !editionsMenuRef.current.contains(e.target as Node)) {
        setEditionsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEditionsOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [editionsOpen]);

  // Sync album starred state & saved rating when album changes
  useEffect(() => {
    setAlbumStarred(false);
    setAlbumRating(0);
    setRemoteReport(null);
    setCompletionPanelOpen(false);
    setCreditsExpanded(false);
    setEditionsOpen(false);
    setDetailTab("tracks");
    setMobileRowMenuId(null);
    setManualCompleteOverride(null);
    if (!album?.id) return;
    try {
      const saved = localStorage.getItem(`emify_album_rating_${album.id}`);
      if (saved) setAlbumRating(Number(saved) || 0);
      const savedComplete = localStorage.getItem(`emify_album_complete_${album.id}`);
      if (savedComplete === "complete" || savedComplete === "incomplete") {
        setManualCompleteOverride(savedComplete);
      }
    } catch {
      // ignore
    }
    const client = getActiveSubsonicClient();
    if (sessionStatus !== "authenticated" || !client) return;
    let cancelled = false;
    void client
      .getStarred()
      .then((res) => {
        if (!cancelled) {
          setAlbumStarred(res.albums.some((a) => a.id === album.id));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [album?.id, sessionStatus]);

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

  const offlineSet = useMemo(() => new Set(offlineTrackIds), [offlineTrackIds]);

  // v2.7.1 Upgrade #12: Sibling Album Editions & Codec Formats
  const siblingEditions = useMemo(() => {
    if (IS_GAMIFY_LITE || !album) return [];
    const candidateById = new Map<string, typeof album>();
    for (const cand of [album, ...albums, ...selectedArtistAlbums]) {
      if (cand && !candidateById.has(cand.id)) {
        candidateById.set(cand.id, cand);
      }
    }
    const tracksBySiblingId = new Map<string, typeof tracks>();
    for (const t of allTracks) {
      if (t.albumId && candidateById.has(t.albumId)) {
        let bucket = tracksBySiblingId.get(t.albumId);
        if (!bucket) {
          bucket = [];
          tracksBySiblingId.set(t.albumId, bucket);
        }
        bucket.push(t);
      }
    }
    if (tracks.length > 0) {
      tracksBySiblingId.set(album.id, tracks);
    }
    const groups = groupAlbumEditions(Array.from(candidateById.values()), tracksBySiblingId);
    const matchingGroup = groups.find((g) => g.editions.some((ed) => ed.id === album.id));
    if (!matchingGroup || matchingGroup.editions.length < 2) return [];

    const lesserSet = new Set(matchingGroup.lesserFormatIds ?? []);
    const primaryQual = getAlbumMaxQualityScore(tracksBySiblingId.get(matchingGroup.primary.id));
    return matchingGroup.editions.map((ed, idx) => {
      const edTracks =
        ed.id === album.id && tracks.length > 0
          ? tracks
          : tracksBySiblingId.get(ed.id) ?? [];
      return {
        album: ed,
        edTracks,
        label: extractEditionLabel(ed.name),
        codecBadge: formatAlbumCodecBadge(edTracks),
        isBestQuality: idx === 0 && primaryQual > 0 && lesserSet.size > 0,
        isLesserFormat: lesserSet.has(ed.id),
      };
    });
  }, [album, albums, selectedArtistAlbums, tracks, allTracks]);

  const handleContributorClick = (contributorName: string) => {
    const clean = contributorName.trim();
    if (!clean) return;
    const target = clean.toLowerCase();

    const matchedArtist = artists.find((a) => a.name.trim().toLowerCase() === target);
    if (matchedArtist) {
      void openArtist(matchedArtist.name, matchedArtist.id);
      return;
    }

    const matchedTrack =
      allTracks.find(
        (t) =>
          t.artist.trim().toLowerCase() === target ||
          (t.albumArtist && t.albumArtist.trim().toLowerCase() === target)
      ) ??
      tracks.find(
        (t) =>
          t.artist.trim().toLowerCase() === target ||
          (t.albumArtist && t.albumArtist.trim().toLowerCase() === target)
      );
    if (matchedTrack) {
      const matchedName =
        matchedTrack.artist.trim().toLowerCase() === target
          ? matchedTrack.artist
          : matchedTrack.albumArtist || clean;
      void openArtist(matchedName, matchedTrack.artistId);
      return;
    }

    const matchedAlbum = albums.find((a) => a.artist.trim().toLowerCase() === target);
    if (matchedAlbum) {
      void openArtist(matchedAlbum.artist, matchedAlbum.artistId);
      return;
    }

    // Fallback to search ONLY if contributor is not present in the library
    setSearchQuery(clean);
    setActiveTab("tracks");
    notify(`Filtering tracks by ${clean}`);
  };

  const displayTracks = useMemo(() => {
    const dir = sortBy === "plays" || sortBy === "rating" || sortBy === "duration" ? "desc" : "asc";
    return sortTracks(tracks, { field: sortBy, direction: dir });
  }, [tracks, sortBy]);

  const contextualCuts = useMemo(() => {
    if (IS_GAMIFY_LITE || !album || allTracks.length === 0) return [];
    const existingMixes = [
      ...loadOrGenerateDailyMixes(allTracks),
      ...loadOrGenerateWeeklyMonthlyMixes(allTracks),
    ];
    return buildContextualCutsForAlbum(album, displayTracks, allTracks, {
      existingMixes,
    });
  }, [album, displayTracks, allTracks, dailyMixTick]);

  const multiDisc = useMemo(() => {
    if (sortBy !== "trackNumber") return false;
    const discs = new Set(displayTracks.map((t) => t.discNumber ?? 1));
    return discs.size > 1;
  }, [displayTracks, sortBy]);

  const albumStats = useMemo(() => {
    let totalPlays = 0;
    let listenedSecs = 0;
    let lovedCount = 0;
    for (const t of tracks) {
      const p = t.plays ?? 0;
      totalPlays += p;
      listenedSecs += p * (t.durationSecs || 0);
      if (t.starred) lovedCount += 1;
    }
    const mins = Math.round(listenedSecs / 60);
    const timeLabel = mins >= 60 ? `${(mins / 60).toFixed(1)}h` : mins > 0 ? `${mins}m` : "0m";
    const first = tracks[0];
    const codecLabel = first
      ? `${(first.suffix || "FLAC").toUpperCase()}${first.bitrateKbps ? ` ${first.bitrateKbps}k` : ""}`
      : null;
    const earnedBadge =
      lovedCount > 0 && lovedCount === tracks.length && tracks.length >= 3
        ? "All Tracks Loved"
        : totalPlays >= 50
          ? "Heavy Rotation"
          : null;
    const milestone = earnedBadge ?? codecLabel;
    return { totalPlays, timeLabel, lovedCount, codecLabel, earnedBadge, milestone };
  }, [tracks]);

  const albumCredits = useMemo(() => extractCreditsFromTracks(tracks), [tracks]);

  const featuredGuests = useMemo(() => {
    if (!album) return [];
    const primaryLower = album.artist.trim().toLowerCase();
    const seen = new Set<string>([primaryLower]);
    const guests: string[] = [];
    for (const credit of albumCredits) {
      const name = credit.name.trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);
      guests.push(name);
      if (guests.length >= 6) break;
    }
    return guests;
  }, [album, albumCredits]);

  const currentCodecBadge = useMemo(
    () => formatAlbumCodecBadge(tracks) || albumStats.codecLabel || "",
    [tracks, albumStats.codecLabel]
  );

  const codecBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tracks) {
      const label = formatAlbumCodecBadge([t]) || (t.suffix || "FLAC").toUpperCase();
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [tracks]);

  const localBooklet = useMemo(() => {
    for (const t of tracks) {
      const ext = t as { bookletUrl?: string; bookletName?: string };
      if (typeof ext.bookletUrl === "string" && ext.bookletUrl.trim()) {
        return { url: ext.bookletUrl, name: ext.bookletName };
      }
    }
    return null;
  }, [tracks]);

  const companionAuthHeaders = useMemo(
    () => getCompanionAuthHeaders(serverConfig),
    [serverConfig]
  );

  // Probe Companion /api/v1/library/booklet when no local linked booklet is present
  useEffect(() => {
    setBookletOpen(false);
    setRemoteBookletUrl(null);
    if (!album || localBooklet) return;

    const rawBase = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
    let base = "";
    if (rawBase) {
      base = rawBase === "same-origin" && typeof window !== "undefined" ? window.location.origin : rawBase;
    } else if (
      companionConnected &&
      typeof window !== "undefined" &&
      (serverConfig.navidromeUrl ?? "").trim().replace(/\/+$/, "") === window.location.origin
    ) {
      base = window.location.origin;
    }
    if (!base) return;

    const params = new URLSearchParams();
    params.set("album", album.name);
    if (album.artist) params.set("artist", album.artist);
    const candidateUrl = `${base}/api/v1/library/booklet?${params.toString()}`;

    const controller = new AbortController();
    void fetch(candidateUrl, {
      method: "HEAD",
      headers: companionAuthHeaders,
      signal: controller.signal,
    })
      .then((res) => {
        if (res.ok && !controller.signal.aborted) {
          setRemoteBookletUrl(candidateUrl);
        }
      })
      .catch(() => {
        // booklet unavailable or companion unreachable
      });

    return () => {
      controller.abort();
    };
  }, [album?.id, album?.name, album?.artist, localBooklet, serverConfig.companionUrl, serverConfig.navidromeUrl, companionConnected, companionAuthHeaders]);

  const activeBookletUrl = localBooklet?.url ?? remoteBookletUrl;
  const activeBookletHeaders = localBooklet ? undefined : companionAuthHeaders;

  const moreByArtist = useMemo(() => {
    if (!album) return [];
    const targetArtist = album.artist.trim().toLowerCase();
    return albums
      .filter(
        (a) =>
          a.id !== album.id &&
          ((album.artistId && a.artistId === album.artistId) ||
            a.artist.trim().toLowerCase() === targetArtist)
      )
      .slice(0, 12);
  }, [albums, album]);

  const localCompletionReport = useMemo(() => {
    if (!album) return null;
    return analyzeAlbumCompletionLocal(album, tracks);
  }, [album, tracks]);

  const activeCompletionReport = remoteReport ?? localCompletionReport;

  const handleCheckOfficialCompletion = async () => {
    if (!album) return;
    setCompletionPanelOpen(true);
    setCheckingCompletion(true);
    try {
      const rep = await checkAlbumCompletionRemote(serverConfig, album, tracks);
      setRemoteReport(rep);
    } catch (err) {
      notify(
        err instanceof Error ? err.message : "Using local heuristic check (Gamify Connect offline)",
        { tone: "default" }
      );
    } finally {
      setCheckingCompletion(false);
    }
  };

  const handleRemoveDuplicates = async (paths: string[], labels?: string[]) => {
    const valid = paths.filter(Boolean);
    if (valid.length === 0) {
      notify("No server file paths available for these duplicate tracks", { tone: "warning" });
      return;
    }
    setFixingAction("dupes");
    try {
      const res = await fixOvercompleteAlbumRemote(serverConfig, valid);
      const labelText =
        labels && labels.length > 0
          ? labels.length === 1
            ? `"${labels[0]}"`
            : `${labels.length} tracks (${labels.slice(0, 2).join(", ")}${labels.length > 2 ? "…" : ""})`
          : `${res.moved} duplicate file${res.moved === 1 ? "" : "s"}`;
      notify(
        `Moved ${labelText} to .gamify_trash & triggered scan`,
        { tone: res.moved > 0 ? "success" : "warning" }
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to remove duplicates", { tone: "warning" });
    } finally {
      setFixingAction(null);
    }
  };

  const handleTagAlbum = async (mode: "full" | "bpm") => {
    setFixingAction(mode);
    try {
      const res = await tagTracksRemote(serverConfig, mode, tracks);
      notify(
        `${mode === "bpm" ? "BPM Tagger" : "Music Tagger"} updated ${res.tagged} track${res.tagged === 1 ? "" : "s"} & triggered scan`,
        { tone: res.tagged > 0 ? "success" : "default" }
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Tagging failed", { tone: "warning" });
    } finally {
      setFixingAction(null);
    }
  };

  if (!album) {
    return <div className="py-16 text-center text-sm text-zinc-500">No album selected.</div>;
  }

  const totalSecs = tracks.reduce((acc, t) => acc + (t.durationSecs || 0), 0);
  const allDownloaded = tracks.length > 0 && tracks.every((t) => t.source === "downloaded");

  const playAll = () => {
    if (displayTracks[0]) playTrack(displayTracks[0], displayTracks);
  };

  const shufflePlay = () => {
    if (displayTracks.length === 0) return;
    const shuffled = [...displayTracks].sort(() => Math.random() - 0.5);
    playTrack(shuffled[0], shuffled);
    notify(`Shuffling ${album.name}`);
  };

  const startEndlessQueue = () => {
    const seed = displayTracks[0];
    if (!seed) return;
    const st = useEmifyStore.getState();
    st.startRadio(seed, "Blend", {
      seedContext: {
        kind: "album",
        label: album.name,
        artistName: album.artist,
        albumId: album.id,
        albumName: album.name,
        albumCentroid: computeAlbumCentroid(displayTracks),
        seedTrackId: seed.id,
      },
      artists: st.artists,
      fallbackTracks: displayTracks,
      label: album.name,
    });
  };

  const handleSelectEdition = (
    ed: typeof album,
    edTracks: typeof tracks
  ) => {
    if (ed.id === album.id) return;
    const sortedLocal = [...edTracks].sort(
      (a, b) =>
        (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
        (a.trackNumber ?? 0) - (b.trackNumber ?? 0)
    );
    useEmifyStore.setState({
      selectedAlbum: ed,
      selectedAlbumTracks: sortedLocal,
    });
    void openAlbum(ed).then(() => {
      if (sortedLocal.length > 0) {
        const st = useEmifyStore.getState();
        if (
          st.selectedAlbum?.id === ed.id &&
          st.selectedAlbumTracks.some(
            (t) => Boolean(t.albumId) && t.albumId !== ed.id
          )
        ) {
          useEmifyStore.setState({
            selectedAlbumTracks: st.selectedAlbumTracks.filter(
              (t) => t.albumId === ed.id
            ),
          });
        }
      }
    });
  };

  const handlePlayPointerDown = () => {
    if (tracks.length === 0) return;
    didHoldShuffleRef.current = false;
    setHoldingPlay(true);
    holdTimerRef.current = window.setTimeout(() => {
      didHoldShuffleRef.current = true;
      setHoldingPlay(false);
      shufflePlay();
    }, 450);
  };

  const handlePlayPointerUpOrLeave = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldingPlay(false);
  };

  const handlePlayClick = () => {
    if (didHoldShuffleRef.current) {
      didHoldShuffleRef.current = false;
      return;
    }
    playAll();
  };

  const handleToggleAlbumStar = async () => {
    const next = !albumStarred;
    setAlbumStarred(next);
    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client) {
      try {
        await client.setAlbumStarred(album.id, next);
      } catch {
        setAlbumStarred(!next);
        return;
      }
    }
    notify(next ? `Favorited ${album.name}` : `Removed ${album.name} from favorites`);
  };

  const handleRateAlbum = async (stars: number) => {
    const next = albumRating === stars ? 0 : stars;
    setAlbumRating(next);
    try {
      localStorage.setItem(`emify_album_rating_${album.id}`, String(next));
    } catch {
      // ignore
    }
    const client = getActiveSubsonicClient();
    if (sessionStatus === "authenticated" && client) {
      void client.setRating(album.id, next).catch(() => {});
    }
    notify(next > 0 ? `Rated ${album.name} ${next}/5 stars` : `Cleared rating for ${album.name}`);
  };

  const handleShareAlbum = () => {
    useEmifyStore.getState().openShareModal({
      kind: "album",
      id: album.id,
      title: album.name,
      subtitle: album.artist,
      coverArtUrl: album.coverArtUrl,
      tracks: displayTracks,
    });
  };

  const cachedIds = tracks.filter((t) => offlineTrackIds.includes(t.id)).map((t) => t.id);
  const allPinnedOffline =
    tracks.length > 0 && tracks.every((t) => manualOfflineTrackIds.includes(t.id));
  const effectiveCompleteStatus =
    manualCompleteOverride ?? (activeCompletionReport?.status === "complete" ? "complete" : "incomplete");

  const handleToggleManualComplete = () => {
    const next: "complete" | "incomplete" =
      effectiveCompleteStatus === "complete" ? "incomplete" : "complete";
    setManualCompleteOverride(next);
    try {
      localStorage.setItem(`emify_album_complete_${album.id}`, next);
    } catch {
      // ignore
    }
    notify(
      next === "complete"
        ? `Marked "${album.name}" as Complete`
        : `Marked "${album.name}" as Incomplete`,
      { tone: next === "complete" ? "success" : "default" }
    );
  };

  const visibleCredits = creditsExpanded ? albumCredits : albumCredits.slice(0, 12);
  const hiddenCreditsCount = Math.max(0, albumCredits.length - 12);
  const currentEditionEntry = siblingEditions.find((e) => e.album.id === album.id);
  const eyebrowParts = [
    "ALBUM",
    album.year ? String(album.year) : null,
    album.genre ? album.genre.toUpperCase() : null,
    `${tracks.length || album.songCount} TRACK${(tracks.length || album.songCount) === 1 ? "" : "S"}`,
    totalSecs > 0 ? formatTotalDuration(totalSecs).toUpperCase() : null,
  ].filter(Boolean);

  const renderSortChip = () => (
    <div className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] text-zinc-400">
      <span>Sort</span>
      <select
        aria-label="Sort album tracks"
        value={sortBy}
        onChange={(e) => setSortBy(e.target.value as TrackSortField)}
        className="bg-transparent text-[11px] font-medium text-zinc-200 outline-none"
      >
        <option value="trackNumber" className="bg-[#151621]">Track #</option>
        <option value="title" className="bg-[#151621]">Title</option>
        <option value="plays" className="bg-[#151621]">Most Played</option>
        <option value="rating" className="bg-[#151621]">Highest Rated</option>
        <option value="duration" className="bg-[#151621]">Duration</option>
      </select>
    </div>
  );

  const renderMoreByArtist = () =>
    moreByArtist.length > 0 ? (
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold tracking-tight text-zinc-100">
            More by {album.artist}
          </h2>
          <button
            type="button"
            onClick={() => openArtist(album.artist, album.artistId)}
            className="text-xs font-medium text-zinc-400 hover:text-zinc-200"
          >
            View Artist
          </button>
        </div>
        <div
          style={{
            maskImage:
              "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
            WebkitMaskImage:
              "linear-gradient(to right, black 0%, black calc(100% - 36px), transparent 100%)",
          }}
          className="flex snap-x gap-4 overflow-x-auto pb-1 pr-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {moreByArtist.map((other) => (
            <div
              key={`more-alb-${other.id}`}
              onClick={() => void openAlbum(other)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setAlbumMenu({ x: e.clientX, y: e.clientY, album: other });
              }}
              className="group flex w-36 shrink-0 cursor-pointer snap-start flex-col text-left sm:w-40"
            >
              <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.06]">
                <img
                  src={other.coverArtUrl}
                  alt={other.name}
                  loading="lazy"
                  className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void loadAlbumAndPlay(other);
                  }}
                  title="Play Album"
                  className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-lg transition hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                >
                  <Play className="ml-0.5 h-4 w-4 fill-current" />
                </button>
              </div>
              <div className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-white">
                {other.name}
              </div>
              {other.year && <div className="text-[11px] text-zinc-500">{other.year}</div>}
            </div>
          ))}
        </div>
      </section>
    ) : null;

  return (
    <div className="@container min-w-0 space-y-4 pb-24 md:space-y-5 md:pb-8">
      <button
        type="button"
        onClick={goBack}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-400 transition hover:bg-white/[0.06] hover:text-zinc-100"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Back
      </button>

      {/* Editorial Album Hero Banner (Unified Clean Design — Desktop & Phone) */}
      <section
        data-testid="album-hero"
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setAlbumMenu({ x: e.clientX, y: e.clientY, album });
        }}
        className="glass-panel relative z-30 flex min-w-0 flex-col gap-4 rounded-2xl border border-white/[0.08] p-4 sm:rounded-3xl sm:p-6"
      >
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl sm:rounded-3xl">
          {album.coverArtUrl && !coverImgFailed ? (
            <img
              src={album.coverArtUrl}
              alt=""
              aria-hidden="true"
              className="h-full w-full scale-125 object-cover opacity-20 blur-3xl saturate-150"
            />
          ) : (
            <div className="h-full w-full bg-gradient-to-br from-violet-600/20 via-fuchsia-600/10 to-transparent" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/25 to-transparent" />
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col items-center gap-4 text-center @lg:flex-row @lg:items-center @lg:gap-6 @lg:text-left">
        <div className="group/cover relative h-36 w-36 shrink-0 @lg:h-36 @lg:w-36 @2xl:h-44 @2xl:w-44">
          {album.coverArtUrl && !coverImgFailed ? (
            <img
              src={album.coverArtUrl}
              alt={album.name}
              onError={() => setCoverImgFailed(true)}
              className="h-full w-full rounded-2xl object-cover shadow-2xl shadow-black/60 ring-1 ring-white/15"
            />
          ) : (
            <div
              aria-label={album.name}
              className="flex h-full w-full items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500/20 via-zinc-900/90 to-fuchsia-500/15 shadow-2xl shadow-black/60 ring-1 ring-white/15"
            >
              <Disc3 className="h-14 w-14 text-violet-300/60" />
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleToggleAlbumStar()}
            aria-label={albumStarred ? `Unfavorite ${album.name}` : `Favorite ${album.name}`}
            title={albumStarred ? "Remove from Favorite Albums" : "Favorite Album"}
            className={`absolute bottom-2 right-2 flex h-8 w-8 items-center justify-center rounded-full border backdrop-blur-md transition ${
              albumStarred
                ? "border-violet-400/50 bg-black/70 text-violet-400"
                : "border-white/15 bg-black/55 text-zinc-200 opacity-85 hover:bg-black/80 hover:text-white group-hover/cover:opacity-100"
            }`}
          >
            <Heart
              key={albumStarred ? "alb-fav-on" : "alb-fav-off"}
              className={`h-4 w-4 ${
                albumStarred ? "animate-heart-pop fill-violet-400 text-violet-400" : ""
              }`}
            />
          </button>
        </div>

        <div className="relative flex min-w-0 w-full flex-1 flex-col items-center space-y-2.5 @lg:items-start">
          <div className="w-full space-y-1.5">
            {/* Uppercase Eyebrow */}
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-zinc-400">
              {eyebrowParts.join(" · ")}
            </div>

            {/* Editorial Display Title */}
            <h1 className="line-clamp-2 text-2xl font-black leading-tight tracking-tight text-white @xl:text-3xl @3xl:text-4xl">
              <LocalizedText kind="album" text={album.name} artist={album.artist} variant="stacked" />
            </h1>

            {/* Clickable Artist · featuring Guests */}
            <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-sm text-zinc-300 @lg:justify-start">
              <ArtistLinks
                artist={album.artist}
                artistId={album.artistId}
                linkClassName="font-semibold text-violet-300 hover:underline"
              />
              {featuredGuests.length > 0 && (
                <>
                  <span className="text-zinc-500">·</span>
                  <span className="text-xs text-zinc-400">featuring</span>
                  <span className="inline-flex flex-wrap items-center gap-x-1 text-xs">
                    {featuredGuests.map((guest, idx) => (
                      <span key={guest} className="inline-flex items-center">
                        <button
                          type="button"
                          onClick={() => handleContributorClick(guest)}
                          className="font-medium text-zinc-200 transition hover:text-violet-300 hover:underline"
                        >
                          {guest}
                        </button>
                        {idx < featuredGuests.length - 1 && (
                          <span className="text-zinc-500">,</span>
                        )}
                      </span>
                    ))}
                  </span>
                </>
              )}
            </div>

            {/* Compact Format / Edition Dropdown Pill Row */}
            {(!IS_GAMIFY_LITE && siblingEditions.length > 1) || currentCodecBadge ? (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5 @lg:justify-start">
                {!IS_GAMIFY_LITE && siblingEditions.length > 1 ? (
                  <div ref={editionsMenuRef} className="relative inline-block">
                    <button
                      type="button"
                      data-testid="album-editions-switcher"
                      aria-haspopup="menu"
                      aria-expanded={editionsOpen}
                      onClick={() => setEditionsOpen((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.06] px-3 py-1 text-[11px] font-semibold text-zinc-100 backdrop-blur-md transition hover:border-violet-400/45 hover:bg-violet-500/15"
                    >
                      <span>
                        {[
                          currentEditionEntry?.codecBadge || currentCodecBadge || currentEditionEntry?.label,
                          `${siblingEditions.length} Editions`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <ChevronDown
                        className={`h-3.5 w-3.5 text-zinc-400 transition ${editionsOpen ? "rotate-180" : ""}`}
                      />
                    </button>

                    {editionsOpen && (
                      <div
                        role="menu"
                        aria-label="Album editions and formats"
                        className="absolute left-1/2 top-full z-50 mt-1.5 w-64 -translate-x-1/2 rounded-xl border border-white/15 bg-[#151621] p-1.5 text-left text-xs text-zinc-100 shadow-2xl shadow-black/85 sm:left-0 sm:translate-x-0"
                      >
                        <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                          Editions &amp; Formats
                        </div>
                        {siblingEditions.map(({ album: ed, edTracks, label, codecBadge, isBestQuality, isLesserFormat }) => {
                          const isCurrent = ed.id === album.id;
                          const metaParts = [
                            label,
                            ed.year ? String(ed.year) : "",
                            codecBadge,
                          ].filter(Boolean);
                          return (
                            <button
                              key={ed.id}
                              type="button"
                              role="menuitem"
                              data-testid={`album-edition-pill-${ed.id}`}
                              aria-pressed={isCurrent}
                              onClick={() => {
                                handleSelectEdition(ed, edTracks);
                                setEditionsOpen(false);
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                                isCurrent
                                  ? "bg-violet-500/20 font-semibold text-violet-100"
                                  : "text-zinc-200 hover:bg-white/[0.08] hover:text-white"
                              }`}
                            >
                              <span className="truncate">{metaParts.join(" · ")}</span>
                              <span className="flex shrink-0 items-center gap-1">
                                {isBestQuality && (
                                  <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-emerald-300">
                                    Best
                                  </span>
                                )}
                                {isLesserFormat && (
                                  <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300">
                                    Lower
                                  </span>
                                )}
                                {isCurrent && <Check className="h-3.5 w-3.5 shrink-0 text-violet-300" />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : currentCodecBadge ? (
                  <span className="inline-flex items-center rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-medium text-zinc-300">
                    {currentCodecBadge}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Single-Row Container-Adaptive Action Bar: Play · Shuffle · + Playlist · Endless Queue · Quick Picard Fix (@3xl+) · ⋯ */}
          <div
            data-testid="album-hero-actions"
            className="flex flex-wrap items-center justify-center gap-2 pt-0.5 @lg:justify-start"
          >
            <button
              type="button"
              onPointerDown={handlePlayPointerDown}
              onPointerUp={handlePlayPointerUpOrLeave}
              onPointerLeave={handlePlayPointerUpOrLeave}
              onPointerCancel={handlePlayPointerUpOrLeave}
              onClick={handlePlayClick}
              disabled={tracks.length === 0}
              title="Click to Play · Hold to Shuffle"
              className={`inline-flex h-9 shrink-0 select-none items-center gap-1.5 rounded-lg px-4 text-xs font-semibold shadow-lg transition disabled:opacity-40 ${
                holdingPlay
                  ? "scale-95 bg-violet-500 text-white shadow-violet-500/30"
                  : "bg-violet-600 text-white shadow-violet-600/25 hover:bg-violet-500"
              }`}
            >
              {holdingPlay ? (
                <Shuffle className="h-3.5 w-3.5 animate-pulse" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              {holdingPlay ? "Shuffling…" : "Play"}
            </button>

            <button
              type="button"
              onClick={shufflePlay}
              disabled={tracks.length === 0}
              aria-label="Shuffle"
              title="Shuffle album"
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40 @2xl:px-3.5"
            >
              <Shuffle className="h-3.5 w-3.5" />
              <span className="hidden @2xl:inline">Shuffle</span>
            </button>

            <div className="relative shrink-0" ref={playlistMenuRef}>
              <button
                type="button"
                onClick={() => setPlaylistMenuOpen((v) => !v)}
                disabled={tracks.length === 0}
                aria-label="Add to Playlist"
                title="Add album to playlist"
                className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40 @2xl:px-3.5"
              >
                <Plus className="h-3.5 w-3.5" />
                <span className="hidden @2xl:inline">Playlist</span>
              </button>
              {playlistMenuOpen && (
                <div className="glass-panel absolute right-0 top-full z-50 mt-1.5 w-56 max-w-[calc(100vw-2rem)] rounded-xl border border-white/10 bg-[#151621] p-2 text-left shadow-2xl sm:left-0 sm:right-auto">
                  {playlists.map((pl) => (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={async () => {
                        await addTracksToPlaylist(
                          pl.id,
                          displayTracks.map((t) => t.id)
                        );
                        setPlaylistMenuOpen(false);
                      }}
                      className="block w-full truncate rounded-md px-2 py-1.5 text-left text-xs text-zinc-200 hover:bg-violet-500/15"
                    >
                      {pl.name}
                    </button>
                  ))}
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!newPlName.trim()) return;
                      await createServerPlaylist(
                        newPlName.trim(),
                        displayTracks.map((t) => t.id)
                      );
                      setNewPlName("");
                      setPlaylistMenuOpen(false);
                    }}
                    className="mt-1 flex gap-1 border-t border-white/10 pt-1.5"
                  >
                    <input
                      type="text"
                      value={newPlName}
                      onChange={(e) => setNewPlName(e.target.value)}
                      placeholder="New playlist…"
                      className="min-w-0 flex-1 rounded bg-white/[0.05] px-2 py-1 text-[11px] text-white outline-none"
                    />
                    <button
                      type="submit"
                      className="rounded bg-violet-600 px-2 py-1 text-[11px] font-semibold text-white"
                    >
                      Save
                    </button>
                  </form>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={startEndlessQueue}
              disabled={tracks.length === 0}
              aria-label="Endless Queue"
              title="Start Endless Queue seeded from this album"
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40 @2xl:px-3.5"
            >
              <Radio className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden @2xl:inline">Endless Queue</span>
            </button>

            {!IS_GAMIFY_LITE && picardPluginEnabled && (
              <button
                type="button"
                onClick={() => {
                  setQuickPicardInitialTab("picard");
                  setQuickPicardOpen(true);
                }}
                data-testid="album-quick-picard-btn"
                aria-label="Quick Picard Fix"
                title="Quick Picard Matcher, Cover Art & Multi-Artist Fix"
                className="hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-3.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] hover:text-white @3xl:inline-flex"
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                <span>Quick Picard Fix</span>
              </button>
            )}

            {/* Unified Overflow Menu (⋯): Queue, Play Next, Share, Download, Don't Recommend, Complete, Tags, External Links */}
            <div ref={moreMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setMoreMenuOpen((v) => !v)}
                aria-label="More album options"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                title="More album options"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-200 transition hover:bg-white/[0.1] hover:text-white"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {moreMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-50 mt-1.5 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-white/15 bg-[#151621] p-1.5 text-left text-xs text-zinc-100 shadow-2xl shadow-black/85 md:left-0 md:right-auto"
                >
                  {/* 2×2 Quick-Action Tile Grid (matching Track ContextMenu) */}
                  <div className="grid grid-cols-2 gap-1.5 p-1">
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        for (let i = displayTracks.length - 1; i >= 0; i--) {
                          playNext(displayTracks[i]);
                        }
                        notify(`Playing "${album.name}" next`);
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                    >
                      <ListStart className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
                      <span className="truncate">Play Next</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      aria-label="Add to Queue"
                      title="Add to Queue"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        displayTracks.forEach((t) => addToQueue(t));
                        notify(`Added ${displayTracks.length} tracks to queue`);
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                    >
                      <ListPlus className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
                      <span className="truncate">Queue</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        handleShareAlbum();
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                    >
                      <Share2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                      <span className="truncate">Share</span>
                    </button>

                    {!allPinnedOffline ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          void downloadTracksBatch(tracks);
                          notify(`Pinning "${album.name}" as manual offline download…`, {
                            tone: "success",
                          });
                          setMoreMenuOpen(false);
                        }}
                        disabled={tracks.length === 0 || allDownloaded}
                        className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-emerald-400/35 hover:bg-emerald-500/15 hover:text-white disabled:opacity-50"
                      >
                        {allDownloaded ? (
                          <>
                            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                            <span className="truncate">Cached</span>
                          </>
                        ) : (
                          <>
                            <Download className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                            <span className="truncate">Download</span>
                          </>
                        )}
                      </button>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          void removeOfflineTracksBatch(cachedIds).then((count) => {
                            if (count > 0) {
                              notify(
                                `Removed ${count} track${count === 1 ? "" : "s"} from offline cache`,
                                { tone: "default" }
                              );
                            }
                          });
                          setMoreMenuOpen(false);
                        }}
                        className="ui-pressable flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-medium text-emerald-200 hover:border-rose-400/35 hover:bg-rose-500/15 hover:text-rose-200"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                        <span className="truncate">Downloaded</span>
                      </button>
                    )}
                  </div>

                  {/* Rating Row */}
                  <div className="mt-1 flex items-center justify-between border-t border-white/[0.07] px-2.5 py-1.5">
                    <span className="text-[11px] text-zinc-400">Rating</span>
                    <div className="flex items-center gap-0.5">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => void handleRateAlbum(star)}
                          title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                          className="ui-pressable p-0.5 text-zinc-600 hover:text-violet-300"
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${
                              albumRating >= star ? "fill-violet-400 text-violet-400" : ""
                            }`}
                          />
                        </button>
                      ))}
                    </div>
                  </div>

                  {jamSession && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={tracks.length === 0}
                      onClick={() => {
                        const count = useEmifyStore.getState().jamAddTracksBatch(displayTracks);
                        if (count > 0) {
                          notify(`Added ${count} tracks from "${album.name}" to Jam`, {
                            tone: "success",
                          });
                        }
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-200 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5 text-violet-300" />
                      Add to Jam
                    </button>
                  )}

                  {activeBookletUrl && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setBookletOpen(true);
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-200 hover:bg-violet-500/15 hover:text-white"
                    >
                      <BookOpen className="h-3.5 w-3.5 text-violet-300" />
                      Liner Notes (PDF)
                    </button>
                  )}

                  {!allPinnedOffline && cachedIds.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        void removeOfflineTracksBatch(cachedIds).then((count) => {
                          if (count > 0) {
                            notify(
                              `Removed ${count} track${count === 1 ? "" : "s"} from offline cache`,
                              { tone: "default" }
                            );
                          }
                        });
                        setMoreMenuOpen(false);
                      }}
                      className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-rose-500/15 hover:text-rose-200"
                    >
                      <Database className="h-3.5 w-3.5 text-sky-300" />
                      Clear Cached ({cachedIds.length})
                    </button>
                  )}

                  <div className="my-1 border-t border-white/[0.07]" />

                  {/* Collapsible Album Tools Sub-Section */}
                  <button
                    type="button"
                    aria-expanded={albumToolsExpanded}
                    onClick={() => setAlbumToolsExpanded((v) => !v)}
                    className="ui-pressable flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  >
                    <span>Album Tools</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform ${
                        albumToolsExpanded ? "rotate-180" : ""
                      }`}
                    />
                  </button>

                  {albumToolsExpanded && (
                    <div className="space-y-0.5 pt-0.5">
                      {!IS_GAMIFY_LITE && picardPluginEnabled && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            setQuickPicardInitialTab("picard");
                            setQuickPicardOpen(true);
                          }}
                          className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-200 hover:bg-violet-500/15 hover:text-white lg:hidden"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                          Quick Picard Fix
                        </button>
                      )}

                      {(() => {
                        void dontRecVersion;
                        const hidden = isDontRecommendAlbum(album.id);
                        return (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              const nextHidden = toggleDontRecommendAlbum(album.id);
                              setDontRecVersion((n) => n + 1);
                              notify(
                                nextHidden
                                  ? `Won't recommend "${album.name}" (heavy Endless Queue & Flow penalty)`
                                  : `Recommendations re-enabled for "${album.name}"`,
                                { tone: nextHidden ? "warning" : "default" }
                              );
                              setMoreMenuOpen(false);
                            }}
                            className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-rose-500/15 hover:text-rose-200"
                          >
                            <Ban className="h-3.5 w-3.5 text-rose-400" />
                            {hidden ? "Allow Recommendations" : "Don't Recommend Album"}
                          </button>
                        );
                      })()}

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          handleToggleManualComplete();
                          setMoreMenuOpen(false);
                        }}
                        className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15 hover:text-white"
                      >
                        {effectiveCompleteStatus === "complete" ? (
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-300" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" />
                        )}
                        {effectiveCompleteStatus === "complete" ? "Mark Incomplete" : "Mark Complete"}
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          if (completionPanelOpen) {
                            setCompletionPanelOpen(false);
                          } else {
                            void handleCheckOfficialCompletion();
                          }
                        }}
                        className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15 hover:text-white"
                      >
                        <Wrench className="h-3.5 w-3.5 text-violet-300" />
                        {completionPanelOpen ? "Hide Check & Fix" : "Check & Fix Album"}
                      </button>

                      {albumPluginActions.map(({ plugin, action }) => (
                        <button
                          key={`${plugin.id}:${action.id}`}
                          type="button"
                          role="menuitem"
                          onClick={async () => {
                            setMoreMenuOpen(false);
                            const artist = album?.artist ?? "";
                            const name = album?.name ?? "";
                            const query = `${artist} ${name}`.trim();
                            notify(`${action.label}: "${name}" via ${plugin.name}…`, { tone: "default" });
                            const res = await runDeclarativePluginAction(
                              plugin,
                              action,
                              serverConfig,
                              gciToolsetEnabled,
                              {
                                query,
                                "album.artist": artist,
                                "album.name": name,
                                "album.query": query,
                              }
                            );
                            if (res.ok) {
                              notify(`${action.label}: "${name}" queued via ${plugin.name}`, {
                                tone: "success",
                              });
                            } else {
                              notify(res.error ?? `${plugin.name} action failed.`, {
                                tone: "warning",
                              });
                            }
                          }}
                          className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-emerald-200 hover:bg-emerald-500/15 hover:text-white"
                        >
                          <Plug className="h-3.5 w-3.5 text-emerald-300" />
                          {action.label}
                        </button>
                      ))}

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setQuickPicardInitialTab("bulk");
                          setQuickPicardOpen(true);
                        }}
                        className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15 hover:text-white"
                      >
                        <Tag className="h-3.5 w-3.5 text-violet-300" />
                        Edit Tags
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        disabled={refreshingAlbum}
                        onClick={async () => {
                          setMoreMenuOpen(false);
                          setRefreshingAlbum(true);
                          notify(`Resyncing "${album.name}"…`);
                          try {
                            await refreshAlbums(true);
                            notify(`Refreshed "${album.name}"`, { tone: "success" });
                          } finally {
                            setRefreshingAlbum(false);
                          }
                        }}
                        className="ui-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-violet-500/15 hover:text-white disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 text-violet-300 ${refreshingAlbum ? "animate-spin" : ""}`}
                        />
                        Refresh / Resync Album
                      </button>
                    </div>
                  )}

                  <div className="my-1 border-t border-white/[0.07]" />
                  <div className="px-2 py-1">
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Open External
                    </div>
                    <ExternalMusicLinks
                      query={`${album.artist} ${album.name}`}
                      artistName={album.artist}
                      albumName={album.name}
                      type="album"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Inline Horizontal Stats Strip (Replaces Bulky Right-Hand ALBUM STATS Card) */}
          <div
            data-testid="album-inline-stats"
            className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 pt-0.5 text-[11px] font-medium text-zinc-400 sm:justify-start"
          >
            <span className="inline-flex items-center gap-1 tabular-nums text-zinc-300">
              <Headphones className="h-3 w-3 text-violet-300" />
              {albumStats.totalPlays} Plays
            </span>
            <span className="text-zinc-600">·</span>
            <span className="inline-flex items-center gap-1 tabular-nums text-zinc-300">
              <Clock className="h-3 w-3 text-violet-300" />
              {albumStats.timeLabel} Listened
            </span>
            <span className="text-zinc-600">·</span>
            <span className="inline-flex items-center gap-1 tabular-nums text-zinc-300">
              <Heart className="h-3 w-3 fill-violet-400 text-violet-400" />
              {albumStats.lovedCount} Loved
            </span>
            {albumStats.codecLabel && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="tabular-nums text-zinc-300">{albumStats.codecLabel}</span>
              </>
            )}
            {albumStats.earnedBadge && (
              <span className="inline-flex items-center gap-1 rounded-full border border-violet-400/25 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                <Trophy className="h-2.5 w-2.5 text-violet-300" />
                {albumStats.earnedBadge}
              </span>
            )}
          </div>
        </div>
        </div>
      </section>

      {downloadProgress.active && (
        <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-violet-500/30 bg-violet-500/10 px-4 py-2.5 text-xs">
          <span>
            Downloading {downloadProgress.completed}/{downloadProgress.total}…
          </span>
          <button
            type="button"
            onClick={cancelDownloads}
            className="rounded-md border border-white/15 bg-white/10 px-3 py-1 font-semibold text-white hover:bg-white/20"
          >
            Cancel
          </button>
        </div>
      )}

      {completionPanelOpen && activeCompletionReport && (
        <section className="space-y-3 rounded-2xl border border-white/[0.1] bg-[#10111a]/95 p-4 shadow-xl backdrop-blur-2xl">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Wrench className="h-4 w-4 text-violet-300" />
              <div>
                <h2 className="text-xs font-bold uppercase tracking-wider text-white">
                  Album Completion &amp; Fix
                </h2>
                <p className="text-[11px] text-zinc-400">
                  {activeCompletionReport.officialSource === "itunes"
                    ? `Matched official release "${activeCompletionReport.officialAlbumName ?? album.name}" (${activeCompletionReport.actualCount}/${activeCompletionReport.expectedCount} tracks)`
                    : `Local track analysis (${activeCompletionReport.actualCount}/${activeCompletionReport.expectedCount} tracks)`}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {sessionStatus === "authenticated" && (
                <>
                  <button
                    type="button"
                    disabled={checkingCompletion}
                    onClick={() => void handleCheckOfficialCompletion()}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
                  >
                    {checkingCompletion ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3 w-3 text-violet-300" />
                    )}
                    Check Official Tracklist
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(fixingAction)}
                    onClick={() => void handleTagAlbum("full")}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
                  >
                    {fixingAction === "full" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Tag className="h-3 w-3 text-violet-300" />
                    )}
                    Auto-Tag Album
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(fixingAction)}
                    onClick={() => void handleTagAlbum("bpm")}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-50"
                  >
                    {fixingAction === "bpm" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Activity className="h-3 w-3 text-sky-300" />
                    )}
                    Tag BPM
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setCompletionPanelOpen(false)}
                aria-label="Close album completion panel"
                title="Close"
                className="ui-pressable inline-flex h-7 w-7 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] text-zinc-400 hover:bg-white/[0.12] hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {activeCompletionReport.missingTracks.length > 0 && (
            <div className="space-y-2 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-amber-200">
                  Missing {activeCompletionReport.missingTracks.length} track
                  {activeCompletionReport.missingTracks.length === 1 ? "" : "s"}
                </span>
              </div>
              <div className="divide-y divide-white/[0.05] text-xs">
                {activeCompletionReport.missingTracks.map((mt) => (
                  <div
                    key={`${mt.discNumber}-${mt.trackNumber}-${mt.title}`}
                    className="flex items-center justify-between gap-2 py-1.5"
                  >
                    <div className="min-w-0 truncate text-zinc-200">
                      <span className="mr-2 tabular-nums text-amber-300/80">#{mt.trackNumber}</span>
                      {mt.title}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeCompletionReport.duplicateTracks.length > 0 && (
            <div className="space-y-2 rounded-xl border border-rose-400/20 bg-rose-500/[0.06] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-rose-200">
                  Overcomplete · {activeCompletionReport.duplicateTracks.length} duplicate track
                  {activeCompletionReport.duplicateTracks.length === 1 ? "" : "s"}
                </span>
                {sessionStatus === "authenticated" && (
                  <button
                    type="button"
                    disabled={fixingAction === "dupes"}
                    onClick={() =>
                      void handleRemoveDuplicates(
                        activeCompletionReport.duplicateTracks
                          .map((d) => d.path)
                          .filter((p): p is string => Boolean(p)),
                        activeCompletionReport.duplicateTracks.map((d) => d.title)
                      )
                    }
                    className="inline-flex h-7 items-center gap-1.5 rounded-full bg-rose-500/20 px-3 text-[11px] font-semibold text-rose-100 ring-1 ring-rose-400/35 transition hover:bg-rose-500/30 disabled:opacity-50"
                  >
                    {fixingAction === "dupes" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    Remove All Duplicates ({activeCompletionReport.duplicateTracks.length})
                  </button>
                )}
              </div>
              <div className="divide-y divide-white/[0.05] text-xs">
                {activeCompletionReport.duplicateTracks.map((dt) => {
                  const fileName = dt.path ? dt.path.split("/").pop() : undefined;
                  const keptFileName = dt.keptPath ? dt.keptPath.split("/").pop() : undefined;
                  const metaBits = [
                    dt.suffix ? dt.suffix.toUpperCase() : null,
                    dt.bitrateKbps ? `${dt.bitrateKbps} kbps` : null,
                    dt.durationSecs ? formatTime(dt.durationSecs) : null,
                  ].filter(Boolean);
                  const keptBits = [
                    dt.keptSuffix ? dt.keptSuffix.toUpperCase() : null,
                    dt.keptBitrateKbps ? `${dt.keptBitrateKbps} kbps` : null,
                  ].filter(Boolean);
                  return (
                    <div key={dt.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-rose-500/25 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-rose-200">
                            Will Remove
                          </span>
                          <span className="truncate font-semibold text-white">
                            {dt.trackNumber ? `#${dt.trackNumber} · ` : ""}
                            {dt.title}
                          </span>
                          {metaBits.length > 0 && (
                            <span className="text-[10px] text-zinc-400">({metaBits.join(" · ")})</span>
                          )}
                        </div>
                        {dt.path && (
                          <div className="truncate font-mono text-[10px] text-rose-200/80" title={dt.path}>
                            File: {fileName}
                            {dt.path !== fileName ? ` — ${dt.path}` : ""}
                          </div>
                        )}
                        {dt.keptTitle ? (
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-emerald-300/85">
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-300">
                              Keeping
                            </span>
                            <span className="truncate">
                              {dt.keptTitle}
                              {keptBits.length > 0 ? ` (${keptBits.join(" · ")})` : ""}
                              {keptFileName ? ` · ${keptFileName}` : ""}
                            </span>
                          </div>
                        ) : (
                          <div className="truncate text-[10px] text-rose-300/80">{dt.reason}</div>
                        )}
                      </div>
                      {sessionStatus === "authenticated" && dt.path && (
                        <button
                          type="button"
                          disabled={fixingAction === "dupes"}
                          onClick={() => void handleRemoveDuplicates([dt.path!], [dt.title])}
                          className="shrink-0 rounded-full border border-rose-400/30 bg-rose-500/15 px-2.5 py-1 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/25"
                        >
                          Remove This File
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeCompletionReport.missingTracks.length === 0 &&
            activeCompletionReport.duplicateTracks.length === 0 && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] px-3 py-2 text-xs text-emerald-200">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                <span>
                  This album looks complete with no missing track gaps or duplicate files detected.
                </span>
              </div>
            )}
        </section>
      )}

      {/* Universal Desktop + Mobile Editorial Underline Tab Bar */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08]">
          <div
            role="tablist"
            aria-label="Album sections"
            className="flex items-center gap-5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={detailTab === "tracks"}
              onClick={() => setDetailTab("tracks")}
              className={`-mb-px border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
                detailTab === "tracks"
                  ? "border-violet-400 text-white"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Tracks ({displayTracks.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={detailTab === "details"}
              onClick={() => setDetailTab("details")}
              className={`-mb-px border-b-2 pb-2.5 text-xs font-semibold transition sm:text-sm ${
                detailTab === "details"
                  ? "border-violet-400 text-white"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Details &amp; Credits
            </button>
          </div>

          {detailTab === "tracks" && <div className="pb-2">{renderSortChip()}</div>}
        </div>

        {detailTab === "tracks" ? (
          <div role="tabpanel" aria-label="Tracks" className="space-y-5">
            {loading ? (
              <div className="glass-panel flex items-center justify-center gap-2 rounded-xl py-12 text-xs text-zinc-400">
                <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
                Loading album tracks…
              </div>
            ) : isPhone ? (
              displayTracks.length === 0 ? (
                <div className="glass-panel rounded-2xl px-6 py-12 text-center text-xs text-zinc-500">
                  No tracks in this album.
                </div>
              ) : (
                <div
                  data-testid="mobile-album-track-list"
                  className="glass-panel divide-y divide-white/[0.05] rounded-2xl border border-white/[0.06]"
                >
                  {displayTracks.map((track, idx) => {
                    const active = currentTrackId === track.id;
                    const isOffline = offlineSet.has(track.id) || track.source === "downloaded";
                    const rowMenuOpen = mobileRowMenuId === `${track.id}-${idx}`;
                    const discNum = track.discNumber ?? 1;
                    const prevDiscNum = idx > 0 ? (displayTracks[idx - 1].discNumber ?? 1) : null;
                    const showDiscHeader = multiDisc && discNum !== prevDiscNum;

                    return (
                      <div key={`${track.id}-${idx}`}>
                        {showDiscHeader && (
                          <div className="bg-white/[0.02] px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                            Disc {discNum}
                          </div>
                        )}
                        <div
                          onClick={() => playTrack(track, displayTracks)}
                          className={`relative flex items-center gap-3 px-3 py-2.5 transition active:bg-white/[0.08] ${
                            active ? "bg-violet-500/[0.1]" : ""
                          }`}
                        >
                          <div className="flex w-7 shrink-0 items-center justify-center text-xs font-medium tabular-nums text-zinc-500">
                            {active && isPlaying ? (
                              <PlayingEqBars />
                            ) : (
                              <span>{track.trackNumber ?? idx + 1}</span>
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
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    void openArtist(track.artist, track.artistId);
                                    setMobileRowMenuId(null);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.08]"
                                >
                                  <User className="h-3.5 w-3.5 text-zinc-400" />
                                  Go to Artist
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <UnifiedTrackTable
                tracks={displayTracks}
                contextList={displayTracks}
                showCover={false}
                showAlbum={false}
                showDiscHeaders={multiDisc}
                useTrackNumber
                onOpenContextMenu={(menu) => setContextMenu(menu)}
                emptyMessage="No tracks in this album."
              />
            )}

            {/* Contextual Flow Cuts Shelf (1-row, 0..3 smart cards) */}
            <ContextualCutsShelf
              cuts={contextualCuts}
              title="Flow Cuts"
              allTracks={allTracks}
            />

            {/* More by Artist */}
            {renderMoreByArtist()}
          </div>
        ) : (
          <div
            role="tabpanel"
            aria-label="Details & Credits"
            className="grid grid-cols-1 gap-4 md:grid-cols-2"
          >
            {/* Credits & Contributors */}
            <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-violet-300" />
                <h2 className="text-sm font-bold text-white">Credits &amp; Contributors</h2>
              </div>
              {albumCredits.length > 0 ? (
                <div
                  data-testid="album-hero-credits"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {visibleCredits.map((credit) => (
                    <button
                      key={`${credit.role}-${credit.name}`}
                      type="button"
                      onClick={() => handleContributorClick(credit.name)}
                      title={`${credit.name} (${credit.role}) — View Artist`}
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.04] px-2.5 py-1 text-xs text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white"
                    >
                      <span className="font-medium">{credit.name}</span>
                      <span className="text-[10px] uppercase tracking-wider text-violet-300/80">
                        {credit.role}
                      </span>
                    </button>
                  ))}
                  {hiddenCreditsCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setCreditsExpanded((v) => !v)}
                      className="inline-flex items-center rounded-full border border-violet-400/25 bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-200 transition hover:bg-violet-500/20"
                    >
                      {creditsExpanded ? "Show less" : `+${hiddenCreditsCount} more`}
                    </button>
                  )}
                </div>
              ) : (
                <p className="text-xs text-zinc-500">
                  No additional featured artists or production credits embedded in this album&apos;s tags.
                </p>
              )}
            </div>

            {/* 5-Star Album Rating & Listening Summary */}
            <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-white">Rating &amp; Album Stats</h2>
                {activeCompletionReport && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!completionPanelOpen && companionConnected && !remoteReport) {
                        void handleCheckOfficialCompletion();
                      } else {
                        setCompletionPanelOpen((v) => !v);
                      }
                    }}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-semibold transition ${
                      effectiveCompleteStatus === "complete"
                        ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-300"
                        : "border-amber-400/30 bg-amber-500/15 text-amber-200"
                    }`}
                  >
                    {effectiveCompleteStatus === "complete" ? (
                      <CheckCircle2 className="h-3 w-3" />
                    ) : (
                      <AlertTriangle className="h-3 w-3" />
                    )}
                    {effectiveCompleteStatus === "complete" ? "Complete" : "Check Completion"}
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2">
                <span className="text-xs font-medium text-zinc-400">Your Rating</span>
                <div className="flex items-center gap-1">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      type="button"
                      onClick={() => void handleRateAlbum(star)}
                      aria-label={`Rate ${star} star${star > 1 ? "s" : ""}`}
                      title={`Rate ${star} star${star > 1 ? "s" : ""}`}
                      className="p-0.5 text-zinc-600 transition hover:text-violet-300"
                    >
                      <Star
                        className={`h-4 w-4 ${
                          albumRating >= star ? "fill-violet-400 text-violet-400" : ""
                        }`}
                      />
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.03] px-2 py-2">
                  <div className="text-sm font-bold tabular-nums text-white">{albumStats.totalPlays}</div>
                  <div className="text-[10px] text-zinc-500">Plays</div>
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.03] px-2 py-2">
                  <div className="text-sm font-bold tabular-nums text-white">{albumStats.timeLabel}</div>
                  <div className="text-[10px] text-zinc-500">Listened</div>
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.03] px-2 py-2">
                  <div className="text-sm font-bold tabular-nums text-white">{albumStats.lovedCount}</div>
                  <div className="text-[10px] text-zinc-500">Loved</div>
                </div>
              </div>
            </div>

            {/* Edition & Codec Forensics */}
            <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
              <div className="flex items-center gap-2">
                <Disc3 className="h-4 w-4 text-violet-300" />
                <h2 className="text-sm font-bold text-white">Edition &amp; Codec Forensics</h2>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between text-zinc-400">
                  <span>Tracks / Duration</span>
                  <span className="font-medium tabular-nums text-zinc-200">
                    {tracks.length || album.songCount} tracks
                    {totalSecs > 0 ? ` · ${formatTotalDuration(totalSecs)}` : ""}
                  </span>
                </div>
                {album.year && (
                  <div className="flex items-center justify-between text-zinc-400">
                    <span>Release Year</span>
                    <span className="font-medium tabular-nums text-zinc-200">{album.year}</span>
                  </div>
                )}
                {album.genre && (
                  <div className="flex items-center justify-between text-zinc-400">
                    <span>Genre</span>
                    <span className="font-medium text-zinc-200">{album.genre}</span>
                  </div>
                )}
                {codecBreakdown.length > 0 && (
                  <div className="pt-1">
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Audio Formats
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {codecBreakdown.map((c) => (
                        <span
                          key={c.label}
                          className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-medium text-zinc-200"
                        >
                          {c.label} · {c.count}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {!IS_GAMIFY_LITE && siblingEditions.length > 1 && (
                  <div className="pt-1.5">
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Available Editions
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {siblingEditions.map(({ album: ed, edTracks, label, codecBadge }) => {
                        const isCurrent = ed.id === album.id;
                        return (
                          <button
                            key={`forensics-${ed.id}`}
                            type="button"
                            onClick={() => handleSelectEdition(ed, edTracks)}
                            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                              isCurrent
                                ? "border-violet-400/50 bg-violet-500/20 text-violet-100"
                                : "border-white/10 bg-white/[0.04] text-zinc-300 hover:border-white/25 hover:text-white"
                            }`}
                          >
                            {[label, ed.year ? String(ed.year) : "", codecBadge].filter(Boolean).join(" · ")}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Digital Booklet & External Links */}
            <div className="glass-panel space-y-3 rounded-2xl border border-white/[0.08] p-4">
              <div className="flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-violet-300" />
                <h2 className="text-sm font-bold text-white">Liner Notes &amp; External Links</h2>
              </div>
              {activeBookletUrl ? (
                <button
                  type="button"
                  onClick={() => setBookletOpen(true)}
                  className="inline-flex items-center gap-2 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3.5 py-2 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/25"
                >
                  <BookOpen className="h-3.5 w-3.5 text-violet-300" />
                  Open Digital Booklet (PDF)
                </button>
              ) : (
                <p className="text-xs text-zinc-500">
                  No PDF liner notes detected in this album folder.
                </p>
              )}
              <div className="pt-1">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Open External
                </div>
                <ExternalMusicLinks
                  query={`${album.artist} ${album.name}`}
                  artistName={album.artist}
                  albumName={album.name}
                  type="album"
                />
              </div>
            </div>
          </div>
        )}
      </div>

      <ContextMenu state={contextMenu} onClose={() => setContextMenu(null)} />
      <AlbumContextMenu state={albumMenu} onClose={() => setAlbumMenu(null)} />
      <PdfBookletModal
        open={bookletOpen}
        onClose={() => setBookletOpen(false)}
        title={`${album.name} — Liner Notes`}
        subtitle={album.artist}
        pdfUrl={activeBookletUrl}
        fetchHeaders={activeBookletHeaders}
        filename={
          localBooklet?.name ||
          `${album.artist} - ${album.name} (Liner Notes).pdf`.replace(/[\\/:*?"<>|]+/g, "_")
        }
      />
      {!IS_GAMIFY_LITE && (
        <QuickPicardModal
          open={quickPicardOpen}
          onClose={() => setQuickPicardOpen(false)}
          mode="album"
          initialAlbumTab={quickPicardInitialTab}
          album={album}
          tracks={tracks}
        />
      )}
    </div>
  );
}
