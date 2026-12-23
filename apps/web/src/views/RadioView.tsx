import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookmarkCheck,
  BookmarkPlus,
  ExternalLink,
  Globe,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { InternetRadioStation } from "../lib/subsonic";
import { getActiveSubsonicClient } from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { toSafeExternalHttpUrl } from "../lib/safeUrl";
import { notify } from "../store/useToastStore";
import type { Track } from "../types/music";

interface DirectoryStation {
  stationuuid: string;
  name: string;
  url_resolved: string;
  url: string;
  homepage: string;
  favicon: string;
  country: string;
  countrycode: string;
  tags: string;
  codec: string;
  bitrate: number;
}

const LOCAL_RADIO_STORAGE_KEY = "gamify_local_radio_stations_v1";

const DIRECTORY_TAGS = [
  { label: "Top Live", tag: "" },
  { label: "Lo-Fi", tag: "lofi" },
  { label: "J-Pop", tag: "jpop" },
  { label: "Anime", tag: "anime" },
  { label: "Electronic", tag: "electronic" },
  { label: "Synthwave", tag: "synthwave" },
  { label: "Jazz", tag: "jazz" },
  { label: "Rock", tag: "rock" },
  { label: "Ambient", tag: "ambient" },
  { label: "Classical", tag: "classical" },
] as const;

