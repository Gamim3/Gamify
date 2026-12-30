import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Cast,
  CloudUpload,
  Tag,
  Disc3,
  Heart,
  Home,
  Mic2,
  Music,
  Play,
  Radio,
  Search,
  Settings,
  Sliders,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import { fuzzyMatchAny } from "../lib/fuzzySearch";
import { isThinViewEnabled, thinSearchAll } from "../lib/thinViewBridge";
import type { Album, ArtistSummary, Track } from "../types/music";
import {
  filterTracks,
  findMatchingLyricSnippet,
  hydrateCachedLyricsIndex,
  parsePowerSearchQuery,
} from "../lib/trackQuery";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

interface PaletteItem {
  id: string;
  group: "Actions" | "Navigate" | "Tracks" | "Albums" | "Artists" | "Playlists";
  label: string;
  subtitle?: string;
  icon: typeof Play;
  cover?: string;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const tracks = useEmifyStore((s) => s.tracks);
  const albums = useEmifyStore((s) => s.albums);
  const artists = useEmifyStore((s) => s.artists);
  const playlists = useEmifyStore((s) => s.playlists);
  const thinViewActive = useEmifyStore((s) => s.thinViewActive);
  const demoMode = useEmifyStore((s) => s.serverConfig.demoMode);
  const getCatalogServerKey = useEmifyStore((s) => s.getCatalogServerKey);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const karaokeEnabled = useEmifyStore((s) => s.karaokeEnabled);

