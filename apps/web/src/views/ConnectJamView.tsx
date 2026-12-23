import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Cast,
  Check,
  ChevronDown,
  Copy,
  Disc3,
  Heart,
  History,
  Infinity as InfinityIcon,
  Laptop,
  ListMusic,
  Lock,
  Pause,
  Play,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Search,
  Server,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Speaker,
  Square,
  ThumbsUp,
  Trash2,
  Unlock,
  UserX,
  Users,
  Volume2,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { MobileP2pLinkPanel } from "../components/MobileP2pLinkPanel";
import { QrCodeSvg } from "../components/QrCodeSvg";
import {
  formatCastDiagnostics,
  probeBrowserCastSupport,
  validateManualCastTarget,
} from "../lib/castManager";
import { generateTunableRadio } from "../lib/radioEngine";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { companionAuthHeaders } from "../store/clientContext";
import { computeBeatPulseScale, computeVoteSkipThreshold } from "../components/JamGuestView";
import { resolveJamMediaUrl } from "../lib/realtimeClient";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { Album, CastProtocol, JamTrackRef, PlaylistSummary, Track } from "../types/music";

function formatDuration(secs: number): string {
  const safe = Math.max(0, Math.round(secs));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function trackToJamRef(t: Track): JamTrackRef {
  return {
    trackId: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    durationSec: t.durationSecs,
    coverUrl: t.coverArtUrl,
  };
}

function castProtocolBadge(protocol: CastProtocol): { label: string; className: string } {
  switch (protocol) {
    case "sonos":
      return {
        label: "Sonos",
        className: "border-amber-400/35 bg-amber-500/15 text-amber-200",
      };
    case "airplay":
      return {
        label: "AirPlay",
        className: "border-sky-400/35 bg-sky-500/15 text-sky-200",
      };
    case "dlna":
      return {
        label: "DLNA",
        className: "border-emerald-400/30 bg-emerald-500/15 text-emerald-200",
      };
    default:
      return {
        label: "Chromecast",
        className: "border-violet-400/35 bg-violet-500/15 text-violet-200",
      };
  }
}

export function ConnectJamView() {
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);
  const routeParams = useEmifyStore((s) => s.routeParams);

  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const wsError = useEmifyStore((s) => s.wsError);
  const clockOffsetMs = useEmifyStore((s) => s.clockOffsetMs);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);
  const devices = useEmifyStore((s) => s.devices);
  const remotePlaybackState = useEmifyStore((s) => s.remotePlaybackState);
  const remoteDeviceSessions = useEmifyStore((s) => s.remoteDeviceSessions);
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const playlists = useEmifyStore((s) => s.playlists);
  const queue = useEmifyStore((s) => s.queue);
  const queueIndex = useEmifyStore((s) => s.queueIndex);

  const connectRealtime = useEmifyStore((s) => s.connectRealtime);
  const transferPlayback = useEmifyStore((s) => s.transferPlayback);
  const copyRemoteQueueHere = useEmifyStore((s) => s.copyRemoteQueueHere);
  const sendRemoteCommand = useEmifyStore((s) => s.sendRemoteCommand);

  const castTargets = useEmifyStore((s) => s.castTargets);
  const activeCastTargetId = useEmifyStore((s) => s.activeCastTargetId);
  const castDiagnostics = useEmifyStore((s) => s.castDiagnostics);
  const castError = useEmifyStore((s) => s.castError);
  const castScanning = useEmifyStore((s) => s.castScanning);
  const scanCastTargets = useEmifyStore((s) => s.scanCastTargets);
  const addManualCastTarget = useEmifyStore((s) => s.addManualCastTarget);
  const castControl = useEmifyStore((s) => s.castControl);
  const clearCastError = useEmifyStore((s) => s.clearCastError);

  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamRole = useEmifyStore((s) => s.jamRole);
  const jamHostToken = useEmifyStore((s) => s.jamHostToken);
  const jamGuestToken = useEmifyStore((s) => s.jamGuestToken);
  const jamInvitePath = useEmifyStore((s) => s.jamInvitePath);
  const jamParticipantId = useEmifyStore((s) => s.jamParticipantId);
  const jamParticipantToken = useEmifyStore((s) => s.jamParticipantToken);
  const jamError = useEmifyStore((s) => s.jamError);
  const createJamSession = useEmifyStore((s) => s.createJamSession);
  const joinJamSession = useEmifyStore((s) => s.joinJamSession);
  const leaveJamSession = useEmifyStore((s) => s.leaveJamSession);
  const endJamSession = useEmifyStore((s) => s.endJamSession);
  const rotateJamInvite = useEmifyStore((s) => s.rotateJamInvite);
  const jamAddToQueue = useEmifyStore((s) => s.jamAddToQueue);
  const jamAddTracksBatch = useEmifyStore((s) => s.jamAddTracksBatch);
  const jamInfiniteQueue = useEmifyStore((s) => s.jamInfiniteQueue);
  const toggleJamInfiniteQueue = useEmifyStore((s) => s.toggleJamInfiniteQueue);
  const jamVoteTrack = useEmifyStore((s) => s.jamVoteTrack);
  const jamVoteSkip = useEmifyStore((s) => s.jamVoteSkip);
  const jamReorderQueue = useEmifyStore((s) => s.jamReorderQueue);
  const jamRemoveFromQueue = useEmifyStore((s) => s.jamRemoveFromQueue);
  const jamLockQueue = useEmifyStore((s) => s.jamLockQueue);
  const jamPlaybackCommand = useEmifyStore((s) => s.jamPlaybackCommand);
  const jamUpdatePermissions = useEmifyStore((s) => s.jamUpdatePermissions);
  const jamKickParticipant = useEmifyStore((s) => s.jamKickParticipant);
  const jamReactions = useEmifyStore((s) => s.jamReactions);
  const sendJamReaction = useEmifyStore((s) => s.sendJamReaction);
  const jamHistory = useEmifyStore((s) => s.jamHistory);
  const loadJamHistory = useEmifyStore((s) => s.loadJamHistory);
  const deleteJamHistoryEntry = useEmifyStore((s) => s.deleteJamHistoryEntry);
  const exportJamTracksToPlaylist = useEmifyStore((s) => s.exportJamTracksToPlaylist);
  const searchJamTracks = useEmifyStore((s) => s.searchJamTracks);
  const clearJamError = useEmifyStore((s) => s.clearJamError);

  useEffect(() => {
    if (!companionConnected) return;
    void loadJamHistory();
  }, [companionConnected, loadJamHistory]);

  // Compact UI toggles
  const [castAdvancedOpen, setCastAdvancedOpen] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const [showInviteCard, setShowInviteCard] = useState(true);
  const [quickAddTab, setQuickAddTab] = useState<"museai" | "favorites" | "library" | "search">("museai");
  const [librarySubTab, setLibrarySubTab] = useState<"playlists" | "albums">("playlists");
  const [libraryFilter, setLibraryFilter] = useState("");
  const [addingCollectionId, setAddingCollectionId] = useState<string | null>(null);

  // Manual Cast form state
  const [manualName, setManualName] = useState("");
  const [manualProtocol, setManualProtocol] = useState<CastProtocol>("chromecast");
  const [manualHost, setManualHost] = useState("");
  const [manualPort, setManualPort] = useState("8009");
  const [manualPortEdited, setManualPortEdited] = useState(false);
  const [manualValidationError, setManualValidationError] = useState<string | null>(null);
  const [castVolumes, setCastVolumes] = useState<Record<string, number>>({});

  // Jam state
  const [joinCode, setJoinCode] = useState(routeParams.code ?? "");
  const [copiedLink, setCopiedLink] = useState(false);
  const [jamSearchQuery, setJamSearchQuery] = useState("");
  const [jamSearchResults, setJamSearchResults] = useState<JamTrackRef[]>([]);
  const [searchingJam, setSearchingJam] = useState(false);
  const [voteSkipEnabled, setVoteSkipEnabled] = useState(true);
  const [togglingVoteSkip, setTogglingVoteSkip] = useState(false);

  // AudioMuse-AI fingerprint quick-add picks
  const [musePicks, setMusePicks] = useState<Track[]>([]);
  const [museLoading, setMuseLoading] = useState(false);
  const [museSeedLabel, setMuseSeedLabel] = useState<string>("");
  const [museRefreshTick, setMuseRefreshTick] = useState(0);

  const companionUrl = serverConfig.companionUrl?.trim() ?? "";
  const browserCast = useMemo(() => probeBrowserCastSupport(), []);
  const formattedDiag = useMemo(
    () => formatCastDiagnostics(castDiagnostics),
    [castDiagnostics]
  );

  // Sync routeParams.code if user navigated via /jam/:code while logged in
  useEffect(() => {
    if (routeParams.code && !jamSession) {
      setJoinCode(routeParams.code);
    }
  }, [routeParams.code, jamSession]);

  // Ensure WS connects automatically when Companion is configured in live mode
  useEffect(() => {
    if (
      sessionStatus === "authenticated" &&
      companionUrl &&
      wsStatus === "disconnected"
    ) {
      connectRealtime();
    }
  }, [sessionStatus, companionUrl, wsStatus, connectRealtime]);

  // Sync host vote-skip toggle state when entering a Jam room
  const activeJamRoomCode = jamSession?.roomCode ?? null;
  useEffect(() => {
    if (IS_GAMIFY_LITE || !activeJamRoomCode || !companionUrl) return;
    let cancelled = false;
    const headers: Record<string, string> = {
      ...companionAuthHeaders(serverConfig),
    };
    if (jamHostToken) headers["X-Jam-Host-Token"] = jamHostToken;
    else if (jamParticipantToken) headers["X-Jam-Token"] = jamParticipantToken;
    void fetch(`${companionUrl}/api/v1/jam/${encodeURIComponent(activeJamRoomCode)}/vote-skip`, {
      headers,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { voteSkipEnabled?: boolean } | null) => {
        if (!cancelled && typeof d?.voteSkipEnabled === "boolean") {
          setVoteSkipEnabled(d.voteSkipEnabled);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeJamRoomCode, companionUrl, jamHostToken, jamParticipantToken, serverConfig]);

  const handleToggleVoteSkipConfig = async () => {
    if (IS_GAMIFY_LITE || !activeJamRoomCode || !companionUrl || !isJamHost) return;
    const next = !voteSkipEnabled;
    setTogglingVoteSkip(true);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...companionAuthHeaders(serverConfig),
      };
      if (jamHostToken) headers["X-Jam-Host-Token"] = jamHostToken;
      const res = await fetch(
        `${companionUrl}/api/v1/jam/${encodeURIComponent(activeJamRoomCode)}/vote-skip`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ enabled: next }),
        }
      );
      if (res.ok) {
        setVoteSkipEnabled(next);
        notify(next ? "50% Vote-to-Skip enabled" : "Vote-to-Skip disabled");
      }
    } catch {
      notify("Could not update Vote-to-Skip setting", { tone: "warning" });
    } finally {
      setTogglingVoteSkip(false);
    }
  };

  // Track search inside active Jam session
  useEffect(() => {
    if (!activeJamRoomCode) {
      setJamSearchResults([]);
      return;
    }
    const q = jamSearchQuery.trim();
    if (!q) {
      setJamSearchResults(tracks.slice(0, 8).map(trackToJamRef));
      return;
    }

    let cancelled = false;
    setSearchingJam(true);
    const timer = setTimeout(() => {
      void searchJamTracks(q)
        .then((res) => {
          if (!cancelled) setJamSearchResults(res);
        })
        .finally(() => {
          if (!cancelled) setSearchingJam(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [jamSearchQuery, activeJamRoomCode, searchJamTracks, tracks]);

  // Favorite tracks for 1-click quick-add
  const favoriteTracks = useMemo(() => {
    const starred = tracks.filter((t) => t.starred);
    return (starred.length > 0 ? starred : tracks).slice(0, 12);
  }, [tracks]);

  // Seed track for AudioMuse-AI sonic fingerprint picks:
  // prefers most recently added track in the Jam queue, then current Jam track, then local currentTrack
  const museSeedTrack = useMemo(() => {
    const lastQueued = jamSession?.queue[jamSession.queue.length - 1];
    const seedId = lastQueued?.trackId ?? jamSession?.currentTrack?.trackId ?? currentTrack?.id;
    if (!seedId) return tracks[0] ?? null;
    return tracks.find((t) => t.id === seedId) ?? currentTrack ?? tracks[0] ?? null;
  }, [jamSession?.queue, jamSession?.currentTrack?.trackId, currentTrack, tracks]);

  useEffect(() => {
    if (!activeJamRoomCode || !museSeedTrack || tracks.length === 0) {
      setMusePicks([]);
      return;
    }
    let cancelled = false;
    setMuseLoading(true);
    setMuseSeedLabel(`${museSeedTrack.title} — ${museSeedTrack.artist}`);

    const authHeaders = companionAuthHeaders(serverConfig);

    const inJamIds = new Set<string>([
      museSeedTrack.id,
      ...(jamSession?.currentTrack ? [jamSession.currentTrack.trackId] : []),
      ...(jamSession?.queue.map((q) => q.trackId) ?? []),
    ]);

    void generateTunableRadio(
      museSeedTrack,
      "Blend",
      tracks,
      companionUrl,
      companionConnected,
      authHeaders
    )
      .then((res) => {
        if (cancelled) return;
        const filtered = res.tracks.filter((t) => !inJamIds.has(t.id)).slice(0, 10);
        setMusePicks(filtered);
      })
      .catch(() => {
        if (!cancelled) setMusePicks([]);
      })
      .finally(() => {
        if (!cancelled) setMuseLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeJamRoomCode,
    museSeedTrack?.id,
    museRefreshTick,
    companionUrl,
    companionConnected,
    serverConfig.username,
    serverConfig.password,
    tracks.length,
  ]);

  const activeDevice = useMemo(
    () => devices.find((d) => Boolean(d.isActive ?? d.active)) ?? null,
    [devices]
  );
  const activeDeviceId = activeDevice
    ? (activeDevice.deviceId ?? activeDevice.id ?? localDeviceId)
    : localDeviceId;
  const controllingRemote =
    Boolean(activeDevice) && activeDeviceId !== localDeviceId;

  const isJamHost = jamRole === "host";
  const canAddToJam =
    Boolean(jamSession) &&
    (isJamHost ||
      (!jamSession!.queueLocked && jamSession!.permissions.guestCanAdd));
  const canVoteInJam =
    Boolean(jamSession) &&
    (isJamHost || jamSession!.permissions.guestCanVote);
  const canReorderInJam =
    Boolean(jamSession) &&
    (isJamHost ||
      (!jamSession!.queueLocked && jamSession!.permissions.guestCanReorder));
  const canControlJamPlayback =
    Boolean(jamSession) &&
    (isJamHost || jamSession!.permissions.guestCanControlPlayback);

  const shareableGuestUrl = useMemo(() => {
    if (!jamSession) return "";
    const winOrigin =
      typeof window !== "undefined" ? window.location.origin.replace(/\/+$/, "") : "";
    const trimmedCompanion = companionUrl?.trim() ?? "";
    const normalizedCompanion =
      trimmedCompanion && trimmedCompanion !== "same-origin"
        ? trimmedCompanion.replace(/\/+$/, "")
        : "";
    const isLocalWin = (() => {
      try {
        const u = new URL(winOrigin);
        return (
          u.protocol === "tauri:" ||
          u.protocol === "file:" ||
          u.hostname === "localhost" ||
          u.hostname === "127.0.0.1" ||
          u.hostname === "::1" ||
          u.hostname === "tauri.localhost"
        );
      } catch {
        return true;
      }
    })();
    const origin =
      normalizedCompanion && (!winOrigin || isLocalWin)
        ? normalizedCompanion
        : winOrigin || normalizedCompanion || "http://localhost:5173";
    const path =
      jamInvitePath ||
      `/jam/${encodeURIComponent(jamSession.roomCode)}${
        jamGuestToken ? `?token=${encodeURIComponent(jamGuestToken)}` : ""
      }`;
    const url = new URL(path, origin);
    if (normalizedCompanion && normalizedCompanion !== origin) {
      url.searchParams.set("companion", normalizedCompanion);
    }
    return url.toString();
  }, [jamSession, jamInvitePath, jamGuestToken, companionUrl]);

  const handleAddPlaylistToJam = async (pl: PlaylistSummary) => {
    if (!canAddToJam || addingCollectionId) return;
    setAddingCollectionId(pl.id);
    try {
      let list = tracks.filter((t) => pl.trackIds?.includes(t.id));
      const client = getActiveSubsonicClient();
      if (client) {
        const fetched = await client.getPlaylistTracks(pl.id).catch(() => [] as Track[]);
        if (fetched.length > 0) list = fetched;
      }
      const count = jamAddTracksBatch(list);
      if (count > 0) {
        notify(`Added ${count} tracks from "${pl.name}" to Jam`, { tone: "success" });
      }
    } finally {
      setAddingCollectionId(null);
    }
  };

  const handleAddAlbumToJam = async (alb: Album) => {
    if (!canAddToJam || addingCollectionId) return;
    setAddingCollectionId(alb.id);
    try {
      let list = tracks.filter((t) => t.albumId === alb.id || t.album === alb.name);
      const client = getActiveSubsonicClient();
      if (client && list.length < Math.max(1, alb.songCount)) {
        const fetched = await client.getAlbumTracks(alb.id).catch(() => [] as Track[]);
        if (fetched.length > 0) list = fetched;
      }
      const count = jamAddTracksBatch(list);
      if (count > 0) {
        notify(`Added ${count} tracks from "${alb.name}" to Jam`, { tone: "success" });
      }
    } finally {
      setAddingCollectionId(null);
    }
  };

  const handleStartJam = async (partyRemoteOnly: boolean) => {
    const created = await createJamSession(partyRemoteOnly);
    if (!created) return;
    // Auto-populate up to 5 upcoming tracks from current queue into the new Jam
    const upcoming = queue.slice(queueIndex + 1, queueIndex + 6);
    for (const tr of upcoming) {
      if (tr.source !== "local_private") {
        jamAddToQueue(tr);
      }
    }
  };

  const handleCopyInviteLink = async () => {
    if (!shareableGuestUrl) return;
    try {
      await navigator.clipboard.writeText(shareableGuestUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleManualProtocolChange = (next: CastProtocol) => {
    setManualProtocol(next);
    if (!manualPortEdited) {
      const defaultPort =
        next === "dlna"
          ? "8200"
          : next === "sonos"
            ? "1400"
            : next === "airplay"
              ? "7000"
              : "8009";
      setManualPort(defaultPort);
    }
  };

  const handleAddManualCast = async (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validateManualCastTarget({
      name: manualName,
      protocol: manualProtocol,
      host: manualHost,
      port: manualPort.trim() ? Number(manualPort) : undefined,
    });
    if (!validation.ok) {
      setManualValidationError(validation.error);
      return;
    }
    setManualValidationError(null);
    const created = await addManualCastTarget({
      ...validation.normalized,
      name:
        validation.normalized.name?.trim() ||
        `${validation.normalized.protocol.toUpperCase()} (${validation.normalized.host})`,
    });
    if (created) {
      setManualName("");
      setManualHost("");
      setManualPortEdited(false);
    }
  };

  const handleJoinByCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinCode.trim()) return;
    await joinJamSession(
      joinCode.trim(),
      serverConfig.username || "Gamify User",
      routeParams.token
    );
  };

  const renderDeviceIcon = (platform?: string) => {
    const p = (platform ?? "").toLowerCase();
    if (p.includes("android") || p.includes("ios") || p.includes("mobile")) {
      return <Smartphone className="h-3.5 w-3.5" />;
    }
    if (p.includes("speaker") || p.includes("cast") || p.includes("dlna")) {
      return <Speaker className="h-3.5 w-3.5" />;
    }
    return <Laptop className="h-3.5 w-3.5" />;
  };

  const activeJamCoverUrl = useMemo(() => {
    if (!jamSession?.currentTrack?.coverUrl) return currentTrack?.coverArtUrl;
    return resolveJamMediaUrl(
      companionUrl || (typeof window !== "undefined" ? window.location.origin : ""),
      jamSession.currentTrack.coverUrl,
      jamHostToken || jamParticipantToken || jamGuestToken
    );
  }, [
    jamSession?.currentTrack?.coverUrl,
    currentTrack?.coverArtUrl,
    companionUrl,
    jamHostToken,
    jamParticipantToken,
    jamGuestToken,
  ]);

  const showManualForm = castAdvancedOpen;
  const upcomingQueueCount = Math.min(5, Math.max(0, queue.length - queueIndex - 1));

  return (
    <div className="mx-auto w-full max-w-5xl min-w-0 space-y-4 pb-10">
      {/* Slim Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-bold tracking-tight text-white">Connect &amp; Jam</h1>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
              wsStatus === "connected"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                : wsStatus === "connecting"
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-400"
                  : "border-white/10 bg-white/[0.04] text-zinc-400"
            }`}
          >
            {wsStatus === "connected" ? (
              <Wifi className="h-3 w-3" />
            ) : (
              <WifiOff className="h-3 w-3" />
            )}
            {wsStatus === "connected"
              ? `Live · ${clockOffsetMs >= 0 ? "+" : ""}${clockOffsetMs}ms`
              : wsStatus}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {companionUrl && wsStatus !== "connected" && (
            <button
              type="button"
              onClick={() => connectRealtime()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-3 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reconnect
            </button>
          )}
          <button
            type="button"
            onClick={() => setServerModalOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-3 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.09] hover:text-white"
          >
            <Server className="h-3.5 w-3.5" />
            Server
          </button>
        </div>
      </div>

      {/* Standalone Mode Banner */}
      {!companionUrl && (
        <div className="glass-panel flex flex-col gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/[0.05] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <h2 className="text-xs font-semibold text-amber-300">
                Standalone Mode — Gamify Link not configured
              </h2>
              <p className="mt-0.5 text-[11px] text-zinc-400">
                Link your Gamify Link sidecar to unlock live device handoff, Cast speakers,
                and real-time Jamify sessions.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setServerModalOpen(true)}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-violet-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-violet-500"
          >
            <Server className="h-3.5 w-3.5" />
            Configure Gamify Link
          </button>
        </div>
      )}

      {wsError && (
        <div
          role="alert"
          className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-300"
        >
          {wsError}
        </div>
      )}

      {/* ===================================================================== */}
      {/* BENTO ROW 1: HERO JAMIFY CARD                                         */}
      {/* ===================================================================== */}
      <section className="@container glass-panel relative overflow-hidden rounded-2xl border border-white/[0.08] p-5 sm:p-6">
        {/* Subtle Theme-Safe Cover-Art Ambient Glow */}
        {activeJamCoverUrl && (
          <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden" aria-hidden="true">
            <img
              src={activeJamCoverUrl}
              alt=""
              className="emify-ambient-img h-full w-full scale-125 object-cover opacity-[0.14] blur-[88px] saturate-150"
            />
            <div className="emify-ambient-scrim absolute inset-0 bg-gradient-to-b from-[#0b0c12]/45 via-[#0b0c12]/70 to-[#0b0c12]/90" />
          </div>
        )}

        <div className="relative z-10 space-y-5">
          {/* Jamify Hero Header */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/25">
                <Users className="h-4 w-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold text-white">Jamify Session</h2>
                  {jamSession && (
                    <span className="rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                      {jamSession.partyRemoteOnly
                        ? "Party Remote Active"
                        : "Synced Jam Live"}
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-400">
                  {jamSession
                    ? `${jamSession.participants.length} listening · Room ${jamSession.roomCode}`
                    : "Listen together in sync or turn phones into a shared party queue"}
                </p>
              </div>
            </div>

            {jamSession && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-lg border border-white/10 bg-black/25 px-2.5 py-1 font-mono text-xs font-bold tracking-wider text-violet-300">
                  {jamSession.roomCode}
                </span>
                <button
                  type="button"
                  onClick={() => setShowInviteCard((v) => !v)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/[0.06] px-2.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12]"
                >
                  <QrCode className="h-3 w-3 text-violet-300" />
                  Invite
                </button>
                {isJamHost ? (
                  <button
                    type="button"
                    onClick={() => void endJamSession()}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/15 px-2.5 text-[11px] font-semibold text-rose-300 transition hover:bg-rose-500/25"
                  >
                    End Jam
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => leaveJamSession()}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/[0.06] px-2.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12]"
                  >
                    Leave Jam
                  </button>
                )}
              </div>
            )}
          </div>

          {jamError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
            >
              <span>{jamError}</span>
              <button
                type="button"
                onClick={clearJamError}
                className="text-[11px] font-semibold underline"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* IDLE STATE: Clean 2-Column Split (Start a Jam | Join an Existing Jam) */}
          {!jamSession ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-12 md:items-stretch">
              {/* Left: Start a Jam */}
              <div className="flex min-w-0 flex-col justify-between gap-3.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-4 md:col-span-7">
                <div className="space-y-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Start a Jam
                  </div>
                  {currentTrack ? (
                    <div className="flex items-center gap-3 rounded-xl border border-white/[0.07] bg-black/25 p-2.5">
                      {currentTrack.coverArtUrl ? (
                        <img
                          src={currentTrack.coverArtUrl}
                          alt={currentTrack.title}
                          className="h-12 w-12 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                        />
                      ) : (
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
                          <Disc3 className="h-5 w-5 text-zinc-500" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-400">
                          Ready to Jam with
                        </div>
                        <div className="truncate text-sm font-semibold text-white">
                          {currentTrack.title}
                        </div>
                        <div className="truncate text-xs text-zinc-400">
                          {currentTrack.artist}
                          {upcomingQueueCount > 0
                            ? ` · +${upcomingQueueCount} in queue`
                            : ""}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-zinc-400">
                      Start a live synchronized listening room or a collaborative Party Remote queue right away.
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleStartJam(false)}
                    className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-5 text-xs font-semibold text-black shadow-md shadow-black/15 transition hover:scale-[1.01] hover:bg-zinc-100"
                  >
                    <Radio className="h-3.5 w-3.5" />
                    Start Synced Jam
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStartJam(true)}
                    className="inline-flex h-9 items-center gap-2 rounded-full border border-violet-400/35 bg-violet-500/15 px-4 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25"
                  >
                    <Speaker className="h-3.5 w-3.5" />
                    Start Party Remote
                  </button>
                </div>
              </div>

              {/* Right: Join an Existing Jam */}
              <form
                onSubmit={(e) => void handleJoinByCode(e)}
                className="flex min-w-0 flex-col justify-between gap-3.5 rounded-xl border border-white/[0.07] bg-white/[0.03] p-4 md:col-span-5"
              >
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Join an Existing Jam
                  </div>
                  <p className="text-xs text-zinc-400">
                    Enter a friend&apos;s room code to sync playback or add tracks to their queue.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                    placeholder="GAMIFY-7K2M"
                    aria-label="Join room code"
                    className="h-9 min-w-0 flex-1 rounded-full border border-white/10 bg-black/25 px-3.5 font-mono text-xs uppercase tracking-wider text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60"
                  />
                  <button
                    type="submit"
                    className="inline-flex h-9 shrink-0 items-center justify-center rounded-full bg-violet-600 px-5 text-xs font-semibold text-white transition hover:bg-violet-500"
                  >
                    Join
                  </button>
                </div>
              </form>
            </div>
          ) : (
            /* ACTIVE JAM STATE */
            <div className="space-y-5">
              {/* Collapsible Invite + QR + Host Controls Strip */}
              {showInviteCard && (
                <div className="grid grid-cols-1 gap-4 rounded-2xl border border-white/[0.08] bg-black/25 p-4 @2xl:grid-cols-12 @2xl:items-center">
                  <div className="flex min-w-0 flex-wrap items-center gap-4 @2xl:col-span-7 sm:flex-nowrap">
                    <div className="shrink-0 rounded-xl bg-white p-2 shadow-lg">
                      <QrCodeSvg
                        value={shareableGuestUrl}
                        size={92}
                        label={`Invite QR code for Jam room ${jamSession.roomCode}`}
                      />
                    </div>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="text-xs font-semibold text-white">
                        Invite Friends (No Account Needed)
                      </div>
                      <div className="truncate font-mono text-[11px] text-zinc-400">
                        {shareableGuestUrl}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleCopyInviteLink()}
                          className="inline-flex h-7 items-center gap-1.5 rounded-full bg-violet-600 px-3 text-[11px] font-semibold text-white transition hover:bg-violet-500"
                        >
                          {copiedLink ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {copiedLink ? "Copied!" : "Copy Guest Link"}
                        </button>
                        {isJamHost && (
                          <button
                            type="button"
                            onClick={() => void rotateJamInvite()}
                            className="inline-flex h-7 items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.12]"
                          >
                            <RefreshCw className="h-3 w-3" />
                            Rotate Invite
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Host Permission Chips */}
                  {isJamHost && (
                    <div className="flex min-w-0 flex-wrap gap-1.5 border-t border-white/[0.06] pt-3 @2xl:col-span-5 @2xl:justify-end @2xl:border-l @2xl:border-t-0 @2xl:pl-4 @2xl:pt-0">
                      <button
                        type="button"
                        onClick={() => jamLockQueue(!jamSession.queueLocked)}
                        className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition ${
                          jamSession.queueLocked
                            ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                            : "border-white/10 bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1]"
                        }`}
                      >
                        {jamSession.queueLocked ? (
                          <Lock className="h-3 w-3" />
                        ) : (
                          <Unlock className="h-3 w-3" />
                        )}
                        {jamSession.queueLocked ? "Queue Locked" : "Lock Queue"}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          jamUpdatePermissions({
                            guestCanAdd: !jamSession.permissions.guestCanAdd,
                          })
                        }
                        className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[11px] font-medium transition ${
                          jamSession.permissions.guestCanAdd
                            ? "border-violet-400/35 bg-violet-500/15 text-violet-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400"
                        }`}
                      >
                        Guests can add
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          jamUpdatePermissions({
                            guestCanVote: !jamSession.permissions.guestCanVote,
                          })
                        }
                        className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[11px] font-medium transition ${
                          jamSession.permissions.guestCanVote
                            ? "border-violet-400/35 bg-violet-500/15 text-violet-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400"
                        }`}
                      >
                        Guests can vote
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          jamUpdatePermissions({
                            guestCanReorder: !jamSession.permissions.guestCanReorder,
                          })
                        }
                        className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[11px] font-medium transition ${
                          jamSession.permissions.guestCanReorder
                            ? "border-violet-400/35 bg-violet-500/15 text-violet-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400"
                        }`}
                      >
                        Guests can reorder
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          jamUpdatePermissions({
                            guestCanControlPlayback:
                              !jamSession.permissions.guestCanControlPlayback,
                          })
                        }
                        className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[11px] font-medium transition ${
                          jamSession.permissions.guestCanControlPlayback
                            ? "border-violet-400/35 bg-violet-500/15 text-violet-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400"
                        }`}
                      >
                        Guests can play/skip
                      </button>
                      {!IS_GAMIFY_LITE && (
                        <button
                          type="button"
                          data-testid="jam-host-vote-skip-toggle"
                          disabled={togglingVoteSkip}
                          onClick={() => void handleToggleVoteSkipConfig()}
                          className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[11px] font-medium transition disabled:opacity-50 ${
                            voteSkipEnabled
                              ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                              : "border-white/10 bg-white/[0.04] text-zinc-400"
                          }`}
                        >
                          50% Vote-to-Skip: {voteSkipEnabled ? "On" : "Off"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Active Jam Now Playing Strip + Participant Chips */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                {jamSession.currentTrack ? (
                  <div className="flex min-w-0 items-center gap-3">
                    {activeJamCoverUrl ? (
                      <img
                        src={activeJamCoverUrl}
                        alt={jamSession.currentTrack.title}
                        className="h-12 w-12 shrink-0 rounded-xl object-cover shadow-lg ring-1 ring-white/15"
                      />
                    ) : (
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-white/[0.06]">
                        <Disc3 className="h-5 w-5 text-zinc-500" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-sm font-bold text-white">
                        {jamSession.currentTrack.title}
                      </div>
                      <div className="truncate text-xs text-zinc-400">
                        {jamSession.currentTrack.artist}
                      </div>
                    </div>
                    {canControlJamPlayback && (
                      <div className="ml-2 flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            jamPlaybackCommand(jamSession.isPlaying ? "pause" : "play")
                          }
                          aria-label={jamSession.isPlaying ? "Pause Jam" : "Play Jam"}
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-black transition hover:bg-zinc-200"
                        >
                          {jamSession.isPlaying ? (
                            <Pause className="h-3.5 w-3.5 fill-current" />
                          ) : (
                            <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => jamPlaybackCommand("next")}
                          aria-label="Skip Jam track"
                          className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-zinc-200 transition hover:bg-white/[0.14]"
                        >
                          <SkipForward className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                    {canVoteInJam && (IS_GAMIFY_LITE || voteSkipEnabled) && (() => {
                      const skipVoters = jamSession.skipVoterIds ?? [];
                      const needed = IS_GAMIFY_LITE
                        ? Math.floor(jamSession.participants.length / 2) + 1
                        : computeVoteSkipThreshold(jamSession.participants.length);
                      const pid = jamParticipantId || localDeviceId;
                      const votedSkip = skipVoters.includes(pid);
                      return (
                        <button
                          type="button"
                          onClick={() => jamVoteSkip()}
                          className={`ml-1 inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition ${
                            votedSkip || skipVoters.length > 0
                              ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                              : "border-white/10 bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1]"
                          }`}
                        >
                          <SkipForward className="h-3 w-3" />
                          <span>
                            Vote Skip ({skipVoters.length}/{needed})
                          </span>
                        </button>
                      );
                    })()}
                  </div>
                ) : (
                  <div className="flex min-w-0 items-center gap-3">
                    {canControlJamPlayback && jamSession.queue.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => jamPlaybackCommand("next")}
                        className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-4 text-xs font-semibold text-black shadow-lg shadow-white/10 transition hover:scale-[1.02] hover:bg-zinc-100"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        Start Playing · {jamSession.queue[0].title}
                      </button>
                    ) : (
                      <span className="text-xs text-zinc-400">
                        Nothing playing yet — add a track to start the Jam
                      </span>
                    )}
                  </div>
                )}

                {/* Live Participant Avatars / Chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {jamSession.participants.map((p) => {
                    const initial = (p.displayName || "G").charAt(0).toUpperCase();
                    const isSelf = p.participantId === jamParticipantId;
                    return (
                      <span
                        key={p.participantId}
                        className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.05] py-0.5 pl-1 pr-2.5 text-[11px] text-zinc-200"
                      >
                        <span
                          className={`flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold ${
                            p.isHost
                              ? "bg-violet-500 text-white"
                              : "bg-white/15 text-zinc-200"
                          }`}
                        >
                          {initial}
                        </span>
                        <span className="max-w-[100px] truncate">{p.displayName}</span>
                        {p.isHost && (
                          <span className="text-[9px] font-semibold uppercase text-violet-300">
                            Host
                          </span>
                        )}
                        {isJamHost && !p.isHost && !isSelf && (
                          <button
                            type="button"
                            onClick={() => jamKickParticipant(p.participantId)}
                            aria-label={`Kick ${p.displayName}`}
                            title={`Kick ${p.displayName}`}
                            className="ml-0.5 rounded-full p-0.5 text-zinc-400 transition hover:bg-rose-500/20 hover:text-rose-300"
                          >
                            <UserX className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
                {/* Live Jam Reactions & 1-Click Export to Playlist */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(["🔥", "❤️", "🙌", "🤯", "🕺", "🎵"] as const).map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => sendJamReaction(emoji)}
                        aria-label={`React with ${emoji}`}
                        className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] text-sm transition hover:scale-110 hover:border-violet-400/40 hover:bg-violet-500/20 active:scale-95"
                      >
                        {emoji}
                      </button>
                    ))}
                    {jamReactions.slice(-4).map((rx) => {
                      const pulse = IS_GAMIFY_LITE
                        ? 1
                        : computeBeatPulseScale(jamSession.positionMs + (Date.now() - jamSession.anchorServerTsMs));
                      return (
                        <span
                          key={rx.id}
                          style={IS_GAMIFY_LITE ? undefined : { transform: `scale(${pulse})` }}
                          className="animate-view-enter inline-flex items-center gap-1 rounded-full bg-violet-500/20 px-2 py-0.5 text-[11px] text-violet-100 ring-1 ring-violet-400/30 transition-transform duration-150"
                        >
                          <span>{rx.emoji}</span>
                          <span className="max-w-[80px] truncate text-[10px] text-violet-200">
                            {rx.displayName || "Listener"}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    disabled={!jamSession.currentTrack && jamSession.queue.length === 0}
                    onClick={() => {
                      const ids = [
                        ...(jamSession.currentTrack ? [jamSession.currentTrack.trackId] : []),
                        ...jamSession.queue.map((q) => q.trackId),
                      ];
                      void exportJamTracksToPlaylist(
                        `Jam ${jamSession.roomCode}`,
                        ids
                      );
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.05] px-3 text-[11px] font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white disabled:opacity-40"
                  >
                    Export Queue to Playlist
                  </button>
                </div>
              </div>

              {/* Two-Column Active Jam Workspace: Queue (Left) + Quick-Add with MuseAI/Favorites/Search (Right) */}
              <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-12">
                {/* Collaborative Queue */}
                <div className="min-w-0 space-y-2.5 rounded-2xl border border-white/[0.07] bg-black/25 p-4 @3xl:col-span-7">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Up Next ({jamSession.queue.length})
                    </h3>
                    {isJamHost && (
                      <button
                        type="button"
                        onClick={() => toggleJamInfiniteQueue()}
                        title={
                          jamInfiniteQueue
                            ? "Infinite Jam Queue ON — auto-adds AudioMuse-AI matches when ≤3 tracks remain"
                            : "Enable Infinite Jam Queue"
                        }
                        aria-pressed={jamInfiniteQueue}
                        className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[10px] font-semibold transition ${
                          jamInfiniteQueue
                            ? "border-violet-400/50 bg-violet-500/20 text-violet-200"
                            : "border-white/10 bg-white/[0.04] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-200"
                        }`}
                      >
                        <InfinityIcon className="h-3 w-3" />
                        Infinite
                      </button>
                    )}
                  </div>

                  {jamSession.queue.length === 0 ? (
                    <div className="py-10 text-center text-xs text-zinc-500">
                      Queue is empty — add tracks from MuseAI Picks, Favorites, or Search.
                    </div>
                  ) : (
                    <div className="max-h-[340px] space-y-1.5 overflow-y-auto pr-1">
                      {jamSession.queue.map((item, idx) => {
                        const cover = item.coverUrl
                          ? resolveJamMediaUrl(
                              companionUrl ||
                                (typeof window !== "undefined" ? window.location.origin : ""),
                              item.coverUrl,
                              jamHostToken || jamParticipantToken || jamGuestToken
                            )
                          : undefined;
                        const voted = jamParticipantId
                          ? item.voterIds.includes(jamParticipantId)
                          : false;
                        return (
                          <div
                            key={item.itemId}
                            className="flex items-center gap-2.5 rounded-xl border border-white/[0.05] bg-white/[0.03] px-2.5 py-2 transition hover:bg-white/[0.06]"
                          >
                            {cover ? (
                              <img
                                src={cover}
                                alt={item.title}
                                className="h-9 w-9 shrink-0 rounded-lg object-cover"
                              />
                            ) : (
                              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
                                <Disc3 className="h-4 w-4 text-zinc-500" />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold text-white">
                                {item.title}
                              </div>
                              <div className="truncate text-[11px] text-zinc-400">
                                {item.artist} · {formatDuration(item.durationSec)}
                                {item.addedBy ? ` · by ${item.addedBy}` : ""}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {canVoteInJam && (
                                <button
                                  type="button"
                                  aria-label={`Vote for ${item.title}`}
                                  onClick={() => jamVoteTrack(item.itemId)}
                                  className={`inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition ${
                                    voted
                                      ? "bg-violet-500/25 text-violet-200"
                                      : "bg-white/[0.06] text-zinc-300 hover:bg-white/[0.12]"
                                  }`}
                                >
                                  <ThumbsUp className="h-3 w-3" />
                                  {item.votes}
                                </button>
                              )}
                              {canReorderInJam && idx > 0 && (
                                <button
                                  type="button"
                                  aria-label={`Move up ${item.title}`}
                                  onClick={() => jamReorderQueue(idx, idx - 1)}
                                  className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                                >
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {canReorderInJam && idx < jamSession.queue.length - 1 && (
                                <button
                                  type="button"
                                  aria-label={`Move down ${item.title}`}
                                  onClick={() => jamReorderQueue(idx, idx + 1)}
                                  className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                                >
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {isJamHost && (
                                <button
                                  type="button"
                                  aria-label={`Remove ${item.title}`}
                                  onClick={() => jamRemoveFromQueue(item.itemId)}
                                  className="rounded-lg p-1 text-zinc-400 hover:bg-rose-500/20 hover:text-rose-300"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Quick-Add Panel: MuseAI Picks | Favorites | Search */}
                <div className="min-w-0 space-y-3 rounded-2xl border border-white/[0.07] bg-black/25 p-4 @3xl:col-span-5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex rounded-lg bg-white/[0.06] p-0.5 text-[11px] font-medium">
                      <button
                        type="button"
                        onClick={() => setQuickAddTab("museai")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition ${
                          quickAddTab === "museai"
                            ? "bg-violet-500/30 text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <Sparkles className="h-3 w-3" />
                        MuseAI
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickAddTab("favorites")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition ${
                          quickAddTab === "favorites"
                            ? "bg-violet-500/30 text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <Heart className="h-3 w-3" />
                        Favs
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickAddTab("library")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition ${
                          quickAddTab === "library"
                            ? "bg-violet-500/30 text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <ListMusic className="h-3 w-3" />
                        Library
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickAddTab("search")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition ${
                          quickAddTab === "search"
                            ? "bg-violet-500/30 text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        <Search className="h-3 w-3" />
                        Search
                      </button>
                    </div>

                    {quickAddTab === "museai" && (
                      <button
                        type="button"
                        onClick={() => setMuseRefreshTick((n) => n + 1)}
                        disabled={museLoading}
                        title="Refresh AudioMuse-AI matches"
                        className="rounded-md p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${museLoading ? "animate-spin" : ""}`} />
                      </button>
                    )}
                  </div>

                  {quickAddTab === "museai" && (
                    <div className="space-y-2">
                      {museSeedLabel && (
                        <p className="truncate text-[11px] text-zinc-400">
                          Sonic matches for <span className="text-violet-300">{museSeedLabel}</span>
                        </p>
                      )}
                      {museLoading ? (
                        <div className="py-8 text-center text-xs text-zinc-400">
                          Analyzing AudioMuse-AI fingerprints…
                        </div>
                      ) : musePicks.length === 0 ? (
                        <div className="py-8 text-center text-xs text-zinc-500">
                          Add a track to get AudioMuse-AI fingerprint recommendations.
                        </div>
                      ) : (
                        <div className="max-h-[290px] space-y-1 overflow-y-auto pr-1">
                          {musePicks.map((tr) => (
                            <div
                              key={`muse-${tr.id}`}
                              className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.06]"
                            >
                              {tr.coverArtUrl ? (
                                <img
                                  src={tr.coverArtUrl}
                                  alt={tr.title}
                                  className="h-8 w-8 shrink-0 rounded object-cover"
                                />
                              ) : (
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-white/[0.06]">
                                  <Disc3 className="h-3.5 w-3.5 text-zinc-500" />
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-zinc-100">
                                  {tr.title}
                                </div>
                                <div className="truncate text-[10px] text-zinc-400">
                                  {tr.artist}
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={!canAddToJam}
                                onClick={() => jamAddToQueue(tr)}
                                aria-label={`Add ${tr.title} to Jam`}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white disabled:opacity-40"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {quickAddTab === "favorites" && (
                    <div className="max-h-[300px] space-y-1 overflow-y-auto pr-1">
                      {favoriteTracks.map((tr) => (
                        <div
                          key={`fav-${tr.id}`}
                          className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.06]"
                        >
                          {tr.coverArtUrl ? (
                            <img
                              src={tr.coverArtUrl}
                              alt={tr.title}
                              className="h-8 w-8 shrink-0 rounded object-cover"
                            />
                          ) : (
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-white/[0.06]">
                              <Disc3 className="h-3.5 w-3.5 text-zinc-500" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-zinc-100">
                              {tr.title}
                            </div>
                            <div className="truncate text-[10px] text-zinc-400">
                              {tr.artist}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={!canAddToJam}
                            onClick={() => jamAddToQueue(tr)}
                            aria-label={`Add ${tr.title} to Jam`}
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white disabled:opacity-40"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {quickAddTab === "library" && (
                    <div className="space-y-2">
                      <div className="flex items-center gap-1.5">
                        <div className="flex rounded-md bg-white/[0.06] p-0.5 text-[10px] font-semibold">
                          <button
                            type="button"
                            onClick={() => setLibrarySubTab("playlists")}
                            className={`rounded px-2 py-0.5 transition ${
                              librarySubTab === "playlists"
                                ? "bg-white/15 text-white"
                                : "text-zinc-400 hover:text-zinc-200"
                            }`}
                          >
                            Playlists ({playlists.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setLibrarySubTab("albums")}
                            className={`rounded px-2 py-0.5 transition ${
                              librarySubTab === "albums"
                                ? "bg-white/15 text-white"
                                : "text-zinc-400 hover:text-zinc-200"
                            }`}
                          >
                            Albums ({albums.length})
                          </button>
                        </div>
                        <input
                          type="text"
                          value={libraryFilter}
                          onChange={(e) => setLibraryFilter(e.target.value)}
                          placeholder={`Filter ${librarySubTab}…`}
                          className="h-7 min-w-0 flex-1 rounded-md border border-white/10 bg-black/30 px-2 text-[11px] text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
                        />
                      </div>

                      <div className="max-h-[260px] space-y-1 overflow-y-auto pr-1">
                        {librarySubTab === "playlists"
                          ? playlists
                              .filter(
                                (p) =>
                                  !libraryFilter.trim() ||
                                  p.name
                                    .toLowerCase()
                                    .includes(libraryFilter.trim().toLowerCase())
                              )
                              .slice(0, 30)
                              .map((pl) => (
                                <div
                                  key={`jam-pl-${pl.id}`}
                                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.06]"
                                >
                                  {pl.coverArtUrl ? (
                                    <img
                                      src={pl.coverArtUrl}
                                      alt={pl.name}
                                      className="h-8 w-8 shrink-0 rounded object-cover"
                                    />
                                  ) : (
                                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-white/[0.06]">
                                      <ListMusic className="h-3.5 w-3.5 text-zinc-500" />
                                    </div>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-xs font-medium text-zinc-100">
                                      {pl.name}
                                    </div>
                                    <div className="truncate text-[10px] text-zinc-400">
                                      {pl.songCount} tracks
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={!canAddToJam || addingCollectionId === pl.id}
                                    onClick={() => void handleAddPlaylistToJam(pl)}
                                    aria-label={`Add playlist ${pl.name} to Jam`}
                                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white disabled:opacity-40"
                                  >
                                    <Plus className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              ))
                          : albums
                              .filter(
                                (a) =>
                                  !libraryFilter.trim() ||
                                  a.name
                                    .toLowerCase()
                                    .includes(libraryFilter.trim().toLowerCase()) ||
                                  a.artist
                                    .toLowerCase()
                                    .includes(libraryFilter.trim().toLowerCase())
                              )
                              .slice(0, 30)
                              .map((alb) => (
                                <div
                                  key={`jam-alb-${alb.id}`}
                                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.06]"
                                >
                                  {alb.coverArtUrl ? (
                                    <img
                                      src={alb.coverArtUrl}
                                      alt={alb.name}
                                      className="h-8 w-8 shrink-0 rounded object-cover"
                                    />
                                  ) : (
                                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-white/[0.06]">
                                      <Disc3 className="h-3.5 w-3.5 text-zinc-500" />
                                    </div>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-xs font-medium text-zinc-100">
                                      {alb.name}
                                    </div>
                                    <div className="truncate text-[10px] text-zinc-400">
                                      {alb.artist} · {alb.songCount} tracks
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={!canAddToJam || addingCollectionId === alb.id}
                                    onClick={() => void handleAddAlbumToJam(alb)}
                                    aria-label={`Add album ${alb.name} to Jam`}
                                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white disabled:opacity-40"
                                  >
                                    <Plus className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              ))}
                      </div>
                    </div>
                  )}

                  {quickAddTab === "search" && (
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                        <input
                          type="text"
                          value={jamSearchQuery}
                          onChange={(e) => setJamSearchQuery(e.target.value)}
                          placeholder="Search tracks…"
                          className="h-8 w-full rounded-lg border border-white/10 bg-black/30 pl-8 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
                        />
                      </div>
                      <div className="max-h-[260px] space-y-1 overflow-y-auto pr-1">
                        {searchingJam ? (
                          <div className="py-6 text-center text-xs text-zinc-400">
                            Searching…
                          </div>
                        ) : (
                          jamSearchResults.map((tr) => (
                            <div
                              key={`srch-${tr.trackId}`}
                              className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.06]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-zinc-100">
                                  {tr.title}
                                </div>
                                <div className="truncate text-[10px] text-zinc-400">
                                  {tr.artist}
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={!canAddToJam}
                                onClick={() => jamAddToQueue(tr)}
                                aria-label={`Add ${tr.title} to Jam`}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white disabled:opacity-40"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* ===================================================================== */}
      {/* BENTO ROW 2: BALANCED 2-COLUMN GRID (DEVICES + CAST & SPEAKERS)       */}
      {/* ===================================================================== */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* LEFT CARD: CONNECTED DEVICES */}
        <section className="glass-panel flex min-w-0 flex-col rounded-2xl border border-white/[0.08] p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-400/20">
                <Laptop className="h-4 w-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-bold text-white">Connected Devices</h2>
                  <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-400">
                    {devices.length}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-400">
                  Hand off playback or pull another device&apos;s queue here
                </p>
              </div>
            </div>
          </div>

          <div className="mt-4 flex-1 space-y-2.5">
            {devices.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3.5 py-5 text-center text-xs text-zinc-400">
                No other Gamify devices online yet. Open Gamify on another browser or phone to
                hand off playback.
              </div>
            ) : (
              <div className="space-y-2">
                {devices.map((dev) => {
                  const devId = dev.deviceId ?? dev.id ?? "";
                  const isActive = Boolean(dev.isActive ?? dev.active);
                  const isSelf = devId === localDeviceId;
                  const remoteSession = !isSelf ? remoteDeviceSessions[devId] : undefined;
                  return (
                    <div
                      key={devId}
                      className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 transition ${
                        isActive
                          ? "border-emerald-400/35 bg-emerald-500/[0.08]"
                          : "border-white/[0.07] bg-white/[0.03] hover:bg-white/[0.06]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => transferPlayback(devId)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-violet-300">
                          {renderDeviceIcon(dev.platform)}
                          <span
                            aria-hidden="true"
                            className="absolute -right-0.5 -top-0.5 flex h-2.5 w-2.5"
                          >
                            {isActive && (
                              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                            )}
                            <span
                              className={`relative inline-flex h-2.5 w-2.5 rounded-full ring-2 ring-[#0b0c12] ${
                                isActive ? "bg-emerald-400" : "bg-emerald-500/70"
                              }`}
                            />
                          </span>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-white">
                            {dev.name ?? "Gamify Device"}
                            {isSelf ? " (This device)" : ""}
                          </div>
                          <div className="truncate text-[11px] text-zinc-400">
                            {dev.platform ?? "Web"}
                            {isActive
                              ? " · Playing here"
                              : remoteSession?.snapshot?.title
                                ? ` · ${remoteSession.snapshot.title}`
                                : " · Online"}
                          </div>
                        </div>
                      </button>

                      <div className="shrink-0">
                        {isActive ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-[10px] font-semibold text-emerald-300">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                            Playing here
                          </span>
                        ) : remoteSession ? (
                          <button
                            type="button"
                            onClick={() => void copyRemoteQueueHere(devId)}
                            className="inline-flex h-7 items-center gap-1 rounded-full border border-violet-400/35 bg-violet-500/15 px-2.5 text-[10px] font-semibold text-violet-200 transition hover:bg-violet-500/25"
                          >
                            Copy Queue Here
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => transferPlayback(devId)}
                            className="inline-flex h-7 items-center rounded-full border border-white/10 bg-white/[0.05] px-2.5 text-[10px] font-medium text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
                          >
                            {isSelf ? "Play here" : "Transfer"}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Inline Remote Control Bar when controlling another device */}
            {controllingRemote && activeDevice && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-violet-500/25 bg-violet-500/[0.08] px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-300">
                    Controlling {activeDevice.name}
                  </div>
                  <div className="truncate text-xs font-medium text-white">
                    {remotePlaybackState?.title ?? currentTrack?.title ?? "Ready"}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Remote previous track"
                    onClick={() =>
                      sendRemoteCommand({ targetDeviceId: activeDeviceId, command: "prev" })
                    }
                    className="rounded-full bg-white/10 p-1.5 text-zinc-200 transition hover:bg-white/20"
                  >
                    <SkipBack className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Remote play or pause"
                    onClick={() =>
                      sendRemoteCommand({
                        targetDeviceId: activeDeviceId,
                        command: "toggle",
                      })
                    }
                    className="rounded-full bg-white p-1.5 text-black transition hover:bg-zinc-200"
                  >
                    {(remotePlaybackState?.isPlaying ?? isPlaying) ? (
                      <Pause className="h-3.5 w-3.5 fill-current" />
                    ) : (
                      <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label="Remote next track"
                    onClick={() =>
                      sendRemoteCommand({ targetDeviceId: activeDeviceId, command: "next" })
                    }
                    className="rounded-full bg-white/10 p-1.5 text-zinc-200 transition hover:bg-white/20"
                  >
                    <SkipForward className="h-3.5 w-3.5" />
                  </button>
                  <div className="ml-1.5 flex items-center gap-1.5">
                    <Volume2 className="h-3.5 w-3.5 text-zinc-400" />
                    <input
                      type="range"
                      aria-label="Remote device volume"
                      min={0}
                      max={100}
                      value={Math.round(
                        (remotePlaybackState?.volume ?? 0.8) <= 1
                          ? (remotePlaybackState?.volume ?? 0.8) * 100
                          : (remotePlaybackState?.volume ?? 80)
                      )}
                      onChange={(e) =>
                        sendRemoteCommand({
                          targetDeviceId: activeDeviceId,
                          command: "set_volume",
                          volume: Math.round(Number(e.target.value)),
                        })
                      }
                      className="h-1 w-16 cursor-pointer accent-violet-400"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* RIGHT CARD: CAST & SPEAKERS (Chromecast, DLNA, Sonos & AirPlay) */}
        <section className="glass-panel flex min-w-0 flex-col rounded-2xl border border-white/[0.08] p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/20">
                <Cast className="h-4 w-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-bold text-white">Cast &amp; Speakers</h2>
                  <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-400">
                    {castTargets.length}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-400">
                  Chromecast, DLNA, Sonos &amp; AirPlay receivers
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="Scan Cast Devices"
                onClick={() => void scanCastTargets()}
                disabled={castScanning}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.1] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${castScanning ? "animate-spin" : ""}`} />
                Scan
              </button>
              <button
                type="button"
                aria-expanded={castAdvancedOpen}
                onClick={() => setCastAdvancedOpen((v) => !v)}
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition ${
                  castAdvancedOpen
                    ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                    : "border-white/10 bg-white/[0.04] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-200"
                }`}
              >
                <SlidersHorizontal className="h-3 w-3" />
                Advanced
              </button>
            </div>
          </div>

          <div className="mt-4 flex-1 space-y-3">
            {castError && (
              <div
                role="alert"
                className="flex items-center justify-between rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
              >
                <span>{castError}</span>
                <button
                  type="button"
                  onClick={clearCastError}
                  className="text-[11px] font-semibold underline"
                >
                  Dismiss
                </button>
              </div>
            )}

            {formattedDiag && formattedDiag.severity === "warn" && (
              <div className="space-y-1 rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-3 py-2 text-[11px] text-amber-300/90">
                <div className="font-medium">{formattedDiag.summary}</div>
                {formattedDiag.hints.map((hint, idx) => (
                  <div key={idx} className="text-[10px] text-amber-300/75">
                    {hint}
                  </div>
                ))}
              </div>
            )}

            {castTargets.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3.5 py-5 text-center text-xs text-zinc-400">
                No Cast speakers discovered yet. Click <span className="font-medium text-zinc-200">Scan</span> or open{" "}
                <span className="font-medium text-zinc-200">Advanced</span> to add a speaker by IP.
              </div>
            ) : (
              <div className="space-y-2">
                {castTargets.map((target) => {
                  const isActive =
                    activeCastTargetId === target.targetId ||
                    target.status === "playing" ||
                    target.status === "paused";
                  const vol = castVolumes[target.targetId] ?? 80;
                  const proto = castProtocolBadge(target.protocol);
                  const locked = Boolean(target.pairingRequired);
                  return (
                    <div
                      key={target.targetId}
                      className={`flex flex-col gap-2 rounded-xl border px-3 py-2.5 text-xs transition ${
                        isActive
                          ? "border-violet-400/45 bg-violet-500/[0.12]"
                          : "border-white/[0.07] bg-white/[0.03]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-violet-300">
                            <Speaker className="h-3.5 w-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 font-semibold text-white">
                              <span className="truncate">{target.name}</span>
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${proto.className}`}
                              >
                                {proto.label}
                              </span>
                              {locked && (
                                <span
                                  title="Requires Apple AirPlay 2 / FairPlay pairing"
                                  className="inline-flex items-center gap-0.5 rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300"
                                >
                                  <Lock className="h-2.5 w-2.5" />
                                  Pairing Required
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-400">
                              {target.roomName && target.roomName !== target.name && (
                                <>
                                  <span>Room: {target.roomName}</span>
                                  <span>·</span>
                                </>
                              )}
                              {target.model && (
                                <>
                                  <span>{target.model}</span>
                                  <span>·</span>
                                </>
                              )}
                              <span>{target.status}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {target.status === "playing" ? (
                            <button
                              type="button"
                              aria-label={`Pause ${target.name}`}
                              onClick={() => void castControl(target.targetId, "pause")}
                              className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-white/25"
                            >
                              Pause
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={locked}
                              title={
                                locked
                                  ? "AirPlay 2 HAP/FairPlay pairing required — use system AirPlay output"
                                  : undefined
                              }
                              onClick={() => void castControl(target.targetId, "play")}
                              className="rounded-full bg-violet-600 px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              Cast
                            </button>
                          )}
                          {isActive && (
                            <button
                              type="button"
                              onClick={() => void castControl(target.targetId, "stop")}
                              className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] text-zinc-200 transition hover:bg-white/20"
                            >
                              <Square className="h-2.5 w-2.5 fill-current" />
                              Stop
                            </button>
                          )}
                        </div>
                      </div>

                      {isActive && (
                        <div className="flex items-center gap-2 border-t border-white/[0.06] pt-2">
                          <Volume2 className="h-3.5 w-3.5 text-zinc-400" />
                          <input
                            type="range"
                            aria-label={`Volume for ${target.name}`}
                            min={0}
                            max={100}
                            value={vol}
                            onChange={(e) => {
                              const next = Number(e.target.value);
                              setCastVolumes((prev) => ({
                                ...prev,
                                [target.targetId]: next,
                              }));
                              void castControl(target.targetId, "set_volume", {
                                volume: next / 100,
                                isUnitVolume: true,
                              });
                            }}
                            className="h-1 flex-1 cursor-pointer accent-violet-400"
                          />
                          <span className="w-7 text-right text-[10px] tabular-nums text-zinc-400">
                            {vol}%
                          </span>
                        </div>
                      )}

                      {locked && (
                        <div className="text-[10px] text-amber-300/80">
                          AirPlay 2 HAP/FairPlay locked — use system AirPlay output or an open AirPlay HTTP receiver.
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Collapsible Advanced: Manual Cast Target + Diagnostics (collapsed by default) */}
            {showManualForm && (
              <div className="space-y-3 rounded-xl border border-white/[0.07] bg-black/25 p-3.5">
                <form
                  onSubmit={(e) => void handleAddManualCast(e)}
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                >
                  <div>
                    <label
                      htmlFor="manual-cast-name"
                      className="mb-1 block text-[10px] font-medium text-zinc-400"
                    >
                      Target name
                    </label>
                    <input
                      id="manual-cast-name"
                      type="text"
                      value={manualName}
                      onChange={(e) => setManualName(e.target.value)}
                      placeholder="Living Room"
                      className="h-8 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="manual-cast-proto"
                      className="mb-1 block text-[10px] font-medium text-zinc-400"
                    >
                      Protocol
                    </label>
                    <select
                      id="manual-cast-proto"
                      value={manualProtocol}
                      onChange={(e) =>
                        handleManualProtocolChange(e.target.value as CastProtocol)
                      }
                      className="h-8 w-full rounded-lg border border-white/10 bg-[#14151e] px-2 text-xs text-white outline-none"
                    >
                      <option value="chromecast">Chromecast</option>
                      <option value="dlna">DLNA</option>
                      <option value="sonos">Sonos</option>
                      <option value="airplay">AirPlay</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="manual-cast-host"
                      className="mb-1 block text-[10px] font-medium text-zinc-400"
                    >
                      Host / IP
                    </label>
                    <input
                      id="manual-cast-host"
                      type="text"
                      value={manualHost}
                      onChange={(e) => setManualHost(e.target.value)}
                      placeholder="192.168.0.50"
                      className="h-8 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="manual-cast-port"
                      className="mb-1 block text-[10px] font-medium text-zinc-400"
                    >
                      Port
                    </label>
                    <input
                      id="manual-cast-port"
                      type="text"
                      value={manualPort}
                      onChange={(e) => {
                        setManualPortEdited(true);
                        setManualPort(e.target.value);
                      }}
                      className="h-8 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <button
                      type="submit"
                      className="h-8 w-full rounded-lg bg-white/10 px-3 text-xs font-semibold text-white transition hover:bg-violet-600"
                    >
                      Add Manual Target
                    </button>
                  </div>
                </form>

                {manualValidationError && (
                  <p role="alert" className="text-[11px] text-amber-300">
                    {manualValidationError}
                  </p>
                )}

                <div className="border-t border-white/[0.06] pt-2 text-[11px] text-zinc-400">
                  Browser Cast:{" "}
                  {browserCast.remotePlaybackApi || browserCast.chromeCastSdk
                    ? "Supported"
                    : "Companion LAN Cast"}
                  {formattedDiag ? ` · ${formattedDiag.summary}` : ""}
                </div>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* ===================================================================== */}
      {/* BENTO ROW 3: COMPACT COLLAPSIBLE JAM HISTORY FOOTER                   */}
      {/* ===================================================================== */}
      <section className="glass-card rounded-2xl border border-white/[0.08] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={jamHistory.length === 0}
            aria-expanded={jamHistory.length > 0 && !historyCollapsed}
            onClick={() => setHistoryCollapsed((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-default"
          >
            <History className="h-4 w-4 shrink-0 text-violet-300" />
            <h2 className="text-xs font-bold text-white">Jam History</h2>
            {jamHistory.length === 0 ? (
              <span className="truncate text-xs text-zinc-400">
                No saved Jam sessions yet
              </span>
            ) : (
              <>
                <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium tabular-nums text-zinc-400">
                  {jamHistory.length}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 text-zinc-400 transition-transform ${
                    !historyCollapsed ? "rotate-180" : ""
                  }`}
                />
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => void loadJamHistory()}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 text-[11px] font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
          >
            <RefreshCw className="h-3 w-3" />
            Refresh History
          </button>
        </div>

        {jamHistory.length > 0 && !historyCollapsed && (
          <div className="mt-3 space-y-2 border-t border-white/[0.06] pt-3">
            {jamHistory.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 font-semibold text-white">
                    <span className="font-mono">{entry.roomCode}</span>
                    <span className="rounded-full bg-violet-500/20 px-2 py-0.5 text-[10px] text-violet-300">
                      {entry.tracks.length} tracks
                    </span>
                    <span className="text-[11px] text-amber-400">🔥 {entry.reactionCount}</span>
                  </div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {entry.participants.join(", ") || entry.hostUser} ·{" "}
                    {new Date(entry.endedAtMs).toLocaleString()}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={entry.tracks.length === 0}
                    onClick={() =>
                      void exportJamTracksToPlaylist(
                        `Jam ${entry.roomCode}`,
                        entry.tracks.map((t) => t.trackId)
                      )
                    }
                    className="rounded-lg bg-violet-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-violet-500 disabled:opacity-40"
                  >
                    Export Playlist
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteJamHistoryEntry(entry.id)}
                    className="rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1.5 text-[11px] text-zinc-400 transition hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Serverless WebRTC Direct P2P Link (works without Companion server) */}
      <MobileP2pLinkPanel />

    </div>
  );
}
