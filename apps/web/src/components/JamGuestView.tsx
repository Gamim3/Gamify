import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  Disc3,
  Library,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  Mic2,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  SkipForward,
  Sparkles,
  ThumbsUp,
  Users,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  computeJamPlaybackPositionMs,
  fetchPublicJamSummary,
  resolveJamMediaUrl,
  type PublicJamSummary,
} from "../lib/realtimeClient";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { useEmifyStore } from "../store/useEmifyStore";
import type { JamTrackRef } from "../types/music";

interface GuestLibraryAlbum {
  id: string;
  name: string;
  artist: string;
  year?: number | null;
  songCount: number;
  coverUrl?: string | null;
}

interface GuestLibraryArtist {
  id: string;
  name: string;
  albumCount: number;
  coverUrl?: string | null;
}

const AZ_LETTERS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];

function formatDuration(secs: number): string {
  const safe = Math.max(0, Math.round(secs));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export interface JamLyricLine {
  timeMs: number;
  text: string;
}

/** 50% Vote-to-Skip threshold matching companion `skip_voter_ids.len() * 2 >= active_member_count.max(2)`. */
export function computeVoteSkipThreshold(activeMemberCount: number): number {
  return Math.ceil(Math.max(2, activeMemberCount) / 2);
}

/** Returns the index of the active synced lyric line for the current Jam playback clock. */
export function findActiveJamLyricIndex(lines: JamLyricLine[], positionMs: number): number {
  if (!lines.length) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeMs <= positionMs + 150) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

/** Returns a subtle beat-synced scale factor (1.0 .. 1.24) for floating Jam emoji reactions. */
export function computeBeatPulseScale(positionMs: number, bpm = 120): number {
  const safeBpm = bpm > 40 && bpm < 240 ? bpm : 120;
  const beatPeriodMs = 60_000 / safeBpm;
  const phase = ((positionMs % beatPeriodMs) + beatPeriodMs) % beatPeriodMs;
  const norm = phase / beatPeriodMs;
  return Number((1 + Math.pow(Math.max(0, Math.cos(norm * Math.PI)), 3) * 0.24).toFixed(3));
}

export function JamGuestView() {
  const guestJamCode = useEmifyStore((s) => s.guestJamCode);
  const guestJamToken = useEmifyStore((s) => s.guestJamToken);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const wsStatus = useEmifyStore((s) => s.wsStatus);
  const wsError = useEmifyStore((s) => s.wsError);
  const clockOffsetMs = useEmifyStore((s) => s.clockOffsetMs);
  const jamSession = useEmifyStore((s) => s.jamSession);
  const jamRoomCode = jamSession?.roomCode ?? null;
  const jamParticipantId = useEmifyStore((s) => s.jamParticipantId);
  const jamParticipantToken = useEmifyStore((s) => s.jamParticipantToken);
  const jamEndedReason = useEmifyStore((s) => s.jamEndedReason);
  const jamError = useEmifyStore((s) => s.jamError);
  const localDeviceId = useEmifyStore((s) => s.localDeviceId);

  const joinJamSession = useEmifyStore((s) => s.joinJamSession);
  const jamAddToQueue = useEmifyStore((s) => s.jamAddToQueue);
  const jamVoteTrack = useEmifyStore((s) => s.jamVoteTrack);
  const jamVoteSkip = useEmifyStore((s) => s.jamVoteSkip);
  const jamReactions = useEmifyStore((s) => s.jamReactions);
  const sendJamReaction = useEmifyStore((s) => s.sendJamReaction);
  const jamReorderQueue = useEmifyStore((s) => s.jamReorderQueue);
  const jamPlaybackCommand = useEmifyStore((s) => s.jamPlaybackCommand);
  const searchJamTracks = useEmifyStore((s) => s.searchJamTracks);
  const clearJamError = useEmifyStore((s) => s.clearJamError);
  const exitGuestJam = useEmifyStore((s) => s.exitGuestJam);

  const [displayName, setDisplayName] = useState("");
  const [manualToken, setManualToken] = useState(guestJamToken ?? "");
  const [manualCompanionUrl, setManualCompanionUrl] = useState(
    serverConfig.companionUrl ?? ""
  );
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [joining, setJoining] = useState(false);
  const [roomSummary, setRoomSummary] = useState<PublicJamSummary | null>(null);
  const [summaryNotice, setSummaryNotice] = useState<string | null>(null);

  const [rightTab, setRightTab] = useState<"queue" | "library" | "people">("queue");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<JamTrackRef[]>([]);
  const [searching, setSearching] = useState(false);

  // Guest Library browse state
  const [libSort, setLibSort] = useState<
    "newest" | "alphabetical" | "artists" | "frequent" | "random"
  >("newest");
  const [libLetter, setLibLetter] = useState<string | null>(null);
  const [libAlbums, setLibAlbums] = useState<GuestLibraryAlbum[]>([]);
  const [libArtists, setLibArtists] = useState<GuestLibraryArtist[]>([]);
  const [selectedLibArtist, setSelectedLibArtist] = useState<GuestLibraryArtist | null>(null);
  const [libLoading, setLibLoading] = useState(false);
  const [libOffset, setLibOffset] = useState(0);
  const [libHasMore, setLibHasMore] = useState(false);
  const [selectedLibAlbum, setSelectedLibAlbum] = useState<GuestLibraryAlbum | null>(null);
  const [selectedLibAlbumTracks, setSelectedLibAlbumTracks] = useState<JamTrackRef[]>([]);
  const [loadingLibAlbumTracks, setLoadingLibAlbumTracks] = useState(false);

  const [museRecs, setMuseRecs] = useState<JamTrackRef[]>([]);
  const [museRecsLoading, setMuseRecsLoading] = useState(false);
  const [museRefreshTick, setMuseRefreshTick] = useState(0);

  const [guestVolume, setGuestVolume] = useState<number>(() => {
    if (typeof localStorage === "undefined") return 0.9;
    try {
      const saved = Number(localStorage.getItem("gamify_guest_volume_v1"));
      if (Number.isFinite(saved) && saved >= 0 && saved <= 1) return saved;
    } catch {
      // ignore
    }
    return 0.9;
  });
  const [guestMuted, setGuestMuted] = useState(false);

  const [nowTick, setNowTick] = useState(() => Date.now());
  const [audioUnlockNeeded, setAudioUnlockNeeded] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // v2.7.1 Upgrade #21: Synced Guest Lyrics, Beat-Synced Reactions & Host Vote-Skip State
  const [showLyrics, setShowLyrics] = useState(false);
  const [jamLyrics, setJamLyrics] = useState<JamLyricLine[]>([]);
  const [jamLyricsSynced, setJamLyricsSynced] = useState(false);
  const [loadingLyrics, setLoadingLyrics] = useState(false);
  const [voteSkipEnabled, setVoteSkipEnabled] = useState(true);

  useEffect(() => {
    return () => {
      const el = audioRef.current;
      if (el) {
        el.pause();
      }
    };
  }, []);

  const effectiveCompanionBase = useMemo(() => {
    const raw =
      manualCompanionUrl.trim() ||
      serverConfig.companionUrl?.trim() ||
      (typeof window !== "undefined" ? window.location.origin : "");
    return raw.replace(/\/+$/, "");
  }, [manualCompanionUrl, serverConfig.companionUrl]);

  // Fetch public Jam metadata on landing
  useEffect(() => {
    if (!guestJamCode || jamSession || !effectiveCompanionBase) {
      return;
    }
    let cancelled = false;
    void fetchPublicJamSummary(effectiveCompanionBase, guestJamCode)
      .then((summary) => {
        if (!cancelled) {
          setRoomSummary(summary);
          setSummaryNotice(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setRoomSummary(null);
          setSummaryNotice(
            err instanceof Error ? err.message : "Room preview unavailable"
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [guestJamCode, jamSession, effectiveCompanionBase]);

  // Progress ticker while Jam is active (250ms in Full for crisp lyrics & beat pulse)
  useEffect(() => {
    if (!jamSession || !jamSession.isPlaying) return;
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, IS_GAMIFY_LITE ? 500 : 250);
    return () => clearInterval(timer);
  }, [jamSession]);

  // Fetch vote-skip config whenever active Jam room, track, or session sync changes
  const activeJamTrackId = jamSession?.currentTrack?.trackId ?? null;
  const activeSkipVoteCount = jamSession?.skipVoterIds?.length ?? 0;
  useEffect(() => {
    if (IS_GAMIFY_LITE || !jamRoomCode || !effectiveCompanionBase) return;
    const token = jamParticipantToken || guestJamToken;
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    const headers: Record<string, string> = token ? { "X-Jam-Token": token } : {};
    let cancelled = false;

    void fetch(
      `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/vote-skip${qs}`,
      { headers }
    )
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
  }, [
    jamRoomCode,
    activeJamTrackId,
    activeSkipVoteCount,
    jamSession?.anchorServerTsMs,
    effectiveCompanionBase,
    jamParticipantToken,
    guestJamToken,
  ]);

  // Fetch synced lyrics whenever active Jam track or room changes
  useEffect(() => {
    if (IS_GAMIFY_LITE || !jamRoomCode || !effectiveCompanionBase) return;
    const token = jamParticipantToken || guestJamToken;
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    const headers: Record<string, string> = token ? { "X-Jam-Token": token } : {};
    let cancelled = false;

    if (!activeJamTrackId) {
      setJamLyrics([]);
      setJamLyricsSynced(false);
      return;
    }

    setLoadingLyrics(true);
    void fetch(
      `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/lyrics${qs}`,
      { headers }
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { synced?: boolean; lines?: JamLyricLine[] } | null) => {
        if (cancelled) return;
        setJamLyrics(Array.isArray(d?.lines) ? d!.lines : []);
        setJamLyricsSynced(Boolean(d?.synced));
      })
      .catch(() => {
        if (!cancelled) {
          setJamLyrics([]);
          setJamLyricsSynced(false);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingLyrics(false);
      });

    return () => {
      cancelled = true;
    };
  }, [jamRoomCode, activeJamTrackId, effectiveCompanionBase, jamParticipantToken, guestJamToken]);

  // Synced Listening audio playback (strictly disabled in Party Remote mode)
  const activeStreamUrl = useMemo(() => {
    if (!jamSession || jamSession.partyRemoteOnly || !jamSession.currentTrack) {
      return undefined;
    }
    const track = jamSession.currentTrack;
    const token = jamParticipantToken || guestJamToken;
    const rawUrl =
      track.streamUrl ||
      `/api/v1/jam/${encodeURIComponent(jamSession.roomCode)}/media/${encodeURIComponent(track.trackId)}?kind=stream`;
    return resolveJamMediaUrl(effectiveCompanionBase, rawUrl, token);
  }, [
    jamSession,
    jamParticipantToken,
    guestJamToken,
    effectiveCompanionBase,
  ]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !jamSession || jamSession.partyRemoteOnly || !activeStreamUrl) {
      return;
    }

    const targetMs = computeJamPlaybackPositionMs(jamSession, clockOffsetMs);
    const targetSec = targetMs / 1000;
    if (Math.abs((audio.currentTime || 0) - targetSec) > 0.65) {
      try {
        audio.currentTime = targetSec;
      } catch {
        // ignore seek before metadata load
      }
    }

    if (jamSession.isPlaying) {
      const p = audio.play();
      if (p && typeof p.catch === "function") {
        p.then(() => setAudioUnlockNeeded(false)).catch(() => {
          setAudioUnlockNeeded(true);
        });
      }
    } else {
      audio.pause();
    }
  }, [
    jamSession?.currentTrack?.trackId,
    jamSession?.isPlaying,
    jamSession?.positionMs,
    jamSession?.partyRemoteOnly,
    activeStreamUrl,
    clockOffsetMs,
  ]);

  // Guest track search inside active Jam
  useEffect(() => {
    if (!jamRoomCode) {
      setSearchResults([]);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchJamTracks(q)
        .then((res) => {
          if (!cancelled) setSearchResults(res);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, jamRoomCode, searchJamTracks]);

  const fetchGuestLibrary = async (
    sort: "newest" | "alphabetical" | "frequent" | "random",
    offset: number,
    append: boolean,
    letter: string | null = null
  ) => {
    if (!jamRoomCode || !effectiveCompanionBase) return;
    setLibLoading(true);
    try {
      const params = new URLSearchParams({
        sort,
        offset: String(offset),
        limit: "24",
      });
      if (letter) params.set("letter", letter);
      const token = jamParticipantToken || guestJamToken;
      if (token) params.set("token", token);
      const res = await fetch(
        `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/library?${params.toString()}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { albums?: GuestLibraryAlbum[] };
      const list = Array.isArray(data.albums) ? data.albums : [];
      setLibAlbums((prev) => (append ? [...prev, ...list] : list));
      setLibOffset(offset + list.length);
      setLibHasMore(!letter && list.length >= 24);
    } catch {
      // ignore
    } finally {
      setLibLoading(false);
    }
  };

  const fetchGuestArtists = async () => {
    if (!jamRoomCode || !effectiveCompanionBase) return;
    setLibLoading(true);
    try {
      const params = new URLSearchParams();
      const token = jamParticipantToken || guestJamToken;
      if (token) params.set("token", token);
      const res = await fetch(
        `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/artists?${params.toString()}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { artists?: GuestLibraryArtist[] };
      setLibArtists(Array.isArray(data.artists) ? data.artists : []);
    } catch {
      // ignore
    } finally {
      setLibLoading(false);
    }
  };

  const handleOpenLibArtist = async (artist: GuestLibraryArtist) => {
    if (!jamRoomCode || !effectiveCompanionBase) return;
    setSelectedLibArtist(artist);
    setSelectedLibAlbum(null);
    setLibAlbums([]);
    setLibLoading(true);
    try {
      const params = new URLSearchParams();
      const token = jamParticipantToken || guestJamToken;
      if (token) params.set("token", token);
      const res = await fetch(
        `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/artist/${encodeURIComponent(artist.id)}?${params.toString()}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { albums?: GuestLibraryAlbum[] };
      setLibAlbums(Array.isArray(data.albums) ? data.albums : []);
      setLibHasMore(false);
    } catch {
      // ignore
    } finally {
      setLibLoading(false);
    }
  };

  useEffect(() => {
    if (rightTab === "library" && jamRoomCode && libAlbums.length === 0 && libSort !== "artists") {
      void fetchGuestLibrary(libSort, 0, false, libLetter);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightTab, jamRoomCode]);

  const handleOpenLibAlbum = async (alb: GuestLibraryAlbum) => {
    if (!jamRoomCode || !effectiveCompanionBase) return;
    setSelectedLibAlbum(alb);
    setSelectedLibAlbumTracks([]);
    setLoadingLibAlbumTracks(true);
    try {
      const params = new URLSearchParams();
      const token = jamParticipantToken || guestJamToken;
      if (token) params.set("token", token);
      const res = await fetch(
        `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/album/${encodeURIComponent(alb.id)}?${params.toString()}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { tracks?: JamTrackRef[] };
      setSelectedLibAlbumTracks(Array.isArray(data.tracks) ? data.tracks : []);
    } catch {
      // ignore
    } finally {
      setLoadingLibAlbumTracks(false);
    }
  };

  // Sync guest volume & mute state to the synced <audio> element
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = guestMuted ? 0 : guestVolume;
  }, [guestVolume, guestMuted, activeStreamUrl]);

  // Fetch MuseAI sonic recommendations for guests when not searching
  const recSeedId =
    jamSession?.queue[jamSession.queue.length - 1]?.trackId ??
    jamSession?.currentTrack?.trackId ??
    "";
  useEffect(() => {
    if (!jamRoomCode || !effectiveCompanionBase) {
      setMuseRecs([]);
      return;
    }
    let cancelled = false;
    setMuseRecsLoading(true);
    const params = new URLSearchParams();
    const token = jamParticipantToken || guestJamToken;
    if (token) params.set("token", token);
    if (recSeedId) params.set("seedTrackId", recSeedId);

    void fetch(
      `${effectiveCompanionBase}/api/v1/jam/${encodeURIComponent(jamRoomCode)}/recommendations?${params.toString()}`
    )
      .then(async (res) => {
        if (!res.ok) return [] as JamTrackRef[];
        const data = (await res.json()) as { tracks?: JamTrackRef[] };
        return Array.isArray(data.tracks) ? data.tracks : [];
      })
      .then((list) => {
        if (!cancelled) setMuseRecs(list);
      })
      .catch(() => {
        if (!cancelled) setMuseRecs([]);
      })
      .finally(() => {
        if (!cancelled) setMuseRecsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    jamRoomCode,
    recSeedId,
    museRefreshTick,
    effectiveCompanionBase,
    jamParticipantToken,
    guestJamToken,
  ]);

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!guestJamCode || joining) return;
    setJoining(true);
    clearJamError();
    if (manualCompanionUrl.trim()) {
      useEmifyStore.setState((s) => ({
        serverConfig: {
          ...s.serverConfig,
          companionUrl: manualCompanionUrl.trim(),
        },
        config: {
          ...s.config,
          companionUrl: manualCompanionUrl.trim(),
        },
      }));
    }
    try {
      await joinJamSession(
        guestJamCode,
        displayName.trim() || "Guest",
        manualToken.trim() || undefined
      );
    } finally {
      setJoining(false);
    }
  };

  const handleUnlockAudio = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const p = audio.play();
    if (p && typeof p.then === "function") {
      p.then(() => setAudioUnlockNeeded(false)).catch(() => {});
    }
  };

  const activeCoverUrl = useMemo(() => {
    if (!jamSession?.currentTrack?.coverUrl) return undefined;
    return resolveJamMediaUrl(
      effectiveCompanionBase,
      jamSession.currentTrack.coverUrl,
      jamParticipantToken || guestJamToken
    );
  }, [
    jamSession?.currentTrack?.coverUrl,
    effectiveCompanionBase,
    jamParticipantToken,
    guestJamToken,
  ]);

  const elapsedSec = useMemo(() => {
    if (!jamSession) return 0;
    const ms = computeJamPlaybackPositionMs(jamSession, clockOffsetMs, nowTick);
    const total = jamSession.currentTrack?.durationSec ?? 0;
    return Math.min(total || ms / 1000, Math.max(0, ms / 1000));
  }, [jamSession, clockOffsetMs, nowTick]);

  // =========================================================================
  // 1. GUEST JOIN LANDING (Full-Bleed UltraBlur matching LoginPage)
  // =========================================================================
  if (!jamSession) {
    return (
      <div className="relative isolate flex min-h-dvh w-full items-center justify-center overflow-y-auto overflow-x-hidden bg-[#08090f] px-5 py-10 text-zinc-100">
        <div
          className="pointer-events-none fixed inset-0 z-0 overflow-clip bg-[#08090f]"
          aria-hidden="true"
        >
          <div
            className="animate-mesh-a absolute left-0 top-0 h-[62vh] w-[62vw] rounded-full opacity-30 blur-[150px]"
            style={{ background: "radial-gradient(circle, #6366f1, transparent 70%)" }}
          />
          <div
            className="animate-mesh-b absolute bottom-0 right-0 h-[62vh] w-[62vw] rounded-full opacity-25 blur-[150px]"
            style={{ background: "radial-gradient(circle, #4c1d95, transparent 70%)" }}
          />
          <div className="absolute inset-0 bg-gradient-to-b from-[#08090f]/45 via-transparent to-[#08090f]/85" />
        </div>

        <main className="relative z-10 w-full max-w-md space-y-6">
          <div className="flex flex-col items-center space-y-3 text-center">
            <img
              src="/icons/Fulllogo.svg"
              alt="Gamify"
              draggable={false}
              className="h-12 w-auto object-contain drop-shadow-[0_0_24px_rgba(139,92,246,0.35)]"
            />
            <div className="space-y-1">
              <h1 className="text-xl font-bold tracking-tight text-white">
                Gamify Jam Guest
              </h1>
              <div className="inline-flex items-center gap-2 rounded-full border border-violet-400/30 bg-violet-500/15 px-3 py-1 font-mono text-xs font-semibold tracking-wider text-violet-200">
                <Radio className="h-3.5 w-3.5" />
                {guestJamCode || "JAM"}
              </div>
            </div>

            {roomSummary && (
              <div className="text-xs text-zinc-300">
                Hosted by <span className="font-semibold text-white">{roomSummary.hostUser}</span>
                {" · "}
                {roomSummary.participantCount} listening
                {roomSummary.currentTrack?.title
                  ? ` · Playing ${roomSummary.currentTrack.title}`
                  : ""}
              </div>
            )}
            {summaryNotice && !roomSummary && (
              <p className="text-[11px] text-zinc-500">{summaryNotice}</p>
            )}
          </div>

          {jamEndedReason && (
            <div
              role="alert"
              className="flex flex-col gap-1 rounded-2xl border border-amber-400/25 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
            >
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Jam session ended</span>
              </div>
              <span className="text-[11px] text-amber-100/90">{jamEndedReason}</span>
            </div>
          )}

          {jamError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-2xl border border-rose-400/25 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{jamError}</span>
            </div>
          )}

          <form onSubmit={(e) => void handleJoinSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="guest-display-name"
                className="block px-1 text-xs font-medium text-zinc-300"
              >
                Your Display Name
              </label>
              <input
                id="guest-display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Guest"
                autoFocus
                className="min-h-[46px] w-full rounded-2xl border border-white/[0.1] bg-white/[0.05] px-4 py-2.5 text-sm text-white placeholder-zinc-500 outline-none backdrop-blur-xl transition focus:border-violet-400/60 focus:bg-white/[0.08]"
              />
            </div>

            <div>
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
                className="flex w-full items-center justify-between px-1 py-1 text-[11px] font-medium text-zinc-400 transition hover:text-zinc-200"
              >
                <span>Advanced Connection Options</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${
                    showAdvanced ? "rotate-180" : ""
                  }`}
                />
              </button>
              {showAdvanced && (
                <div className="mt-2 space-y-2.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="guest-invite-token"
                      className="block text-[11px] text-zinc-400"
                    >
                      Invite Token
                    </label>
                    <input
                      id="guest-invite-token"
                      type="text"
                      value={manualToken}
                      onChange={(e) => setManualToken(e.target.value)}
                      placeholder="Auto-filled from invite link"
                      className="h-9 w-full rounded-xl border border-white/10 bg-black/35 px-3 font-mono text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="guest-companion-url"
                      className="block text-[11px] text-zinc-400"
                    >
                      Gamify Connect URL
                    </label>
                    <input
                      id="guest-companion-url"
                      type="url"
                      value={manualCompanionUrl}
                      onChange={(e) => setManualCompanionUrl(e.target.value)}
                      placeholder={effectiveCompanionBase || "https://music.nodemi.nl"}
                      className="h-9 w-full rounded-xl border border-white/10 bg-black/35 px-3 text-xs text-white outline-none focus:border-violet-400/60"
                    />
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={joining}
              className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black shadow-xl shadow-white/10 transition hover:scale-[1.01] hover:bg-zinc-100 disabled:opacity-60"
            >
              <Radio className="h-4 w-4" />
              {joining ? "Joining Jam…" : "Join Jam Session"}
            </button>
          </form>

          <div className="pt-2 text-center">
            <button
              type="button"
              onClick={() => exitGuestJam()}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 transition hover:text-white"
            >
              <LogIn className="h-3.5 w-3.5" />
              Sign in to Gamify
            </button>
          </div>
        </main>
      </div>
    );
  }

  // =========================================================================
  // 2. ACTIVE GUEST FULLSCREEN PLAYER (Matches NowPlayingOverlay Aesthetic)
  // =========================================================================
  const totalSec = jamSession.currentTrack?.durationSec ?? 0;
  const progressPct = totalSec > 0 ? Math.min(100, (elapsedSec / totalSec) * 100) : 0;
  const canAdd = !jamSession.queueLocked && jamSession.permissions.guestCanAdd;
  const canVote = jamSession.permissions.guestCanVote;
  const canReorder = !jamSession.queueLocked && jamSession.permissions.guestCanReorder;
  const canControl = jamSession.permissions.guestCanControlPlayback;
  const myParticipantId = jamParticipantId || localDeviceId;

  return (
    <div className="relative isolate flex min-h-dvh w-full flex-col overflow-x-hidden bg-[#08090f] text-zinc-100">
      {/* Dynamic Fullscreen UltraBlur Cover-Art Backdrop */}
      <div
        className="pointer-events-none fixed inset-0 z-0 overflow-clip bg-[#08090f]"
        aria-hidden="true"
      >
        {activeCoverUrl ? (
          <img
            src={activeCoverUrl}
            alt=""
            className="h-full w-full scale-125 object-cover opacity-[0.26] blur-[120px] saturate-150 transition-all duration-700"
          />
        ) : (
          <div
            className="absolute left-0 top-0 h-[62vh] w-[62vw] rounded-full opacity-25 blur-[140px]"
            style={{ background: "radial-gradient(circle, #6366f1, transparent 70%)" }}
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-[#08090f]/45 via-[#08090f]/65 to-[#08090f]/95" />
      </div>

      {/* Synced Listening Hidden Audio */}
      {!jamSession.partyRemoteOnly && activeStreamUrl && (
        <audio ref={audioRef} src={activeStreamUrl} preload="auto" />
      )}

      {/* Slim Translucent Top Bar */}
      <header className="relative z-10 mx-auto flex w-full max-w-6xl items-center justify-between gap-3 px-5 py-4 sm:px-8">
        <div className="flex items-center gap-3">
          <img
            src="/icons/Fulllogo.svg"
            alt="Gamify"
            draggable={false}
            className="h-6 w-auto object-contain"
          />
          <span className="rounded-full border border-violet-400/30 bg-violet-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-violet-200">
            {jamSession.roomCode}
          </span>
          <span className="hidden rounded-full bg-white/[0.07] px-2.5 py-0.5 text-[11px] text-zinc-300 sm:inline-flex">
            {jamSession.partyRemoteOnly
              ? "Party Remote — Audio plays on Host Speaker"
              : "Synced Listening"}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] ${
              wsStatus === "connected"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-white/10 bg-white/[0.05] text-zinc-400"
            }`}
          >
            {wsStatus === "connected" ? (
              <Wifi className="h-3 w-3" />
            ) : (
              <WifiOff className="h-3 w-3" />
            )}
            <span>
              {wsStatus === "connecting"
                ? "Reconnecting…"
                : wsStatus === "connected"
                  ? "Live"
                  : wsStatus === "error"
                    ? "Session Error"
                    : wsStatus}
            </span>
          </span>
          <button
            type="button"
            onClick={() => exitGuestJam()}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 py-1 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.14] hover:text-white"
          >
            <LogOut className="h-3.5 w-3.5" />
            Leave Jam
          </button>
        </div>
      </header>

      {/* Alerts */}
      {(wsError || jamError) && (
        <div className="relative z-10 mx-auto w-full max-w-6xl px-5 pb-2 sm:px-8">
          <div
            role="alert"
            className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
          >
            <span>{jamError || wsError}</span>
            {jamError && (
              <button
                type="button"
                onClick={clearJamError}
                className="text-[11px] font-semibold underline"
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Two-Column Fullscreen Player Stage */}
      <main className="relative z-10 mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 items-center gap-8 px-5 pb-10 pt-2 sm:px-8 lg:grid-cols-12">
        {/* LEFT STAGE: Large Artwork + Live Progress + Controls */}
        <section className="flex flex-col items-center text-center lg:col-span-6">
          <div className="relative mb-6 h-64 w-64 overflow-hidden rounded-3xl border border-white/15 bg-black/40 shadow-2xl shadow-black/75 sm:h-72 sm:w-72">
            {activeCoverUrl ? (
              <img
                src={activeCoverUrl}
                alt={jamSession.currentTrack?.title ?? "Album Art"}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-zinc-600">
                <Disc3 className="h-16 w-16" />
              </div>
            )}
          </div>

          <div className="w-full max-w-md space-y-1.5">
            <h1 className="line-clamp-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
              {jamSession.currentTrack?.title ?? "Waiting for host…"}
            </h1>
            <p className="truncate text-sm text-zinc-300">
              {jamSession.currentTrack
                ? `${jamSession.currentTrack.artist}${
                    jamSession.currentTrack.album
                      ? ` · ${jamSession.currentTrack.album}`
                      : ""
                  }`
                : "Add a track to start the Jam"}
            </p>
          </div>

          {/* Live Progress Bar */}
          <div className="mt-6 w-full max-w-md space-y-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full rounded-full bg-violet-400 transition-[width] duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="flex justify-between font-mono text-[11px] text-zinc-400">
              <span>{formatDuration(elapsedSec)}</span>
              <span>{formatDuration(totalSec)}</span>
            </div>
          </div>

          {/* Playback Controls & Audio Unlock */}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            {audioUnlockNeeded && !jamSession.partyRemoteOnly && (
              <button
                type="button"
                onClick={handleUnlockAudio}
                className="inline-flex h-10 items-center gap-2 rounded-full bg-violet-600 px-5 text-xs font-semibold text-white shadow-lg shadow-violet-600/30 transition hover:bg-violet-500"
              >
                <Volume2 className="h-4 w-4" />
                Tap to Enable Synced Audio
              </button>
            )}

            {canControl && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    jamPlaybackCommand(jamSession.isPlaying ? "pause" : "play")
                  }
                  className="inline-flex h-11 items-center gap-2 rounded-full bg-white px-6 text-sm font-semibold text-black shadow-lg transition hover:scale-[1.02] hover:bg-zinc-100"
                >
                  {jamSession.isPlaying ? (
                    <>
                      <Pause className="h-4 w-4 fill-current" />
                      Pause
                    </>
                  ) : (
                    <>
                      <Play className="h-4 w-4 fill-current" />
                      Play
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => jamPlaybackCommand("next")}
                  aria-label="Skip track"
                  className="flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.08] text-zinc-100 transition hover:bg-white/[0.16]"
                >
                  <SkipForward className="h-4 w-4" />
                </button>
              </>
            )}

            {jamSession.currentTrack && (() => {
              const skipVoters = jamSession.skipVoterIds ?? [];
              const needed = IS_GAMIFY_LITE
                ? Math.floor(jamSession.participants.length / 2) + 1
                : computeVoteSkipThreshold(jamSession.participants.length);
              const votedSkip = skipVoters.includes(myParticipantId);
              const disabled = !canVote || (!IS_GAMIFY_LITE && !voteSkipEnabled);
              return (
                <>
                  <button
                    type="button"
                    data-testid="jam-guest-vote-skip-btn"
                    disabled={disabled}
                    onClick={() => jamVoteSkip()}
                    title={!voteSkipEnabled ? "Host disabled vote-to-skip" : "Vote to skip current track (50% threshold)"}
                    className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-4 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      votedSkip
                        ? "border-amber-400/50 bg-amber-500/20 text-amber-200"
                        : "border-white/15 bg-white/[0.07] text-zinc-200 hover:bg-white/[0.15] hover:text-white"
                    }`}
                  >
                    <SkipForward className="h-3.5 w-3.5" />
                    <span>
                      {votedSkip ? "Voted Skip" : "Vote Skip"} ({skipVoters.length}/{needed})
                    </span>
                  </button>
                  {!IS_GAMIFY_LITE && (
                    <button
                      type="button"
                      data-testid="jam-guest-lyrics-toggle"
                      onClick={() => setShowLyrics((v) => !v)}
                      className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-4 text-xs font-semibold transition ${
                        showLyrics
                          ? "border-violet-400/50 bg-violet-500/20 text-violet-100"
                          : "border-white/15 bg-white/[0.07] text-zinc-200 hover:bg-white/[0.15] hover:text-white"
                      }`}
                    >
                      <Mic2 className="h-3.5 w-3.5" />
                      <span>Lyrics</span>
                    </button>
                  )}
                </>
              );
            })()}
          </div>

          {/* v2.7.1 Upgrade #21: Beat-Synced Floating Emoji Reactions Bar */}
          {!IS_GAMIFY_LITE && (
            <div className="relative mt-4 flex w-full max-w-md flex-col items-center gap-2">
              {jamReactions.length > 0 && (() => {
                const livePosMs = computeJamPlaybackPositionMs(jamSession, clockOffsetMs, nowTick);
                const pulseScale = computeBeatPulseScale(livePosMs);
                return (
                  <div
                    data-testid="jam-guest-floating-reactions"
                    aria-live="polite"
                    className="pointer-events-none flex flex-wrap justify-center gap-1.5"
                  >
                    {jamReactions.slice(-6).map((rx) => (
                      <span
                        key={rx.id}
                        style={{ transform: `scale(${pulseScale})` }}
                        className="inline-flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/20 px-2.5 py-0.5 text-xs text-violet-100 shadow-lg backdrop-blur-md transition-transform duration-150"
                      >
                        <span className="text-sm">{rx.emoji}</span>
                        <span className="max-w-[72px] truncate text-[10px] text-violet-200">
                          {rx.displayName || "Guest"}
                        </span>
                      </span>
                    ))}
                  </div>
                );
              })()}
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {(["🔥", "❤️", "🙌", "🤯", "🕺", "🎵"] as const).map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => sendJamReaction(emoji)}
                    aria-label={`React with ${emoji}`}
                    className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-sm transition hover:scale-110 hover:border-violet-400/40 hover:bg-violet-500/20 active:scale-95"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* v2.7.1 Upgrade #21: Clock-Synced Guest Lyrics Drawer */}
          {!IS_GAMIFY_LITE && showLyrics && jamSession.currentTrack && (() => {
            const livePosMs = computeJamPlaybackPositionMs(jamSession, clockOffsetMs, nowTick);
            const activeIdx = jamLyricsSynced
              ? findActiveJamLyricIndex(jamLyrics, livePosMs)
              : -1;
            const visibleSlice =
              activeIdx >= 0
                ? jamLyrics.slice(Math.max(0, activeIdx - 1), activeIdx + 4)
                : jamLyrics.slice(0, 6);
            return (
              <div
                data-testid="jam-guest-lyrics-panel"
                className="mt-4 w-full max-w-md rounded-2xl border border-white/10 bg-black/35 p-3.5 text-center backdrop-blur-xl"
              >
                <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  <span>{jamLyricsSynced ? "Synced Lyrics" : "Lyrics"}</span>
                  {loadingLyrics && <Loader2 className="h-3 w-3 animate-spin text-violet-400" />}
                </div>
                {visibleSlice.length === 0 ? (
                  <p className="py-2 text-xs text-zinc-400">
                    {loadingLyrics ? "Loading lyrics…" : "No synced lyrics available for this track."}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {visibleSlice.map((line, i) => {
                      const realIdx = activeIdx >= 0 ? Math.max(0, activeIdx - 1) + i : i;
                      const isActive = jamLyricsSynced && realIdx === activeIdx;
                      return (
                        <p
                          key={`${line.timeMs}-${realIdx}`}
                          className={`transition-all duration-200 ${
                            isActive
                              ? "text-sm font-bold text-white"
                              : "text-xs text-zinc-400/80"
                          }`}
                        >
                          {line.text}
                        </p>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
          {/* Synced Listening Volume Slider (hidden in Party Remote mode) */}
          {!jamSession.partyRemoteOnly && (
            <div className="mt-5 flex w-full max-w-[240px] items-center gap-2.5 rounded-full border border-white/[0.08] bg-white/[0.04] px-3.5 py-1.5 backdrop-blur-md">
              <button
                type="button"
                onClick={() => setGuestMuted((m) => !m)}
                aria-label={guestMuted || guestVolume === 0 ? "Unmute" : "Mute"}
                className="text-zinc-300 transition hover:text-white"
              >
                {guestMuted || guestVolume === 0 ? (
                  <VolumeX className="h-4 w-4" />
                ) : (
                  <Volume2 className="h-4 w-4" />
                )}
              </button>
              <input
                type="range"
                aria-label="Volume"
                min={0}
                max={100}
                value={guestMuted ? 0 : Math.round(guestVolume * 100)}
                onChange={(e) => {
                  const next = Number(e.target.value) / 100;
                  setGuestMuted(false);
                  setGuestVolume(next);
                  try {
                    localStorage.setItem("gamify_guest_volume_v1", String(next));
                  } catch {
                    // ignore
                  }
                }}
                className="h-1 flex-1 cursor-pointer appearance-none rounded-full bg-white/20 accent-violet-400"
              />
              <span className="w-7 text-right font-mono text-[10px] text-zinc-400">
                {guestMuted ? 0 : Math.round(guestVolume * 100)}%
              </span>
            </div>
          )}
        </section>

        {/* RIGHT PANEL: Sleek Translucent Queue / Add Song / People Panel */}
        <section className="flex h-full max-h-[600px] flex-col overflow-hidden rounded-3xl border border-white/10 bg-white/[0.04] p-4 shadow-2xl shadow-black/50 backdrop-blur-2xl sm:p-5 lg:col-span-6">
          {/* Panel Header Tabs */}
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex rounded-full bg-white/[0.07] p-0.5 text-xs font-medium">
              <button
                type="button"
                onClick={() => setRightTab("queue")}
                className={`rounded-full px-3 py-1 transition ${
                  rightTab === "queue"
                    ? "bg-white text-black shadow"
                    : "text-zinc-300 hover:text-white"
                }`}
              >
                Up Next ({jamSession.queue.length})
              </button>
              <button
                type="button"
                onClick={() => setRightTab("library")}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 transition ${
                  rightTab === "library"
                    ? "bg-white text-black shadow"
                    : "text-zinc-300 hover:text-white"
                }`}
              >
                <Library className="h-3 w-3" />
                Library
              </button>
              <button
                type="button"
                onClick={() => setRightTab("people")}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 transition ${
                  rightTab === "people"
                    ? "bg-white text-black shadow"
                    : "text-zinc-300 hover:text-white"
                }`}
              >
                <Users className="h-3 w-3" />
                People ({jamSession.participants.length})
              </button>
            </div>

            {jamSession.queueLocked && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-medium text-amber-200">
                <Lock className="h-3 w-3" />
                Queue is locked by the host
              </span>
            )}
          </div>

          {rightTab === "queue" ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {/* Inline Add-Song Search */}
              {canAdd && (
                <div className="space-y-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search tracks to add…"
                      className="h-9 w-full rounded-full border border-white/10 bg-black/35 pl-9 pr-4 text-xs text-white placeholder-zinc-400 outline-none focus:border-violet-400/60"
                    />
                  </div>
                  {searchQuery.trim() && (
                    <div className="max-h-44 space-y-1 overflow-y-auto rounded-2xl border border-white/10 bg-black/45 p-2">
                      {searching ? (
                        <div className="py-4 text-center text-xs text-zinc-400">
                          Searching…
                        </div>
                      ) : searchResults.length === 0 ? (
                        <div className="py-3 text-center text-xs text-zinc-400">
                          No matching tracks in library.
                        </div>
                      ) : (
                        searchResults.map((tr) => (
                          <div
                            key={`g-srch-${tr.trackId}`}
                            className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5 transition hover:bg-white/[0.07]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-white">
                                {tr.title}
                              </div>
                              <div className="truncate text-[10px] text-zinc-400">
                                {tr.artist}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                jamAddToQueue(tr);
                                setSearchQuery("");
                              }}
                              className="inline-flex h-7 items-center gap-1 rounded-full bg-violet-600 px-2.5 text-[11px] font-semibold text-white transition hover:bg-violet-500"
                            >
                              <Plus className="h-3 w-3" />
                              Add
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Up Next List + MuseAI Recommendations when not searching */}
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
                {jamSession.queue.length === 0 ? (
                  <div className="py-5 text-center text-xs text-zinc-400">
                    No tracks queued yet. Search above or pick a MuseAI match below!
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {jamSession.queue.map((item, idx) => {
                      const cover = item.coverUrl
                        ? resolveJamMediaUrl(
                            effectiveCompanionBase,
                            item.coverUrl,
                            jamParticipantToken || guestJamToken
                          )
                        : undefined;
                      const voted = item.voterIds.includes(myParticipantId);
                      return (
                        <div
                          key={item.itemId}
                          className="flex items-center gap-2.5 rounded-2xl border border-white/[0.06] bg-white/[0.03] px-3 py-2 transition hover:bg-white/[0.07]"
                        >
                          {cover ? (
                            <img
                              src={cover}
                              alt={item.title}
                              className="h-10 w-10 shrink-0 rounded-xl object-cover"
                            />
                          ) : (
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/[0.07]">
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
                            <button
                              type="button"
                              disabled={!canVote}
                              aria-label={`Vote for ${item.title}`}
                              onClick={() => jamVoteTrack(item.itemId)}
                              className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                                voted
                                  ? "bg-violet-500/30 text-violet-100"
                                  : "bg-white/[0.07] text-zinc-300 hover:bg-white/[0.15]"
                              }`}
                            >
                              <ThumbsUp className="h-3 w-3" />
                              {item.votes}
                            </button>
                            {idx > 0 && (
                              <button
                                type="button"
                                disabled={!canReorder}
                                aria-label={`Move up ${item.title}`}
                                onClick={() => jamReorderQueue(idx, idx - 1)}
                                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {idx < jamSession.queue.length - 1 && (
                              <button
                                type="button"
                                disabled={!canReorder}
                                aria-label={`Move down ${item.title}`}
                                onClick={() => jamReorderQueue(idx, idx + 1)}
                                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* MuseAI Picks for Guests when not actively searching */}
                {canAdd && !searchQuery.trim() && (
                  <div className="space-y-2 border-t border-white/[0.08] pt-3">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-violet-300">
                        <Sparkles className="h-3 w-3" />
                        MuseAI Picks
                      </span>
                      <button
                        type="button"
                        onClick={() => setMuseRefreshTick((n) => n + 1)}
                        disabled={museRecsLoading}
                        title="Refresh MuseAI Picks"
                        className="rounded-md p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${museRecsLoading ? "animate-spin" : ""}`}
                        />
                      </button>
                    </div>
                    {museRecsLoading && museRecs.length === 0 ? (
                      <div className="py-4 text-center text-[11px] text-zinc-400">
                        Finding sonic matches…
                      </div>
                    ) : museRecs.length === 0 ? (
                      <div className="py-3 text-center text-[11px] text-zinc-500">
                        Add a track to see MuseAI recommendations.
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {museRecs.map((tr) => {
                          const recCover = tr.coverUrl
                            ? resolveJamMediaUrl(
                                effectiveCompanionBase,
                                tr.coverUrl,
                                jamParticipantToken || guestJamToken
                              )
                            : undefined;
                          return (
                            <div
                              key={`g-muse-${tr.trackId}`}
                              className="flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition hover:bg-white/[0.06]"
                            >
                              {recCover ? (
                                <img
                                  src={recCover}
                                  alt={tr.title}
                                  className="h-8 w-8 shrink-0 rounded-lg object-cover"
                                />
                              ) : (
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]">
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
                                onClick={() => {
                                  jamAddToQueue(tr);
                                  setMuseRecs((prev) =>
                                    prev.filter((r) => r.trackId !== tr.trackId)
                                  );
                                }}
                                aria-label={`Add recommended ${tr.title}`}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : rightTab === "library" ? (
            /* Guest Browseable Library Tab */
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              {selectedLibAlbum ? (
                <div className="flex min-h-0 flex-1 flex-col gap-2.5">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedLibAlbum(null)}
                      className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.14]"
                    >
                      <ArrowLeft className="h-3 w-3" />
                      Albums
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-bold text-white">
                        {selectedLibAlbum.name}
                      </div>
                      <div className="truncate text-[10px] text-zinc-400">
                        {selectedLibAlbum.artist}
                      </div>
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
                    {loadingLibAlbumTracks ? (
                      <div className="py-10 text-center text-xs text-zinc-400">
                        <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-violet-400" />
                        Loading tracks…
                      </div>
                    ) : (
                      selectedLibAlbumTracks.map((tr) => (
                        <div
                          key={`lib-trk-${tr.trackId}`}
                          className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5 transition hover:bg-white/[0.06]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-white">
                              {tr.title}
                            </div>
                            <div className="truncate text-[10px] text-zinc-400">
                              {tr.artist} · {formatDuration(tr.durationSec)}
                            </div>
                          </div>
                          {canAdd && (
                            <button
                              type="button"
                              onClick={() => jamAddToQueue(tr)}
                              aria-label={`Queue ${tr.title}`}
                              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-violet-200 transition hover:bg-violet-500 hover:text-white"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        ["newest", "Recent"],
                        ["alphabetical", "A–Z"],
                        ["artists", "Artists"],
                        ["frequent", "Popular"],
                        ["random", "Shuffle"],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setLibSort(key);
                          setLibLetter(null);
                          setSelectedLibArtist(null);
                          setSelectedLibAlbum(null);
                          if (key === "artists") {
                            if (libArtists.length === 0) {
                              void fetchGuestArtists();
                            }
                          } else {
                            void fetchGuestLibrary(key, 0, false, null);
                          }
                        }}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                          libSort === key
                            ? "bg-violet-500/30 text-white"
                            : "bg-white/[0.06] text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {selectedLibArtist && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedLibArtist(null)}
                        className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.14]"
                      >
                        <ArrowLeft className="h-3 w-3" />
                        Artists
                      </button>
                      <span className="truncate text-xs font-bold text-white">
                        {selectedLibArtist.name}
                      </span>
                    </div>
                  )}

                  <div className="flex min-h-0 flex-1 gap-1.5 overflow-hidden">
                    <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                      {libSort === "artists" && !selectedLibArtist ? (
                        libLoading && libArtists.length === 0 ? (
                          <div className="py-12 text-center text-xs text-zinc-400">
                            <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-violet-400" />
                            Loading artists…
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {libArtists
                              .filter((art) => {
                                if (!libLetter) return true;
                                const first = art.name.trim().charAt(0).toUpperCase();
                                return libLetter === "#"
                                  ? !/[A-Z]/.test(first)
                                  : first === libLetter;
                              })
                              .map((art) => {
                                const cov = art.coverUrl
                                  ? resolveJamMediaUrl(
                                      effectiveCompanionBase,
                                      art.coverUrl,
                                      jamParticipantToken || guestJamToken
                                    )
                                  : undefined;
                                return (
                                  <button
                                    key={`gart-${art.id}`}
                                    type="button"
                                    onClick={() => void handleOpenLibArtist(art)}
                                    className="flex w-full items-center gap-2.5 rounded-xl border border-white/[0.05] bg-white/[0.025] px-2.5 py-1.5 text-left transition hover:border-white/15 hover:bg-white/[0.07]"
                                  >
                                    {cov ? (
                                      <img
                                        src={cov}
                                        alt={art.name}
                                        loading="lazy"
                                        className="h-8 w-8 shrink-0 rounded-full object-cover"
                                      />
                                    ) : (
                                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500/20 text-[11px] font-bold text-violet-200">
                                        {art.name.charAt(0).toUpperCase()}
                                      </div>
                                    )}
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate text-xs font-semibold text-white">
                                        {art.name}
                                      </div>
                                      <div className="text-[10px] text-zinc-400">
                                        {art.albumCount}{" "}
                                        {art.albumCount === 1 ? "album" : "albums"}
                                      </div>
                                    </div>
                                  </button>
                                );
                              })}
                          </div>
                        )
                      ) : libLoading && libAlbums.length === 0 ? (
                        <div className="py-12 text-center text-xs text-zinc-400">
                          <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-violet-400" />
                          Loading library…
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                            {libAlbums.map((alb) => {
                              const cov = alb.coverUrl
                                ? resolveJamMediaUrl(
                                    effectiveCompanionBase,
                                    alb.coverUrl,
                                    jamParticipantToken || guestJamToken
                                  )
                                : undefined;
                              return (
                                <button
                                  key={`glib-${alb.id}`}
                                  type="button"
                                  onClick={() => void handleOpenLibAlbum(alb)}
                                  className="group flex flex-col rounded-xl border border-white/[0.06] bg-white/[0.03] p-2 text-left transition hover:border-white/15 hover:bg-white/[0.07]"
                                >
                                  <div className="mb-1.5 aspect-square w-full overflow-hidden rounded-lg bg-black/40">
                                    {cov ? (
                                      <img
                                        src={cov}
                                        alt={alb.name}
                                        loading="lazy"
                                        className="h-full w-full object-cover transition group-hover:scale-105"
                                      />
                                    ) : (
                                      <div className="flex h-full w-full items-center justify-center text-zinc-600">
                                        <Disc3 className="h-7 w-7" />
                                      </div>
                                    )}
                                  </div>
                                  <div className="truncate text-[11px] font-semibold text-white">
                                    {alb.name}
                                  </div>
                                  <div className="truncate text-[10px] text-zinc-400">
                                    {alb.artist}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                          {libHasMore && libSort !== "artists" && (
                            <div className="pt-3 text-center">
                              <button
                                type="button"
                                disabled={libLoading}
                                onClick={() =>
                                  void fetchGuestLibrary(libSort, libOffset, true, libLetter)
                                }
                                className="rounded-full border border-white/10 bg-white/[0.06] px-4 py-1.5 text-[11px] font-medium text-zinc-200 transition hover:bg-white/[0.14] disabled:opacity-40"
                              >
                                {libLoading ? "Loading…" : "Load more albums"}
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    {/* Vertical A-Z Quick-Jump Rail on the right (active in A-Z and Artists modes) */}
                    {(libSort === "alphabetical" ||
                      (libSort === "artists" && !selectedLibArtist)) && (
                      <div
                        aria-label="Quick jump A to Z"
                        className="flex shrink-0 flex-col items-center justify-between overflow-y-auto rounded-full border border-white/[0.07] bg-black/25 px-0.5 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                      >
                        {AZ_LETTERS.map((letter) => {
                          const active = libLetter === letter;
                          return (
                            <button
                              key={letter}
                              type="button"
                              onClick={() => {
                                const next = active ? null : letter;
                                setLibLetter(next);
                                if (libSort === "alphabetical") {
                                  void fetchGuestLibrary("alphabetical", 0, false, next);
                                }
                              }}
                              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-bold leading-none transition ${
                                active
                                  ? "bg-violet-500 text-white"
                                  : "text-zinc-400 hover:bg-white/15 hover:text-white"
                              }`}
                            >
                              {letter}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            /* People Tab */
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
              {jamSession.participants.map((p) => {
                const initial = (p.displayName || "G").charAt(0).toUpperCase();
                return (
                  <div
                    key={p.participantId}
                    className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-white/[0.03] px-3.5 py-2.5"
                  >
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                        p.isHost
                          ? "bg-violet-500 text-white"
                          : "bg-white/15 text-zinc-100"
                      }`}
                    >
                      {initial}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-white">
                        {p.displayName}
                      </div>
                      <div className="text-[11px] text-zinc-400">
                        {p.isHost ? "Host" : "Guest"}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