function readLocalStations(): InternetRadioStation[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_RADIO_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalStations(list: InternetRadioStation[]): void {
  try {
    window.localStorage.setItem(LOCAL_RADIO_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

function stationToTrack(station: {
  id: string;
  name: string;
  streamUrl: string;
  homePageUrl?: string;
  favicon?: string;
  subtitle?: string;
  codec?: string;
  bitrate?: number;
}): Track {
  let hostLabel = station.subtitle || "Live Internet Radio";
  if (!station.subtitle && station.homePageUrl) {
    try {
      hostLabel = new URL(station.homePageUrl).hostname.replace(/^www\./, "");
    } catch {
      hostLabel = "Live Internet Radio";
    }
  }
  return {
    id: `radio-${station.id}`,
    title: station.name,
    artist: hostLabel,
    album: "Internet Radio",
    durationSecs: 0,
    coverArtUrl: station.favicon || "/icons/iconlogo.svg",
    streamUrl: station.streamUrl,
    suffix: station.codec ? station.codec.toLowerCase() : "stream",
    bitrateKbps: station.bitrate || 128,
    palette: ["#6366f1", "#4c1d95", "#0f172a"],
    source: "local_private",
    genre: "Internet Radio",
  };
}

export function RadioView() {
  const currentTrack = useEmifyStore((s) => s.currentTrack);
  const isPlaying = useEmifyStore((s) => s.isPlaying);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const togglePlay = useEmifyStore((s) => s.togglePlay);

  // Navidrome saved stations
  const [stations, setStations] = useState<InternetRadioStation[]>([]);
  const [loadingStations, setLoadingStations] = useState(false);
  const [stationSearch, setStationSearch] = useState("");
  const [usingNavidrome, setUsingNavidrome] = useState(false);

  // Add / edit station form
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formName, setFormName] = useState("");
  const [formStreamUrl, setFormStreamUrl] = useState("");
  const [formHomepageUrl, setFormHomepageUrl] = useState("");
  const [savingStation, setSavingStation] = useState(false);

  // Worldwide Radio Browser directory
  const [directoryQuery, setDirectoryQuery] = useState("");
  const [directoryTag, setDirectoryTag] = useState<string>("");
  const [directoryStations, setDirectoryStations] = useState<DirectoryStation[]>([]);
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);

  const loadSavedStations = useCallback(async () => {
    const client = getActiveSubsonicClient();
    if (!client) {
      setUsingNavidrome(false);
      setStations(readLocalStations());
      return;
    }
    setLoadingStations(true);
    try {
      const list = await client.getInternetRadioStations();
      setUsingNavidrome(true);
      setStations(list);
    } catch {
      setUsingNavidrome(false);
      setStations(readLocalStations());
    } finally {
      setLoadingStations(false);
    }
  }, []);

  useEffect(() => {
    void loadSavedStations();
  }, [loadSavedStations]);

  const fetchDirectory = useCallback(async (query: string, tag: string) => {
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
      return;
    }
    setLoadingDirectory(true);
    setDirectoryError(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 7000);
    try {
      const params = new URLSearchParams({
        limit: "24",
        hidebroken: "true",
        order: "votes",
        reverse: "true",
      });
      if (query.trim()) {
        params.set("name", query.trim());
      } else if (tag) {
        params.set("tag", tag);
      }
      const res = await fetch(
        `https://de1.api.radio-browser.info/json/stations/search?${params.toString()}`,
        { signal: controller.signal }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as DirectoryStation[];
      setDirectoryStations(
        (Array.isArray(data) ? data : []).filter((s) => Boolean(s.url_resolved || s.url))
      );
    } catch {
      setDirectoryError("Could not reach the Radio Browser directory right now.");
    } finally {
      window.clearTimeout(timer);
      setLoadingDirectory(false);
    }
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => {
      void fetchDirectory(directoryQuery, directoryTag);
    }, directoryQuery.trim() ? 320 : 0);
    return () => window.clearTimeout(id);
  }, [directoryQuery, directoryTag, fetchDirectory]);

  const filteredSaved = useMemo(() => {
    const q = stationSearch.trim().toLowerCase();
    if (!q) return stations;
    return stations.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.streamUrl.toLowerCase().includes(q) ||
        (s.homePageUrl && s.homePageUrl.toLowerCase().includes(q))
    );
  }, [stations, stationSearch]);

  const savedUrls = useMemo(
    () => new Set(stations.map((s) => s.streamUrl.trim().toLowerCase())),
    [stations]
  );

  const handlePlayStation = (station: {
    id: string;
    name: string;
    streamUrl: string;
    homePageUrl?: string;
    favicon?: string;
    subtitle?: string;
    codec?: string;
    bitrate?: number;
  }) => {
    if (currentTrack?.streamUrl === station.streamUrl) {
      togglePlay();
      return;
    }
    const track = stationToTrack(station);
    playTrack(track, [track]);
  };

  const openAddForm = () => {
    setEditingId(null);
    setFormName("");
    setFormStreamUrl("");
    setFormHomepageUrl("");
    setFormOpen(true);
  };

  const openEditForm = (station: InternetRadioStation) => {
    setEditingId(station.id);
    setFormName(station.name);
    setFormStreamUrl(station.streamUrl);
    setFormHomepageUrl(station.homePageUrl || "");
    setFormOpen(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = formName.trim();
    const streamUrl = formStreamUrl.trim();
    const homePageUrl = formHomepageUrl.trim() || undefined;
    if (!name || !streamUrl) return;

    setSavingStation(true);
    try {
      const client = getActiveSubsonicClient();
      if (client) {
        if (editingId) {
          await client.updateInternetRadioStation(editingId, name, streamUrl, homePageUrl);
          notify(`Updated "${name}"`, { tone: "success" });
        } else {
          await client.createInternetRadioStation(name, streamUrl, homePageUrl);
          notify(`Added "${name}" to Navidrome`, { tone: "success" });
        }
        await loadSavedStations();
      } else {
        const next = editingId
          ? stations.map((s) =>
              s.id === editingId ? { ...s, name, streamUrl, homePageUrl } : s
            )
          : [{ id: `local-${Date.now()}`, name, streamUrl, homePageUrl }, ...stations];
        setStations(next);
        writeLocalStations(next);
        notify(editingId ? `Updated "${name}"` : `Saved "${name}"`, { tone: "success" });
      }
      setFormOpen(false);
      setEditingId(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save radio station", {
        tone: "warning",
      });
    } finally {
      setSavingStation(false);
    }
  };

  const handleDeleteStation = async (station: InternetRadioStation) => {
    try {
      const client = getActiveSubsonicClient();
      if (client && usingNavidrome) {
        await client.deleteInternetRadioStation(station.id);
        await loadSavedStations();
      } else {
        const next = stations.filter((s) => s.id !== station.id);
        setStations(next);
        writeLocalStations(next);
      }
      notify(`Removed "${station.name}"`, { tone: "default" });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to delete station", {
        tone: "warning",
      });
    }
  };

  const handleQuickSaveDirectory = async (st: DirectoryStation) => {
    const streamUrl = (st.url_resolved || st.url).trim();
    if (!streamUrl) return;
    const name = st.name.trim() || "Internet Radio";
    const homePageUrl = st.homepage?.trim() || undefined;
    try {
      const client = getActiveSubsonicClient();
      if (client) {
        await client.createInternetRadioStation(name, streamUrl, homePageUrl);
        await loadSavedStations();
        notify(`Saved "${name}" to Navidrome`, { tone: "success" });
      } else {
        const next = [
          { id: `local-${Date.now()}`, name, streamUrl, homePageUrl },
          ...stations,
        ];
        setStations(next);
        writeLocalStations(next);
        notify(`Saved "${name}"`, { tone: "success" });
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save station", {
        tone: "warning",
      });
    }
  };

  return (
    <div className="min-w-0 space-y-6 pb-8">
      {/* Slim Header */}
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Radio className="h-5 w-5 text-violet-400" />
            <h1 className="text-xl font-bold tracking-tight text-white">Internet Radio</h1>
            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-zinc-400">
              {stations.length} saved
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            Stream live internet radio stations saved in Navidrome or tune into worldwide broadcasts
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadSavedStations()}
            disabled={loadingStations}
            title="Refresh saved stations"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingStations ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={openAddForm}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-white px-3.5 text-xs font-semibold text-black shadow-md transition hover:bg-zinc-200"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Station
          </button>
        </div>
      </div>

      {/* Add / Edit Station Form */}
      {formOpen && (
        <form
          onSubmit={handleSaveForm}
          className="glass-panel space-y-3 rounded-2xl border border-violet-400/25 p-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              {editingId ? "Edit Radio Station" : "Add Internet Radio Station"}
            </h2>
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              aria-label="Close station form"
              className="rounded-full p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              type="text"
              required
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="Station name (e.g. SomaFM Groove Salad)"
              aria-label="Station name"
              className="h-10 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
            />
            <input
              type="url"
              required
              value={formStreamUrl}
              onChange={(e) => setFormStreamUrl(e.target.value)}
              placeholder="Stream URL (https://...)"
              aria-label="Stream URL"
              className="h-10 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
            />
            <input
              type="url"
              value={formHomepageUrl}
              onChange={(e) => setFormHomepageUrl(e.target.value)}
              placeholder="Homepage URL (optional)"
              aria-label="Homepage URL"
              className="h-10 rounded-xl border border-white/10 bg-white/[0.05] px-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/60"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="h-8 rounded-full border border-white/10 bg-white/[0.04] px-3.5 text-xs text-zinc-300 hover:bg-white/[0.08]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingStation}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-violet-500 px-4 text-xs font-semibold text-white hover:bg-violet-400 disabled:opacity-50"
            >
              {savingStation && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {editingId ? "Save Changes" : "Save Station"}
            </button>
          </div>
        </form>
      )}

      {/* Section 1: Saved Stations (Navidrome) */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">
            {usingNavidrome ? "Your Navidrome Stations" : "Saved Stations"}
          </h2>
          {stations.length > 0 && (
            <div className="relative w-full sm:w-56">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                value={stationSearch}
                onChange={(e) => setStationSearch(e.target.value)}
                placeholder="Filter saved stations…"
                className="h-8 w-full rounded-full border border-white/[0.08] bg-white/[0.04] pl-8 pr-3 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-violet-400/50"
              />
            </div>
          )}
        </div>

        {loadingStations && stations.length === 0 ? (
          <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl p-8 text-xs text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            Loading internet radio stations…
          </div>
        ) : filteredSaved.length === 0 ? (
          <div className="glass-panel rounded-2xl p-7 text-center">
            <Radio className="mx-auto mb-2 h-7 w-7 text-zinc-600" />
            <p className="text-xs font-medium text-zinc-300">
              {stations.length === 0
                ? "No saved internet radio stations yet"
                : "No saved stations match your filter"}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              Add a custom stream URL above or save any live station from the worldwide directory below.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {filteredSaved.map((station) => {
              const active = currentTrack?.streamUrl === station.streamUrl;
              const playingThis = active && isPlaying;
              return (
                <div
                  key={station.id}
                  onClick={() => handlePlayStation(station)}
                  className={`glass-card group flex cursor-pointer items-center gap-3 rounded-xl p-3 transition ${
                    active
                      ? "border-violet-400/45 bg-violet-500/[0.12]"
                      : "hover:border-white/15 hover:bg-white/[0.07]"
                  }`}
                >
                  <div
                    className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition ${
                      playingThis
                        ? "bg-violet-500 text-white shadow-lg shadow-violet-500/30"
                        : "bg-white/[0.06] text-violet-300 group-hover:bg-violet-500 group-hover:text-white"
                    }`}
                  >
                    {playingThis ? (
                      <Pause className="h-4 w-4 fill-current" />
                    ) : (
                      <Play className="ml-0.5 h-4 w-4 fill-current" />
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-white">
                        {station.name}
                      </span>
                      {playingThis && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-300">
                          Live
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-zinc-500">
                      {station.homePageUrl || station.streamUrl}
                    </div>
                  </div>

                  <div
                    className="flex shrink-0 items-center gap-1 opacity-75 transition group-hover:opacity-100"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {(() => {
                      const safeHomePageUrl = toSafeExternalHttpUrl(station.homePageUrl);
                      if (!safeHomePageUrl) return null;
                      return (
                        <a
                          href={safeHomePageUrl}
                          target="_blank"
                          rel="noreferrer"
                          title="Open station website"
                          className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      );
                    })()}
                    <button
                      type="button"
                      onClick={() => openEditForm(station)}
                      title="Edit station"
                      className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteStation(station)}
                      title="Remove station"
                      className="rounded-lg p-1.5 text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Worldwide Live Radio Directory */}
      <section className="space-y-3 pt-2">
        <div className="flex flex-col justify-between gap-2.5 sm:flex-row sm:items-center">
          <div className="flex items-center gap-2">
            <Globe className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-zinc-100">Worldwide Radio Directory</h2>
          </div>

          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="search"
              value={directoryQuery}
              onChange={(e) => setDirectoryQuery(e.target.value)}
              placeholder="Search 30,000+ live stations…"
              aria-label="Search worldwide internet radio"
              className="h-8 w-full rounded-full border border-white/[0.08] bg-white/[0.05] pl-8 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400/55"
            />
          </div>
        </div>

        {/* Genre / Tag Pills */}
        <div
          data-allow-horizontal-scroll="true"
          className="flex items-center gap-1.5 overflow-x-auto pb-1"
        >
          {DIRECTORY_TAGS.map((item) => {
            const active = !directoryQuery.trim() && directoryTag === item.tag;
            return (
              <button
                key={item.label}
                type="button"
                onClick={() => {
                  setDirectoryQuery("");
                  setDirectoryTag(item.tag);
                }}
                className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-medium transition ${
                  active
                    ? "bg-white text-black font-semibold shadow-sm"
                    : "border border-white/[0.07] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-100"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {loadingDirectory ? (
          <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl p-8 text-xs text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            Tuning into live directory…
          </div>
        ) : directoryError ? (
          <div className="glass-panel flex items-center justify-between gap-3 rounded-2xl p-5 text-xs text-zinc-400">
            <span>{directoryError}</span>
            <button
              type="button"
              onClick={() => void fetchDirectory(directoryQuery, directoryTag)}
              className="rounded-full border border-white/10 bg-white/[0.06] px-3 py-1 text-zinc-200 hover:bg-white/[0.12]"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {directoryStations.map((st) => {
              const streamUrl = (st.url_resolved || st.url).trim();
              const active = currentTrack?.streamUrl === streamUrl;
              const playingThis = active && isPlaying;
              const isSaved = savedUrls.has(streamUrl.toLowerCase());

              return (
                <div
                  key={st.stationuuid}
                  onClick={() =>
                    handlePlayStation({
                      id: st.stationuuid,
                      name: st.name.trim() || "Internet Radio",
                      streamUrl,
                      homePageUrl: st.homepage || undefined,
                      favicon: st.favicon || undefined,
                      subtitle: [st.country, st.codec && st.bitrate ? `${st.codec} ${st.bitrate}k` : st.codec]
                        .filter(Boolean)
                        .join(" · "),
                      codec: st.codec,
                      bitrate: st.bitrate,
                    })
                  }
                  className={`glass-card group flex cursor-pointer items-center gap-3 rounded-xl p-3 transition ${
                    active
                      ? "border-violet-400/45 bg-violet-500/[0.12]"
                      : "hover:border-white/15 hover:bg-white/[0.07]"
                  }`}
                >
                  <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl bg-white/[0.06]">
                    {st.favicon ? (
                      <img
                        src={st.favicon}
                        alt=""
                        loading="lazy"
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                    <div
                      className={`absolute inset-0 flex items-center justify-center transition ${
                        playingThis
                          ? "bg-violet-600/80 text-white"
                          : "bg-black/30 text-white opacity-0 group-hover:opacity-100"
                      }`}
                    >
                      {playingThis ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="ml-0.5 h-4 w-4 fill-current" />
                      )}
                    </div>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-white">
                      {st.name.trim() || "Untitled Station"}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10px] text-zinc-400">
                      {st.countrycode && (
                        <span className="rounded bg-white/[0.08] px-1 py-0.2 font-mono text-[9px] text-zinc-300">
                          {st.countrycode}
                        </span>
                      )}
                      {st.codec && (
                        <span className="font-mono uppercase text-violet-300/90">
                          {st.codec}
                          {st.bitrate ? ` · ${st.bitrate}k` : ""}
                        </span>
                      )}
                      {st.tags && (
                        <span className="truncate text-zinc-500">
                          {st.tags.split(",").slice(0, 2).join(", ")}
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isSaved}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleQuickSaveDirectory(st);
                    }}
                    title={isSaved ? "Already saved" : "Save to Navidrome"}
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition ${
                      isSaved
                        ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                        : "border-white/10 bg-white/[0.05] text-zinc-300 hover:border-violet-400/40 hover:bg-violet-500/20 hover:text-white"
                    }`}
                  >
                    {isSaved ? (
                      <BookmarkCheck className="h-3.5 w-3.5" />
                    ) : (
                      <BookmarkPlus className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
