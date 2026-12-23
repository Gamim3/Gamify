import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Disc3,
  FileAudio,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Sliders,
  Sparkles,
  Tag,
  Users,
  X,
} from "lucide-react";
import {
  analyzeTrackHealth,
  picardAlbumLookupRemote,
  tagTracksRemote,
} from "../lib/libraryTools";
import { isLosslessTrack } from "../lib/trackQuery";
import {
  getCachedGamifaiProfile,
  prefetchGamifaiProfiles,
} from "../lib/gamifaiClient";
import { maskSubsonicUrl, resolveTrackStreamUrl } from "../lib/subsonic";
import { companionAuthHeaders, getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { GamifaiTrackProfile, Track } from "../types/music";

export interface TrackCredit {
  role: string;
  name: string;
}

type CreditContributorRecord =
  | string
  | {
      role?: string;
      subRole?: string;
      name?: string;
      artist?: { name?: string };
    };

type ExtendedTrackCredits = Track & {
  composer?: string;
  producer?: string;
  performer?: string;
  lyricist?: string;
  mixer?: string;
  engineer?: string;
  comment?: string;
  contributors?: CreditContributorRecord[];
};

const ROLE_PRIORITY: Record<string, number> = {
  Producer: 1,
  Composer: 2,
  Performer: 3,
  "Album Artist": 4,
  Lyricist: 5,
  Mixer: 6,
  Engineer: 7,
};

function normalizeCreditRole(raw?: string): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return "Performer";
  if (s.includes("produc")) return "Producer";
  if (s.includes("compos") || s.includes("writ")) return "Composer";
  if (s.includes("lyric")) return "Lyricist";
  if (s.includes("mix")) return "Mixer";
  if (s.includes("master") || s.includes("engin")) return "Engineer";
  if (s.includes("album") && s.includes("artist")) return "Album Artist";
  if (s.includes("perform") || s.includes("vocal") || s.includes("feat") || s.includes("artist")) {
    return "Performer";
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function splitCreditNames(raw: string): string[] {
  return raw
    .split(/\s*(?:;|,|\/|\||&|\band\b)\s*/i)
    .map((part) => part.replace(/^[\s(\[-]+|[\s)\].-]+$/g, "").trim())
    .filter((part) => part.length >= 2 && part.length <= 64);
}

export function extractTrackCredits(track: Track): TrackCredit[] {
  const ext = track as ExtendedTrackCredits;
  const seen = new Set<string>();
  const credits: TrackCredit[] = [];

  const pushCredit = (role: string, rawName: string) => {
    const cleanRole = normalizeCreditRole(role);
    for (const name of splitCreditNames(rawName)) {
      const key = `${cleanRole.toLowerCase()}::${name.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        credits.push({ role: cleanRole, name });
      }
    }
  };

  if (typeof ext.producer === "string" && ext.producer.trim()) {
    pushCredit("Producer", ext.producer);
  }
  if (typeof ext.composer === "string" && ext.composer.trim()) {
    pushCredit("Composer", ext.composer);
  }
  if (typeof ext.performer === "string" && ext.performer.trim()) {
    pushCredit("Performer", ext.performer);
  }
  if (typeof ext.lyricist === "string" && ext.lyricist.trim()) {
    pushCredit("Lyricist", ext.lyricist);
  }
  if (typeof ext.mixer === "string" && ext.mixer.trim()) {
    pushCredit("Mixer", ext.mixer);
  }
  if (typeof ext.engineer === "string" && ext.engineer.trim()) {
    pushCredit("Engineer", ext.engineer);
  }

  if (Array.isArray(ext.contributors)) {
    for (const entry of ext.contributors) {
      if (typeof entry === "string") {
        const idx = entry.indexOf(":");
        if (idx > 0 && idx < 24) {
          pushCredit(entry.slice(0, idx), entry.slice(idx + 1));
        } else {
          pushCredit("Performer", entry);
        }
      } else if (entry && typeof entry === "object") {
        const person = entry.artist?.name ?? entry.name;
        if (typeof person === "string" && person.trim()) {
          pushCredit(entry.role ?? entry.subRole ?? "Performer", person);
        }
      }
    }
  }

  if (typeof ext.albumArtist === "string" && ext.albumArtist.trim()) {
    const aa = ext.albumArtist.trim();
    if (aa.toLowerCase() !== "various artists") {
      pushCredit("Album Artist", aa);
    }
  }

  // Extract featured performers from artist or title strings
  const featRegex = /\b(?:feat\.?|ft\.?|featuring)\s+([^)\]]+)/gi;
  for (const field of [track.artist, track.title]) {
    if (!field) continue;
    let m: RegExpExecArray | null;
    featRegex.lastIndex = 0;
    while ((m = featRegex.exec(field)) !== null) {
      if (m[1]) pushCredit("Performer", m[1]);
    }
  }

  // Extract co-performers when artist lists multiple collaborators
  if (track.artist) {
    const baseArtist = track.artist.replace(/\s*\(?(?:feat\.?|ft\.?|featuring)\s+[^)\]]+\)?/gi, "").trim();
    const parts = splitCreditNames(baseArtist);
    if (parts.length > 1) {
      for (const p of parts) {
        pushCredit("Performer", p);
      }
    }
  }

  // Extract structured credits from comment and tags metadata
  const textSources: string[] = [];
  if (typeof ext.comment === "string" && ext.comment.trim()) {
    textSources.push(ext.comment);
  }
  if (Array.isArray(track.tags) && track.tags.length > 0) {
    textSources.push(track.tags.join("; "));
  }
  const creditPatterns: Array<[RegExp, string]> = [
    [/(?:produced\s+by|producer)\s*[:\-]\s*([^;\n|]+)/gi, "Producer"],
    [/(?:composed\s+by|composer|written\s+by|writer)\s*[:\-]\s*([^;\n|]+)/gi, "Composer"],
    [/(?:performed\s+by|performer|vocals?)\s*[:\-]\s*([^;\n|]+)/gi, "Performer"],
    [/(?:lyrics\s+by|lyricist)\s*[:\-]\s*([^;\n|]+)/gi, "Lyricist"],
    [/(?:mixed\s+by|mixer)\s*[:\-]\s*([^;\n|]+)/gi, "Mixer"],
    [/(?:mastered\s+by|engineer)\s*[:\-]\s*([^;\n|]+)/gi, "Engineer"],
  ];
  for (const src of textSources) {
    for (const [re, role] of creditPatterns) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        if (m[1]) pushCredit(role, m[1]);
      }
    }
  }

  return credits.sort(
    (a, b) =>
      (ROLE_PRIORITY[a.role] ?? 99) - (ROLE_PRIORITY[b.role] ?? 99) ||
      a.name.localeCompare(b.name)
  );
}

export function extractCreditsFromTracks(tracks: Track[], maxCount = 24): TrackCredit[] {
  const seen = new Set<string>();
  const merged: TrackCredit[] = [];
  for (const t of tracks) {
    for (const c of extractTrackCredits(t)) {
      const key = `${c.role.toLowerCase()}::${c.name.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(c);
      }
    }
  }
  return merged
    .sort(
      (a, b) =>
        (ROLE_PRIORITY[a.role] ?? 99) - (ROLE_PRIORITY[b.role] ?? 99) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, maxCount);
}

export type LosslessPurity =
  | "true_lossless"
  | "suspect_upsample"
  | "lossy_transcode"
  | "unknown";

export interface TrackForensicsReport {
  trackId?: string;
  path: string;
  codecExt: string;
  purity: LosslessPurity;
  highFreqRolloffHz?: number | null;
  maxVolumeDb?: number | null;
  meanVolumeDb?: number | null;
  clippedSamples?: number | null;
  clippingAlert: boolean;
  dynamicRangeAlert: boolean;
  dynamicRangeDb?: number | null;
  incompleteAlbum?: boolean | null;
  duplicateSignature?: string | null;
  warnings: string[];
  probeBackend: string;
}

export interface ForensicsSummary {
  total: number;
  trueLossless: number;
  suspectUpsample: number;
  lossyTranscode: number;
  unknown: number;
  clippingAlerts: number;
  incompleteAlbums: number;
  duplicates: number;
}

export interface ForensicsResponse {
  reports: TrackForensicsReport[];
  summary: ForensicsSummary;
  ffmpegAvailable: boolean;
}

export interface SpectralPurityBadgeInfo {
  label: string;
  tone: "emerald" | "rose" | "amber" | "sky" | "zinc";
  detail: string;
}

export function deriveSpectralPurityBadge(
  track: Track,
  forensics?: TrackForensicsReport | null
): SpectralPurityBadgeInfo | null {
  if (forensics) {
    const rolloffKhz =
      typeof forensics.highFreqRolloffHz === "number" && forensics.highFreqRolloffHz > 0
        ? (forensics.highFreqRolloffHz / 1000).toFixed(1)
        : null;
    if (forensics.purity === "true_lossless") {
      return {
        label: "True Lossless",
        tone: "emerald",
        detail: rolloffKhz ? `Shelf ${rolloffKhz} kHz` : "Verified spectral purity",
      };
    }
    if (forensics.purity === "suspect_upsample") {
      return {
        label: "Suspect Upsample",
        tone: "rose",
        detail: rolloffKhz ? `Cutoff ${rolloffKhz} kHz (<16 kHz)` : "Possible fake-FLAC",
      };
    }
    if (forensics.purity === "lossy_transcode") {
      return {
        label: `Lossy · ${(forensics.codecExt || track.suffix || "audio").toUpperCase()}`,
        tone: "sky",
        detail: track.bitrateKbps ? `${track.bitrateKbps} kbps` : "Lossy container",
      };
    }
    return {
      label: "Unverified",
      tone: "zinc",
      detail: "Spectral probe unavailable",
    };
  }

  if (isLosslessTrack(track)) {
    const specs: string[] = [];
    if (track.bitDepth) specs.push(`${track.bitDepth}-bit`);
    if (track.sampleRateHz) specs.push(`${(track.sampleRateHz / 1000).toFixed(1)} kHz`);
    return {
      label: "Lossless",
      tone: "emerald",
      detail: specs.length > 0 ? specs.join(" / ") : "Container format",
    };
  }
  if (track.suffix || track.bitrateKbps) {
    return {
      label: `Lossy${track.suffix ? ` · ${track.suffix.toUpperCase()}` : ""}`,
      tone: "sky",
      detail: track.bitrateKbps ? `${track.bitrateKbps} kbps` : "Lossy format",
    };
  }
  return null;
}

const PURITY_BADGE_CLASSES: Record<SpectralPurityBadgeInfo["tone"], string> = {
  emerald: "border border-emerald-400/30 bg-emerald-500/15 text-emerald-300",
  rose: "border border-rose-400/35 bg-rose-500/15 text-rose-200",
  amber: "border border-amber-400/35 bg-amber-500/15 text-amber-200",
  sky: "border border-sky-400/30 bg-sky-500/15 text-sky-200",
  zinc: "border border-white/15 bg-white/10 text-zinc-300",
};

export interface TrackInspectorModalProps {
  track?: Track | null;
  open?: boolean;
  onClose?: () => void;
  forensics?: TrackForensicsReport | null;
}

function formatDuration(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "0:00";
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDb(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return "Not tagged";
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)} dB`;
}

export function TrackInspectorModal({
  track: propTrack,
  open: propOpen,
  onClose: propOnClose,
  forensics: propForensics,
}: TrackInspectorModalProps) {
  const storeTrack = useEmifyStore((s) => s.inspectedTrack);
  const closeTrackInspector = useEmifyStore((s) => s.closeTrackInspector);
  const sessionStatus = useEmifyStore((s) => s.sessionStatus);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const resyncLibrary = useEmifyStore((s) => s.resyncLibrary);
  const demoMode = serverConfig.demoMode;
  const allAlbums = useEmifyStore((s) => s.albums);
  const allTracks = useEmifyStore((s) => s.tracks);
  const activeDeck = useEmifyStore((s) => s.activeDeck);
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<{
    tone: "success" | "warning" | "info";
    text: string;
  } | null>(null);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const isTransitioning = useEmifyStore((s) => s.isTransitioning);
  const eqSettings = useEmifyStore((s) => s.eqSettings);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);
  const vocalAttenuation = useEmifyStore((s) => s.vocalAttenuation);
  const vocalPreset = useEmifyStore((s) => s.vocalPreset);
  const streamingQuality = useEmifyStore((s) => s.streamingQuality);
  const streamFormat = useEmifyStore((s) => s.streamFormat);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);
  const setSearchQuery = useEmifyStore((s) => s.setSearchQuery);
  const setActiveTab = useEmifyStore((s) => s.setActiveTab);

  const track = propTrack !== undefined ? propTrack : storeTrack;
  const isOpen = propOpen !== undefined ? propOpen : Boolean(track);
  const handleClose = propOnClose ?? closeTrackInspector;

  const [liveTrack, setLiveTrack] = useState<Track | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);
  const [gamifaiProfile, setGamifaiProfile] = useState<GamifaiTrackProfile | null>(null);
  const [gamifaiLoading, setGamifaiLoading] = useState(false);
  const [companionLoudness, setCompanionLoudness] = useState<{
    integratedLufs: number;
    loudnessRangeLu: number | null;
    truePeakLinear: number | null;
    cached: boolean;
  } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setLiveTrack(null);
    setCopiedUri(false);
    setActionStatus(null);
    setGamifaiProfile(track ? getCachedGamifaiProfile(track.id) : null);
    setGamifaiLoading(false);
    setCompanionLoudness(null);
  }, [track?.id, isOpen]);

  useEffect(() => {
    if (!isOpen || !track || !companionConnected || track.source === "local_private") return;
    const rawBase = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
    const base =
      rawBase === "same-origin" && typeof window !== "undefined"
        ? window.location.origin
        : rawBase;
    if (!base) return;
    let cancelled = false;
    void fetch(`${base}/api/v1/library/loudness`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...companionAuthHeaders(serverConfig),
      },
      body: JSON.stringify({
        tracks: [{ trackId: track.id, path: track.path }],
      }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((items: Array<{
        trackId?: string;
        integratedLufs?: number | null;
        loudnessRangeLu?: number | null;
        truePeakLinear?: number | null;
        cached?: boolean;
      }> | null) => {
        if (cancelled || !Array.isArray(items) || items.length === 0) return;
        const hit = items[0];
        if (typeof hit?.integratedLufs === "number" && Number.isFinite(hit.integratedLufs)) {
          setCompanionLoudness({
            integratedLufs: hit.integratedLufs,
            loudnessRangeLu:
              typeof hit.loudnessRangeLu === "number" && Number.isFinite(hit.loudnessRangeLu)
                ? hit.loudnessRangeLu
                : null,
            truePeakLinear:
              typeof hit.truePeakLinear === "number" && Number.isFinite(hit.truePeakLinear)
                ? hit.truePeakLinear
                : null,
            cached: Boolean(hit.cached),
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOpen, track?.id, track?.path, track?.source, companionConnected, serverConfig]);

  useEffect(() => {
    if (!isOpen || !track || !companionConnected) {
      setGamifaiLoading(false);
      return;
    }
    let cancelled = false;
    const cached = getCachedGamifaiProfile(track.id);
    if (cached) {
      setGamifaiProfile(cached);
      setGamifaiLoading(false);
      return;
    }
    setGamifaiLoading(true);
    void prefetchGamifaiProfiles(serverConfig, [track], {
      enqueueMissing: false,
      forceRefresh: true,
    })
      .then(() => {
        if (!cancelled) {
          setGamifaiProfile(getCachedGamifaiProfile(track.id));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setGamifaiLoading(false);
      });
    return () => {
      cancelled = true;
      setGamifaiLoading(false);
    };
  }, [isOpen, track?.id, companionConnected, serverConfig]);

  const refreshServerMetadata = async () => {
    if (!track || sessionStatus !== "authenticated" || track.source === "local_private") {
      return;
    }
    const client = getActiveSubsonicClient();
    if (!client) return;
    setRefreshing(true);
    try {
      const fresh = await client.getSong(track.id);
      setLiveTrack(fresh);
    } catch {
      // keep existing track metadata
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!isOpen || !track || sessionStatus !== "authenticated" || track.source === "local_private") {
      return;
    }
    const client = getActiveSubsonicClient();
    if (!client) return;
    let cancelled = false;
    setRefreshing(true);
    void client
      .getSong(track.id)
      .then((fresh) => {
        if (!cancelled) setLiveTrack(fresh);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setRefreshing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, track?.id, track?.source, sessionStatus]);

  useEffect(() => {
    if (!isOpen || !track) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, track, handleClose]);

  const effective = liveTrack ?? track;
  const trackHealth = useMemo(() => {
    if (!effective) return null;
    return analyzeTrackHealth(effective, allAlbums, allTracks);
  }, [effective, allAlbums, allTracks]);

  const trackCredits = useMemo(() => {
    if (!effective) return [];
    return extractTrackCredits(effective);
  }, [effective]);

  const resolvedStreamUrl = useMemo(() => {
    if (!effective) return undefined;
    return resolveTrackStreamUrl(
      effective,
      demoMode ? null : getActiveSubsonicClient(),
      { streamingQuality, streamFormat }
    );
  }, [effective, demoMode, streamingQuality, streamFormat]);

  if (!isOpen || !effective) return null;

  const purityBadge = deriveSpectralPurityBadge(effective, propForensics);
  const maskedStreamUri = maskSubsonicUrl(resolvedStreamUrl) || "Virtual / Demo Track";

  const activeReplayGainDb =
    eqSettings.replayGain === "track"
      ? effective.replayGainTrackDb
      : eqSettings.replayGain === "album"
        ? effective.replayGainAlbumDb ?? effective.replayGainTrackDb
        : undefined;

  const handleCopyUri = async () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(maskedStreamUri);
        setCopiedUri(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedUri(false);
          copyTimerRef.current = null;
        }, 1800);
      } catch {
        // ignore clipboard permission issues
      }
    }
  };

  const handleRepairCoverArt = async () => {
    const rawBase = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
    const base =
      rawBase === "same-origin" && typeof window !== "undefined"
        ? window.location.origin
        : rawBase;
    if (!base || !companionConnected) {
      const msg = "Connect Gamify Companion to repair cover art";
      setActionStatus({ tone: "warning", text: msg });
      notify(msg, { tone: "warning" });
      return;
    }

    setBusyTool("cover");
    setActionStatus({ tone: "info", text: "Looking up high-res cover art…" });
    try {
      const albumTracks = allTracks.filter(
        (t) =>
          (effective.albumId && t.albumId === effective.albumId) ||
          (t.album.trim().toLowerCase() === effective.album.trim().toLowerCase() &&
            t.artist.trim().toLowerCase() === effective.artist.trim().toLowerCase())
      );
      const trackPaths = Array.from(
        new Set(
          [...albumTracks, effective]
            .map((t) => t.path)
            .filter((p): p is string => Boolean(p && p.trim()))
        )
      );
      if (trackPaths.length === 0) {
        const msg = "No server file paths available to embed cover art";
        setActionStatus({ tone: "warning", text: msg });
        notify(msg, { tone: "warning" });
        return;
      }

      const candidates = await picardAlbumLookupRemote(
        serverConfig,
        effective.album,
        effective.artist,
        albumTracks.length || 1
      );
      const best =
        candidates.find(
          (c) => Boolean(c.coverUrl?.trim()) && /mzstatic\.com|coverartarchive\.org/i.test(c.coverUrl!)
        ) ?? candidates.find((c) => Boolean(c.coverUrl?.trim()));
      const imageUrl = best?.coverUrl;
      if (!imageUrl) {
        const msg = "No high-res cover art found on Apple Music / Cover Art Archive";
        setActionStatus({ tone: "warning", text: msg });
        notify(msg, { tone: "warning" });
        return;
      }

      setActionStatus({
        tone: "info",
        text: `Embedding cover art on ${trackPaths.length} track${trackPaths.length === 1 ? "" : "s"}…`,
      });
      const res = await fetch(`${base}/api/v1/library/embed-cover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ imageUrl, trackPaths }),
      });
      if (!res.ok) {
        throw new Error((await res.text().catch(() => "")) || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as { updated?: number };
      const updatedCount = data.updated ?? trackPaths.length;

      setLiveTrack((prev) => ({ ...(prev ?? effective), coverArtUrl: imageUrl }));
      useEmifyStore.setState((s) => ({
        albums: s.albums.map((a) =>
          (effective.albumId && a.id === effective.albumId) ||
          a.name.trim().toLowerCase() === effective.album.trim().toLowerCase()
            ? { ...a, coverArtUrl: imageUrl }
            : a
        ),
        tracks: s.tracks.map((t) =>
          t.id === effective.id ||
          (effective.albumId && t.albumId === effective.albumId) ||
          (t.path && trackPaths.includes(t.path))
            ? { ...t, coverArtUrl: imageUrl }
            : t
        ),
      }));
      void resyncLibrary({ triggerServerScan: false }).catch(() => {});

      const msg = `Embedded high-res cover art on ${updatedCount} track${updatedCount === 1 ? "" : "s"}`;
      setActionStatus({ tone: "success", text: msg });
      notify(msg, { tone: "success" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Cover art repair failed";
      setActionStatus({ tone: "warning", text: msg });
      notify(msg, { tone: "warning" });
    } finally {
      setBusyTool(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="track-inspector-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] backdrop-blur-md sm:p-4"
    >
      <div className="max-h-[90dvh] w-full min-w-0 max-w-2xl overflow-y-auto rounded-3xl border border-white/[0.11] bg-[#0f1018]/97 p-5 shadow-2xl shadow-black/90 backdrop-blur-3xl sm:p-6">
        {/* Header */}
        <div className="mb-5 flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3.5">
            {effective.coverArtUrl ? (
              <img
                src={effective.coverArtUrl}
                alt={effective.title}
                className="h-14 w-14 shrink-0 rounded-xl object-cover ring-1 ring-white/15"
              />
            ) : (
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-400/25">
                <Disc3 className="h-6 w-6" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-violet-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-violet-200">
                  {effective.source === "downloaded"
                    ? "Offline Cached"
                    : effective.source === "local_private"
                      ? "Local Private"
                      : "Navidrome"}
                </span>
                {purityBadge && (
                  <span
                    data-testid="spectral-purity-badge"
                    title={purityBadge.detail}
                    className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${PURITY_BADGE_CLASSES[purityBadge.tone]}`}
                  >
                    {purityBadge.label}
                  </span>
                )}
                {propForensics?.clippingAlert && (
                  <span
                    data-testid="clipping-alert-badge"
                    className="rounded border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200"
                  >
                    Clipping Alert
                  </span>
                )}
              </div>
              <h2
                id="track-inspector-title"
                className="mt-1 truncate text-lg font-bold text-white"
              >
                {effective.title}
              </h2>
              <p className="truncate text-xs text-zinc-400">
                {effective.artist} · {effective.album}
                {effective.year ? ` (${effective.year})` : ""}
                {effective.trackNumber ? ` · Track ${effective.trackNumber}` : ""}
                {effective.discNumber && effective.discNumber > 1
                  ? ` · Disc ${effective.discNumber}`
                  : ""}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sessionStatus === "authenticated" && effective.source !== "local_private" && (
              <button
                type="button"
                onClick={refreshServerMetadata}
                disabled={refreshing}
                aria-label="Refresh track metadata"
                title="Refresh server metadata"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-zinc-400 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin text-violet-300" : ""}`} />
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close track inspector"
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-zinc-400 transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="space-y-4">
          {/* Compact Companion Actions Row */}
          {companionConnected && effective.source !== "local_private" && (
            <div
              data-testid="track-inspector-actions"
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={Boolean(busyTool)}
                  onClick={() => void handleRepairCoverArt()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-violet-400/35 bg-violet-500/15 px-3 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/25 disabled:opacity-50"
                >
                  {busyTool === "cover" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ImageIcon className="h-3 w-3 text-violet-300" />
                  )}
                  Repair Cover Art
                </button>
              </div>
              {actionStatus && (
                <span
                  role="status"
                  className={`text-[11px] font-medium ${
                    actionStatus.tone === "success"
                      ? "text-emerald-300"
                      : actionStatus.tone === "warning"
                        ? "text-amber-300"
                        : "text-violet-300"
                  }`}
                >
                  {actionStatus.text}
                </span>
              )}
            </div>
          )}

          {/* Audio Format & Codec Specs */}
          <section className="glass-card rounded-2xl p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
              <FileAudio className="h-3.5 w-3.5" />
              Audio Format &amp; Codec Specs
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
              <div>
                <div className="text-[11px] text-zinc-500">Codec / Container</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {(effective.suffix || "unknown").toUpperCase()}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Bit Depth</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.bitDepth ? `${effective.bitDepth}-bit` : "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Sample Rate</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.sampleRateHz
                    ? `${(effective.sampleRateHz / 1000).toFixed(1)} kHz (${effective.sampleRateHz} Hz)`
                    : "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Bitrate</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.bitrateKbps ? `${effective.bitrateKbps} kbps` : "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Channels</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.channels === 2
                    ? "2 (Stereo)"
                    : effective.channels === 1
                      ? "1 (Mono)"
                      : effective.channels
                        ? `${effective.channels}`
                        : "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">File Size / Duration</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {formatBytes(effective.sizeBytes)} · {formatDuration(effective.durationSecs)}
                </div>
              </div>
              {propForensics && (
                <div className="col-span-2 sm:col-span-3">
                  <div className="text-[11px] text-zinc-500">Spectral Forensics</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-200">
                    {typeof propForensics.highFreqRolloffHz === "number" && (
                      <span>Cutoff: {(propForensics.highFreqRolloffHz / 1000).toFixed(1)} kHz</span>
                    )}
                    {typeof propForensics.maxVolumeDb === "number" && (
                      <span>Peak: {propForensics.maxVolumeDb.toFixed(1)} dBFS</span>
                    )}
                    {typeof propForensics.dynamicRangeDb === "number" && (
                      <span>Crest DR: {propForensics.dynamicRangeDb.toFixed(1)} dB</span>
                    )}
                    {propForensics.warnings.length > 0 && (
                      <span className="text-amber-300">{propForensics.warnings[0]}</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* ReplayGain & Loudness Normalization */}
          <section className="glass-card rounded-2xl p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <Activity className="h-3.5 w-3.5" />
                ReplayGain &amp; Loudness
              </div>
              <span className="rounded-full border border-violet-500/30 bg-violet-500/15 px-2.5 py-0.5 text-[10px] font-semibold uppercase text-violet-200">
                Mode: {eqSettings.replayGain}
                {activeReplayGainDb !== undefined ? ` (${formatDb(activeReplayGainDb)})` : ""}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
              <div>
                <div className="text-[11px] text-zinc-500">Track Gain</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.replayGainTrackDb !== undefined
                    ? formatDb(effective.replayGainTrackDb)
                    : companionLoudness
                      ? `${formatDb(-18 - companionLoudness.integratedLufs)}`
                      : "Not tagged"}
                </div>
                {effective.replayGainTrackDb === undefined && companionLoudness && (
                  <div className="text-[10px] text-emerald-300/85">Companion EBU R128</div>
                )}
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Track Peak</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.replayGainTrackPeak !== undefined
                    ? effective.replayGainTrackPeak.toFixed(4)
                    : companionLoudness?.truePeakLinear != null
                      ? companionLoudness.truePeakLinear.toFixed(4)
                      : "—"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Album Gain</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {formatDb(effective.replayGainAlbumDb)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Album Peak</div>
                <div className="mt-0.5 font-mono font-semibold text-zinc-100">
                  {effective.replayGainAlbumPeak !== undefined
                    ? effective.replayGainAlbumPeak.toFixed(4)
                    : "—"}
                </div>
              </div>
            </div>
            {companionLoudness && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2.5 text-[11px]">
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/25">
                  EBU R128 · {companionLoudness.cached ? "Cached" : "Measured"}
                </span>
                <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-zinc-200">
                  Integrated: {companionLoudness.integratedLufs.toFixed(1)} LUFS
                </span>
                <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-zinc-200">
                  -16 LUFS Trim: {formatDb(-16 - companionLoudness.integratedLufs)}
                </span>
                {companionLoudness.loudnessRangeLu !== null && (
                  <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-zinc-200">
                    LRA: {companionLoudness.loudnessRangeLu.toFixed(1)} LU
                  </span>
                )}
              </div>
            )}
          </section>

          {/* File Path & Active Stream Source */}
          <section className="glass-card rounded-2xl p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
              <HardDrive className="h-3.5 w-3.5" />
              Source Path &amp; Stream URI
            </div>
            <div className="space-y-2.5 text-xs">
              <div>
                <div className="text-[11px] text-zinc-500">Server / Local Path</div>
                <div className="mt-0.5 break-all font-mono text-zinc-200">
                  {effective.path || "Virtual / Demo Track"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Transcoding Profile</div>
                <div className="mt-0.5 font-medium text-zinc-200">
                  {streamingQuality === "original" && streamFormat === "raw"
                    ? "Original (Direct Play)"
                    : `${streamingQuality === "original" ? "Source bitrate" : `${streamingQuality} kbps`} · ${streamFormat.toUpperCase()}`}
                </div>
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
                  <span>Masked Stream URI (credentials redacted)</span>
                  <button
                    type="button"
                    onClick={handleCopyUri}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium text-violet-300 hover:bg-white/10 xl:min-h-[28px] xl:min-w-[28px]"
                  >
                    {copiedUri ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    {copiedUri ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="break-all rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 font-mono text-[11px] text-zinc-300">
                  {maskedStreamUri}
                </div>
              </div>
            </div>
          </section>

          {/* Credits & Contributors */}
          {trackCredits.length > 0 && (
            <section className="glass-card rounded-2xl p-4">
              <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                <Users className="h-3.5 w-3.5" />
                Credits &amp; Contributors
              </div>
              <div className="flex flex-wrap gap-1.5">
                {trackCredits.map((credit) => (
                  <button
                    key={`${credit.role}-${credit.name}`}
                    type="button"
                    onClick={() => {
                      setSearchQuery(credit.name);
                      setActiveTab("tracks");
                      handleClose();
                      notify(`Filtering tracks by ${credit.name}`);
                    }}
                    title={`Filter tracks by ${credit.name} (${credit.role})`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] text-zinc-200 transition hover:border-violet-400/40 hover:bg-violet-500/15 hover:text-white"
                  >
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-violet-300">
                      {credit.role}
                    </span>
                    <span className="font-medium">{credit.name}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Web Audio DSP, EQ & Karaoke Chain */}
          <section className="glass-card rounded-2xl p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
              <Sparkles className="h-3.5 w-3.5" />
              Web Audio DSP, EQ &amp; Karaoke Chain
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                Deck {activeDeck} {isTransitioning ? "(Crossfading)" : ""}
              </span>
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                Transition: {transitionMode}
              </span>
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                Karaoke:{" "}
                {karaokeEnabled
                  ? `${Math.round(vocalAttenuation * 100)}% (${vocalPreset})`
                  : "Bypassed"}
              </span>
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                Preamp: {eqSettings.preampDb >= 0 ? "+" : ""}
                {eqSettings.preampDb} dB
              </span>
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                10-Band GEQ: {eqSettings.enabled ? eqSettings.preset : "Bypassed"}
              </span>
              <span className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-zinc-200">
                Speed: {eqSettings.playbackSpeed.toFixed(2)}x
              </span>
            </div>
          </section>

          {/* GamifAI / Mix+ Transition Profile */}
          <section
            data-testid="track-inspector-gamifai-section"
            className="glass-card space-y-3 rounded-2xl p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-cyan-300">
                <Sparkles className="h-3.5 w-3.5" />
                GamifAI · Mix+ Transition Profile
              </div>
              {gamifaiProfile ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/25">
                  <CheckCircle2 className="h-3 w-3" />
                  Indexed · {gamifaiProfile.source}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-zinc-300 ring-1 ring-white/10">
                  {gamifaiLoading ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <AlertTriangle className="h-3 w-3 text-amber-300" />
                  )}
                  {gamifaiLoading ? "Checking…" : "Not Indexed Yet"}
                </span>
              )}
            </div>

            {gamifaiProfile ? (
              <>
                <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                      BPM ({gamifaiProfile.bpmSource})
                    </div>
                    <div className="mt-0.5 font-semibold text-white">
                      {Math.round(gamifaiProfile.bpm)} BPM
                    </div>
                    <div className="text-[10px] text-zinc-400">
                      Grid {gamifaiProfile.beatGridOffsetSec.toFixed(2)}s
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">Beat Confidence</div>
                    <div
                      className={`mt-0.5 font-semibold ${
                        gamifaiProfile.beatConfidence >= 0.55 ? "text-emerald-300" : "text-amber-300"
                      }`}
                    >
                      {Math.round(gamifaiProfile.beatConfidence * 100)}%
                    </div>
                    <div className="text-[10px] text-zinc-400">
                      {gamifaiProfile.beatConfidence >= 0.55 ? "Beatgrid Ready" : "Smooth Fade"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">Intro Window</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {gamifaiProfile.introOnsetSec.toFixed(1)}s → {gamifaiProfile.introPhraseEndSec.toFixed(1)}s
                    </div>
                    <div className="text-[10px] text-zinc-400">
                      {gamifaiProfile.coldOpen ? "Cold Open" : "Gradual Intro"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">Outro Window</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {gamifaiProfile.outroPhraseStartSec.toFixed(1)}s → {gamifaiProfile.outroDecaySec.toFixed(1)}s
                    </div>
                    <div className="text-[10px] text-zinc-400">
                      {typeof gamifaiProfile.outroRampDownSec === "number" &&
                      Number.isFinite(gamifaiProfile.outroRampDownSec)
                        ? `Ramp-Down ${gamifaiProfile.outroRampDownSec.toFixed(1)}s`
                        : gamifaiProfile.abruptEnding
                          ? "Abrupt Cut"
                          : "Smooth Decay"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">Vocals (Start / End)</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {gamifaiProfile.firstVocalSec !== null
                        ? `${gamifaiProfile.firstVocalSec.toFixed(1)}s`
                        : "—"}{" "}
                      /{" "}
                      {gamifaiProfile.lastVocalSec !== null
                        ? `${gamifaiProfile.lastVocalSec.toFixed(1)}s`
                        : "—"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                      Energy (In / Body / Out)
                    </div>
                    <div className="mt-0.5 font-semibold text-white">
                      {Math.round(gamifaiProfile.introEnergy)} / {Math.round(gamifaiProfile.bodyEnergy)} /{" "}
                      {Math.round(gamifaiProfile.outroEnergy)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                      Brightness (In / Out)
                    </div>
                    <div className="mt-0.5 font-semibold text-white">
                      {Math.round(gamifaiProfile.introBrightness * 100)}% /{" "}
                      {Math.round(gamifaiProfile.outroBrightness * 100)}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">Schema</div>
                    <div className="mt-0.5 font-semibold text-white">
                      v{gamifaiProfile.schemaVersion} · {gamifaiProfile.source}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                <span>No GamifAI intro/outro profile cached for this track yet.</span>
                {companionConnected && effective.source !== "local_private" && (
                  <button
                    type="button"
                    disabled={gamifaiLoading}
                    onClick={async () => {
                      setGamifaiLoading(true);
                      try {
                        await prefetchGamifaiProfiles(serverConfig, [effective], {
                          enqueueMissing: true,
                          forceRefresh: true,
                        });
                        let fresh = getCachedGamifaiProfile(effective.id);
                        for (let attempt = 0; attempt < 8 && !fresh; attempt++) {
                          await new Promise((r) => window.setTimeout(r, 1000));
                          await prefetchGamifaiProfiles(serverConfig, [effective], {
                            enqueueMissing: false,
                            forceRefresh: true,
                          });
                          fresh = getCachedGamifaiProfile(effective.id);
                        }
                        setGamifaiProfile(fresh);
                        notify(
                          fresh
                            ? `GamifAI indexed "${effective.title}"`
                            : `Queued "${effective.title}" — check back in a moment`,
                          { tone: fresh ? "success" : "default" }
                        );
                      } catch {
                        notify("GamifAI analysis request failed", { tone: "warning" });
                      } finally {
                        setGamifaiLoading(false);
                      }
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-3 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-50"
                  >
                    {gamifaiLoading ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    Analyze with GamifAI
                  </button>
                )}
              </div>
            )}
          </section>

          {/* Album Completion, Multi-Album & Tag/BPM Health */}
          {trackHealth && (
            <section className="glass-card space-y-3 rounded-2xl p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-violet-300">
                  <Tag className="h-3.5 w-3.5" />
                  Album Completion, Duplicates &amp; Tag Health
                </div>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                    trackHealth.albumStatus === "complete"
                      ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                      : trackHealth.albumStatus === "incomplete"
                        ? "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/30"
                        : "bg-rose-500/15 text-rose-200 ring-1 ring-rose-400/30"
                  }`}
                >
                  {trackHealth.albumStatus === "complete" ? (
                    <CheckCircle2 className="h-3 w-3" />
                  ) : (
                    <AlertTriangle className="h-3 w-3" />
                  )}
                  {trackHealth.albumStatus === "complete"
                    ? `Album Complete (${trackHealth.albumActualCount}/${trackHealth.albumExpectedCount})`
                    : trackHealth.albumStatus === "incomplete"
                      ? `Incomplete (${trackHealth.albumActualCount}/${trackHealth.albumExpectedCount})`
                      : `Overcomplete (${trackHealth.duplicateTrackCount} dup)`}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">BPM Tag</div>
                  <div className={`mt-0.5 font-semibold ${trackHealth.missingBpm ? "text-amber-300" : "text-white"}`}>
                    {effective.bpm && effective.bpm > 0 ? `${Math.round(effective.bpm)} BPM` : "Missing BPM"}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Genre Tag</div>
                  <div className={`mt-0.5 truncate font-semibold ${trackHealth.missingGenre ? "text-amber-300" : "text-white"}`}>
                    {effective.genre?.trim() || "Missing"}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Year Tag</div>
                  <div className={`mt-0.5 font-semibold ${trackHealth.missingYear ? "text-amber-300" : "text-white"}`}>
                    {effective.year || "Missing"}
                  </div>
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Multi-Album</div>
                  <div className={`mt-0.5 font-semibold ${trackHealth.multiAlbumCount > 1 ? "text-amber-300" : "text-emerald-300"}`}>
                    {trackHealth.multiAlbumCount > 1
                      ? `${trackHealth.multiAlbumCount} duplicates`
                      : "Unique"}
                  </div>
                </div>
              </div>

              {sessionStatus === "authenticated" && effective.source !== "local_private" && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={Boolean(busyTool)}
                    onClick={async () => {
                      setBusyTool("tag");
                      try {
                        const res = await tagTracksRemote(serverConfig, "full", [effective]);
                        const firstRes = res.results[0];
                        const detailMsg = firstRes?.message;
                        if (res.tagged > 0 && firstRes) {
                          setLiveTrack((prev) => {
                            const base = prev ?? effective;
                            return {
                              ...base,
                              ...(firstRes.genre ? { genre: firstRes.genre } : {}),
                              ...(firstRes.genres && firstRes.genres.length > 0
                                ? { genres: firstRes.genres }
                                : {}),
                              ...(firstRes.bpm ? { bpm: firstRes.bpm } : {}),
                              ...(firstRes.year ? { year: firstRes.year } : {}),
                            };
                          });
                        }
                        notify(
                          res.tagged > 0
                            ? `Auto-tagged "${effective.title}"${detailMsg ? ` · ${detailMsg}` : " & triggered scan"}`
                            : detailMsg || "Track could not be tagged on disk",
                          { tone: res.tagged > 0 ? "success" : "warning" }
                        );
                        if (res.tagged > 0) {
                          window.setTimeout(() => void refreshServerMetadata(), 2000);
                          window.setTimeout(() => void refreshServerMetadata(), 6000);
                          window.setTimeout(() => void refreshServerMetadata(), 12000);
                        }
                      } catch (err) {
                        notify(err instanceof Error ? err.message : "Auto-tag failed", { tone: "warning" });
                      } finally {
                        setBusyTool(null);
                      }
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-50"
                  >
                    {busyTool === "tag" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Tag className="h-3 w-3 text-violet-300" />}
                    Auto-Tag Track
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyTool)}
                    onClick={async () => {
                      setBusyTool("bpm");
                      try {
                        const res = await tagTracksRemote(serverConfig, "bpm", [effective]);
                        const foundBpm = res.results[0]?.bpm;
                        const detailMsg = res.results[0]?.message;
                        if (res.tagged > 0 && foundBpm) {
                          setLiveTrack((prev) => ({ ...(prev ?? effective), bpm: foundBpm }));
                        }
                        notify(
                          res.tagged > 0
                            ? `Tagged BPM (${foundBpm ?? "?"})${detailMsg ? ` · ${detailMsg}` : ""}`
                            : detailMsg || "No BPM found",
                          { tone: res.tagged > 0 ? "success" : "warning" }
                        );
                      } catch (err) {
                        notify(err instanceof Error ? err.message : "BPM tagging failed", { tone: "warning" });
                      } finally {
                        setBusyTool(null);
                      }
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3 text-[11px] font-semibold text-zinc-100 transition hover:bg-white/[0.12] disabled:opacity-50"
                  >
                    {busyTool === "bpm" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Activity className="h-3 w-3 text-sky-300" />}
                    Tag BPM
                  </button>
                </div>
              )}
            </section>
          )}
        </div>

        {/* Footer */}
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              handleClose();
              setEqModalOpen(true);
            }}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-white/10 bg-white/[0.05] px-4 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.1]"
          >
            <Sliders className="h-3.5 w-3.5 text-violet-300" />
            Open Equalizer
          </button>
          <button
            type="button"
            onClick={handleClose}
            className="inline-flex min-h-[44px] items-center rounded-xl bg-violet-600 px-5 py-2 text-xs font-semibold text-white transition hover:bg-violet-500"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