  const setActiveTab = useEmifyStore((s) => s.setActiveTab);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const togglePlay = useEmifyStore((s) => s.togglePlay);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const openArtist = useEmifyStore((s) => s.openArtist);
  const openPlaylist = useEmifyStore((s) => s.openPlaylist);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);
  const setSettingsModalOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const setNowPlayingOpen = useEmifyStore((s) => s.setNowPlayingOpen);
  const setTransitionMode = useEmifyStore((s) => s.setTransitionMode);
  const setKaraokeEnabled = useEmifyStore((s) => s.setKaraokeEnabled);
  const createJamSession = useEmifyStore((s) => s.createJamSession);

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [lyricsIndexTick, setLyricsIndexTick] = useState(0);
  const [thinSearchResults, setThinSearchResults] = useState<{
    tracks: Track[];
    albums: Album[];
    artists: ArtistSummary[];
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !thinViewActive || demoMode || !isThinViewEnabled()) {
      setThinSearchResults(null);
      return;
    }
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setThinSearchResults(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void thinSearchAll(getCatalogServerKey(), trimmed, 16)
        .then((res) => {
          if (!cancelled) setThinSearchResults(res);
        })
        .catch(() => {
          if (!cancelled) setThinSearchResults(null);
        });
    }, 75);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, thinViewActive, demoMode, getCatalogServerKey]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
      if (!IS_GAMIFY_LITE) {
        void hydrateCachedLyricsIndex()
          .then((count) => {
            if (count > 0) setLyricsIndexTick((n) => n + 1);
          })
          .catch(() => {});
      }
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    const actions: PaletteItem[] = [
      {
        id: "act-play",
        group: "Actions",
        label: isPlaying ? "Pause Playback" : "Resume Playback",
        subtitle: "Space",
        icon: Play,
        run: () => togglePlay(),
      },
      {
        id: "act-automix",
        group: "Actions",
        label: !IS_GAMIFY_LITE
          ? transitionMode === "myxer"
            ? "Switch to Gapless Mode"
            : "Enable Myxer v3 Transitions"
          : transitionMode === "auto_mix"
            ? "Switch to Gapless Mode"
            : "Enable FlowMix Transitions",
        subtitle: `Current: ${transitionMode.replace("_", " ")}`,
        icon: Sparkles,
        run: () => {
          const next = !IS_GAMIFY_LITE
            ? transitionMode === "myxer"
              ? "gapless"
              : "myxer"
            : transitionMode === "auto_mix"
              ? "gapless"
              : "auto_mix";
          setTransitionMode(next);
          notify(
            `Transition mode: ${
              next === "myxer" ? "Myxer v3" : next === "auto_mix" ? "FlowMix" : "Gapless"
            }`
          );
        },
      },
      {
        id: "act-karaoke",
        group: "Actions",
        label: karaokeEnabled ? "Disable Karaoke Mode" : "Launch Karaoke Stage",
        subtitle: "Mid/Side vocal attenuation + synced lyrics",
        icon: Mic2,
        run: () => {
          setKaraokeEnabled(!karaokeEnabled);
          if (!karaokeEnabled) setNowPlayingOpen(true);
          notify(!karaokeEnabled ? "Karaoke mode enabled" : "Karaoke mode disabled");
        },
      },
      {
        id: "act-eq",
        group: "Actions",
        label: "Open 10-Band Equalizer & Sleep Timer",
        subtitle: "Preamp, AutoEQ presets, ReplayGain, speed",
        icon: Sliders,
        run: () => setEqModalOpen(true),
      },
      {
        id: "act-jamify",
        group: "Actions",
        label: "Start Synced Jamify Session",
        subtitle: "Collaborative listening with QR & guest link",
        icon: Users,
        run: () => {
          setActiveTab("connect");
          void createJamSession(false);
        },
      },
      {
        id: "act-settings",
        group: "Actions",
        label: "Open Settings & Preferences",
        subtitle: "Density, streaming quality, scrobbling",
        icon: Settings,
        run: () => setSettingsModalOpen(true),
      },
    ];

    const navs: PaletteItem[] = [
      { id: "nav-home", group: "Navigate", label: "Go to Home", icon: Home, run: () => setActiveTab("home") },
      { id: "nav-albums", group: "Navigate", label: "Go to Albums", icon: Disc3, run: () => setActiveTab("albums") },
      { id: "nav-tracks", group: "Navigate", label: "Go to Tracks", icon: Music, run: () => setActiveTab("tracks") },
      { id: "nav-artists", group: "Navigate", label: "Go to Artists", icon: Mic2, run: () => setActiveTab("artists") },
      { id: "nav-favs", group: "Navigate", label: "Go to Favorites", icon: Heart, run: () => setActiveTab("favorites") },
      { id: "nav-radio", group: "Navigate", label: "Go to Radio & Song Paths", icon: Radio, run: () => setActiveTab("radio") },
      { id: "nav-ingest", group: "Navigate", label: "Go to Local Upload", icon: CloudUpload, run: () => setActiveTab("ingest") },
      { id: "nav-tagger", group: "Navigate", label: "Go to Tag Studio (Picard)", icon: Tag, run: () => setActiveTab("tagger") },
      { id: "nav-connect", group: "Navigate", label: "Go to Connect, Cast & Jamify", icon: Cast, run: () => setActiveTab("connect") },
    ];

    const match = (text: string, sub?: string) => {
      if (!q) return true;
      if (text.toLowerCase().includes(q) || (sub?.toLowerCase().includes(q) ?? false)) {
        return true;
      }
      return q.length >= 3 && fuzzyMatchAny(q, [text, sub]) > 0;
    };

    if (q) {
      const parsedPower = !IS_GAMIFY_LITE ? parsePowerSearchQuery(query) : null;
      if (parsedPower && parsedPower.hasTokens) {
        const matchedTracks = filterTracks(tracks, { query }).slice(0, 12);
        const lyricPhrase = parsedPower.lyricsPhrases[0] ?? null;
        for (const t of matchedTracks) {
          const snippet = lyricPhrase ? findMatchingLyricSnippet(t, lyricPhrase) : null;
          out.push({
            id: `trk-${t.id}`,
            group: "Tracks",
            label: t.title,
            subtitle: snippet
              ? `♪ "${snippet}" · ${t.artist}`
              : `${t.artist} · ${t.album}${t.bpm ? ` · ${Math.round(t.bpm)} BPM` : ""}`,
            icon: Music,
            cover: t.coverArtUrl,
            run: () => playTrack(t, matchedTracks),
          });
        }
      } else {
        const searchTracksPool =
          thinSearchResults && thinSearchResults.tracks.length > 0
            ? [
                ...thinSearchResults.tracks,
                ...tracks.filter((t) => !thinSearchResults.tracks.some((st) => st.id === t.id)),
              ]
            : tracks;
        for (const t of searchTracksPool) {
          if (
            (thinSearchResults && thinSearchResults.tracks.some((st) => st.id === t.id)) ||
            match(t.title, `${t.artist} ${t.album}`)
          ) {
            out.push({
              id: `trk-${t.id}`,
              group: "Tracks",
              label: t.title,
              subtitle: `${t.artist} · ${t.album}`,
              icon: Music,
              cover: t.coverArtUrl,
              run: () => playTrack(t, searchTracksPool),
            });
            if (out.filter((x) => x.group === "Tracks").length >= 6) break;
          }
        }
      }
      const searchAlbumsPool =
        thinSearchResults && thinSearchResults.albums.length > 0
          ? [
              ...thinSearchResults.albums,
              ...albums.filter((a) => !thinSearchResults.albums.some((sa) => sa.id === a.id)),
            ]
          : albums;
      for (const a of searchAlbumsPool) {
        if (
          (thinSearchResults && thinSearchResults.albums.some((sa) => sa.id === a.id)) ||
          match(a.name, a.artist)
        ) {
          out.push({
            id: `alb-${a.id}`,
            group: "Albums",
            label: a.name,
            subtitle: `${a.artist}${a.year ? ` · ${a.year}` : ""}`,
            icon: Disc3,
            cover: a.coverArtUrl,
            run: () => void openAlbum(a),
          });
          if (out.filter((x) => x.group === "Albums").length >= 4) break;
        }
      }
      const searchArtistsPool =
        thinSearchResults && thinSearchResults.artists.length > 0
          ? [
              ...thinSearchResults.artists,
              ...artists.filter((ar) => !thinSearchResults.artists.some((sa) => sa.id === ar.id)),
            ]
          : artists;
      for (const ar of searchArtistsPool) {
        if (
          (thinSearchResults && thinSearchResults.artists.some((sa) => sa.id === ar.id)) ||
          match(ar.name)
        ) {
          out.push({
            id: `art-${ar.id}`,
            group: "Artists",
            label: ar.name,
            subtitle: `${ar.albumCount} albums`,
            icon: Mic2,
            cover: ar.coverArtUrl,
            run: () => void openArtist(ar.name, ar.id),
          });
          if (out.filter((x) => x.group === "Artists").length >= 4) break;
        }
      }
      for (const pl of playlists) {
        if (match(pl.name)) {
          out.push({
            id: `pl-${pl.id}`,
            group: "Playlists",
            label: pl.name,
            subtitle: `${pl.songCount} tracks`,
            icon: Music,
            cover: pl.coverArtUrl,
            run: () => void openPlaylist(pl),
          });
          if (out.filter((x) => x.group === "Playlists").length >= 3) break;
        }
      }
    }

    for (const a of actions) {
      if (match(a.label, a.subtitle)) out.push(a);
    }
    for (const n of navs) {
      if (match(n.label)) out.push(n);
    }

    return out;
  }, [
    query,
    lyricsIndexTick,
    thinSearchResults,
    tracks,
    albums,
    artists,
    playlists,
    isPlaying,
    transitionMode,
    karaokeEnabled,
    setActiveTab,
    playTrack,
    togglePlay,
    openAlbum,
    openArtist,
    openPlaylist,
    setEqModalOpen,
    setSettingsModalOpen,
    setNowPlayingOpen,
    setTransitionMode,
    setKaraokeEnabled,
    createJamSession,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const clampedIdx = Math.min(selectedIdx, Math.max(0, items.length - 1));

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => (items.length > 0 ? (i + 1) % items.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => (items.length > 0 ? (i - 1 + items.length) % items.length : 0));
    } else if (e.key === "Enter" && items[clampedIdx]) {
      e.preventDefault();
      items[clampedIdx].run();
      onClose();
    }
  };

  const modal = (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[9996] flex items-start justify-center bg-black/65 px-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:px-4 sm:pt-[12vh]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="flex max-h-[85dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#141520] shadow-2xl shadow-black/85"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.08] px-3.5 py-2.5 sm:gap-3 sm:px-4 sm:py-3">
          <Search className="h-4 w-4 shrink-0 text-violet-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              IS_GAMIFY_LITE
                ? "Search tracks, albums, artists, or type a command…"
                : 'Search or filter: bpm:120..140 key:8A codec:flac lyrics:"phrase"…'
            }
            className="min-w-0 flex-1 bg-transparent text-base text-white placeholder-zinc-500 outline-none sm:text-sm"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white sm:hidden"
          >
            <X className="h-4 w-4" />
          </button>
          <kbd className="hidden rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 sm:inline-block">
            ESC
          </kbd>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500">No matches found.</div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const selected = idx === clampedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition ${
                    selected ? "bg-violet-500/20 text-white" : "text-zinc-300 hover:bg-white/[0.05]"
                  }`}
                >
                  {item.cover ? (
                    <img src={item.cover} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
                  ) : (
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-violet-300">
                      <Icon className="h-4 w-4" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-white">{item.label}</div>
                    {item.subtitle && (
                      <div className="truncate text-[11px] text-zinc-400">{item.subtitle}</div>
                    )}
                  </div>
                  <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-zinc-500">
                    {item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/[0.06] px-4 py-2 text-[10px] text-zinc-500">
          <span>↑↓ Navigate · ↵ Select</span>
          <span>Ctrl+K / Cmd+K</span>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
