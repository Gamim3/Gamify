import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Database,
  Keyboard,
  Loader2,
  Maximize2,
  PictureInPicture2,
  Pin,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wifi,
} from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  DEFAULT_GLOBAL_SHORTCUTS,
  getDesktopShellState,
  getNativeBridge,
  loadSavedGlobalShortcuts,
  saveGlobalShortcuts,
  subscribeDesktopShellState,
} from "../lib/nativeBridge";
import {
  loadAutoOfflineConfig,
  subscribeAutoOfflineConfig,
  type AutoOfflineConfig,
} from "../lib/offlineCache";
import { loadLocalSmartPlaylists, type SmartPlaylistDefinition } from "../lib/smartPlaylist";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";

const AUTO_OFFLINE_BUDGET_GB_OPTIONS = [1, 2, 4, 8, 16] as const;

export function SmartAutoOfflineSettingsCard() {
  const storeConfig = useEmifyStore((s) => s.autoOfflineConfig);
  const autoOfflineSyncing = useEmifyStore((s) => s.autoOfflineSyncing);
  const updateAutoOfflineConfig = useEmifyStore((s) => s.updateAutoOfflineConfig);
  const runSmartAutoOfflineSync = useEmifyStore((s) => s.runSmartAutoOfflineSync);
  const tracks = useEmifyStore((s) => s.tracks);

  const [persistedCfg, setPersistedCfg] = useState<AutoOfflineConfig>(() =>
    loadAutoOfflineConfig()
  );
  const [smartPlaylists, setSmartPlaylists] = useState<SmartPlaylistDefinition[]>(() =>
    loadLocalSmartPlaylists()
  );

  useEffect(() => {
    setPersistedCfg(loadAutoOfflineConfig());
    setSmartPlaylists(loadLocalSmartPlaylists());
    return subscribeAutoOfflineConfig(() => {
      setPersistedCfg(loadAutoOfflineConfig());
    });
  }, [tracks.length]);

  if (IS_GAMIFY_LITE) return null;

  const cfg = storeConfig ?? persistedCfg;
  const isOpus160 = cfg.cacheFormat === "opus_160";
  const starredCount = tracks.filter((t) => t.starred).length;

  const applyPatch = async (patch: Partial<AutoOfflineConfig>) => {
    const next = await updateAutoOfflineConfig(patch);
    setPersistedCfg(next);
  };

  const toggleSmartPlaylist = async (id: string) => {
    const exists = cfg.autoSyncSmartPlaylistIds.includes(id);
    const nextIds = exists
      ? cfg.autoSyncSmartPlaylistIds.filter((x) => x !== id)
      : [...cfg.autoSyncSmartPlaylistIds, id];
    await applyPatch({ autoSyncSmartPlaylistIds: nextIds });
  };

  const handleSyncNow = async () => {
    const res = await runSmartAutoOfflineSync();
    if (res.queued > 0) {
      notify(
        `Auto-Offline cached ${res.queued} track${res.queued === 1 ? "" : "s"}${
          isOpus160 ? " as Opus 160 kbps" : ""
        }`,
        { tone: "success" }
      );
    } else if (res.reason === "cellular_blocked") {
      notify("Auto-Offline paused on metered cellular (Wi-Fi Only is active)", {
        tone: "warning",
      });
    } else if (res.reason === "quota_full") {
      notify("Auto-Offline budget is full — raise GB budget or clear old cache", {
        tone: "warning",
      });
    } else if (res.reason === "no_rules_enabled") {
      notify("Enable Starred Tracks or at least one Smart Playlist rule first", {
        tone: "warning",
      });
    } else {
      notify("All matching Auto-Offline tracks are already cached", { tone: "success" });
    }
  };

  return (
    <div
      data-testid="settings-smart-auto-offline"
      className="gamify-settings-inset space-y-3 rounded-xl border border-violet-400/25 bg-violet-500/[0.04] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 text-violet-300" />
          <span className="text-xs font-bold text-white">
            Smart Auto-Offline Rules &amp; Mobile Opus 160k
          </span>
        </div>
        <button
          type="button"
          data-testid="auto-offline-sync-now-btn"
          disabled={autoOfflineSyncing}
          onClick={() => void handleSyncNow()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/20 px-2.5 py-1 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/30 disabled:opacity-50"
        >
          {autoOfflineSyncing ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw className="h-3 w-3" />
          )}
          <span>{autoOfflineSyncing ? "Syncing…" : "Sync Rules Now"}</span>
        </button>
      </div>

      {/* Cache as Opus 160 kbps */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
            <Database className="h-3.5 w-3.5 text-emerald-300" />
            <span>Cache as Opus 160 kbps</span>
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-400">
            Transcodes offline downloads via <span className="font-mono">format=opus&amp;maxBitRate=160</span> (~10× more tracks on mobile while live streaming stays bit-perfect FLAC)
          </p>
        </div>
        <button
          type="button"
          role="switch"
          data-testid="auto-offline-opus-toggle"
          aria-checked={isOpus160}
          aria-label="Cache as Opus 160 kbps"
          onClick={() =>
            void applyPatch({ cacheFormat: isOpus160 ? "original" : "opus_160" })
          }
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
            isOpus160
              ? "border-emerald-400/50 bg-emerald-500"
              : "border-white/15 bg-white/15"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
              isOpus160 ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>

      {/* Auto-Sync Starred Tracks */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2.5">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-white">
            Auto-Cache All Starred Tracks ({starredCount})
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-400">
            Automatically downloads newly starred favorites for offline playback
          </p>
        </div>
        <button
          type="button"
          role="switch"
          data-testid="auto-offline-starred-toggle"
          aria-checked={cfg.autoSyncStarred}
          aria-label="Auto-cache starred tracks"
          onClick={() => void applyPatch({ autoSyncStarred: !cfg.autoSyncStarred })}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
            cfg.autoSyncStarred
              ? "border-violet-400/50 bg-violet-500"
              : "border-white/15 bg-white/15"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
              cfg.autoSyncStarred ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>

      {/* Wi-Fi Only Rule Guard */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Wifi className="h-3.5 w-3.5 shrink-0 text-sky-300" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-zinc-100">
              Auto-Sync Rules on Wi-Fi Only
            </div>
            <div className="text-[11px] text-zinc-400">
              Block Smart Auto-Offline rule downloads on metered cellular networks
            </div>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          data-testid="auto-offline-wifi-toggle"
          aria-checked={cfg.wifiOnly}
          aria-label="Auto-sync rules on Wi-Fi only"
          onClick={() => void applyPatch({ wifiOnly: !cfg.wifiOnly })}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
            cfg.wifiOnly
              ? "border-sky-400/50 bg-sky-500"
              : "border-white/15 bg-white/15"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
              cfg.wifiOnly ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>

      {/* Auto-Offline Budget (GB) */}
      <div>
        <div className="mb-1.5 flex items-center justify-between text-[11px]">
          <span className="font-semibold text-zinc-300">Auto-Offline Storage Budget</span>
          <span className="font-mono font-semibold text-violet-300">{cfg.maxAutoOfflineGb} GB</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {AUTO_OFFLINE_BUDGET_GB_OPTIONS.map((gb) => {
            const active = Math.abs(cfg.maxAutoOfflineGb - gb) < 0.05;
            return (
              <button
                key={gb}
                type="button"
                data-testid={`auto-offline-budget-${gb}gb`}
                onClick={() => void applyPatch({ maxAutoOfflineGb: gb })}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                  active
                    ? "border-violet-400/60 bg-violet-500/25 text-violet-100"
                    : "border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1]"
                }`}
              >
                {gb} GB
              </button>
            );
          })}
        </div>
      </div>

      {/* Smart Playlists Auto-Offline Checklist */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-zinc-300">
          Auto-Cache Smart Playlists ({cfg.autoSyncSmartPlaylistIds.length} selected)
        </div>
        {smartPlaylists.length === 0 ? (
          <p className="rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2 text-[11px] text-zinc-400">
            Create a Smart Playlist in Playlists to enable rule-based playlist auto-caching on Wi-Fi.
          </p>
        ) : (
          <div className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-white/[0.06] bg-black/20 p-1.5">
            {smartPlaylists.map((sp) => {
              const checked = cfg.autoSyncSmartPlaylistIds.includes(sp.id);
              return (
                <label
                  key={sp.id}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-xs text-zinc-200 transition hover:bg-white/[0.05]"
                >
                  <span className="truncate">{sp.name}</span>
                  <input
                    type="checkbox"
                    data-testid={`auto-offline-smart-pl-${sp.id}`}
                    checked={checked}
                    onChange={() => void toggleSmartPlaylist(sp.id)}
                    className="h-3.5 w-3.5 rounded accent-violet-500"
                  />
                </label>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function DesktopShellSettingsCard({ forceDesktop = false }: { forceDesktop?: boolean }) {
  const bridge = getNativeBridge();
  const shellState = useSyncExternalStore(
    subscribeDesktopShellState,
    getDesktopShellState,
    getDesktopShellState
  );

  const [starHotkey, setStarHotkey] = useState<string>(
    () => loadSavedGlobalShortcuts().starTrack ?? DEFAULT_GLOBAL_SHORTCUTS.starTrack
  );
  const [lyricsHotkey, setLyricsHotkey] = useState<string>(
    () =>
      loadSavedGlobalShortcuts().toggleFloatingLyrics ??
      DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics
  );
  const [savedHotkeysFlash, setSavedHotkeysFlash] = useState(false);

  if (IS_GAMIFY_LITE || (!bridge.isDesktop && !forceDesktop)) {
    return null;
  }

  const handleToggleMiniPlayer = async () => {
    const next = !shellState.miniPlayerMode;
    await bridge.setMiniPlayerMode?.(next, {
      alwaysOnTop: shellState.miniPlayerAlwaysOnTop,
    });
  };

  const handleToggleMiniAlwaysOnTop = async (alwaysOnTop: boolean) => {
    await bridge.setMiniPlayerMode?.(shellState.miniPlayerMode, { alwaysOnTop });
  };

  const handleToggleFloatingLyrics = async () => {
    const next = !shellState.floatingLyricOpen;
    await bridge.setFloatingLyricOpen?.(next, {
      clickThrough: shellState.floatingLyricClickThrough,
    });
  };

  const handleToggleClickThrough = async (clickThrough: boolean) => {
    await bridge.setFloatingLyricClickThrough?.(clickThrough);
  };

  const handleSaveHotkeys = async () => {
    const persisted = saveGlobalShortcuts({
      starTrack: starHotkey,
      toggleFloatingLyrics: lyricsHotkey,
    });
    setStarHotkey(persisted.starTrack ?? DEFAULT_GLOBAL_SHORTCUTS.starTrack);
    setLyricsHotkey(
      persisted.toggleFloatingLyrics ?? DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics
    );
    const res = await bridge.updateGlobalShortcuts?.(persisted);
    setSavedHotkeysFlash(true);
    window.setTimeout(() => setSavedHotkeysFlash(false), 1800);
    notify(
      res?.ok === false
        ? "Saved shortcut preferences locally"
        : `Registered global OS shortcuts (${persisted.starTrack})`,
      { tone: "success" }
    );
  };

  const handleResetHotkeys = async () => {
    const persisted = saveGlobalShortcuts({ ...DEFAULT_GLOBAL_SHORTCUTS });
    setStarHotkey(DEFAULT_GLOBAL_SHORTCUTS.starTrack);
    setLyricsHotkey(DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics);
    await bridge.updateGlobalShortcuts?.(persisted);
    notify("Reset global OS shortcuts to defaults", { tone: "success" });
  };

  return (
    <div
      data-testid="settings-desktop-shell"
      className="gamify-settings-inset space-y-3 rounded-xl border border-sky-400/25 bg-sky-500/[0.04] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Keyboard className="h-3.5 w-3.5 text-sky-300" />
          <span className="text-xs font-bold text-white">
            Desktop Mini-Player, Floating Lyric Bar &amp; Global OS Hotkeys
          </span>
        </div>
        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-sky-200">
          Desktop Shell
        </span>
      </div>

      {/* Mini-Player Mode + Floating Lyric Bar Toggles */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
              <Maximize2 className="h-3.5 w-3.5 text-violet-300" />
              <span>Mini-Player (380×156)</span>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="settings-mini-player-toggle"
              aria-checked={shellState.miniPlayerMode}
              aria-label="Toggle Desktop Mini-Player mode"
              onClick={() => void handleToggleMiniPlayer()}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
                shellState.miniPlayerMode
                  ? "border-violet-400/50 bg-violet-500"
                  : "border-white/15 bg-white/15"
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                  shellState.miniPlayerMode ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-zinc-300 select-none">
            <input
              type="checkbox"
              data-testid="settings-mini-player-ontop"
              checked={shellState.miniPlayerAlwaysOnTop}
              onChange={(e) => void handleToggleMiniAlwaysOnTop(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-violet-500"
            />
            <Pin className="h-3 w-3 text-zinc-400" />
            <span>Keep Mini-Player always on top</span>
          </label>
        </div>

        <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
              <PictureInPicture2 className="h-3.5 w-3.5 text-sky-300" />
              <span>Floating Lyric / Romaji Bar</span>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="settings-floating-lyric-toggle"
              aria-checked={shellState.floatingLyricOpen}
              aria-label="Toggle Desktop Floating Lyric Bar"
              onClick={() => void handleToggleFloatingLyrics()}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
                shellState.floatingLyricOpen
                  ? "border-sky-400/50 bg-sky-500"
                  : "border-white/15 bg-white/15"
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                  shellState.floatingLyricOpen ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-zinc-300 select-none">
            <input
              type="checkbox"
              data-testid="settings-floating-lyric-clickthrough"
              checked={shellState.floatingLyricClickThrough}
              onChange={(e) => void handleToggleClickThrough(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-sky-500"
            />
            <span>Click-through mouse lock (pass clicks to apps below)</span>
          </label>
        </div>
      </div>

      {/* Configurable Global OS Shortcuts */}
      <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-3">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <label
              htmlFor="settings-global-star-input"
              className="mb-1 block text-[11px] font-semibold text-zinc-300"
            >
              Global &ldquo;Star Current Track&rdquo; Hotkey
            </label>
            <input
              id="settings-global-star-input"
              type="text"
              data-testid="settings-global-star-hotkey"
              value={starHotkey}
              onChange={(e) => setStarHotkey(e.target.value)}
              placeholder={DEFAULT_GLOBAL_SHORTCUTS.starTrack}
              className="gamify-settings-input h-9 w-full rounded-lg px-2.5 font-mono text-xs text-zinc-100 outline-none"
            />
          </div>
          <div>
            <label
              htmlFor="settings-global-lyrics-input"
              className="mb-1 block text-[11px] font-semibold text-zinc-300"
            >
              Global &ldquo;Toggle Floating Lyrics&rdquo; Hotkey
            </label>
            <input
              id="settings-global-lyrics-input"
              type="text"
              data-testid="settings-global-lyrics-hotkey"
              value={lyricsHotkey}
              onChange={(e) => setLyricsHotkey(e.target.value)}
              placeholder={DEFAULT_GLOBAL_SHORTCUTS.toggleFloatingLyrics}
              className="gamify-settings-input h-9 w-full rounded-lg px-2.5 font-mono text-xs text-zinc-100 outline-none"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => void handleResetHotkeys()}
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
          >
            <RotateCcw className="h-3 w-3" />
            <span>Defaults</span>
          </button>
          <button
            type="button"
            data-testid="settings-save-global-hotkeys-btn"
            onClick={() => void handleSaveHotkeys()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-violet-500"
          >
            <Check className="h-3 w-3" />
            <span>{savedHotkeysFlash ? "Saved!" : "Save Global Hotkeys"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SettingsViewProps {
  forceDesktop?: boolean;
}

export function SettingsView({ forceDesktop = false }: SettingsViewProps) {
  if (IS_GAMIFY_LITE) return null;
  return (
    <div data-testid="gamify-settings-view" className="space-y-4">
      <SmartAutoOfflineSettingsCard />
      <DesktopShellSettingsCard forceDesktop={forceDesktop} />
    </div>
  );
}

/**
 * Seamlessly portals Wave 4 Smart Auto-Offline & Desktop Shell controls directly into
 * the live SettingsModal ("Offline Cache & Storage" and "Keyboard Shortcuts" sections)
 * whenever `settingsModalOpen` is active in Gamify Full.
 */
export function SettingsWave4Portal() {
  const settingsModalOpen = useEmifyStore((s) => s.settingsModalOpen);
  const bridge = getNativeBridge();
  const [slots, setSlots] = useState<{
    offlineSlot: HTMLElement | null;
    desktopSlot: HTMLElement | null;
  }>({ offlineSlot: null, desktopSlot: null });

  useLayoutEffect(() => {
    if (IS_GAMIFY_LITE || !settingsModalOpen || typeof document === "undefined") {
      setSlots({ offlineSlot: null, desktopSlot: null });
      return;
    }

    const shell = document.querySelector(".gamify-settings-shell");
    if (!shell) {
      setSlots({ offlineSlot: null, desktopSlot: null });
      return;
    }

    const sections = Array.from(shell.querySelectorAll("section"));
    let storageSection: HTMLElement | null = null;
    let shortcutsSection: HTMLElement | null = null;

    for (const sec of sections) {
      const heading = sec.querySelector("h3")?.textContent?.trim() ?? "";
      if (heading === "Offline Cache & Storage") {
        storageSection = sec as HTMLElement;
      } else if (heading === "Keyboard Shortcuts") {
        shortcutsSection = sec as HTMLElement;
      }
    }

    let offlineSlot: HTMLElement | null = null;
    if (storageSection) {
      offlineSlot = document.createElement("div");
      offlineSlot.setAttribute("data-gamify-auto-offline-slot", "true");
      const lastChild = storageSection.lastElementChild;
      if (lastChild) {
        storageSection.insertBefore(offlineSlot, lastChild);
      } else {
        storageSection.appendChild(offlineSlot);
      }
    }

    let desktopSlot: HTMLElement | null = null;
    if (shortcutsSection && bridge.isDesktop) {
      desktopSlot = document.createElement("div");
      desktopSlot.setAttribute("data-gamify-desktop-shell-slot", "true");
      shortcutsSection.appendChild(desktopSlot);
    }

    setSlots({ offlineSlot, desktopSlot });

    return () => {
      offlineSlot?.remove();
      desktopSlot?.remove();
    };
  }, [settingsModalOpen, bridge.isDesktop]);

  if (IS_GAMIFY_LITE || !settingsModalOpen) return null;

  return (
    <>
      {slots.offlineSlot && createPortal(<SmartAutoOfflineSettingsCard />, slots.offlineSlot)}
      {slots.desktopSlot && createPortal(<DesktopShellSettingsCard />, slots.desktopSlot)}
    </>
  );
}

export default SettingsView;
