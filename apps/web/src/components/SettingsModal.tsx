import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Activity,
  Car,
  Check,
  Code2,
  Copy,
  Database,
  Download,
  ExternalLink,
  Film,
  HardDrive,
  Headphones,
  Keyboard,
  Languages,
  LayoutGrid,
  Loader2,
  LogOut,
  PackageCheck,
  Palette,
  Plug,
  Puzzle,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  hydrateLocalizationCacheFromCompanion,
  SUPPORTED_TARGET_LANGUAGES,
} from "../lib/localizationStore";
import { hasNonLatinScript } from "../lib/lyricsParser";
import { CUSTOM_LYRICSPLUS_URL_KEY } from "../lib/lyricsPlusClient";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  DEFAULT_MYXER_TUNING,
  MYXER_PRESET_DESCRIPTIONS,
  MYXER_PRESET_LABELS,
} from "../lib/myxerEngine";
import { resolveEffectiveCompanionBase } from "../lib/pluginSidecarClient";
import {
  fetchGamifaiStatus,
  getCachedGamifaiProfileCount,
} from "../lib/gamifaiClient";
import type {
  GamifaiStatus,
  LocalizationProvider,
  LyricsOverlayMode,
  MetadataLocalizationMode,
  MyxerStylePreset,
  TransitionMode,
} from "../types/music";
import {
  getDiscordRpcStatus,
  isDesktopTauriRuntime,
  type DiscordRpcRuntimeStatus,
} from "../lib/discordPresence";
import {
  audioEngine,
  DualDeckAudioEngine,
  isIosNonStandaloneSafari,
  type DspTelemetrySnapshot,
} from "../lib/audioEngine";
import { getNativeBridge } from "../lib/nativeBridge";
import { isGciPlatformSupported } from "../lib/gciToolset";
import { GciToolsetPanel } from "./GciToolsetPanel";
import {
  applyMaterialYouTheme,
  isAndroidSystemBridgeAvailable,
  isMaterialYouThemeEnabled,
} from "../lib/androidSystemBridge";
import {
  ACCENT_PALETTES,
  THEME_PRESET_LIST,
  getBackdropCapabilities,
  getCustomThemeSwatches,
  loadAccentColor,
  loadBackdropPrefs,
  loadCustomAccent,
  loadCustomTheme,
  loadLiteGlassEnabled,
  loadThemeMode,
  mixHex,
  saveLiteGlassEnabled,
  setAccentColor,
  setBackdropPrefs,
  setCustomAccent,
  setCustomTheme,
  setThemeMode,
  subscribeBackdropPrefs,
  subscribeLiteGlassEnabled,
  type AnimatedBackdropMode,
  type CustomAccentConfig,
  type CustomThemeConfig,
  type GamifyAccentColor,
  type GamifyThemeMode,
} from "../lib/themeManager";
import {
  applyExperiencePreset,
  togglePinnedMoreNav,
  useFeatureConfig,
  type GamifyExperiencePreset,
} from "../lib/featurePacks";
import { ConfigureGamifyModal } from "./ConfigureGamifyModal";
import { FullscreenBackdropControls } from "./FullscreenBackdropControls";
import { SidebarReorderPanel } from "./SidebarReorderPanel";
import {
  isThemeSyncEnabled,
  pullThemeBundleFromServer,
  pushThemeBundleToServer,
  setThemeSyncEnabled,
} from "../lib/uiPrefsSync";
import {
  clearCustomCss,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_CSS_PRESETS,
  loadCustomCss,
  sanitizeCustomCss,
  saveCustomCss,
} from "../lib/customCssTheme";
import { APP_DISPLAY_NAME, APP_VERSION } from "../lib/appFlavor";
import {
  fetchCompanionPluginCatalog,
  gamifyPluginRegistry,
  installCompanionPlugin,
  installLocalManifestOnCompanion,
  installLocalPluginManifest,
  MAX_LOCAL_PLUGIN_FILE_BYTES,
  parseLocalPluginManifest,
  removeLocalPluginManifest,
  uninstallCompanionPlugin,
  type CompanionPluginCatalogItem,
  type LocalPluginManifestInput,
} from "../lib/pluginRegistry";
import "../plugins/sendspinPlugin";
import { ExternalPluginSettingsForm } from "./ExternalPluginSettingsForm";
import { ScrobbleSyncPanel } from "./ScrobbleSyncPanel";
import { checkForAppUpdate, downloadAuthenticatedUpdate } from "../lib/updateChecker";
import type { OfflineDownloadQuality } from "../store/slices/offlineSlice";
import {
  detectMultiAlbums,
  mergeMultiAlbumsRemote,
  tagTracksRemote,
} from "../lib/libraryTools";
import {
  companionAuthHeaders,
  getActiveSubsonicClient,
  isInsecureRemoteCompanionUrl,
} from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type {
  PlayerBarControlsConfig,
  PlayerBarPreset,
  ReplayGainMode,
  StreamFormat,
  StreamingQuality,
  TrackTableColumn,
  UiDensity,
} from "../types/music";

const PLAYER_BAR_CONTROL_LABELS: { key: keyof PlayerBarControlsConfig; label: string }[] = [
  { key: "signalPath", label: "Signal Path Pill" },
  { key: "favorite", label: "Favorite Heart" },
  { key: "radio", label: "Endless Queue" },
  { key: "share", label: "Share Track" },
  { key: "addToPlaylist", label: "Add to Playlist" },
  { key: "connectJam", label: "Link & Listening Rooms" },
  { key: "eq", label: "EQ / DSP" },
  { key: "karaoke", label: "Karaoke" },
  { key: "autoMix", label: "FlowMix Pill" },
  { key: "queueToggle", label: "Queue Drawer" },
  { key: "fullscreen", label: "Fullscreen" },
];

export interface SettingsModalProps {
  open?: boolean;
  onClose?: () => void;
}

type SettingsSectionId =
  | "all"
  | "appearance"
  | "playback"
  | "account"
  | "library"
  | "storage"
  | "plugins"
  | "integrations";

const NAV_ITEMS: Array<{
  id: SettingsSectionId;
  label: string;
  shortLabel: string;
  description: string;
  keywords: string;
}> = [
  {
    id: "all",
    label: "All Settings",
    shortLabel: "All",
    description: "Every preference in one place",
    keywords: "",
  },
  {
    id: "appearance",
    label: "Appearance",
    shortLabel: "Appearance",
    description: "Theme, OLED, accent, custom CSS & layout",
    keywords: "theme dark oled light accent color custom css stylesheet theme editor presets density columns player bar material you keyboard shortcuts",
  },
  {
    id: "playback",
    label: "Playback & Audio",
    shortLabel: "Playback",
    description: "Bitrate, FlowMix, Smart Skip, DAC & Scrobble",
    keywords: "streaming bitrate quality transcode format opus flac mp3 aac raw rust audio engine bit perfect exclusive dac output automix crossfade fade dynamic skip smart skip smooth seek mixing long listen break skip chapters queue click multi skip auto queue engine gamify flow classic navidrome audiomuse replaygain scrobble lastfm listenbrainz gamify mix plus gamifai myxer",
  },
  {
    id: "account",
    label: "Account & Server",
    shortLabel: "Account",
    description: "Navidrome, Local Library & Link Toolset",
    keywords: "account server navidrome connect local library gci toolset integrated companion sidecar casting ingest scrobble sign out logout",
  },
  {
    id: "library",
    label: "Library Tools",
    shortLabel: "Library",
    description: "Music tagger, BPM tagger & duplicate albums",
    keywords: "library tagger music bpm mutagen multi album duplicate merge",
  },
  {
    id: "storage",
    label: "Offline & Storage",
    shortLabel: "Storage",
    description: "Cache quota, downloads & playlist auto-sync",
    keywords: "offline cache storage quota gb mb clear download quality precache wifi playlist sync",
  },
  {
    id: "plugins",
    label: "Plugins & Extensions",
    shortLabel: "Plugins",
    description: "Built-in modules & Companion API v2 plugins",
    keywords: "plugins extensions lyrics lrclib lyricsplus companion modules toggle enable disable",
  },
  {
    id: "integrations",
    label: "Integrations",
    shortLabel: "Integrations",
    description: "Discord Rich Presence & Plugin Bridges",
    keywords: "discord rich presence rpc now playing plugin bridges external backend",
  },
];

const DENSITY_OPTIONS: Array<{ id: UiDensity; label: string }> = [
  { id: "compact", label: "Compact" },
  { id: "comfortable", label: "Comfortable" },
  { id: "spacious", label: "Spacious" },
];

const ALL_COLUMNS: Array<{ id: TrackTableColumn; label: string }> = [
  { id: "index", label: "#" },
  { id: "title", label: "Title" },
  { id: "artist", label: "Artist" },
  { id: "album", label: "Album" },
  { id: "source", label: "Source" },
  { id: "codec", label: "Codec" },
  { id: "bpm", label: "BPM" },
  { id: "year", label: "Year" },
  { id: "plays", label: "Plays" },
  { id: "rating", label: "Rating" },
  { id: "duration", label: "Duration" },
  { id: "actions", label: "Actions" },
];

const QUALITY_OPTIONS: Array<{ id: StreamingQuality; label: string }> = [
  { id: "original", label: "Original" },
  { id: "320", label: "320 kbps" },
  { id: "192", label: "192 kbps" },
  { id: "128", label: "128 kbps" },
];

const FORMAT_OPTIONS: Array<{ id: StreamFormat; label: string }> = [
  { id: "raw", label: "RAW" },
  { id: "opus", label: "Opus" },
  { id: "mp3", label: "MP3" },
  { id: "aac", label: "AAC" },
  { id: "flac", label: "FLAC" },
];

type QueueEngineMode = "gamify_flow" | "gamify_classic" | "server_native";

const QUEUE_ENGINE_MODE_STORAGE_KEY = "gamify_queue_engine_mode_v1";

const QUEUE_ENGINE_OPTIONS: Array<{ id: QueueEngineMode; label: string; hint: string }> = [
  { id: "gamify_flow", label: "Gamify Flow", hint: "Dual-anchor harmonic & tempo staircase" },
  { id: "gamify_classic", label: "Gamify Classic", hint: "Balanced session similarity" },
  { id: "server_native", label: "Navidrome / AudioMuse-AI", hint: "Direct server similar-track order" },
];

function loadQueueEngineModeSetting(): QueueEngineMode {
  try {
    const raw = localStorage.getItem(QUEUE_ENGINE_MODE_STORAGE_KEY);
    if (raw === "gamify_flow" || raw === "gamify_classic" || raw === "server_native") {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "gamify_flow";
}

const QUOTA_PRESETS_MB = [256, 512, 1024, 2048, 4096] as const;

const SHORTCUTS = [
  { key: "/", action: "Focus global search" },
  { key: "Space", action: "Play / Pause" },
  { key: "Shift + ←", action: "Previous track" },
  { key: "Shift + →", action: "Next track" },
  { key: "M", action: "Mute / Unmute" },
  { key: "Esc", action: "Close open modal / menu" },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderNavIcon(id: SettingsSectionId, className = "h-4 w-4") {
  switch (id) {
    case "all":
      return <LayoutGrid className={className} />;
    case "appearance":
      return <Palette className={className} />;
    case "playback":
      return <Sliders className={className} />;
    case "account":
      return <Server className={className} />;
    case "library":
      return <Tag className={className} />;
    case "storage":
      return <Database className={className} />;
    case "plugins":
      return <Puzzle className={className} />;
    case "integrations":
      return <Plug className={className} />;
  }
}

function SectionHeading({
  icon,
  title,
  badge,
}: {
  icon: ReactNode;
  title: string;
  badge?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
      <div className="flex items-center gap-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-violet-400/25 bg-violet-500/15 text-violet-300">
          {icon}
        </span>
        <h3 className="text-sm font-bold tracking-tight text-white">{title}</h3>
      </div>
      {badge}
    </div>
  );
}

function CheckboxToggleRow({
  title,
  description,
  checked,
  onChange,
  compact = false,
}: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  compact?: boolean;
}) {
  return (
    <label
      className={`flex min-h-[44px] cursor-pointer items-center justify-between gap-3 select-none ${
        compact ? "py-1.5" : "py-1"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-zinc-100">{title}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">{description}</div>
      </div>
      <span className="relative inline-flex shrink-0 items-center">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={`inline-flex h-6 w-11 items-center rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-violet-400/70 ${
            checked
              ? "border-violet-400/50 bg-violet-500"
              : "border-white/15 bg-white/15"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-sm transition-transform ${
              checked ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </span>
      </span>
    </label>
  );
}

export function SettingsModal({ open: propOpen, onClose: propOnClose }: SettingsModalProps) {
  const storeOpen = useEmifyStore((s) => s.settingsModalOpen);
  const setStoreOpen = useEmifyStore((s) => s.setSettingsModalOpen);
  const isOpen = propOpen !== undefined ? propOpen : storeOpen;
  const handleClose = propOnClose ?? (() => setStoreOpen(false));
  const [materialYouEnabled, setMaterialYouEnabled] = useState(() => isMaterialYouThemeEnabled());
  const [themeMode, setThemeModeState] = useState<GamifyThemeMode>(() => loadThemeMode());
  const [customTheme, setCustomThemeState] = useState<CustomThemeConfig>(() => loadCustomTheme());
  const [customAccent, setCustomAccentState] = useState<CustomAccentConfig>(() => loadCustomAccent());
  const [themeSyncOn, setThemeSyncOn] = useState<boolean>(() => isThemeSyncEnabled());
  const [themeSyncBusy, setThemeSyncBusy] = useState(false);
  const backdropPrefs = useSyncExternalStore(
    subscribeBackdropPrefs,
    loadBackdropPrefs,
    loadBackdropPrefs
  );
  const liteGlassEnabled = useSyncExternalStore(
    subscribeLiteGlassEnabled,
    loadLiteGlassEnabled,
    loadLiteGlassEnabled
  );
  const backdropFileInputRef = useRef<HTMLInputElement>(null);
  const featureConfig = useFeatureConfig();
  const [configureOpen, setConfigureOpen] = useState(false);
  const [accentColor, setAccentColorState] = useState<GamifyAccentColor>(() => loadAccentColor());
  const [customCssDraft, setCustomCssDraft] = useState<string>(() => loadCustomCss());
  const [appliedCustomCss, setAppliedCustomCss] = useState<string>(() => loadCustomCss());
  const customCssFileInputRef = useRef<HTMLInputElement>(null);
  const customCssSanitizePreview = useMemo(
    () => sanitizeCustomCss(customCssDraft),
    [customCssDraft]
  );
  const [searchQuery, setSearchQuery] = useState("");
  const showMaterialYouOption =
    isAndroidSystemBridgeAvailable() ||
    (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

  const density = useEmifyStore((s) => s.density);
  const visibleColumns = useEmifyStore((s) => s.visibleColumns);
  const lyricsOverlayMode = useEmifyStore((s) => s.lyricsOverlayMode);
  const setLyricsOverlayMode = useEmifyStore((s) => s.setLyricsOverlayMode);
  const metadataLocalizationMode = useEmifyStore((s) => s.metadataLocalizationMode);
  const setMetadataLocalizationMode = useEmifyStore((s) => s.setMetadataLocalizationMode);
  const localizationTargetLang = useEmifyStore((s) => s.localizationTargetLang);
  const setLocalizationTargetLang = useEmifyStore((s) => s.setLocalizationTargetLang);
  const localizationProvider = useEmifyStore((s) => s.localizationProvider);
  const setLocalizationProvider = useEmifyStore((s) => s.setLocalizationProvider);
  const localizationCustomEndpoint = useEmifyStore((s) => s.localizationCustomEndpoint);
  const [customLyricsPlusUrl, setCustomLyricsPlusUrl] = useState<string>(() => {
    try {
      return typeof localStorage !== "undefined"
        ? localStorage.getItem(CUSTOM_LYRICSPLUS_URL_KEY) || ""
        : "";
    } catch {
      return "";
    }
  });
  const setLocalizationCustomEndpoint = useEmifyStore((s) => s.setLocalizationCustomEndpoint);
  const localizationCustomApiKey = useEmifyStore((s) => s.localizationCustomApiKey);
  const setLocalizationCustomApiKey = useEmifyStore((s) => s.setLocalizationCustomApiKey);
  const [nonLatinIndexState, setNonLatinIndexState] = useState<{
    running: boolean;
    total: number;
    completed: number;
    lastItem?: string | null;
  } | null>(null);
  const playerBarPreset = useEmifyStore((s) => s.playerBarPreset);
  const playerBarControls = useEmifyStore((s) => s.playerBarControls);
  const setPlayerBarPreset = useEmifyStore((s) => s.setPlayerBarPreset);
  const togglePlayerBarControl = useEmifyStore((s) => s.togglePlayerBarControl);
  const streamingQuality = useEmifyStore((s) => s.streamingQuality);
  const streamFormat = useEmifyStore((s) => s.streamFormat);
  const scrobbleEnabled = useEmifyStore((s) => s.scrobbleEnabled);
  const autoMixDurationSec = useEmifyStore((s) => s.autoMixDurationSec);
  const playPauseFadeEnabled = useEmifyStore((s) => s.playPauseFadeEnabled);
  const playPauseFadeMs = useEmifyStore((s) => s.playPauseFadeMs);
  const dynamicSkipEnabled = useEmifyStore((s) => s.dynamicSkipEnabled);
  const dynamicSkipDurationSec = useEmifyStore((s) => s.dynamicSkipDurationSec);
  const smartSkipEnabled = useEmifyStore((s) => s.smartSkipEnabled);
  const setSmartSkipEnabled = useEmifyStore((s) => s.setSmartSkipEnabled);
  const queueClickMixEnabled = useEmifyStore((s) => s.queueClickMixEnabled);
  const setQueueClickMixEnabled = useEmifyStore((s) => s.setQueueClickMixEnabled);
  const multiSkipMixEnabled = useEmifyStore((s) => s.multiSkipMixEnabled);
  const setMultiSkipMixEnabled = useEmifyStore((s) => s.setMultiSkipMixEnabled);
  const audioOutputDeviceId = useEmifyStore((s) => s.audioOutputDeviceId);
  const eqSettings = useEmifyStore((s) => s.eqSettings);
  const cacheStats = useEmifyStore((s) => s.cacheStats);

  const setDensity = useEmifyStore((s) => s.setDensity);
  const toggleVisibleColumn = useEmifyStore((s) => s.toggleVisibleColumn);
  const setStreamingQuality = useEmifyStore((s) => s.setStreamingQuality);
  const setStreamFormat = useEmifyStore((s) => s.setStreamFormat);
  const setScrobbleEnabled = useEmifyStore((s) => s.setScrobbleEnabled);
  const setAutoMixDurationSec = useEmifyStore((s) => s.setAutoMixDurationSec);
  const transitionMode = useEmifyStore((s) => s.transitionMode);
  const setTransitionMode = useEmifyStore((s) => s.setTransitionMode);
  const myxerPreset = useEmifyStore((s) => s.myxerPreset);
  const setMyxerPreset = useEmifyStore((s) => s.setMyxerPreset);
  const myxerTuning = useEmifyStore((s) => s.myxerTuning);
  const setMyxerTuning = useEmifyStore((s) => s.setMyxerTuning);
  const gamifyMixPlusEnabled = useEmifyStore((s) => s.gamifyMixPlusEnabled);
  const setGamifyMixPlusEnabled = useEmifyStore((s) => s.setGamifyMixPlusEnabled);
  const gciToolsetEnabled = useEmifyStore((s) => s.gciToolsetEnabled);
  const setPlayPauseFadeEnabled = useEmifyStore((s) => s.setPlayPauseFadeEnabled);
  const setPlayPauseFadeMs = useEmifyStore((s) => s.setPlayPauseFadeMs);
  const setDynamicSkipEnabled = useEmifyStore((s) => s.setDynamicSkipEnabled);
  const setDynamicSkipDurationSec = useEmifyStore((s) => s.setDynamicSkipDurationSec);
  const setAudioOutputDeviceId = useEmifyStore((s) => s.setAudioOutputDeviceId);

  const [audioOutputs, setAudioOutputs] = useState<Array<{ deviceId: string; label: string }>>([]);
  const sinkIdSupported = DualDeckAudioEngine.isOutputDeviceSelectionSupported();
  const [dspSnap, setDspSnap] = useState<DspTelemetrySnapshot>(() => audioEngine.getDspSnapshot());
  const [seekMixEnabled, setSeekMixEnabledState] = useState<boolean>(() =>
    audioEngine.getSeekMixEnabled()
  );
  const [longListenSkipEnabled, setLongListenSkipEnabledState] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem("gamify_long_listen_skip_enabled_v1");
      return raw === null ? true : raw !== "false";
    } catch {
      return true;
    }
  });
  const [queueEngineMode, setQueueEngineModeState] = useState<QueueEngineMode>(() =>
    loadQueueEngineModeSetting()
  );

  const handleToggleSeekMix = (enabled: boolean) => {
    audioEngine.setSeekMixEnabled(enabled);
    setSeekMixEnabledState(audioEngine.getSeekMixEnabled());
  };

  const handleToggleLongListenSkip = (enabled: boolean) => {
    setLongListenSkipEnabledState(enabled);
    try {
      localStorage.setItem("gamify_long_listen_skip_enabled_v1", enabled ? "true" : "false");
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent("gamify:long-listen-changed", { detail: enabled }));
  };

  const handleSelectQueueEngine = (mode: QueueEngineMode) => {
    setQueueEngineModeState(mode);
    try {
      localStorage.setItem(QUEUE_ENGINE_MODE_STORAGE_KEY, mode);
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent("gamify:queue-engine-changed", { detail: mode }));
    const st = useEmifyStore.getState();
    if (st.infiniteQueue) {
      st.refreshUpcomingWithSmartMode(st.smartQueueMode);
    } else if (st.shuffleMode === "smart") {
      st.rerankUpcomingAutoQueue();
    }
    const label = QUEUE_ENGINE_OPTIONS.find((o) => o.id === mode)?.label ?? mode;
    notify(`Queue Engine: ${label}`, { tone: "success" });
  };

  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const res = await checkForAppUpdate(serverConfig);
      if (res.error) {
        notify(`Update check failed: ${res.error}`, { tone: "warning" });
      } else if (res.updateAvailable && res.latestVersion) {
        const asset = res.recommendedAsset;
        if (asset) {
          notify(`Gamify v${res.latestVersion} available (${asset.filename})`, {
            tone: "success",
            undoLabel: "Download",
            onUndo: () => {
              void downloadAuthenticatedUpdate(serverConfig, asset.filename).then((dl) => {
                if (!dl.ok) notify(`Download failed: ${dl.error}`, { tone: "warning" });
              });
            },
          });
        } else {
          notify(`Gamify v${res.latestVersion} is available on Gamify Link!`, {
            tone: "success",
          });
        }
      } else {
        notify(`${APP_DISPLAY_NAME} v${APP_VERSION} is up to date!`, { tone: "success" });
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setDspSnap(audioEngine.getDspSnapshot());
    setSeekMixEnabledState(audioEngine.getSeekMixEnabled());
    setQueueEngineModeState(loadQueueEngineModeSetting());
    const onQueueEngineChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<QueueEngineMode>).detail;
      if (detail === "gamify_flow" || detail === "gamify_classic" || detail === "server_native") {
        setQueueEngineModeState(detail);
      } else {
        setQueueEngineModeState(loadQueueEngineModeSetting());
      }
    };
    window.addEventListener("gamify:queue-engine-changed", onQueueEngineChanged);
    const unsubDsp = audioEngine.subscribeDsp(setDspSnap);
    return () => {
      window.removeEventListener("gamify:queue-engine-changed", onQueueEngineChanged);
      unsubDsp();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !sinkIdSupported) return;
    let cancelled = false;
    const refresh = () => {
      void DualDeckAudioEngine.listAudioOutputDevices().then((list) => {
        if (!cancelled) setAudioOutputs(list);
      });
    };
    refresh();
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
    };
  }, [isOpen, sinkIdSupported]);

  const updateEqSettings = useEmifyStore((s) => s.updateEqSettings);
  const resetPreferences = useEmifyStore((s) => s.resetPreferences);
  const setCacheQuotaMb = useEmifyStore((s) => s.setCacheQuotaMb);
  const clearOfflineCache = useEmifyStore((s) => s.clearOfflineCache);
  const offlineDownloadQuality = useEmifyStore((s) => s.offlineDownloadQuality);
  const setOfflineDownloadQuality = useEmifyStore((s) => s.setOfflineDownloadQuality);
  const preCacheCount = useEmifyStore((s) => s.preCacheCount);
  const setPreCacheCount = useEmifyStore((s) => s.setPreCacheCount);
  const offlineWifiOnly = useEmifyStore((s) => s.offlineWifiOnly);
  const setOfflineWifiOnly = useEmifyStore((s) => s.setOfflineWifiOnly);
  const syncedOfflinePlaylistIds = useEmifyStore((s) => s.syncedOfflinePlaylistIds);
  const togglePlaylistOfflineSync = useEmifyStore((s) => s.togglePlaylistOfflineSync);
  const syncOfflinePlaylists = useEmifyStore((s) => s.syncOfflinePlaylists);
  const playlists = useEmifyStore((s) => s.playlists);
  const nativeBridge = getNativeBridge();
  const nativeOfflineDiskAvailable = nativeBridge.offlineFs.available;
  const gciPlatformSupported = isGciPlatformSupported(nativeBridge.platform);
  const supportsCloseToTray =
    nativeBridge.isDesktop && typeof nativeBridge.desktop?.setCloseToTray === "function";
  const [closeToTray, setCloseToTray] = useState(true);

  useEffect(() => {
    if (!isOpen || !supportsCloseToTray) return;
    let cancelled = false;
    void nativeBridge.desktop?.getPrefs?.().then((prefs) => {
      if (!cancelled && typeof prefs?.closeToTray === "boolean") {
        setCloseToTray(prefs.closeToTray);
      }
    });
    const unsubPrefs = nativeBridge.desktop?.onPrefsChanged?.((prefs) => {
      if (!cancelled && typeof prefs?.closeToTray === "boolean") {
        setCloseToTray(prefs.closeToTray);
      }
    });
    return () => {
      cancelled = true;
      unsubPrefs?.();
    };
  }, [isOpen, supportsCloseToTray, nativeBridge]);

  const setServerModalOpen = useEmifyStore((s) => s.setServerModalOpen);
  const setEqModalOpen = useEmifyStore((s) => s.setEqModalOpen);
  const setCarModeOpen = useEmifyStore((s) => s.setCarModeOpen);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const connectionStatus = useEmifyStore((s) => s.connectionStatus);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const logout = useEmifyStore((s) => s.logout);
  const enterLocalLibraryMode = useEmifyStore((s) => s.enterLocalLibraryMode);
  const discordRpcConfig = useEmifyStore((s) => s.discordRpcConfig);
  const updateDiscordRpcConfig = useEmifyStore((s) => s.updateDiscordRpcConfig);
  const [discordStatus, setDiscordStatus] = useState<DiscordRpcRuntimeStatus | null>(null);
  const [gamifaiStatus, setGamifaiStatus] = useState<GamifaiStatus | null>(null);
  const [gamifaiScanningTrigger, setGamifaiScanningTrigger] = useState(false);
  const [gamifaiTurboScan, setGamifaiTurboScan] = useState(false);

  useEffect(() => {
    if (!isOpen || !gamifyMixPlusEnabled || IS_GAMIFY_LITE) {
      setGamifaiStatus(null);
      return;
    }
    let cancelled = false;
    const cfg =
      !serverConfig.companionUrl && gciToolsetEnabled
        ? { ...serverConfig, companionUrl: "http://127.0.0.1:4534" }
        : serverConfig;
    const poll = () => {
      void fetchGamifaiStatus(cfg).then((status) => {
        if (!cancelled) {
          setGamifaiStatus(status);
        }
      });
    };
    poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isOpen, gamifyMixPlusEnabled, serverConfig, gciToolsetEnabled]);
  const [browserStorageEstimate, setBrowserStorageEstimate] = useState<{
    usage: number | null;
    quota: number | null;
    supported: boolean;
  } | null>(null);
  const [storagePersistence, setStoragePersistence] = useState<{
    persisted: boolean | null;
    canRequest: boolean;
    supported: boolean;
  } | null>(null);
  const [requestingPersistence, setRequestingPersistence] = useState(false);
  const showSafariEvictionWarning = isIosNonStandaloneSafari();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>("all");
  const pluginSnapshotVersion = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion(),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );
  const registeredPlugins = useMemo(
    () => gamifyPluginRegistry.listPlugins(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginSnapshotVersion]
  );
  const installedPlugins = useMemo(
    () =>
      registeredPlugins.filter(
        (p) => (p.installState ?? (p.builtin === false ? "installed" : "builtin")) !== "available"
      ),
    [registeredPlugins]
  );
  const [pluginSubTab, setPluginSubTab] = useState<"installed" | "hub">("installed");
  const [discoveringPlugins, setDiscoveringPlugins] = useState(false);
  const [catalogItems, setCatalogItems] = useState<CompanionPluginCatalogItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [pluginActionBusyId, setPluginActionBusyId] = useState<string | null>(null);
  const [pluginHubStatus, setPluginHubStatus] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);
  const [customUrlOpen, setCustomUrlOpen] = useState(false);
  const [customManifestUrl, setCustomManifestUrl] = useState("");
  const [customConsentAccepted, setCustomConsentAccepted] = useState(false);
  const [customInstalling, setCustomInstalling] = useState(false);

  const loadPluginCatalog = async () => {
    const companionUrl = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!companionUrl) {
      setCatalogItems([]);
      return;
    }
    setLoadingCatalog(true);
    try {
      const items = await fetchCompanionPluginCatalog(
        companionUrl,
        companionAuthHeaders(serverConfig)
      );
      if (mountedRef.current) {
        setCatalogItems(items);
      }
    } finally {
      if (mountedRef.current) {
        setLoadingCatalog(false);
      }
    }
  };

  const handleDiscoverCompanionPlugins = async () => {
    const companionUrl = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!companionUrl) return;
    setDiscoveringPlugins(true);
    try {
      await gamifyPluginRegistry.discoverCompanionPlugins(companionUrl, {
        headers: companionAuthHeaders(serverConfig),
      });
      await loadPluginCatalog();
    } finally {
      if (mountedRef.current) {
        setDiscoveringPlugins(false);
      }
    }
  };

  const handleInstallCatalogPlugin = async (item: CompanionPluginCatalogItem) => {
    const companionUrl = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!companionUrl) return;
    setPluginActionBusyId(item.id);
    setPluginHubStatus(null);
    try {
      const result = await installCompanionPlugin(
        companionUrl,
        companionAuthHeaders(serverConfig),
        { catalogId: item.id, acceptPermissions: true }
      );
      if (!mountedRef.current) return;
      if (result.ok) {
        setPluginHubStatus({
          tone: "success",
          message: `Installed ${item.name} v${item.version}.`,
        });
        notify(`Installed ${item.name}`, { tone: "success" });
        await loadPluginCatalog();
      } else {
        setPluginHubStatus({
          tone: "error",
          message: result.error || `Failed to install ${item.name}.`,
        });
      }
    } finally {
      if (mountedRef.current) {
        setPluginActionBusyId(null);
      }
    }
  };

  const handleInstallCustomPlugin = async () => {
    const companionUrl = serverConfig.companionUrl?.trim();
    const manifestUrl = customManifestUrl.trim();
    if (!companionUrl || !manifestUrl || !customConsentAccepted) return;
    setCustomInstalling(true);
    setPluginHubStatus(null);
    try {
      const result = await installCompanionPlugin(
        companionUrl,
        companionAuthHeaders(serverConfig),
        { manifestUrl, acceptPermissions: true }
      );
      if (!mountedRef.current) return;
      if (result.ok) {
        const installedName = result.plugin?.name || manifestUrl;
        setPluginHubStatus({
          tone: "success",
          message: `Installed custom plugin ${installedName}.`,
        });
        notify(`Installed ${installedName}`, { tone: "success" });
        setCustomManifestUrl("");
        setCustomConsentAccepted(false);
        setCustomUrlOpen(false);
        await loadPluginCatalog();
      } else {
        setPluginHubStatus({
          tone: "error",
          message: result.error || "Failed to install custom plugin.",
        });
      }
    } finally {
      if (mountedRef.current) {
        setCustomInstalling(false);
      }
    }
  };

  const [pendingLocalPlugin, setPendingLocalPlugin] = useState<LocalPluginManifestInput | null>(null);
  const [localPluginBusy, setLocalPluginBusy] = useState(false);
  const localPluginFileRef = useRef<HTMLInputElement | null>(null);

  const handleLocalPluginFilePicked = async (file: File | null | undefined) => {
    if (!file) return;
    setPluginHubStatus(null);
    if (file.size > MAX_LOCAL_PLUGIN_FILE_BYTES) {
      setPluginHubStatus({
        tone: "error",
        message: `Plugin file is too large (${Math.round(file.size / 1024)} KiB). Maximum allowed size is ${Math.round(MAX_LOCAL_PLUGIN_FILE_BYTES / 1024)} KiB.`,
      });
      setPendingLocalPlugin(null);
      return;
    }
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const parsed = parseLocalPluginManifest(json);
      if (!parsed.ok || !parsed.input) {
        setPluginHubStatus({
          tone: "error",
          message: parsed.error || "Invalid plugin manifest file.",
        });
        setPendingLocalPlugin(null);
        return;
      }
      setPendingLocalPlugin(parsed.input);
    } catch {
      setPluginHubStatus({
        tone: "error",
        message: "Could not parse plugin file as JSON (.json / .gpkg).",
      });
      setPendingLocalPlugin(null);
    }
  };

  const handleInstallPendingLocalPlugin = async (pushToServer: boolean) => {
    if (!pendingLocalPlugin) return;
    setLocalPluginBusy(true);
    setPluginHubStatus(null);
    try {
      if (pushToServer && serverConfig.companionUrl?.trim()) {
        const res = await installLocalManifestOnCompanion(
          serverConfig.companionUrl.trim(),
          companionAuthHeaders(serverConfig),
          pendingLocalPlugin
        );
        if (!mountedRef.current) return;
        if (res.ok) {
          setPluginHubStatus({
            tone: "success",
            message: `Installed ${pendingLocalPlugin.name} locally & pushed to server.`,
          });
          notify(`Installed ${pendingLocalPlugin.name} on Desktop & Server`, { tone: "success" });
          setPendingLocalPlugin(null);
          await loadPluginCatalog();
        } else {
          setPluginHubStatus({
            tone: "error",
            message: res.error || "Failed to push plugin to server.",
          });
        }
      } else {
        const res = installLocalPluginManifest(pendingLocalPlugin);
        if (res.ok) {
          setPluginHubStatus({
            tone: "success",
            message: `Installed ${pendingLocalPlugin.name} locally on this device.`,
          });
          notify(`Installed ${pendingLocalPlugin.name} locally`, { tone: "success" });
          setPendingLocalPlugin(null);
        } else {
          setPluginHubStatus({
            tone: "error",
            message: res.error || "Failed to install local plugin.",
          });
        }
      }
    } finally {
      if (mountedRef.current) setLocalPluginBusy(false);
    }
  };

  const handleUninstallPlugin = async (pluginId: string, pluginName: string) => {
    const companionUrl = serverConfig.companionUrl?.trim();
    removeLocalPluginManifest(pluginId);
    if (!companionUrl) {
      setPluginHubStatus({ tone: "success", message: `Removed local plugin ${pluginName}.` });
      notify(`Removed ${pluginName}`, { tone: "default" });
      return;
    }
    setPluginActionBusyId(pluginId);
    setPluginHubStatus(null);
    try {
      const result = await uninstallCompanionPlugin(
        companionUrl,
        companionAuthHeaders(serverConfig),
        pluginId
      );
      if (!mountedRef.current) return;
      if (result.ok) {
        setPluginHubStatus({
          tone: "success",
          message: `Uninstalled ${pluginName}.`,
        });
        notify(`Uninstalled ${pluginName}`, { tone: "default" });
        await loadPluginCatalog();
      } else {
        setPluginHubStatus({
          tone: "error",
          message: result.error || `Failed to uninstall ${pluginName}.`,
        });
      }
    } finally {
      if (mountedRef.current) {
        setPluginActionBusyId(null);
      }
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const companionUrl = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!companionUrl) return;
    void gamifyPluginRegistry.discoverCompanionPlugins(companionUrl, {
      headers: companionAuthHeaders(serverConfig),
    });
  }, [isOpen, serverConfig.companionUrl, serverConfig.username, serverConfig.password, gciToolsetEnabled]);

  useEffect(() => {
    if (!isOpen || pluginSubTab !== "hub") return;
    const companionUrl = resolveEffectiveCompanionBase(serverConfig.companionUrl, gciToolsetEnabled);
    if (!companionUrl) return;
    void loadPluginCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, pluginSubTab, serverConfig.companionUrl, companionConnected, gciToolsetEnabled]);
  const allAlbums = useEmifyStore((s) => s.albums);
  const allTracks = useEmifyStore((s) => s.tracks);
  const openAlbum = useEmifyStore((s) => s.openAlbum);
  const [libraryToolBusy, setLibraryToolBusy] = useState<string | null>(null);
  const [libraryToolStatus, setLibraryToolStatus] = useState<string | null>(null);
  const [tagProgress, setTagProgress] = useState<{
    mode: "full" | "bpm";
    processed: number;
    total: number;
    tagged: number;
    skipped: number;
  } | null>(null);
  const [retagAllTracks, setRetagAllTracks] = useState(false);
  const tagCancelRef = useRef(false);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  const runFullLibraryTag = async (mode: "full" | "bpm") => {
    tagCancelRef.current = false;
    setLibraryToolBusy(mode);
    setTagProgress(null);
    setLibraryToolStatus("Scanning full Navidrome library for tracks…");
    try {
      const client = getActiveSubsonicClient();
      let pool = allTracks.filter((t) => t.source !== "local_private" && Boolean(t.path));

      if (client) {
        const fetched: typeof allTracks = [];
        const pageSize = 500;
        for (let offset = 0; offset < 50_000; offset += pageSize) {
          if (tagCancelRef.current) break;
          const page = await client.getSongsPage(pageSize, offset).catch(() => []);
          if (page.length === 0) break;
          fetched.push(...page);
          setLibraryToolStatus(`Loaded ${fetched.length} tracks from Navidrome…`);
          if (page.length < pageSize) break;
        }
        if (fetched.length > 0) {
          pool = fetched.filter((t) => Boolean(t.path));
        }
      }

      const targets = retagAllTracks
        ? pool
        : mode === "bpm"
          ? pool.filter((t) => !t.bpm || t.bpm <= 0)
          : pool.filter((t) => !t.genre?.trim() || !t.year || !t.coverArtUrl);

      if (targets.length === 0) {
        const msg =
          mode === "bpm"
            ? "Every track in your library already has a BPM tag!"
            : "Every track in your library already has genre, year & cover tags!";
        setLibraryToolStatus(msg);
        notify(msg, { tone: "success" });
        return;
      }

      const CHUNK_SIZE = 5;
      let processed = 0;
      let totalTagged = 0;
      let totalSkipped = 0;
      setTagProgress({ mode, processed: 0, total: targets.length, tagged: 0, skipped: 0 });

      for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
        if (tagCancelRef.current) break;
        const chunk = targets.slice(i, i + CHUNK_SIZE);
        setLibraryToolStatus(
          `${mode === "bpm" ? "BPM Tagger" : "Music Tagger"}: processing ${i + 1}–${Math.min(i + chunk.length, targets.length)} of ${targets.length}…`
        );
        let res: Awaited<ReturnType<typeof tagTracksRemote>> | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            res = await tagTracksRemote(serverConfig, mode, chunk);
            break;
          } catch (chunkErr) {
            const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            if (attempt === 0 && /\b(502|503|504|timeout|network|fetch)\b/i.test(msg)) {
              setLibraryToolStatus(`Gateway timeout on chunk ${i + 1}–${i + chunk.length} — retrying…`);
              await new Promise((r) => window.setTimeout(r, 1500));
              continue;
            }
            // Skip failed chunk gracefully instead of aborting the whole library run
            res = { tagged: 0, skipped: chunk.length, results: [] };
            break;
          }
        }
        processed += chunk.length;
        totalTagged += res?.tagged ?? 0;
        totalSkipped += res?.skipped ?? chunk.length;
        setTagProgress({
          mode,
          processed,
          total: targets.length,
          tagged: totalTagged,
          skipped: totalSkipped,
        });
      }

      const cancelled = tagCancelRef.current;
      const msg = cancelled
        ? `Stopped after ${processed}/${targets.length} tracks (${totalTagged} tagged, ${totalSkipped} skipped).`
        : `${mode === "bpm" ? "BPM Tagger" : "Music Tagger"} finished entire library: ${totalTagged} tagged, ${totalSkipped} skipped. Navidrome scan triggered.`;
      setLibraryToolStatus(msg);
      notify(msg, { tone: totalTagged > 0 ? "success" : "default" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Library tagging failed";
      setLibraryToolStatus(msg);
      notify(msg, { tone: "warning" });
    } finally {
      setLibraryToolBusy(null);
    }
  };

  const multiAlbumGroups = useMemo(() => detectMultiAlbums(allAlbums), [allAlbums]);
  const tracksMissingTags = useMemo(
    () =>
      allTracks.filter(
        (t) =>
          t.source !== "local_private" &&
          Boolean(t.path) &&
          (!t.genre?.trim() || !t.year || !t.coverArtUrl)
      ),
    [allTracks]
  );
  const tracksMissingBpm = useMemo(
    () =>
      allTracks.filter(
        (t) => t.source !== "local_private" && Boolean(t.path) && (!t.bpm || t.bpm <= 0)
      ),
    [allTracks]
  );

  const currentQuotaMb = Math.max(32, Math.round(cacheStats.quotaBytes / (1024 * 1024)));
  const [quotaInput, setQuotaInput] = useState(String(currentQuotaMb));
  const [clearedNotice, setClearedNotice] = useState(false);
  const clearedTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (clearedTimerRef.current !== null) {
        window.clearTimeout(clearedTimerRef.current);
        clearedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setQuotaInput(String(currentQuotaMb));
    if (isOpen) {
      void getDiscordRpcStatus().then((st) => {
        if (mountedRef.current) setDiscordStatus(st);
      });
      if (typeof navigator !== "undefined" && typeof navigator.storage?.estimate === "function") {
        void navigator.storage
          .estimate()
          .then((est) => {
            if (!mountedRef.current) return;
            setBrowserStorageEstimate({
              usage: typeof est.usage === "number" && Number.isFinite(est.usage) ? est.usage : null,
              quota: typeof est.quota === "number" && Number.isFinite(est.quota) ? est.quota : null,
              supported: true,
            });
          })
          .catch(() => {
            if (!mountedRef.current) return;
            setBrowserStorageEstimate({ usage: null, quota: null, supported: false });
          });
      } else {
        setBrowserStorageEstimate({ usage: null, quota: null, supported: false });
      }
      if (typeof navigator !== "undefined" && typeof navigator.storage?.persisted === "function") {
        const canRequest = typeof navigator.storage?.persist === "function";
        void navigator.storage
          .persisted()
          .then((isPersisted) => {
            if (!mountedRef.current) return;
            setStoragePersistence({
              persisted: Boolean(isPersisted),
              canRequest,
              supported: true,
            });
          })
          .catch(() => {
            if (!mountedRef.current) return;
            setStoragePersistence({ persisted: null, canRequest, supported: false });
          });
      } else {
        setStoragePersistence({
          persisted: null,
          canRequest: typeof navigator !== "undefined" && typeof navigator.storage?.persist === "function",
          supported: false,
        });
      }
    }
  }, [currentQuotaMb, isOpen]);

  const handleRequestPersistentStorage = async () => {
    if (
      requestingPersistence ||
      typeof navigator === "undefined" ||
      typeof navigator.storage?.persist !== "function"
    ) {
      return;
    }
    setRequestingPersistence(true);
    try {
      const granted = await navigator.storage.persist();
      if (!mountedRef.current) return;
      setStoragePersistence({
        persisted: Boolean(granted),
        canRequest: true,
        supported: true,
      });
      if (granted) {
        notify("Persistent storage granted", {
          detail: "Your browser will protect offline cached tracks from automatic eviction.",
          tone: "success",
        });
      } else {
        notify("Persistent storage not granted", {
          detail: "Install Gamify as a PWA or bookmark it to let your browser grant persistent storage.",
          tone: "warning",
        });
      }
    } catch {
      if (mountedRef.current) {
        notify("Unable to request persistent storage in this browser", { tone: "warning" });
      }
    } finally {
      if (mountedRef.current) setRequestingPersistence(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, handleClose]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const isSectionVisible = (sectionId: Exclude<SettingsSectionId, "all">): boolean => {
    if (normalizedQuery) {
      const meta = NAV_ITEMS.find((n) => n.id === sectionId);
      if (!meta) return true;
      const haystack = `${meta.label} ${meta.description} ${meta.keywords}`.toLowerCase();
      return normalizedQuery.split(/\s+/).every((tok) => haystack.includes(tok));
    }
    return activeSection === "all" || activeSection === sectionId;
  };

  if (!isOpen) return null;

  const totalUsedBytes = cacheStats.offlineStorageBytes + cacheStats.localStorageBytes;
  const quotaPct =
    cacheStats.quotaBytes > 0
      ? Math.min(100, Math.round((totalUsedBytes / cacheStats.quotaBytes) * 100))
      : 0;

  const activeNavMeta = NAV_ITEMS.find((n) => n.id === activeSection) ?? NAV_ITEMS[0];

  const handleSelectSection = (id: SettingsSectionId) => {
    setActiveSection(id);
    setSearchQuery("");
    scrollBodyRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const anySectionVisible =
    isSectionVisible("appearance") ||
    isSectionVisible("playback") ||
    isSectionVisible("account") ||
    isSectionVisible("library") ||
    isSectionVisible("storage") ||
    isSectionVisible("plugins") ||
    isSectionVisible("integrations");

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-md sm:items-center sm:p-4 md:p-6"
    >
      <div className="gamify-settings-shell relative flex h-[100dvh] w-full min-w-0 max-w-5xl flex-col overflow-hidden border-0 shadow-2xl shadow-black/60 backdrop-blur-3xl sm:h-[90dvh] sm:rounded-3xl sm:border md:h-[86dvh] md:flex-row">
        {/* Subtle top accent sheen */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-violet-500/[0.12] via-violet-500/[0.03] to-transparent"
        />

        {/* Desktop Left Navigation Rail */}
        <aside className="gamify-settings-rail relative z-10 hidden w-64 shrink-0 flex-col border-r md:flex">
          <div className="flex items-center gap-3 px-5 pb-4 pt-5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-violet-400/30 bg-violet-500/15 text-violet-300 shadow-inner shadow-violet-500/10">
              <Settings className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="settings-modal-title"
                className="truncate text-base font-bold tracking-tight text-white"
              >
                Settings
              </h2>
              <p className="truncate text-[11px] font-medium text-zinc-400">
                {APP_DISPLAY_NAME} v{APP_VERSION}
              </p>
            </div>
          </div>

          {/* Desktop Search Input */}
          <div className="px-4 pb-3">
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-zinc-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search settings…"
                aria-label="Search settings"
                className="gamify-settings-input h-9 w-full rounded-xl pl-8 pr-7 text-xs outline-none transition placeholder:text-zinc-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="absolute right-2 rounded-full p-0.5 text-zinc-400 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Desktop Category Nav */}
          <nav className="flex-1 space-y-1 overflow-y-auto px-3 pb-3" aria-label="Settings categories">
            {NAV_ITEMS.map((item) => {
              const active = !normalizedQuery && activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectSection(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-xs font-semibold outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
                    active
                      ? "border border-violet-400/35 bg-violet-500/15 text-white shadow-sm shadow-violet-500/10"
                      : "border border-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                  }`}
                >
                  <span className={active ? "text-violet-300" : "text-zinc-400"}>
                    {renderNavIcon(item.id, "h-4 w-4")}
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Desktop Quick Launch Shortcuts */}
          <div className="space-y-1.5 border-t border-white/[0.07] p-3">
            <div className="px-2 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
              Quick Launch
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  setEqModalOpen(true);
                }}
                className="gamify-settings-inset flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11px] font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white"
              >
                <Sliders className="h-3.5 w-3.5 text-violet-300" />
                Equalizer
              </button>
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  setCarModeOpen(true);
                }}
                className="gamify-settings-inset flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11px] font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white"
              >
                <Car className="h-3.5 w-3.5 text-violet-300" />
                Car Mode
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                handleClose();
                setServerModalOpen(true);
              }}
              className="gamify-settings-inset flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl px-3 text-[11px] font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white"
            >
              <Server className="h-3.5 w-3.5 text-violet-300" />
              Server &amp; Gamify Link…
            </button>
            <button
              type="button"
              onClick={() => void handleCheckUpdate()}
              disabled={checkingUpdate}
              title={`Current version: ${APP_DISPLAY_NAME} v${APP_VERSION}`}
              className="gamify-settings-inset flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl px-3 text-[11px] font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white disabled:opacity-50"
            >
              {checkingUpdate ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
              )}
              Check for Updates
            </button>
          </div>
        </aside>

        {/* Right Main Column (Full-width on Mobile, Right Pane on Desktop) */}
        <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Mobile + Desktop Sticky Header */}
          <header className="gamify-settings-header shrink-0 border-b px-4 pb-3 pt-[max(0.85rem,env(safe-area-inset-top))] backdrop-blur-xl sm:px-6 sm:pt-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-violet-400/30 bg-violet-500/15 text-violet-300 md:hidden">
                  <Settings className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-base font-bold tracking-tight text-white">
                    {normalizedQuery
                      ? `Search: “${searchQuery.trim()}”`
                      : activeNavMeta.label}
                  </div>
                  <p className="truncate text-[11px] text-zinc-400">
                    {normalizedQuery
                      ? "Matching settings sections"
                      : activeNavMeta.description}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClose}
                aria-label="Close settings"
                className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.05] text-zinc-300 transition hover:bg-white/[0.12] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Mobile Search + Horizontal Category Pills */}
            <div className="mt-3 space-y-2.5 md:hidden">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-zinc-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search settings (theme, bitrate, discord…)"
                  aria-label="Search settings mobile"
                  className="gamify-settings-input h-10 w-full rounded-xl pl-8 pr-8 text-xs outline-none transition placeholder:text-zinc-500"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                    className="absolute right-2.5 rounded-full p-1 text-zinc-400 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="-mx-4 flex items-center gap-1.5 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {NAV_ITEMS.map((tab) => {
                  const active = !normalizedQuery && activeSection === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => handleSelectSection(tab.id)}
                      className={`inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                        active
                          ? "bg-violet-500/25 text-white ring-1 ring-violet-400/50"
                          : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-100"
                      }`}
                    >
                      <span className={active ? "text-violet-300" : "text-zinc-400"}>
                        {renderNavIcon(tab.id, "h-3.5 w-3.5")}
                      </span>
                      <span>{tab.shortLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </header>

          {/* Scrollable Settings Body */}
          <div
            ref={scrollBodyRef}
            className="flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5"
          >
            {!anySectionVisible && (
              <div className="gamify-settings-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
                <Search className="mb-2 h-6 w-6 text-zinc-500" />
                <div className="text-sm font-semibold text-white">No matching settings</div>
                <p className="mt-1 text-xs text-zinc-400">
                  Try searching for &ldquo;theme&rdquo;, &ldquo;bitrate&rdquo;, &ldquo;automix&rdquo;, &ldquo;discord&rdquo;, or &ldquo;cache&rdquo;.
                </p>
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="mt-3 rounded-full bg-violet-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
                >
                  Clear Search
                </button>
              </div>
            )}

            {/* 1. Appearance: Theme, Accent & Table Density */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("appearance") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Palette className="h-3.5 w-3.5" />}
                title="Theme, Accent & Layout"
              />

              {/* Experience Preset & Configure Gamify (Simple / Normal / Custom) */}
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-zinc-200">
                      Experience Preset &amp; Navigation
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Switch between Simple, Normal, or Custom metadata &amp; feature visibility.
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="settings-open-configure-gamify"
                    onClick={() => setConfigureOpen(true)}
                    className="ui-pressable rounded-full border border-violet-400/40 bg-violet-500/20 px-3 py-1 text-[11px] font-semibold text-violet-100 hover:bg-violet-500/30"
                  >
                    Configure Gamify…
                  </button>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: "simple", label: "Simple" },
                      { id: "normal", label: "Normal" },
                      { id: "custom", label: "Custom" },
                    ] as Array<{ id: GamifyExperiencePreset; label: string }>
                  ).map((p) => {
                    const active = featureConfig.preset === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          if (p.id === "custom") {
                            applyExperiencePreset("custom", true);
                            setConfigureOpen(true);
                          } else {
                            applyExperiencePreset(p.id, true);
                          }
                        }}
                        className={`ui-pressable rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                          active
                            ? "border-violet-400/60 bg-violet-500/20 text-white"
                            : "border-white/[0.08] bg-white/[0.02] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
                        }`}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <label className="mt-2.5 flex cursor-pointer items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5 text-[11px] text-zinc-300">
                  <span>Pin &ldquo;Tracks&rdquo; above the &ldquo;More&rdquo; dropdown in sidebar</span>
                  <input
                    type="checkbox"
                    checked={featureConfig.pinnedMoreNavIds.includes("tracks")}
                    onChange={() => togglePinnedMoreNav("tracks")}
                    className="h-3.5 w-3.5 accent-violet-500"
                  />
                </label>
                <ConfigureGamifyModal
                  open={configureOpen}
                  onClose={() => setConfigureOpen(false)}
                />
              </div>

              {/* Visual Theme Mode Cards (8 Curated Themes) */}
              <div>
                <div className="mb-2 text-xs font-semibold text-zinc-300">Theme Mode</div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {THEME_PRESET_LIST.map((opt) => {
                    const active = themeMode === opt.id;
                    const [bgHex, cardHex, accentHex] =
                      opt.id === "custom" ? getCustomThemeSwatches(customTheme) : opt.swatches;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setThemeMode(opt.id);
                          setThemeModeState(opt.id);
                          if (opt.id === "custom") {
                            const syncedAccent = setCustomAccent({
                              primary: customTheme.accent,
                              highlight: customTheme.highlight,
                            });
                            setCustomAccentState(syncedAccent);
                            setAccentColor("custom");
                            setAccentColorState("custom");
                          } else if (opt.id !== "dark" && opt.id !== "oled" && opt.id !== "light") {
                            setAccentColor(opt.defaultAccent);
                            setAccentColorState(opt.defaultAccent);
                          }
                        }}
                        aria-pressed={active}
                        title={opt.description}
                        className={`ui-pressable group flex flex-col gap-2 rounded-2xl border p-2 text-left transition ${
                          active
                            ? "border-violet-400/70 bg-violet-500/15 ring-1 ring-violet-400/40"
                            : "border-white/10 bg-white/[0.025] hover:border-violet-400/35 hover:bg-white/[0.05]"
                        }`}
                      >
                        <div
                          className="flex h-10 w-full flex-col justify-between rounded-xl border border-white/10 p-1.5"
                          style={{ backgroundColor: bgHex }}
                        >
                          <div className="flex items-center gap-1">
                            <span
                              className="h-1.5 w-6 rounded-full"
                              style={{ backgroundColor: accentHex }}
                            />
                            <span
                              className="h-1.5 w-3 rounded-full"
                              style={{
                                backgroundColor:
                                  opt.id === "custom"
                                    ? customTheme.highlight
                                    : "rgba(113, 113, 122, 0.4)",
                              }}
                            />
                          </div>
                          <div
                            className="h-3 w-full rounded-md border border-white/10"
                            style={{ backgroundColor: cardHex }}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-1 px-0.5">
                          <span
                            className={`truncate text-[11px] font-semibold ${
                              active ? "text-violet-200" : "text-zinc-200"
                            }`}
                          >
                            {opt.label}
                          </span>
                          {active && <Check className="h-3 w-3 shrink-0 text-violet-300" />}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {themeMode === "custom" && (
                  <div className="mt-2.5 space-y-3 rounded-xl border border-white/10 bg-white/[0.025] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-zinc-200">
                        Custom Theme Palette
                      </span>
                      <div className="inline-flex rounded-lg border border-white/10 bg-black/25 p-0.5">
                        {(["dark", "light"] as const).map((b) => (
                          <button
                            key={b}
                            type="button"
                            onClick={() => {
                              const next = setCustomTheme({ base: b });
                              setCustomThemeState(next);
                            }}
                            className={`rounded-md px-2.5 py-1 text-[11px] font-semibold capitalize transition ${
                              customTheme.base === b
                                ? "bg-violet-500/30 text-white"
                                : "text-zinc-400 hover:text-zinc-200"
                            }`}
                          >
                            {b}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-2 text-xs">
                        <span className="font-medium text-zinc-300">Accent Color</span>
                        <span className="flex items-center gap-2">
                          <span className="font-mono text-[11px] uppercase text-zinc-400">
                            {customTheme.accent}
                          </span>
                          <input
                            type="color"
                            aria-label="Custom theme accent color"
                            value={customTheme.accent}
                            onChange={(e) => {
                              const next = setCustomTheme({ accent: e.target.value });
                              setCustomThemeState(next);
                              if (accentColor === "custom") {
                                setCustomAccentState(setCustomAccent({ primary: next.accent }));
                              }
                            }}
                            className="h-6 w-8 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                          />
                        </span>
                      </label>
                      <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-2 text-xs">
                        <span className="font-medium text-zinc-300">Highlight Color</span>
                        <span className="flex items-center gap-2">
                          <span className="font-mono text-[11px] uppercase text-zinc-400">
                            {customTheme.highlight}
                          </span>
                          <input
                            type="color"
                            aria-label="Custom theme highlight color"
                            value={customTheme.highlight}
                            onChange={(e) => {
                              const next = setCustomTheme({ highlight: e.target.value });
                              setCustomThemeState(next);
                              if (accentColor === "custom") {
                                setCustomAccentState(setCustomAccent({ highlight: next.highlight }));
                              }
                            }}
                            className="h-6 w-8 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                          />
                        </span>
                      </label>
                    </div>

                    <div className="space-y-1">
                      <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Interpolated UI Tones
                      </div>
                      <div className="grid h-3.5 grid-cols-5 overflow-hidden rounded-full border border-white/10">
                        {(() => {
                          const [bg, surface] = getCustomThemeSwatches(customTheme);
                          const stops = [
                            bg,
                            surface,
                            mixHex(surface, customTheme.accent, 0.32),
                            customTheme.accent,
                            customTheme.highlight,
                          ];
                          return stops.map((hex, i) => (
                            <span key={i} style={{ backgroundColor: hex }} title={hex} />
                          ));
                        })()}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Accent Color */}
              <div>
                <div className="mb-2 text-xs font-semibold text-zinc-300">Accent Color</div>
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    Object.keys(ACCENT_PALETTES) as Array<Exclude<GamifyAccentColor, "custom">>
                  ).map((key) => {
                    const p = ACCENT_PALETTES[key];
                    const active = accentColor === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setAccentColor(key);
                          setAccentColorState(key);
                        }}
                        aria-label={`Accent ${p.label}`}
                        aria-pressed={active}
                        className={`inline-flex min-h-[38px] items-center gap-2 rounded-full border px-3 text-xs font-semibold transition ${
                          active
                            ? "border-violet-400/70 bg-violet-500/20 text-white"
                            : "border-white/10 bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.08]"
                        }`}
                      >
                        <span
                          className="h-3.5 w-3.5 rounded-full ring-2 ring-white/25"
                          style={{ backgroundColor: p.hex }}
                        />
                        <span>{p.label}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => {
                      setAccentColor("custom");
                      setAccentColorState("custom");
                    }}
                    aria-label="Accent Custom"
                    aria-pressed={accentColor === "custom"}
                    className={`inline-flex min-h-[38px] items-center gap-2 rounded-full border px-3 text-xs font-semibold transition ${
                      accentColor === "custom"
                        ? "border-violet-400/70 bg-violet-500/20 text-white"
                        : "border-white/10 bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.08]"
                    }`}
                  >
                    <span
                      className="h-3.5 w-3.5 rounded-full ring-2 ring-white/25"
                      style={{
                        background: `linear-gradient(135deg, ${customAccent.primary}, ${customAccent.highlight})`,
                      }}
                    />
                    <span>Custom</span>
                  </button>
                </div>

                {accentColor === "custom" && (
                  <div className="mt-2.5 space-y-2.5 rounded-xl border border-white/10 bg-white/[0.025] p-3">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-2 text-xs">
                        <span className="font-medium text-zinc-300">Primary Accent</span>
                        <span className="flex items-center gap-2">
                          <span className="font-mono text-[11px] uppercase text-zinc-400">
                            {customAccent.primary}
                          </span>
                          <input
                            type="color"
                            aria-label="Custom accent primary color"
                            value={customAccent.primary}
                            onChange={(e) => {
                              const next = setCustomAccent({ primary: e.target.value });
                              setCustomAccentState(next);
                            }}
                            className="h-6 w-8 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                          />
                        </span>
                      </label>
                      <label className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-2 text-xs">
                        <span className="font-medium text-zinc-300">Highlight Tint</span>
                        <span className="flex items-center gap-2">
                          <span className="font-mono text-[11px] uppercase text-zinc-400">
                            {customAccent.highlight}
                          </span>
                          <input
                            type="color"
                            aria-label="Custom accent highlight color"
                            value={customAccent.highlight}
                            onChange={(e) => {
                              const next = setCustomAccent({ highlight: e.target.value });
                              setCustomAccentState(next);
                            }}
                            className="h-6 w-8 cursor-pointer rounded border border-white/15 bg-transparent p-0"
                          />
                        </span>
                      </label>
                    </div>
                    <div className="grid h-2.5 grid-cols-5 overflow-hidden rounded-full border border-white/10">
                      {[
                        mixHex(customAccent.highlight, "#ffffff", 0.45),
                        customAccent.highlight,
                        mixHex(customAccent.primary, customAccent.highlight, 0.4),
                        customAccent.primary,
                        mixHex(customAccent.primary, "#000000", 0.35),
                      ].map((hex, i) => (
                        <span key={i} style={{ backgroundColor: hex }} title={hex} />
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Lite Glass (Once-Per-Song) */}
              <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-zinc-100">
                    Lite Glass (Once-Per-Song)
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-zinc-400">
                    Bakes one pre-blurred album backdrop per song change and replaces live GPU{" "}
                    <code className="text-zinc-300">backdrop-filter</code> passes with tinted glass
                    surfaces to save RAM &amp; GPU power.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={liteGlassEnabled}
                  aria-label="Lite Glass (Once-Per-Song)"
                  data-testid="lite-glass-toggle"
                  onClick={() => {
                    const next = saveLiteGlassEnabled(!liteGlassEnabled);
                    if (next && backdropPrefs.mode !== "off" && backdropPrefs.mode !== "custom-media") {
                      setBackdropPrefs({ mode: "static-song" });
                    }
                  }}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                    liteGlassEnabled
                      ? "border-violet-400/60 bg-violet-500/80"
                      : "border-white/15 bg-white/10"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                      liteGlassEnabled ? "translate-x-5" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {/* Background */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-300">Background</span>
                  {backdropPrefs.mode !== "off" && (
                    <span className="inline-flex items-center gap-2 text-[11px] tabular-nums text-zinc-400">
                      <span>Brightness {Math.round((backdropPrefs.brightness ?? 1) * 100)}%</span>
                      <span>·</span>
                      <span>Transparency {Math.round((1 - backdropPrefs.intensity) * 100)}%</span>
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {(
                    [
                      { id: "off", label: "Off", animated: false },
                      { id: "static-song", label: "Lite Glass (Once-Per-Song)", animated: false },
                      { id: "album-mesh", label: "Album Mesh", animated: false },
                      { id: "aurora", label: "Aurora", animated: true },
                      { id: "album-aurora", label: "Album Aurora", animated: true },
                      { id: "starfield", label: "Starfield", animated: true },
                      { id: "starfield-mesh", label: "Starfield + Mesh", animated: true },
                      { id: "wave-grid", label: "Wave Grid", animated: true },
                      {
                        id: "custom-media",
                        label: "Custom Media",
                        animated: backdropPrefs.customMediaKind === "video",
                      },
                    ] as Array<{ id: AnimatedBackdropMode; label: string; animated: boolean }>
                  ).map((opt) => {
                    const active = backdropPrefs.mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setBackdropPrefs({ mode: opt.id })}
                        className={`ui-pressable flex items-center justify-between gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold ${
                          active
                            ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                            : "border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate">{opt.label}</span>
                          {opt.animated && (
                            <span
                              title="Animated background"
                              aria-label="Animated"
                              className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md ${
                                active
                                  ? "bg-violet-400/25 text-violet-200"
                                  : "bg-white/[0.07] text-zinc-400"
                              }`}
                            >
                              <Film className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </span>
                        {active && <Check className="h-3.5 w-3.5 shrink-0 text-violet-300" />}
                      </button>
                    );
                  })}
                </div>

                {(() => {
                  const caps = getBackdropCapabilities(backdropPrefs.mode);
                  return (
                    <div className="grid grid-cols-1 gap-3 rounded-xl border border-white/10 bg-white/[0.025] p-3 sm:grid-cols-3">
                      <div
                        className={`space-y-1.5 transition-opacity ${
                          caps.brightness ? "" : "opacity-40"
                        }`}
                        title={
                          caps.brightness
                            ? undefined
                            : "Brightness is not available for this background mode"
                        }
                      >
                        <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
                          <span className="inline-flex items-center gap-1.5">
                            <Sun className="h-3 w-3 text-zinc-400" />
                            Brightness
                          </span>
                          <span className="tabular-nums text-zinc-400">
                            {caps.brightness
                              ? `${Math.round((backdropPrefs.brightness ?? 1) * 100)}%`
                              : "N/A"}
                          </span>
                        </div>
                        <input
                          type="range"
                          aria-label="Background brightness"
                          disabled={!caps.brightness}
                          min={30}
                          max={180}
                          step={5}
                          value={Math.round((backdropPrefs.brightness ?? 1) * 100)}
                          onChange={(e) =>
                            setBackdropPrefs({ brightness: Number(e.target.value) / 100 })
                          }
                          className={`w-full accent-violet-500 ${
                            caps.brightness ? "cursor-pointer" : "cursor-not-allowed grayscale"
                          }`}
                        />
                      </div>
                      <div
                        className={`space-y-1.5 transition-opacity ${
                          caps.transparency ? "" : "opacity-40"
                        }`}
                        title={
                          caps.transparency
                            ? undefined
                            : "Transparency is not available for this background mode"
                        }
                      >
                        <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
                          <span>Transparency</span>
                          <span className="tabular-nums text-zinc-400">
                            {caps.transparency
                              ? `${Math.round((1 - backdropPrefs.intensity) * 100)}%`
                              : "N/A"}
                          </span>
                        </div>
                        <input
                          type="range"
                          aria-label="Background transparency"
                          disabled={!caps.transparency}
                          min={0}
                          max={85}
                          step={5}
                          value={Math.round((1 - backdropPrefs.intensity) * 100)}
                          onChange={(e) =>
                            setBackdropPrefs({ intensity: 1 - Number(e.target.value) / 100 })
                          }
                          className={`w-full accent-violet-500 ${
                            caps.transparency ? "cursor-pointer" : "cursor-not-allowed grayscale"
                          }`}
                        />
                      </div>
                      <div
                        className={`space-y-1.5 transition-opacity ${
                          caps.blur ? "" : "opacity-40"
                        }`}
                        title={
                          caps.blur
                            ? undefined
                            : "Glass Blur is not available for this background mode"
                        }
                      >
                        <div className="flex items-center justify-between text-[11px] font-medium text-zinc-300">
                          <span>Glass Blur</span>
                          <span className="tabular-nums text-zinc-400">
                            {caps.blur ? `${Math.round(backdropPrefs.blur ?? 0)}px` : "N/A"}
                          </span>
                        </div>
                        <input
                          type="range"
                          aria-label="Background glass blur"
                          disabled={!caps.blur}
                          min={0}
                          max={40}
                          step={2}
                          value={Math.round(backdropPrefs.blur ?? 0)}
                          onChange={(e) =>
                            setBackdropPrefs({ blur: Number(e.target.value) })
                          }
                          className={`w-full accent-violet-500 ${
                            caps.blur ? "cursor-pointer" : "cursor-not-allowed grayscale"
                          }`}
                        />
                      </div>
                    </div>
                  );
                })()}

                {backdropPrefs.mode === "custom-media" && (
                  <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.025] p-3">
                    <input
                      ref={backdropFileInputRef}
                      type="file"
                      accept="image/*,video/mp4,video/webm,video/quicktime,.gif,.mkv,.mov"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        e.target.value = "";
                        if (file.size > 40 * 1024 * 1024) {
                          notify("Background file must be 40 MB or smaller", {
                            tone: "warning",
                          });
                          return;
                        }
                        const rawComp = (serverConfig.companionUrl ?? "").trim().replace(/\/+$/, "");
                        const compBase =
                          rawComp === "same-origin" && typeof window !== "undefined"
                            ? window.location.origin
                            : rawComp ||
                              (typeof window !== "undefined" &&
                              serverConfig.navidromeUrl?.trim().replace(/\/+$/, "") ===
                                window.location.origin
                                ? window.location.origin
                                : "");

                        if (compBase && companionConnected) {
                          notify(
                            `Uploading & optimizing "${file.name}" to 1080p web format…`,
                            { tone: "default" }
                          );
                          try {
                            const form = new FormData();
                            form.append("file", file);
                            const res = await fetch(`${compBase}/api/v1/preferences/backdrop-media`, {
                              method: "POST",
                              headers: companionAuthHeaders(serverConfig),
                              body: form,
                            });
                            if (!res.ok) {
                              const errTxt = (await res.text().catch(() => "")).trim();
                              throw new Error(errTxt || `Upload failed (HTTP ${res.status})`);
                            }
                            const data = (await res.json()) as {
                              url: string;
                              kind: "image" | "video";
                              originalBytes: number;
                              optimizedBytes: number;
                            };
                            const resolvedUrl = data.url.startsWith("http")
                              ? data.url
                              : `${compBase}${data.url}`;
                            setBackdropPrefs({
                              customMediaUrl: resolvedUrl,
                              customMediaKind: data.kind === "video" ? "video" : "image",
                            });
                            const origMb = (data.originalBytes / (1024 * 1024)).toFixed(1);
                            const optMb = (data.optimizedBytes / (1024 * 1024)).toFixed(2);
                            notify(
                              `Optimized background (${origMb} MB → ${optMb} MB 1080p ${
                                data.kind === "video" ? "MP4" : "WebP"
                              })`,
                              { tone: "success" }
                            );
                          } catch (err) {
                            notify(
                              err instanceof Error ? err.message : "Failed to optimize background",
                              { tone: "warning" }
                            );
                          }
                          return;
                        }

                        if (file.size > 4 * 1024 * 1024) {
                          notify(
                            "Connect Companion for 40 MB server-side 1080p optimization (offline local limit is 4 MB)",
                            { tone: "warning" }
                          );
                          return;
                        }
                        const kind = file.type.startsWith("video/") ? "video" : "image";
                        const reader = new FileReader();
                        reader.onload = () => {
                          if (typeof reader.result === "string") {
                            setBackdropPrefs({
                              customMediaUrl: reader.result,
                              customMediaKind: kind,
                            });
                            notify(`Applied custom ${kind} background`, { tone: "success" });
                          }
                        };
                        reader.readAsDataURL(file);
                      }}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="url"
                        value={
                          backdropPrefs.customMediaUrl.startsWith("data:")
                            ? ""
                            : backdropPrefs.customMediaUrl
                        }
                        onChange={(e) => {
                          const url = e.target.value.trim();
                          const isVid = /\.(mp4|webm)(\?|$)/i.test(url);
                          setBackdropPrefs({
                            customMediaUrl: url,
                            customMediaKind: isVid ? "video" : "image",
                          });
                        }}
                        placeholder="Paste image, GIF, or MP4/WebM URL…"
                        className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-400"
                      />
                      <button
                        type="button"
                        onClick={() => backdropFileInputRef.current?.click()}
                        className="ui-pressable rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/[0.12]"
                      >
                        Upload File
                      </button>
                      {backdropPrefs.customMediaUrl && (
                        <button
                          type="button"
                          onClick={() => setBackdropPrefs({ customMediaUrl: "" })}
                          className="ui-pressable rounded-xl border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-zinc-400 hover:bg-rose-500/15 hover:text-rose-200"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Fullscreen Player Background */}
              <div className="space-y-2.5 border-t border-white/10 pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-300">
                    Fullscreen Player Background
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    Also in Now Playing top bar
                  </span>
                </div>
                <FullscreenBackdropControls />
              </div>

              {/* Sync Theme Across Devices (Per-User Account on Companion) */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-white/10 bg-white/[0.025] px-3.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-zinc-200">
                    Sync Theme Across Devices
                  </div>
                  <div className="text-[11px] text-zinc-400">
                    Saves your theme, custom colors, and backgrounds to your{" "}
                    <strong className="text-zinc-200">{serverConfig.username || "account"}</strong>{" "}
                    profile on the server.
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    disabled={themeSyncBusy || !companionConnected}
                    onClick={async () => {
                      setThemeSyncBusy(true);
                      try {
                        const res = await pushThemeBundleToServer(serverConfig);
                        if (res.ok) {
                          setThemeSyncEnabled(true);
                          setThemeSyncOn(true);
                          notify("Theme synced to your account across devices", {
                            tone: "success",
                          });
                        } else {
                          notify(res.error || "Failed to sync theme", { tone: "warning" });
                        }
                      } finally {
                        setThemeSyncBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/40 bg-violet-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/30 disabled:opacity-45"
                  >
                    <RefreshCw className={`h-3 w-3 ${themeSyncBusy ? "animate-spin" : ""}`} />
                    {themeSyncBusy ? "Syncing…" : "Save & Sync"}
                  </button>
                  <button
                    type="button"
                    disabled={themeSyncBusy || !companionConnected}
                    onClick={async () => {
                      setThemeSyncBusy(true);
                      try {
                        const res = await pullThemeBundleFromServer(serverConfig);
                        if (res.ok && res.applied) {
                          setThemeModeState(loadThemeMode());
                          setAccentColorState(loadAccentColor());
                          setCustomThemeState(loadCustomTheme());
                          setCustomAccentState(loadCustomAccent());
                          notify("Loaded synced theme from your account", { tone: "success" });
                        } else if (res.ok) {
                          notify("No saved theme found on server yet — click Save & Sync first", {
                            tone: "default",
                          });
                        } else {
                          notify(res.error || "Failed to load theme", { tone: "warning" });
                        }
                      } finally {
                        setThemeSyncBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 transition hover:bg-white/[0.12] disabled:opacity-45"
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Auto-sync theme across devices"
                    aria-checked={themeSyncOn}
                    onClick={() => {
                      const next = !themeSyncOn;
                      setThemeSyncEnabled(next);
                      setThemeSyncOn(next);
                      if (next && companionConnected) {
                        void pushThemeBundleToServer(serverConfig);
                      }
                    }}
                    className={`relative h-5 w-9 shrink-0 rounded-full transition ${
                      themeSyncOn ? "bg-violet-500" : "bg-white/15"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition ${
                        themeSyncOn ? "left-[18px]" : "left-0.5"
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Sidebar Layout & Reordering (dynamic: includes pinned items & API v2 plugins) */}
              <div className="border-t border-white/10 pt-4">
                <SidebarReorderPanel />
              </div>

              {/* Row Density */}
              <div>
                <div className="mb-2 text-xs font-semibold text-zinc-300">Row Density</div>
                <div className="grid grid-cols-3 gap-2">
                  {DENSITY_OPTIONS.map((opt) => {
                    const active = density === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setDensity(opt.id)}
                        aria-pressed={active}
                        className={`min-h-[44px] min-w-[44px] rounded-xl border px-2 py-2 text-xs font-semibold transition ${
                          active
                            ? "border-violet-400/60 bg-violet-500/20 text-violet-200"
                            : "border-white/10 bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.07]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Visible Columns */}
              <div>
                <div className="mb-2 text-xs font-semibold text-zinc-300">Visible Columns</div>
                <div className="flex flex-wrap gap-1.5">
                  {ALL_COLUMNS.map((col) => {
                    const active = visibleColumns.includes(col.id);
                    return (
                      <button
                        key={col.id}
                        type="button"
                        onClick={() => toggleVisibleColumn(col.id)}
                        aria-pressed={active}
                        className={`inline-flex min-h-[40px] min-w-[44px] items-center justify-center gap-1 rounded-xl border px-3 py-1 text-xs font-medium transition xl:min-h-[36px] ${
                          active
                            ? "border-violet-500/50 bg-violet-500/20 text-violet-200"
                            : "border-white/10 bg-white/[0.03] text-zinc-400 hover:border-violet-400/35 hover:bg-white/[0.07] hover:text-zinc-200"
                        }`}
                      >
                        {active && <Check className="h-3 w-3 text-violet-300" />}
                        {col.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {showMaterialYouOption && (
                <div className="gamify-settings-inset flex items-center justify-between gap-3 rounded-xl px-3.5 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-zinc-100">
                      Material You Dynamic Color (Android 12+)
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Tint glass surfaces and accents from your Android wallpaper palette.
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={materialYouEnabled}
                    aria-label="Toggle Material You dynamic color"
                    onClick={() => {
                      const next = !materialYouEnabled;
                      setMaterialYouEnabled(next);
                      applyMaterialYouTheme(next);
                    }}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                      materialYouEnabled
                        ? "border-violet-400/50 bg-violet-500"
                        : "border-white/15 bg-white/15"
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                        materialYouEnabled ? "translate-x-6" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              )}
            </section>

            {/* 1b. Player Bar Controls Customizer */}
            <section
              className={`gamify-settings-card space-y-3.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("appearance") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<LayoutGrid className="h-3.5 w-3.5" />}
                title="Player Bar Controls"
                badge={
                  <div className="flex flex-wrap gap-1">
                    {(["balanced", "power", "minimal"] as Exclude<PlayerBarPreset, "custom">[]).map(
                      (preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setPlayerBarPreset(preset)}
                          className={`min-h-[32px] rounded-lg px-2.5 py-1 text-[11px] font-semibold capitalize transition ${
                            playerBarPreset === preset
                              ? "bg-violet-500/25 text-violet-200 ring-1 ring-violet-500/45"
                              : "bg-white/[0.05] text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-200"
                          }`}
                        >
                          {preset === "power" ? "Power User" : preset}
                        </button>
                      )
                    )}
                  </div>
                }
              />

              <div className="flex flex-wrap gap-1.5">
                {PLAYER_BAR_CONTROL_LABELS.map((item) => {
                  const active = playerBarControls[item.key];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => togglePlayerBarControl(item.key)}
                      aria-pressed={active}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 py-1 text-xs font-medium transition ${
                        active
                          ? "border-violet-500/50 bg-violet-500/20 text-violet-200"
                          : "border-white/10 bg-white/[0.03] text-zinc-400 hover:border-violet-400/35 hover:bg-white/[0.07] hover:text-zinc-200"
                      }`}
                    >
                      {active && <Check className="h-3 w-3 text-violet-300" />}
                      {item.label}
                    </button>
                  );
                })}
              </div>

              {supportsCloseToTray && (
                <div className="gamify-settings-inset mt-2 space-y-2.5 rounded-xl px-3.5 py-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <div className="text-xs font-semibold text-zinc-100">
                        Window Close Button Behavior
                      </div>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
                        Choose whether clicking the window close button minimizes Gamify into the
                        system tray (~180 MiB RAM, keeps Myxer v3 &amp; Endless Queue playing) or
                        quits Gamify completely.
                      </p>
                    </div>
                    <div className="inline-flex shrink-0 rounded-lg border border-white/10 bg-black/25 p-0.5 text-[11px] font-semibold">
                      <button
                        type="button"
                        onClick={() => {
                          if (closeToTray) return;
                          setCloseToTray(true);
                          void nativeBridge.desktop?.setCloseToTray?.(true);
                          notify("Window close will minimize Gamify to the system tray", {
                            tone: "success",
                          });
                        }}
                        className={`rounded-md px-2.5 py-1 transition ${
                          closeToTray
                            ? "bg-violet-500/30 text-violet-100 shadow-sm"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Close to Tray
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!closeToTray) return;
                          setCloseToTray(false);
                          void nativeBridge.desktop?.setCloseToTray?.(false);
                          notify("Window close will quit Gamify completely", {
                            tone: "default",
                          });
                        }}
                        className={`rounded-md px-2.5 py-1 transition ${
                          !closeToTray
                            ? "bg-rose-500/25 text-rose-100 shadow-sm"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Quit Completely
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* 1b2. Language & Accessibility (Romanized Lyrics & Translated Metadata) */}
            <section
              data-testid="settings-language-accessibility"
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("appearance") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Languages className="h-3.5 w-3.5" />}
                title="Language & Accessibility"
                badge={
                  <span className="rounded-full bg-violet-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-violet-200">
                    Non-Destructive Overlay
                  </span>
                }
              />

              <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.06] bg-white/[0.02]">
                {/* Titles, Artists & Albums Display */}
                <div className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-semibold text-zinc-100">
                      Titles, Artists & Albums
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Show official aliases & translations for non-English names (also searchable)
                    </div>
                  </div>
                  <div className="inline-flex shrink-0 rounded-xl border border-white/[0.08] bg-black/25 p-0.5">
                    {(
                      [
                        { id: "off", label: "Off" },
                        { id: "alongside", label: "Alongside" },
                        { id: "prefer_localized", label: "Prefer Translated" },
                      ] as { id: MetadataLocalizationMode; label: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setMetadataLocalizationMode(opt.id)}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                          metadataLocalizationMode === opt.id
                            ? "bg-violet-500/30 text-violet-100"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Synced Lyrics Overlay */}
                <div className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-semibold text-zinc-100">
                      Synced Lyrics Overlay
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Stack Romaji/romanization and translation beneath original lyrics
                    </div>
                  </div>
                  <div className="inline-flex shrink-0 rounded-xl border border-white/[0.08] bg-black/25 p-0.5">
                    {(
                      [
                        { id: "off", label: "Off" },
                        { id: "romanized", label: "Romaji" },
                        { id: "translated", label: "Translate" },
                        { id: "both", label: "Both" },
                      ] as { id: LyricsOverlayMode; label: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setLyricsOverlayMode(opt.id)}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                          lyricsOverlayMode === opt.id
                            ? "bg-violet-500/30 text-violet-100"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Target Language */}
                <div className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-semibold text-zinc-100">Target Language</div>
                    <div className="text-[11px] text-zinc-400">
                      Language used for lyric and title translations
                    </div>
                  </div>
                  <select
                    aria-label="Target translation language"
                    value={localizationTargetLang}
                    onChange={(e) => {
                      const next = e.target.value;
                      setLocalizationTargetLang(next);
                      const stCfg = useEmifyStore.getState().serverConfig;
                      const compUrl = stCfg.companionUrl;
                      if (compUrl) {
                        void hydrateLocalizationCacheFromCompanion(
                          compUrl,
                          next,
                          companionAuthHeaders(stCfg)
                        );
                      }
                    }}
                    className="rounded-xl border border-white/[0.1] bg-[#141521] px-3 py-1.5 text-xs font-medium text-zinc-100 outline-none focus:border-violet-400/60"
                  >
                    {SUPPORTED_TARGET_LANGUAGES.map((l) => (
                      <option key={l.code} value={l.code}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Translator Engine */}
                <div className="space-y-2.5 px-3.5 py-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <div className="text-xs font-semibold text-zinc-100">Translator Engine</div>
                      <div className="text-[11px] text-zinc-400">
                        Auto uses MusicBrainz official aliases + on-device romanization; configure LibreTranslate or DeepL for full translation
                      </div>
                    </div>
                    <div className="inline-flex shrink-0 rounded-xl border border-white/[0.08] bg-black/25 p-0.5">
                      {(
                        [
                          { id: "auto", label: "Auto" },
                          { id: "libretranslate", label: "LibreTranslate" },
                          { id: "deepl", label: "DeepL" },
                        ] as { id: LocalizationProvider; label: string }[]
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setLocalizationProvider(opt.id)}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                            localizationProvider === opt.id
                              ? "bg-violet-500/30 text-violet-100"
                              : "text-zinc-400 hover:text-white"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {localizationProvider !== "auto" && (
                    <div className="grid gap-2 pt-1 sm:grid-cols-2">
                      <input
                        type="url"
                        value={localizationCustomEndpoint}
                        onChange={(e) => setLocalizationCustomEndpoint(e.target.value)}
                        placeholder={
                          localizationProvider === "libretranslate"
                            ? "https://libretranslate.local/translate"
                            : "Optional DeepL endpoint (leave blank for default)"
                        }
                        className="rounded-xl border border-white/[0.1] bg-black/30 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-violet-400/60"
                      />
                      <input
                        type="password"
                        value={localizationCustomApiKey}
                        onChange={(e) => setLocalizationCustomApiKey(e.target.value)}
                        placeholder="API Key"
                        className="rounded-xl border border-white/[0.1] bg-black/30 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-violet-400/60"
                      />
                    </div>
                  )}
                </div>

                {/* Optional Self-Hosted LyricsPlus / KPoe Server */}
                <div className="space-y-2 border-t border-white/[0.06] px-3.5 py-3">
                  <div>
                    <div className="text-xs font-semibold text-zinc-100">
                      Self-Hosted LyricsPlus / KPoe Server (Optional)
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Built-in lyrics use LRCLIB, Navidrome, and embedded tags. Leave blank unless you run your own KPoe-compatible server.
                    </div>
                  </div>
                  <input
                    type="url"
                    value={customLyricsPlusUrl}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCustomLyricsPlusUrl(next);
                      try {
                        if (typeof localStorage !== "undefined") {
                          const trimmed = next.trim();
                          if (trimmed) {
                            localStorage.setItem(CUSTOM_LYRICSPLUS_URL_KEY, trimmed);
                          } else {
                            localStorage.removeItem(CUSTOM_LYRICSPLUS_URL_KEY);
                          }
                        }
                      } catch {
                        // ignore storage errors
                      }
                    }}
                    placeholder="https://your-kpoe-server.local (optional, blank by default)"
                    className="w-full rounded-xl border border-white/[0.1] bg-black/30 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-violet-400/60"
                  />
                </div>
              </div>
            </section>

            {/* 1c. Custom CSS Theme Editor */}
            <section
              className={`gamify-settings-card space-y-3.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("appearance") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Code2 className="h-3.5 w-3.5" />}
                title="Custom CSS Theme"
                badge={
                  customCssSanitizePreview.strippedReasons.length > 0 ? (
                    <span
                      data-testid="custom-css-sanitization-badge"
                      className="inline-flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200"
                      title={`Stripped on apply: ${customCssSanitizePreview.strippedReasons.join(", ")}`}
                    >
                      <ShieldAlert className="h-3 w-3 shrink-0" />
                      Sanitized: {customCssSanitizePreview.strippedReasons.slice(0, 2).join(", ")}
                      {customCssSanitizePreview.strippedReasons.length > 2
                        ? ` +${customCssSanitizePreview.strippedReasons.length - 2}`
                        : ""}
                    </span>
                  ) : (
                    <span
                      data-testid="custom-css-sanitization-badge"
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-200"
                    >
                      <ShieldCheck className="h-3 w-3 shrink-0" />
                      Sanitized &amp; Safe
                    </span>
                  )
                }
              />

              <p className="text-[11px] leading-relaxed text-zinc-400">
                Customize surfaces, accents, and radii with live CSS. External{" "}
                <code className="text-zinc-300">@import</code>, remote{" "}
                <code className="text-zinc-300">url()</code>, and script vectors are automatically
                stripped (32 KB max).
              </p>

              {/* Starter Theme Presets */}
              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-zinc-300">
                  Starter Presets
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {CUSTOM_CSS_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setCustomCssDraft(preset.css);
                        const applied = saveCustomCss(preset.css);
                        setAppliedCustomCss(applied.css);
                        notify(`Applied “${preset.name}” CSS theme`, { tone: "success" });
                      }}
                      title={preset.description}
                      className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-1 text-xs font-medium text-zinc-200 transition hover:border-violet-400/45 hover:bg-violet-500/15 hover:text-white"
                    >
                      <Sparkles className="h-3 w-3 text-violet-300" />
                      {preset.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* Live CSS Editor */}
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <label htmlFor="custom-css-theme-editor" className="font-semibold text-zinc-300">
                    Stylesheet
                  </label>
                  <span>
                    {(customCssSanitizePreview.byteLength / 1024).toFixed(1)} /{" "}
                    {Math.round(CUSTOM_CSS_MAX_BYTES / 1024)} KB
                  </span>
                </div>
                <textarea
                  id="custom-css-theme-editor"
                  value={customCssDraft}
                  onChange={(e) => setCustomCssDraft(e.target.value)}
                  rows={7}
                  spellCheck={false}
                  placeholder=":root { --gamify-accent: #22d3ee; }"
                  className="gamify-settings-input w-full rounded-xl p-3 font-mono text-xs leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-500"
                />
              </div>

              {/* Actions: Import / Export / Apply / Clear */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={customCssFileInputRef}
                    type="file"
                    accept=".css,text/css"
                    aria-label="Import CSS file"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      void file.text().then((text) => {
                        const result = sanitizeCustomCss(text);
                        setCustomCssDraft(result.css);
                        notify(
                          result.strippedReasons.length > 0
                            ? `Imported ${file.name} (sanitized: ${result.strippedReasons.join(", ")})`
                            : `Imported ${file.name}`,
                          { tone: result.strippedReasons.length > 0 ? "warning" : "success" }
                        );
                      });
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => customCssFileInputRef.current?.click()}
                    className="gamify-settings-inset inline-flex min-h-[36px] items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white"
                  >
                    <Upload className="h-3.5 w-3.5 text-violet-300" />
                    Import .css
                  </button>
                  <button
                    type="button"
                    disabled={!customCssDraft.trim()}
                    onClick={() => {
                      const clean = sanitizeCustomCss(customCssDraft).css;
                      const blob = new Blob([clean], { type: "text/css;charset=utf-8" });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = "gamify-custom-theme.css";
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      URL.revokeObjectURL(url);
                    }}
                    className="gamify-settings-inset inline-flex min-h-[36px] items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40 hover:text-white disabled:opacity-45"
                  >
                    <Download className="h-3.5 w-3.5 text-violet-300" />
                    Export .css
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!customCssDraft.trim() && !appliedCustomCss.trim()}
                    onClick={() => {
                      clearCustomCss();
                      setCustomCssDraft("");
                      setAppliedCustomCss("");
                      notify("Custom CSS theme cleared", { tone: "default" });
                    }}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 text-xs font-semibold text-zinc-300 transition hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-45"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const res = saveCustomCss(customCssDraft);
                      setCustomCssDraft(res.css);
                      setAppliedCustomCss(res.css);
                      notify(
                        res.strippedReasons.length > 0
                          ? `Custom CSS applied (stripped: ${res.strippedReasons.join(", ")})`
                          : "Custom CSS theme applied",
                        { tone: res.strippedReasons.length > 0 ? "warning" : "success" }
                      );
                    }}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white transition hover:bg-violet-500"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Apply CSS
                  </button>
                </div>
              </div>
            </section>

            {/* 2. Streaming Quality & Audio Output */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("playback") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Radio className="h-3.5 w-3.5" />}
                title="Streaming & Audio Output"
              />

              <div className="divide-y divide-white/[0.06]">
                <div className="pb-4">
                  <div className="mb-2 text-xs font-semibold text-zinc-200">Max Streaming Bitrate</div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {QUALITY_OPTIONS.map((q) => {
                      const active = streamingQuality === q.id;
                      return (
                        <button
                          key={q.id}
                          type="button"
                          onClick={() => setStreamingQuality(q.id)}
                          aria-pressed={active}
                          className={`min-h-[40px] rounded-xl border px-3 py-2 text-xs font-semibold outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
                            active
                              ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
                              : "border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.07]"
                          }`}
                        >
                          {q.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="py-4">
                  <div className="mb-2 text-xs font-semibold text-zinc-200">Transcode Format</div>
                  <div
                    role="group"
                    aria-label="Transcode Format"
                    className="grid grid-cols-3 gap-1.5 sm:grid-cols-5"
                  >
                    {FORMAT_OPTIONS.map((f) => {
                      const active = streamFormat === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setStreamFormat(f.id)}
                          aria-pressed={active}
                          className={`min-h-[38px] rounded-xl border px-2.5 py-1.5 text-xs font-semibold outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
                            active
                              ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
                              : "border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.07]"
                          }`}
                        >
                          {f.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {sinkIdSupported && (
                  <div className="pt-4">
                    <label
                      htmlFor="settings-audio-output"
                      className="mb-1.5 block text-xs font-semibold text-zinc-200"
                    >
                      Audio Output Device (Speaker / DAC)
                    </label>
                    <select
                      id="settings-audio-output"
                      value={audioOutputDeviceId}
                      onChange={(e) => setAudioOutputDeviceId(e.target.value)}
                      className="gamify-settings-input min-h-[42px] w-full rounded-xl px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-violet-400/50"
                    >
                      <option value="">System Default Output</option>
                      {audioOutputs
                        .filter((d) => d.deviceId && d.deviceId !== "default")
                        .map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
              </div>
            </section>

            {/* 3a. AutoMix & Smooth Transitions */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("playback") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Sliders className="h-3.5 w-3.5" />}
                title="FlowMix & Smooth Transitions"
              />

              {dspSnap.nativeAudioAvailable && (
                <div className="space-y-3 rounded-xl border border-violet-400/25 bg-violet-500/[0.07] p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-zinc-100">
                        Native Rust Audio Engine (Symphonia + cpal)
                      </div>
                      <div className="text-[11px] text-zinc-400">
                        Decodes FLAC, ALAC, MP3, AAC, Vorbis, WAV + FFmpeg fallback (WMA/DSD/Opus) with Rust DSP.
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(dspSnap.nativeAudioEnabled)}
                      onClick={() => {
                        audioEngine.setNativeAudioEnabled(!dspSnap.nativeAudioEnabled);
                        setDspSnap(audioEngine.getDspSnapshot());
                      }}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                        dspSnap.nativeAudioEnabled
                          ? "border-violet-400/50 bg-violet-500"
                          : "border-white/15 bg-white/15"
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                          dspSnap.nativeAudioEnabled ? "translate-x-6" : "translate-x-1"
                        }`}
                      />
                    </button>
                  </div>

                  {dspSnap.nativeAudioEnabled && (
                    <>
                      <div className="flex items-center justify-between gap-3 border-t border-white/[0.08] pt-3">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-zinc-100">
                            Bit-Perfect Direct Output
                          </div>
                          <div className="text-[11px] text-zinc-400">
                            Bypasses EQ, ReplayGain &amp; Vocal DSP and matches hardware DAC to native track sample rate.
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(dspSnap.bitPerfectEnabled)}
                          onClick={() => {
                            void audioEngine.setBitPerfectEnabled(!dspSnap.bitPerfectEnabled).then(() => {
                              setDspSnap(audioEngine.getDspSnapshot());
                            });
                          }}
                          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                            dspSnap.bitPerfectEnabled
                              ? "border-emerald-400/50 bg-emerald-500"
                              : "border-white/15 bg-white/15"
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                              dspSnap.bitPerfectEnabled ? "translate-x-6" : "translate-x-1"
                            }`}
                          />
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-3 border-t border-white/[0.08] pt-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-100">
                            <span>Bit-Perfect Exclusive Mode</span>
                            <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-300">
                              v2.4 DAC Bypass
                            </span>
                          </div>
                          <div className="text-[11px] text-zinc-400">
                            Direct WASAPI / ALSA / PipeWire Rate-Match / CoreAudio Hog bypass without OS resampling.
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(dspSnap.exclusiveModeEnabled)}
                          onClick={() => {
                            const next = !dspSnap.exclusiveModeEnabled;
                            void audioEngine.setExclusiveModeEnabled(next).then(() => {
                              setDspSnap(audioEngine.getDspSnapshot());
                              notify(
                                next
                                  ? "Bit-Perfect Exclusive Mode enabled"
                                  : "Returned to Shared Audio Mode",
                                { tone: "success" }
                              );
                            });
                          }}
                          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                            dspSnap.exclusiveModeEnabled
                              ? "border-amber-400/50 bg-amber-500"
                              : "border-white/15 bg-white/15"
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                              dspSnap.exclusiveModeEnabled ? "translate-x-6" : "translate-x-1"
                            }`}
                          />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-300">
                        <span className="rounded-md bg-white/[0.06] px-2 py-0.5">
                          Engine: {dspSnap.nativeDecoderBackend === "ffmpeg_fallback" ? "FFmpeg Fallback" : "Symphonia"}
                        </span>
                        {dspSnap.nativeCodec && (
                          <span className="rounded-md bg-white/[0.06] px-2 py-0.5">
                            Codec: {dspSnap.nativeCodec}
                          </span>
                        )}
                        {dspSnap.sampleRateHz && (
                          <span className="rounded-md bg-white/[0.06] px-2 py-0.5">
                            DAC: {(dspSnap.sampleRateHz / 1000).toFixed(1)} kHz
                          </span>
                        )}
                        {dspSnap.bitPerfectActive && (
                          <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 text-emerald-300">
                            BIT-PERFECT LOCKED
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="divide-y divide-white/[0.06]">
                {/* Mixing Engine Selector (Off / Gapless / Smart Fade / AutoMix / Gamify Myxer) */}
                <div className="space-y-2.5 pb-4" data-testid="settings-transition-engine">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-zinc-200">Mixing Engine</span>
                    <span className="text-[10px] font-medium text-zinc-400">
                      {transitionMode === "myxer"
                        ? "AutoMix v2 · Real-DJ Engine"
                        : transitionMode === "auto_mix"
                          ? "Dual-Deck BPM AutoMix"
                          : transitionMode === "smart_crossfade"
                            ? "Equal-Power Crossfade"
                            : transitionMode === "gapless"
                              ? "Seamless Gapless"
                              : "Standard Track Cut"}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                    {(
                      [
                        { id: "off", label: "Off" },
                        { id: "gapless", label: "Gapless" },
                        { id: "smart_crossfade", label: "Smart Fade" },
                        { id: "auto_mix", label: "AutoMix" },
                        ...(!IS_GAMIFY_LITE ? [{ id: "myxer", label: "Gamify Myxer" }] : []),
                      ] as Array<{ id: TransitionMode; label: string }>
                    ).map((opt) => {
                      const active = transitionMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`transition-mode-btn-${opt.id}`}
                          aria-pressed={active}
                          onClick={() => setTransitionMode(opt.id)}
                          className={`rounded-xl border px-2.5 py-2 text-center text-[11px] font-semibold transition ${
                            active
                              ? "border-violet-400/60 bg-violet-500/20 text-violet-100 shadow-sm shadow-violet-950/40"
                              : "border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:border-white/15 hover:bg-white/[0.06] hover:text-zinc-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  {!IS_GAMIFY_LITE && transitionMode === "myxer" && (
                    <div
                      data-testid="settings-myxer-preset-panel"
                      className="space-y-2 rounded-xl border border-violet-400/25 bg-violet-500/[0.06] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-violet-100">
                          <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                          <span>Myxer DJ Style</span>
                        </div>
                        <span className="text-[10px] text-violet-300/80">
                          Ramp-Down · Vocal Relay · Sub-Bass Swap
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                        {(
                          [
                            "dynamic",
                            "vocal_relay",
                            "club_smooth",
                            "radio_tight",
                            "velvet_fade",
                            "power_drop",
                          ] as MyxerStylePreset[]
                        ).map((presetId) => {
                          const active = myxerPreset === presetId;
                          return (
                            <button
                              key={presetId}
                              type="button"
                              data-testid={`myxer-preset-btn-${presetId}`}
                              aria-pressed={active}
                              onClick={() => setMyxerPreset(presetId)}
                              className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                                active
                                  ? "border-violet-400/60 bg-violet-500/25 text-white"
                                  : "border-white/[0.08] bg-black/25 text-zinc-300 hover:border-violet-400/35 hover:text-white"
                              }`}
                            >
                              {MYXER_PRESET_LABELS[presetId]}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-[11px] leading-snug text-zinc-300/85">
                        {MYXER_PRESET_DESCRIPTIONS[myxerPreset]} Consecutive tracks from the same album stay gapless automatically.
                      </p>

                      {/* Live Myxer Fine-Tune Controls */}
                      <div className="mt-2 space-y-2.5 rounded-lg border border-white/[0.07] bg-black/25 p-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-violet-200/90">
                            Fine-Tune Variables
                          </span>
                          <button
                            type="button"
                            onClick={() => setMyxerTuning({ ...DEFAULT_MYXER_TUNING })}
                            className="text-[10px] font-medium text-zinc-400 hover:text-white transition"
                          >
                            Reset defaults
                          </button>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-zinc-300">Early Ramp-Down Cut</span>
                            <span className="font-mono text-violet-200">
                              {myxerTuning.earlyMixWindowSec === 0
                                ? "Off (Full Song)"
                                : `Up to ${myxerTuning.earlyMixWindowSec}s early`}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={24}
                            step={1}
                            value={myxerTuning.earlyMixWindowSec}
                            onChange={(e) =>
                              setMyxerTuning({ earlyMixWindowSec: Number(e.target.value) })
                            }
                            className="h-1.5 w-full cursor-pointer accent-violet-400"
                          />
                          <div className="flex justify-between text-[9px] text-zinc-500">
                            <span>0s · Never cut early</span>
                            <span>10s · Gentle tail</span>
                            <span>24s · Aggressive DJ</span>
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-zinc-300">Blend Smoothness</span>
                            <span className="font-mono text-violet-200">
                              {myxerTuning.smoothnessSec.toFixed(1)}s
                            </span>
                          </div>
                          <input
                            type="range"
                            min={3}
                            max={14}
                            step={0.5}
                            value={myxerTuning.smoothnessSec}
                            onChange={(e) =>
                              setMyxerTuning({ smoothnessSec: Number(e.target.value) })
                            }
                            className="h-1.5 w-full cursor-pointer accent-violet-400"
                          />
                          <div className="flex justify-between text-[9px] text-zinc-500">
                            <span>3s · Snappy</span>
                            <span>7s · Balanced</span>
                            <span>14s · Ultra-soft</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[11px] text-zinc-300">Long Intro Trim</span>
                          <div className="inline-flex rounded-lg border border-white/[0.08] bg-black/40 p-0.5">
                            {(["off", "auto", "on"] as const).map((mode) => {
                              const active = myxerTuning.trimLongIntros === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  onClick={() => setMyxerTuning({ trimLongIntros: mode })}
                                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold capitalize transition ${
                                    active
                                      ? "bg-violet-500/30 text-white"
                                      : "text-zinc-400 hover:text-zinc-200"
                                  }`}
                                >
                                  {mode === "off" ? "Keep Full" : mode === "auto" ? "Auto" : "Trim"}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {!IS_GAMIFY_LITE && (
                    <div
                      data-testid="settings-gamify-mix-plus"
                      className="mt-2 rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2"
                    >
                      <CheckboxToggleRow
                        title="Gamify Mix+"
                        description="Use server GamifAI intro/outro detection for Gamify Myxer & Gamify Flow. AutoMix and Gamify Classic remain untouched."
                        checked={gamifyMixPlusEnabled}
                        onChange={setGamifyMixPlusEnabled}
                        compact
                      />
                      {gamifyMixPlusEnabled && (
                        <div
                          data-testid="settings-gamify-mix-plus-status"
                          className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] font-medium"
                        >
                          {gamifaiStatus ? (
                            <>
                              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-200">
                                <Sparkles className="h-3 w-3 text-emerald-300" />
                                {gamifaiStatus.scanning
                                  ? `GamifAI Indexing · ${gamifaiStatus.analyzedCount.toLocaleString()} ready (${gamifaiStatus.queuedCount.toLocaleString()} queued)`
                                  : `GamifAI Ready · ${gamifaiStatus.analyzedCount.toLocaleString()} tracks indexed`}
                              </span>
                              <button
                                type="button"
                                disabled={gamifaiScanningTrigger || gamifaiStatus.scanning}
                                onClick={async () => {
                                  const rawBase = (
                                    serverConfig.companionUrl ||
                                    (gciToolsetEnabled ? "http://127.0.0.1:4534" : "")
                                  )
                                    .trim()
                                    .replace(/\/+$/, "");
                                  const base =
                                    rawBase === "same-origin" && typeof window !== "undefined"
                                      ? window.location.origin
                                      : rawBase;
                                  if (!base) return;
                                  setGamifaiScanningTrigger(true);
                                  try {
                                    await fetch(`${base}/api/v1/gamifai/scan`, {
                                      method: "POST",
                                      headers: {
                                        "Content-Type": "application/json",
                                        ...companionAuthHeaders(serverConfig),
                                      },
                                      body: JSON.stringify({ fast: gamifaiTurboScan }),
                                    });
                                    const fresh = await fetchGamifaiStatus(
                                      !serverConfig.companionUrl && gciToolsetEnabled
                                        ? { ...serverConfig, companionUrl: "http://127.0.0.1:4534" }
                                        : serverConfig
                                    );
                                    setGamifaiStatus(fresh);
                                  } catch {
                                    // ignore transient error
                                  } finally {
                                    setGamifaiScanningTrigger(false);
                                  }
                                }}
                                className="inline-flex items-center gap-1 rounded-full border border-cyan-400/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-semibold text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-50"
                              >
                                {gamifaiScanningTrigger || gamifaiStatus.scanning
                                  ? "Scanning…"
                                  : "Scan Full Library"}
                              </button>
                              <label className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] text-zinc-300 hover:bg-white/[0.08]">
                                <input
                                  type="checkbox"
                                  checked={gamifaiTurboScan}
                                  onChange={(e) => setGamifaiTurboScan(e.target.checked)}
                                  className="h-3 w-3 accent-cyan-400"
                                />
                                <span>Turbo 4×</span>
                              </label>
                            </>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-400/25 bg-white/[0.04] px-2 py-0.5 text-zinc-300">
                              <Sparkles className="h-3 w-3 text-violet-300" />
                              {(() => {
                                const cachedCount = getCachedGamifaiProfileCount();
                                return cachedCount > 0
                                  ? `Companion offline — ${cachedCount.toLocaleString()} cached profiles`
                                  : "Companion offline — using cached profiles";
                              })()}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="py-3.5">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <label htmlFor="settings-automix-duration" className="font-semibold text-zinc-200">
                      FlowMix Crossfade Duration
                    </label>
                    <span className="rounded-md bg-violet-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-violet-300">
                      {autoMixDurationSec}s
                    </span>
                  </div>
                  <input
                    id="settings-automix-duration"
                    type="range"
                    min={1}
                    max={20}
                    step={1}
                    value={autoMixDurationSec}
                    onChange={(e) => setAutoMixDurationSec(Number(e.target.value))}
                    className="w-full accent-violet-500"
                  />
                </div>

                <div className="space-y-2 py-3.5">
                  <CheckboxToggleRow
                    title="Play / Pause Fade"
                    description="Smoothly fade audio out on pause and back in on resume"
                    checked={playPauseFadeEnabled}
                    onChange={setPlayPauseFadeEnabled}
                  />
                  {playPauseFadeEnabled && (
                    <div className="pl-2 pt-1.5">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <label htmlFor="settings-playpause-fade-ms" className="font-medium text-zinc-400">
                          Fade Duration
                        </label>
                        <span className="font-mono font-semibold text-violet-300">
                          {playPauseFadeMs}ms
                        </span>
                      </div>
                      <input
                        id="settings-playpause-fade-ms"
                        type="range"
                        min={100}
                        max={1500}
                        step={50}
                        value={playPauseFadeMs}
                        onChange={(e) => setPlayPauseFadeMs(Number(e.target.value))}
                        className="w-full accent-violet-500"
                      />
                    </div>
                  )}
                </div>

                <div className="py-3">
                  <CheckboxToggleRow
                    title="Smooth Seek Mixing"
                    description="Dual-deck 280 ms equal-power crossfade when jumping along the timeline"
                    checked={seekMixEnabled}
                    onChange={handleToggleSeekMix}
                    compact
                  />
                </div>

                <div className="pt-3.5">
                  <div className="mb-2 text-xs font-semibold text-zinc-200">ReplayGain Mode</div>
                  <div className="grid grid-cols-3 gap-2">
                    {(["off", "track", "album"] as ReplayGainMode[]).map((mode) => {
                      const active = eqSettings.replayGain === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => updateEqSettings({ replayGain: mode })}
                          aria-pressed={active}
                          className={`min-h-[38px] rounded-xl border px-3 py-1.5 text-xs font-semibold capitalize outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
                            active
                              ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
                              : "border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.07]"
                          }`}
                        >
                          {mode}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* 3b. Smart Skip & Long-Listen */}
            <section
              className={`gamify-settings-card space-y-3 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("playback") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Sparkles className="h-3.5 w-3.5" />}
                title="Smart Skip & Long-Listen"
              />

              <div className="divide-y divide-white/[0.06]">
                <div className="space-y-2 pb-3">
                  <CheckboxToggleRow
                    title="Dynamic Skip (Mix on Next/Prev)"
                    description="Crossfade manual skips using your active mixing mode"
                    checked={dynamicSkipEnabled}
                    onChange={setDynamicSkipEnabled}
                  />
                  {dynamicSkipEnabled && (
                    <div className="pl-2 pt-1.5">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <label htmlFor="settings-dynamic-skip-sec" className="font-medium text-zinc-400">
                          Skip Crossfade Duration
                        </label>
                        <span className="font-mono font-semibold text-violet-300">
                          {dynamicSkipDurationSec.toFixed(1)}s
                        </span>
                      </div>
                      <input
                        id="settings-dynamic-skip-sec"
                        type="range"
                        min={0.5}
                        max={8}
                        step={0.5}
                        value={dynamicSkipDurationSec}
                        onChange={(e) => setDynamicSkipDurationSec(Number(e.target.value))}
                        className="w-full accent-violet-500"
                      />
                    </div>
                  )}
                </div>

                <div className="py-2.5">
                  <CheckboxToggleRow
                    title="Smart Skipping & Mixing (BPM + Loudness Cue-In)"
                    description="Matches incoming BPM & loudness and cues past quiet intros on upbeat tracks"
                    checked={smartSkipEnabled}
                    onChange={setSmartSkipEnabled}
                    compact
                  />
                </div>
                <div className="py-2.5">
                  <CheckboxToggleRow
                    title="Queue & Song-Click Mixer"
                    description="Smoothly DJ-mixes whenever you click a song in the queue or library"
                    checked={queueClickMixEnabled}
                    onChange={setQueueClickMixEnabled}
                    compact
                  />
                </div>
                <div className="py-2.5">
                  <CheckboxToggleRow
                    title="Multi-Song Skip Debounce Mixer"
                    description="Waits ~260ms across rapid Next/Prev clicks, then mixes cleanly into your final song"
                    checked={multiSkipMixEnabled}
                    onChange={setMultiSkipMixEnabled}
                    compact
                  />
                </div>
                <div className="pt-2.5">
                  <CheckboxToggleRow
                    title="Long-Listen Break Skip (20+ min tracks)"
                    description="Single-tap Next/Prev jumps smoothly to the next detected break/chapter; double-tap Next skips track"
                    checked={longListenSkipEnabled}
                    onChange={handleToggleLongListenSkip}
                    compact
                  />
                </div>
              </div>
            </section>

            {/* 3c. Auto-DJ Queue Engine & Scrobbling */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("playback") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Sparkles className="h-3.5 w-3.5" />}
                title="Auto-DJ Engine & Scrobbling"
              />

              <div>
                <div className="mb-1 text-xs font-semibold text-zinc-200">Auto-Queue Engine</div>
                <div className="mb-2.5 text-[11px] text-zinc-400">
                  Choose how Gamify sequences upcoming radio &amp; auto-queue tracks.
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {QUEUE_ENGINE_OPTIONS.map((opt) => {
                    const active = queueEngineMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleSelectQueueEngine(opt.id)}
                        aria-pressed={active}
                        title={opt.hint}
                        className={`flex min-h-[54px] flex-col items-start justify-center rounded-xl border px-3 py-2 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-violet-400/50 ${
                          active
                            ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
                            : "border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.07]"
                        }`}
                      >
                        <span className="text-xs font-semibold">{opt.label}</span>
                        <span className="mt-0.5 line-clamp-1 text-[10px] text-zinc-400">{opt.hint}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="border-t border-white/[0.06] pt-3">
                <CheckboxToggleRow
                  title="Scrobble to Navidrome"
                  description="Submits Now Playing on start and scrobbles at 50% or 4 minutes"
                  checked={scrobbleEnabled}
                  onChange={setScrobbleEnabled}
                />
              </div>

              <ScrobbleSyncPanel />
            </section>

            {/* 4. Server & Account */}
            <section
              className={`gamify-settings-card space-y-3.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("account") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Server className="h-3.5 w-3.5" />}
                title="Server & Account"
                badge={
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      serverConfig.localOnlyMode
                        ? "bg-violet-500/15 text-violet-200 ring-1 ring-violet-400/30"
                        : connectionStatus === "connected"
                          ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                          : "bg-white/[0.06] text-zinc-400"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        serverConfig.localOnlyMode
                          ? "bg-violet-400"
                          : connectionStatus === "connected"
                            ? "bg-emerald-400"
                            : "bg-zinc-500"
                      }`}
                    />
                    {serverConfig.localOnlyMode
                      ? "Local Library Only"
                      : connectionStatus === "connected"
                        ? "Navidrome Connected"
                        : "Offline"}
                  </span>
                }
              />

              <div className="gamify-settings-inset flex flex-col gap-3 rounded-xl p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="truncate text-sm font-bold text-white">
                    {serverConfig.localOnlyMode
                      ? "Local Device Library"
                      : serverConfig.username || "Guest"}
                  </div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {serverConfig.localOnlyMode
                      ? "Offline mode — playing imported local audio files only"
                      : `${serverConfig.navidromeUrl || "Same-origin Navidrome"}${
                          companionConnected ? " · Gamify Link Online" : ""
                        }`}
                  </div>
                  {!serverConfig.localOnlyMode &&
                    isInsecureRemoteCompanionUrl(serverConfig.companionUrl) && (
                      <div
                        role="status"
                        data-testid="settings-insecure-companion-warning"
                        className="mt-2 flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-500/[0.08] px-2.5 py-1.5 text-[11px] leading-snug text-amber-200"
                      >
                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                        <span>
                          Gamify Link is using plain HTTP on a non-local host. Place it behind an HTTPS reverse proxy to protect session tokens in transit.
                        </span>
                      </div>
                    )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {nativeBridge.platform !== "web" && !serverConfig.localOnlyMode && (
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        void enterLocalLibraryMode();
                      }}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.05] px-3.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12] hover:text-white sm:flex-initial"
                    >
                      <HardDrive className="h-3.5 w-3.5 text-violet-300" />
                      Local Library Only
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      handleClose();
                      setServerModalOpen(true);
                    }}
                    className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.06] px-3.5 py-1.5 text-xs font-semibold text-zinc-100 transition hover:bg-white/[0.12] sm:flex-initial"
                  >
                    <Server className="h-3.5 w-3.5 text-violet-300" />
                    {serverConfig.localOnlyMode ? "Connect Navidrome" : "Navidrome & Connect"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleClose();
                      logout();
                    }}
                    aria-label="Sign out"
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/20"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sign out
                  </button>
                </div>
              </div>

              {gciPlatformSupported && <GciToolsetPanel active={isOpen} />}
            </section>

            {/* 5. Library Tagger, BPM Tagger & Multi-Album Detector */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("library") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Tag className="h-3.5 w-3.5" />}
                title="Library Tagger, BPM & Multi-Album Detector"
                badge={
                  <span className="rounded-full bg-white/[0.06] px-2.5 py-0.5 text-[10px] font-semibold text-zinc-400">
                    {companionConnected ? "Gamify Link Ready" : "Link Required for Disk Writes"}
                  </span>
                }
              />

              {/* 1-Click Non-Latin Library Indexer for Instant Search & Display */}
              <div className="flex flex-col gap-2.5 rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                    <Languages className="h-3.5 w-3.5 text-violet-300" />
                    <span>Index Non-Latin Library (Search & Display Overlay)</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-400">
                    Pre-resolves MusicBrainz aliases & translations for Japanese/Korean/Chinese/Cyrillic items into Companion SQLite without touching audio files.
                  </p>
                  {nonLatinIndexState && (
                    <p className="mt-1 text-[11px] font-medium text-violet-200 tabular-nums">
                      {nonLatinIndexState.running
                        ? `Indexing ${nonLatinIndexState.completed} / ${nonLatinIndexState.total}${
                            nonLatinIndexState.lastItem ? ` · ${nonLatinIndexState.lastItem}` : ""
                          }…`
                        : `Indexed ${nonLatinIndexState.completed} / ${nonLatinIndexState.total} non-Latin items.`}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="index-non-latin-library-btn"
                  disabled={!companionConnected || Boolean(nonLatinIndexState?.running)}
                  onClick={() => {
                    const st = useEmifyStore.getState();
                    const cleanUrl = (st.serverConfig.companionUrl || "").trim().replace(/\/+$/, "");
                    if (!cleanUrl) return;
                    const seen = new Set<string>();
                    const items: Array<{ kind: "artist" | "album" | "track"; text: string; artist?: string }> = [];
                    const pushIfNonLatin = (
                      kind: "artist" | "album" | "track",
                      text: string,
                      artist?: string
                    ) => {
                      const trimmed = (text || "").trim();
                      if (!trimmed || !hasNonLatinScript(trimmed)) return;
                      const key = `${kind}:${trimmed.toLowerCase()}`;
                      if (seen.has(key)) return;
                      seen.add(key);
                      items.push({ kind, text: trimmed, artist });
                    };
                    for (const ar of st.artists) pushIfNonLatin("artist", ar.name);
                    for (const al of st.albums) pushIfNonLatin("album", al.name, al.artist);
                    for (const tr of st.tracks) pushIfNonLatin("track", tr.title, tr.artist);
                    if (items.length === 0) {
                      notify("No non-Latin artists, albums, or tracks found in the loaded library.");
                      return;
                    }
                    setNonLatinIndexState({ running: true, total: items.length, completed: 0 });
                    const locAuthHeaders = companionAuthHeaders(serverConfig);
                    void fetch(`${cleanUrl}/api/v1/localize/index-library`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        ...locAuthHeaders,
                      },
                      body: JSON.stringify({
                        targetLang: localizationTargetLang,
                        provider: localizationProvider,
                        customEndpoint: localizationCustomEndpoint || undefined,
                        customApiKey: localizationCustomApiKey || undefined,
                        items: items.slice(0, 500),
                      }),
                    })
                      .then((r) => (r.ok ? r.json() : null))
                      .then((init) => {
                        if (!init) {
                          setNonLatinIndexState(null);
                          notify("Failed to start non-Latin indexer.", { tone: "warning" });
                          return;
                        }
                        setNonLatinIndexState(init);
                        const poll = setInterval(() => {
                          void fetch(`${cleanUrl}/api/v1/localize/index-library/status`, {
                            headers: locAuthHeaders,
                          })
                            .then((r) => (r.ok ? r.json() : null))
                            .then((snap) => {
                              if (!snap) return;
                              setNonLatinIndexState(snap);
                              if (!snap.running) {
                                clearInterval(poll);
                                void hydrateLocalizationCacheFromCompanion(
                                  cleanUrl,
                                  localizationTargetLang,
                                  locAuthHeaders
                                );
                                notify(
                                  `Indexed ${snap.completed} non-Latin items for Search & Display.`,
                                  { tone: "success" }
                                );
                              }
                            })
                            .catch(() => clearInterval(poll));
                        }, 1500);
                      })
                      .catch(() => {
                        setNonLatinIndexState(null);
                        notify("Could not reach Gamify Link for library indexing.", {
                          tone: "warning",
                        });
                      });
                  }}
                  className="shrink-0 rounded-xl border border-violet-400/35 bg-violet-500/20 px-3 py-2 text-xs font-semibold text-violet-100 transition hover:bg-violet-500/30 disabled:opacity-50"
                >
                  {nonLatinIndexState?.running ? "Indexing…" : "Index Non-Latin Library"}
                </button>
              </div>

              {libraryToolStatus && (
                <div className="space-y-2 rounded-xl border border-violet-400/25 bg-violet-500/10 px-3.5 py-2.5 text-[11px] text-violet-200">
                  <div className="flex items-center justify-between gap-2">
                    <span>{libraryToolStatus}</span>
                    {(libraryToolBusy === "full" || libraryToolBusy === "bpm") && (
                      <button
                        type="button"
                        onClick={() => {
                          tagCancelRef.current = true;
                        }}
                        className="shrink-0 rounded-full border border-rose-400/40 bg-rose-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/30"
                      >
                        Stop
                      </button>
                    )}
                  </div>
                  {tagProgress && tagProgress.total > 0 && (
                    <div className="space-y-1">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-violet-400 transition-all duration-300"
                          style={{
                            width: `${Math.min(100, Math.round((tagProgress.processed / tagProgress.total) * 100))}%`,
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10px] tabular-nums text-violet-200/80">
                        <span>
                          {tagProgress.processed} / {tagProgress.total} tracks (
                          {Math.round((tagProgress.processed / tagProgress.total) * 100)}%)
                        </span>
                        <span>
                          {tagProgress.tagged} tagged · {tagProgress.skipped} skipped
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="gamify-settings-inset rounded-xl px-3.5 py-2">
                <CheckboxToggleRow
                  title="Include already-tagged tracks"
                  description="Re-scan entire library instead of missing-only tracks"
                  checked={retagAllTracks}
                  onChange={setRetagAllTracks}
                  compact
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="gamify-settings-inset flex flex-col justify-between gap-3 rounded-xl p-3.5">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Tag className="h-3.5 w-3.5 text-violet-300" />
                      Library Music Tagger
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                      Auto-fills genres, moods, year, MusicBrainz IDs &amp; cover art via Mutagen across your whole library.{" "}
                      <span className="font-semibold text-zinc-200">
                        {tracksMissingTags.length} loaded tracks
                      </span>{" "}
                      missing tags.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(libraryToolBusy) || !companionConnected}
                    onClick={() => void runFullLibraryTag("full")}
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-45"
                  >
                    {libraryToolBusy === "full" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Tag className="h-3.5 w-3.5" />
                    )}
                    {retagAllTracks ? "Re-Tag Entire Library" : "Tag Entire Library (Missing)"}
                  </button>
                </div>

                <div className="gamify-settings-inset flex flex-col justify-between gap-3 rounded-xl p-3.5">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <Activity className="h-3.5 w-3.5 text-sky-300" />
                      Library BPM Tagger
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                      Writes accurate BPM tags (Deezer + local waveform analyzer) across your whole library.{" "}
                      <span className="font-semibold text-zinc-200">
                        {tracksMissingBpm.length} loaded tracks
                      </span>{" "}
                      missing BPM.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(libraryToolBusy) || !companionConnected}
                    onClick={() => void runFullLibraryTag("bpm")}
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-sky-400/35 bg-sky-500/15 px-3.5 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-45"
                  >
                    {libraryToolBusy === "bpm" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Activity className="h-3.5 w-3.5" />
                    )}
                    {retagAllTracks ? "BPM-Tag Entire Library" : "Tag All Missing BPMs"}
                  </button>
                </div>
              </div>

              <div className="gamify-settings-inset space-y-2.5 rounded-xl p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Copy className="h-3.5 w-3.5 text-amber-300" />
                    Library Multi-Album Detector
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                      multiAlbumGroups.length > 0
                        ? "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/30"
                        : "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                    }`}
                  >
                    {multiAlbumGroups.length > 0
                      ? `${multiAlbumGroups.length} duplicate group${multiAlbumGroups.length === 1 ? "" : "s"}`
                      : "No duplicates found"}
                  </span>
                </div>

                {multiAlbumGroups.length === 0 ? (
                  <p className="text-[11px] text-zinc-400">
                    All {allAlbums.length} albums in your library appear unique with no split/duplicate album entries.
                  </p>
                ) : (
                  <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {multiAlbumGroups.slice(0, 20).map((grp) => (
                      <div
                        key={grp.key}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold text-white">
                            {grp.canonicalName}
                          </div>
                          <div className="truncate text-[10px] text-zinc-400">
                            {grp.canonicalArtist} · {grp.albums.length} split entries ({grp.totalTracks} tracks total)
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              handleClose();
                              void openAlbum(grp.albums[0]);
                            }}
                            className="rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1 text-[10px] font-semibold text-zinc-200 hover:bg-white/[0.12]"
                          >
                            Inspect
                          </button>
                          {companionConnected && (
                            <button
                              type="button"
                              disabled={Boolean(libraryToolBusy)}
                              onClick={async () => {
                                setLibraryToolBusy(grp.key);
                                setLibraryToolStatus(
                                  `Merging ${grp.albums.length} split entries for "${grp.canonicalName}"…`
                                );
                                try {
                                  const client = getActiveSubsonicClient();
                                  const paths: string[] = [];
                                  for (const alb of grp.albums) {
                                    const localList = allTracks.filter((t) => t.albumId === alb.id);
                                    let list = localList;
                                    if (client && list.length < Math.max(1, alb.songCount)) {
                                      try {
                                        const fetched = await client.getAlbumTracks(alb.id);
                                        if (fetched.length > 0) list = fetched;
                                      } catch {
                                        // use local
                                      }
                                    }
                                    for (const t of list) {
                                      if (t.path) paths.push(t.path);
                                    }
                                  }
                                  if (paths.length === 0) {
                                    throw new Error(
                                      "No file paths returned by Navidrome for these albums"
                                    );
                                  }
                                  const res = await mergeMultiAlbumsRemote(
                                    serverConfig,
                                    grp.canonicalName,
                                    grp.canonicalArtist,
                                    Array.from(new Set(paths))
                                  );
                                  const msg = `Normalized album tags on ${res.updated} files for "${grp.canonicalName}" & triggered Navidrome scan.`;
                                  setLibraryToolStatus(msg);
                                  notify(msg, { tone: res.updated > 0 ? "success" : "warning" });
                                } catch (err) {
                                  const msg =
                                    err instanceof Error ? err.message : "Album merge failed";
                                  setLibraryToolStatus(msg);
                                  notify(msg, { tone: "warning" });
                                } finally {
                                  setLibraryToolBusy(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[10px] font-semibold text-amber-200 ring-1 ring-amber-400/35 hover:bg-amber-500/30 disabled:opacity-45"
                            >
                              {libraryToolBusy === grp.key ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              Merge Tags
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* 6. Offline Cache Quota & Storage Management */}
            <section
              className={`gamify-settings-card space-y-4 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("storage") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Database className="h-3.5 w-3.5" />}
                title="Offline Cache & Storage"
                badge={
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                      nativeOfflineDiskAvailable
                        ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                        : "bg-white/[0.06] text-zinc-400"
                    }`}
                  >
                    {nativeOfflineDiskAvailable ? "Native Disk Cache" : "Persistent IndexedDB"}
                  </span>
                }
              />

              <div className="gamify-settings-inset space-y-2.5 rounded-xl p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-zinc-200">Storage Usage</span>
                  <span className="font-mono text-[11px] font-semibold text-violet-300">
                    {formatBytes(totalUsedBytes)} / {formatBytes(cacheStats.quotaBytes)} ({quotaPct}%)
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-violet-500 transition-all"
                    style={{ width: `${quotaPct}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                  <span>
                    Offline cached: {cacheStats.offlineTrackCount} tracks (
                    {formatBytes(cacheStats.offlineStorageBytes)})
                  </span>
                  <span>
                    Local private: {cacheStats.localTrackCount} tracks (
                    {formatBytes(cacheStats.localStorageBytes)})
                  </span>
                </div>
                {browserStorageEstimate && (
                  <div
                    data-testid="storage-estimate-row"
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2 text-[11px] text-zinc-400"
                  >
                    <span>Estimated IndexedDB / Browser Storage</span>
                    <span className="font-mono text-zinc-300">
                      {browserStorageEstimate.supported && browserStorageEstimate.usage !== null
                        ? `${formatBytes(browserStorageEstimate.usage)}${
                            browserStorageEstimate.quota !== null && browserStorageEstimate.quota > 0
                              ? ` / ${formatBytes(browserStorageEstimate.quota)}`
                              : ""
                          }`
                        : "Unavailable in this browser"}
                    </span>
                  </div>
                )}
                {storagePersistence && (
                  <div
                    data-testid="persistent-storage-row"
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2 text-[11px] text-zinc-400"
                  >
                    <div className="flex items-center gap-2">
                      <span>Persistent Storage Protection</span>
                      <span
                        data-testid="persistent-storage-badge"
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          storagePersistence.persisted === true
                            ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                            : storagePersistence.supported
                              ? "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/25"
                              : "bg-white/[0.06] text-zinc-400"
                        }`}
                      >
                        <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                        {storagePersistence.persisted === true
                          ? "Persistent"
                          : storagePersistence.supported
                            ? "Best-Effort"
                            : "Unavailable"}
                      </span>
                    </div>
                    {storagePersistence.canRequest && storagePersistence.persisted !== true && (
                      <button
                        type="button"
                        data-testid="request-persistent-storage-btn"
                        disabled={requestingPersistence}
                        onClick={() => void handleRequestPersistentStorage()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/40 bg-violet-500/15 px-2.5 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25 active:scale-95 disabled:opacity-60"
                      >
                        {requestingPersistence ? "Requesting…" : "Request Persistent Storage"}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {showSafariEvictionWarning && (
                <div
                  role="alert"
                  data-testid="safari-eviction-warning"
                  className="flex items-start gap-2.5 rounded-xl border border-amber-400/30 bg-amber-500/10 p-3.5 text-xs text-amber-100"
                >
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
                  <div className="min-w-0 space-y-1 leading-relaxed">
                    <div className="font-semibold text-amber-200">
                      Safari 7-Day Storage Eviction Warning
                    </div>
                    <p className="text-[11px] text-amber-100/90">
                      iOS Safari automatically clears cached offline tracks and IndexedDB storage
                      after 7 days of inactivity in browser tabs. Tap{" "}
                      <span className="font-semibold text-white">Share &rarr; Add to Home Screen</span>{" "}
                      to install Gamify for persistent offline cache and uninterrupted lock-screen
                      playback.
                    </p>
                  </div>
                </div>
              )}

              <div>
                <div className="mb-2 text-xs font-semibold text-zinc-300">Cache Quota Limit</div>
                <div className="flex flex-wrap items-center gap-2">
                  {QUOTA_PRESETS_MB.map((mb) => (
                    <button
                      key={mb}
                      type="button"
                      onClick={() => void setCacheQuotaMb(mb)}
                      className={`min-h-[42px] min-w-[44px] rounded-xl border px-3 py-1 text-xs font-semibold transition xl:min-h-[38px] ${
                        currentQuotaMb === mb
                          ? "border-violet-400/60 bg-violet-500/20 text-violet-200"
                          : "border-white/10 bg-white/[0.03] text-zinc-300 hover:border-violet-400/35 hover:bg-white/[0.08]"
                      }`}
                    >
                      {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                    </button>
                  ))}
                  <div className="flex items-center gap-1.5">
                    <label htmlFor="settings-cache-quota-mb" className="text-[11px] font-medium text-zinc-400">
                      Custom MB:
                    </label>
                    <input
                      id="settings-cache-quota-mb"
                      type="number"
                      min={32}
                      max={10240}
                      value={quotaInput}
                      onChange={(e) => {
                        setQuotaInput(e.target.value);
                        const n = Number(e.target.value);
                        if (Number.isFinite(n) && n >= 32) {
                          void setCacheQuotaMb(n);
                        }
                      }}
                      className="gamify-settings-input min-h-[42px] w-24 rounded-xl px-2.5 py-1 text-xs outline-none xl:min-h-[38px]"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="gamify-settings-inset flex flex-col justify-between gap-2 rounded-xl p-3.5">
                  <div>
                    <label htmlFor="settings-offline-quality" className="block text-xs font-semibold text-white">
                      Offline Download Quality
                    </label>
                    <div className="mt-0.5 text-[11px] text-zinc-400">
                      Original downloads the raw file via Subsonic download.view
                    </div>
                  </div>
                  <select
                    id="settings-offline-quality"
                    value={offlineDownloadQuality}
                    onChange={(e) => setOfflineDownloadQuality(e.target.value as OfflineDownloadQuality)}
                    className="gamify-settings-input min-h-[40px] w-full rounded-xl px-3 py-1.5 text-xs outline-none"
                  >
                    <option value="original">Original (Lossless)</option>
                    <option value="320">High (320 kbps)</option>
                    <option value="192">Balanced (192 kbps)</option>
                    <option value="128">Compact (128 kbps)</option>
                  </select>
                </div>

                <div className="gamify-settings-inset flex flex-col justify-between gap-2 rounded-xl p-3.5">
                  <div>
                    <label htmlFor="settings-precache-count" className="block text-xs font-semibold text-white">
                      Smart Queue Pre-Caching
                    </label>
                    <div className="mt-0.5 text-[11px] text-zinc-400">
                      Automatically caches upcoming queue tracks for gapless &amp; offline playback
                    </div>
                  </div>
                  <select
                    id="settings-precache-count"
                    value={preCacheCount}
                    onChange={(e) => setPreCacheCount(Number(e.target.value))}
                    className="gamify-settings-input min-h-[40px] w-full rounded-xl px-3 py-1.5 text-xs outline-none"
                  >
                    <option value={0}>Off (0 tracks)</option>
                    <option value={1}>Next 1 track</option>
                    <option value={3}>Next 3 tracks (Recommended)</option>
                    <option value={5}>Next 5 tracks</option>
                    <option value={10}>Next 10 tracks</option>
                  </select>
                </div>
              </div>

              <div className="gamify-settings-inset flex items-center justify-between gap-3 rounded-xl p-3.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white">
                    Wi-Fi Only Offline Sync &amp; Pre-Cache
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    Pause automatic background pre-caching and Android WorkManager sync on metered cellular
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={offlineWifiOnly}
                  onClick={() => setOfflineWifiOnly(!offlineWifiOnly)}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition ${
                    offlineWifiOnly
                      ? "border-violet-400/50 bg-violet-500"
                      : "border-white/15 bg-white/15"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${
                      offlineWifiOnly ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {playlists.length > 0 && (
                <div className="gamify-settings-inset space-y-2 rounded-xl p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-white">Auto-Sync Playlists Offline</div>
                      <div className="text-[11px] text-zinc-400">
                        Automatically download new tracks in checked playlists
                      </div>
                    </div>
                    {syncedOfflinePlaylistIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => void syncOfflinePlaylists()}
                        className="rounded-xl border border-violet-400/35 bg-violet-500/15 px-3 py-1.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25"
                      >
                        Sync Now
                      </button>
                    )}
                  </div>
                  <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                    {playlists.map((pl) => {
                      const checked = syncedOfflinePlaylistIds.includes(pl.id);
                      return (
                        <label
                          key={pl.id}
                          className="flex min-h-[36px] cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-zinc-200 transition hover:bg-white/[0.05]"
                        >
                          <span className="truncate">{pl.name}</span>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => void togglePlaylistOfflineSync(pl.id)}
                            className="h-4 w-4 rounded accent-violet-500"
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    await clearOfflineCache();
                    if (!mountedRef.current) return;
                    setClearedNotice(true);
                    if (clearedTimerRef.current !== null) {
                      window.clearTimeout(clearedTimerRef.current);
                    }
                    clearedTimerRef.current = window.setTimeout(() => {
                      if (!mountedRef.current) return;
                      setClearedNotice(false);
                      clearedTimerRef.current = null;
                    }, 2000);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-amber-400/35 bg-amber-500/10 px-4 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/20"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear Offline Cache
                </button>
                {clearedNotice && (
                  <span className="text-xs font-semibold text-emerald-300">Offline cache cleared</span>
                )}
              </div>
            </section>

            {/* 7. Discord Now Playing (Rich Presence) */}
            <section
              className={`gamify-settings-card space-y-3.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("integrations") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Headphones className="h-3.5 w-3.5" />}
                title="Discord Now Playing"
                badge={
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                      discordStatus?.mode === "tauri_ipc" && discordStatus.connected
                        ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                        : "bg-white/[0.06] text-zinc-400"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        discordStatus?.mode === "tauri_ipc" && discordStatus.connected
                          ? "bg-emerald-400"
                          : discordStatus?.mode === "web_mediasession"
                            ? "bg-violet-400"
                            : "bg-zinc-500"
                      }`}
                    />
                    {discordStatus?.mode === "tauri_ipc"
                      ? discordStatus.connected
                        ? "Desktop IPC Connected"
                        : "Desktop IPC Waiting"
                      : "Web MediaSession Active"}
                  </span>
                }
              />

              <div className="gamify-settings-inset flex items-center justify-between gap-3 rounded-xl p-3.5">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white">
                    Show &ldquo;Listening to&rdquo; status on Discord
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    {isDesktopTauriRuntime()
                      ? "Connects directly to your local Discord desktop app via Rich Presence IPC."
                      : "Publishes live track & progress via MediaSession (works with Vesktop, PreMiD, or MPRIS bridges; native IPC in the Desktop app)."}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={discordRpcConfig.enabled}
                  aria-label="Enable Discord Now Playing"
                  onClick={() => updateDiscordRpcConfig({ enabled: !discordRpcConfig.enabled })}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                    discordRpcConfig.enabled
                      ? "border-violet-400/50 bg-violet-500"
                      : "border-white/15 bg-white/15"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                      discordRpcConfig.enabled ? "translate-x-6" : "translate-x-1"
                    }`}
                  />
                </button>
              </div>

              {discordRpcConfig.enabled && (
                <div className="gamify-settings-inset space-y-3 rounded-xl p-3.5">
                  <div>
                    <label
                      htmlFor="discord-rpc-client-id"
                      className="mb-1.5 block text-[11px] font-semibold text-zinc-300"
                    >
                      Discord Application ID (pre-filled for Gamify · optional override)
                    </label>
                    <input
                      id="discord-rpc-client-id"
                      type="text"
                      value={discordRpcConfig.clientId}
                      onChange={(e) => updateDiscordRpcConfig({ clientId: e.target.value })}
                      placeholder="1578909055500550287 (default Gamify Discord App)"
                      className="gamify-settings-input min-h-[42px] w-full rounded-xl px-3 font-mono text-xs outline-none placeholder:text-zinc-500"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs text-zinc-300">
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={discordRpcConfig.showCoverArt}
                          onChange={(e) => updateDiscordRpcConfig({ showCoverArt: e.target.checked })}
                          className="h-4 w-4 accent-violet-500"
                        />
                        <span>Show public album cover art</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={discordRpcConfig.clearOnPause}
                          onChange={(e) => updateDiscordRpcConfig({ clearOnPause: e.target.checked })}
                          className="h-4 w-4 accent-violet-500"
                        />
                        <span>Clear status when paused</span>
                      </label>
                    </div>
                    <a
                      href="https://discord.com/oauth2/authorize?client_id=1578909055500550287"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-indigo-400/40 bg-indigo-500/20 px-3 py-1.5 text-[11px] font-semibold text-indigo-200 transition hover:bg-indigo-500/35"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Add Gamify to Discord
                    </a>
                  </div>
                </div>
              )}
            </section>

            {/* 8. Plugin Bridges (managed via Gamify API v2 Plugins) */}
            <section
              className={`gamify-settings-card space-y-2.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("integrations") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Plug className="h-3.5 w-3.5" />}
                title="Plugin Bridges"
                badge={<span className="text-[10px] font-medium text-zinc-500">Optional Plugins</span>}
              />
              <p className="text-xs leading-relaxed text-zinc-400">
                External integrations are managed as optional declarative plugins. Install or enable a
                plugin in <span className="font-semibold text-zinc-200">Plugins</span> to
                configure its connection.
              </p>
              <button
                type="button"
                onClick={() => setActiveSection("plugins")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
              >
                Open Plugins →
              </button>
            </section>

            {/* 8. Plugins & Extensions */}
            <section
              className={`gamify-settings-card space-y-3.5 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("plugins") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Puzzle className="h-3.5 w-3.5" />}
                title="Plugins & Extensions"
                badge={
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] font-semibold text-zinc-400">
                      {installedPlugins.length} installed
                    </span>
                    {serverConfig.companionUrl?.trim() && (
                      <button
                        type="button"
                        onClick={() => void handleDiscoverCompanionPlugins()}
                        disabled={discoveringPlugins || loadingCatalog}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2 py-1 text-[10px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50"
                        title="Refresh Companion plugins & catalog"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${
                            discoveringPlugins || loadingCatalog ? "animate-spin" : ""
                          }`}
                        />
                        <span>Sync</span>
                      </button>
                    )}
                  </div>
                }
              />
              <p className="text-[11px] leading-relaxed text-zinc-400">
                Enable modular built-in features, side-load private plugins from a local file on
                your computer (or push them to your LXC/Link server), or browse the Plugin Hub.
              </p>

              {/* Desktop / Local File Plugin Side-Loader (Works standalone & with LXC/Companion server) */}
              <div
                data-testid="local-plugin-file-loader"
                className="gamify-settings-inset space-y-2.5 rounded-xl border border-white/[0.08] p-3"
              >
                <input
                  ref={localPluginFileRef}
                  type="file"
                  accept=".json,.gpkg,application/json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    void handleLocalPluginFilePicked(f);
                  }}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white">
                      Add Plugin from Desktop File
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Load any <span className="font-mono">manifest.json</span> or{" "}
                      <span className="font-mono">.gpkg</span> locally or push it to your LXC server.
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="choose-local-plugin-file-btn"
                    onClick={() => localPluginFileRef.current?.click()}
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-violet-400/35 bg-violet-500/15 px-3 py-1.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25 hover:text-white"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>Choose Plugin File</span>
                  </button>
                </div>

                {pendingLocalPlugin && (
                  <div className="space-y-2.5 rounded-xl border border-violet-400/30 bg-black/25 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs font-bold text-white">
                            {pendingLocalPlugin.name}
                          </span>
                          <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                            {pendingLocalPlugin.id} · v{pendingLocalPlugin.version}
                          </span>
                        </div>
                        {pendingLocalPlugin.description && (
                          <p className="mt-1 text-[11px] text-zinc-300">
                            {pendingLocalPlugin.description}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setPendingLocalPlugin(null)}
                        className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                        aria-label="Cancel local plugin install"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={localPluginBusy}
                        onClick={() => void handleInstallPendingLocalPlugin(false)}
                        className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.08] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-white/[0.15] disabled:opacity-50"
                      >
                        Install Locally (This Device)
                      </button>
                      {serverConfig.companionUrl?.trim() && (
                        <button
                          type="button"
                          disabled={localPluginBusy}
                          onClick={() => void handleInstallPendingLocalPlugin(true)}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
                        >
                          {localPluginBusy ? "Uploading…" : "Install & Push to Server (LXC)"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Two-tab switcher: Installed | Plugin Hub (Companion/GCI) */}
              <div
                role="tablist"
                aria-label="Plugins sections"
                className="gamify-settings-inset grid grid-cols-2 gap-1 rounded-xl p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginSubTab === "installed"}
                  onClick={() => setPluginSubTab("installed")}
                  className={`flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    pluginSubTab === "installed"
                      ? "bg-violet-500/20 text-white ring-1 ring-violet-400/40"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  <PackageCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Installed</span>
                  <span className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    {installedPlugins.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginSubTab === "hub"}
                  onClick={() => setPluginSubTab("hub")}
                  className={`flex min-h-[36px] items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    pluginSubTab === "hub"
                      ? "bg-sky-500/20 text-white ring-1 ring-sky-400/40"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  <Download className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Plugin Hub (Companion/GCI)</span>
                </button>
              </div>

              {pluginHubStatus && (
                <div
                  role="status"
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11px] font-medium ${
                    pluginHubStatus.tone === "success"
                      ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-300"
                      : "border-rose-400/30 bg-rose-500/10 text-rose-300"
                  }`}
                >
                  <span className="min-w-0 flex-1 break-words">{pluginHubStatus.message}</span>
                  <button
                    type="button"
                    onClick={() => setPluginHubStatus(null)}
                    className="rounded p-0.5 opacity-75 transition hover:opacity-100"
                    aria-label="Dismiss plugin status"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {pluginSubTab === "installed" ? (
                installedPlugins.length === 0 ? (
                  <div className="gamify-settings-inset rounded-xl px-3.5 py-4 text-center text-xs text-zinc-400">
                    No plugins installed yet.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {installedPlugins.map((plugin) => {
                      const enabled = gamifyPluginRegistry.isPluginEnabled(plugin.id);
                      const isCompanion = plugin.source === "companion";
                      const isRemovable =
                        plugin.installState === "installed" && plugin.builtin === false;
                      const isBusy = pluginActionBusyId === plugin.id;
                      const shortSha = plugin.sha256 ? plugin.sha256.slice(0, 12) : null;
                      const hasExternalConfig =
                        Boolean(plugin.externalService) ||
                        Boolean(plugin.settingsSchema && plugin.settingsSchema.length > 0);
                      return (
                        <div
                          key={plugin.id}
                          className="gamify-settings-inset rounded-xl p-3.5"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-semibold text-white">
                                  {plugin.name}
                                </span>
                                <span className="font-mono text-[10px] text-zinc-500">
                                  v{plugin.version}
                                </span>
                                <span
                                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                                    isCompanion
                                      ? "border border-sky-400/25 bg-sky-500/15 text-sky-300"
                                      : "border border-violet-400/25 bg-violet-500/15 text-violet-300"
                                  }`}
                                >
                                  {isCompanion ? "Companion" : "Built-in"}
                                </span>
                                {plugin.origin && (
                                  <span
                                    className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                                      plugin.origin === "official"
                                        ? "border border-emerald-400/25 bg-emerald-500/15 text-emerald-300"
                                        : "border border-amber-400/25 bg-amber-500/15 text-amber-300"
                                    }`}
                                  >
                                    {plugin.origin === "official" ? "Official" : "Custom"}
                                  </span>
                                )}
                                {shortSha && (
                                  <span
                                    title={`SHA-256: ${plugin.sha256}`}
                                    className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400"
                                  >
                                    <ShieldCheck className="h-2.5 w-2.5 text-emerald-300" />
                                    {shortSha}…
                                  </span>
                                )}
                              </div>
                              {plugin.description && (
                                <p className="text-[11px] leading-relaxed text-zinc-400">
                                  {plugin.description}
                                </p>
                              )}
                              {plugin.capabilities && plugin.capabilities.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {plugin.capabilities.map((cap) => (
                                    <span
                                      key={cap}
                                      className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400"
                                    >
                                      {cap}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-2 pt-0.5">
                              {isRemovable && serverConfig.companionUrl?.trim() && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleUninstallPlugin(plugin.id, plugin.name)}
                                  title={`Uninstall ${plugin.name}`}
                                  aria-label={`Uninstall ${plugin.name}`}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-rose-400/25 bg-rose-500/10 text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                                >
                                  {isBusy ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Trash2 className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={enabled}
                                aria-label={`Toggle ${plugin.name}`}
                                onClick={() => {
                                  gamifyPluginRegistry.setPluginEnabled(plugin.id, !enabled);
                                }}
                                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                                  enabled
                                    ? "border-violet-400/50 bg-violet-500"
                                    : "border-white/15 bg-white/15"
                                }`}
                              >
                                <span
                                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                                    enabled ? "translate-x-6" : "translate-x-1"
                                  }`}
                                />
                              </button>
                            </div>
                          </div>
                          {hasExternalConfig && <ExternalPluginSettingsForm plugin={plugin} />}
                        </div>
                      );
                    })}
                  </div>
                )
              ) : (
                <div className="space-y-3">
                  {!serverConfig.companionUrl?.trim() ? (
                    <div className="gamify-settings-inset rounded-xl px-4 py-5 text-center text-xs text-zinc-400">
                      Connect a Gamify Companion server or enable the local GCI Toolset to browse
                      and install plugins in one click.
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-zinc-300">
                          Official &amp; Synced Catalog
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setCustomUrlOpen((v) => !v)}
                            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-300 transition hover:bg-amber-500/20"
                          >
                            <ExternalLink className="h-3 w-3" />
                            <span>Install from URL / .gpkg</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void loadPluginCatalog()}
                            disabled={loadingCatalog}
                            className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${loadingCatalog ? "animate-spin" : ""}`}
                            />
                            <span>Refresh</span>
                          </button>
                        </div>
                      </div>

                      {customUrlOpen && (
                        <div
                          data-testid="custom-plugin-install-panel"
                          className="gamify-settings-inset space-y-3 rounded-xl border border-amber-400/30 p-3.5"
                        >
                          <div className="flex items-start gap-2.5 rounded-lg border border-amber-400/30 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-200">
                            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                            <div className="min-w-0 space-y-0.5">
                              <div className="font-semibold text-amber-300">
                                Third-Party Trust Warning
                              </div>
                              <p className="opacity-90">
                                Only install custom HTTPS plugin manifests or{" "}
                                <span className="font-mono">.gpkg</span> bundles from sources you
                                trust. Gamify verifies manifest metadata and SHA-256 hashes and
                                never executes arbitrary server or client JavaScript.
                              </p>
                            </div>
                          </div>

                          <div className="space-y-1.5">
                            <label
                              htmlFor="custom-plugin-manifest-url"
                              className="block text-[11px] font-semibold text-zinc-300"
                            >
                              Manifest / .gpkg URL (HTTPS)
                            </label>
                            <input
                              id="custom-plugin-manifest-url"
                              type="url"
                              value={customManifestUrl}
                              onChange={(e) => setCustomManifestUrl(e.target.value)}
                              placeholder="https://plugins.example.com/my-plugin/manifest.json"
                              className="gamify-settings-input w-full rounded-xl px-3 py-2 text-xs text-white outline-none placeholder:text-zinc-500"
                            />
                          </div>

                          <label className="flex cursor-pointer items-start gap-2 text-[11px] leading-relaxed text-zinc-300">
                            <input
                              type="checkbox"
                              data-testid="custom-plugin-consent"
                              checked={customConsentAccepted}
                              onChange={(e) => setCustomConsentAccepted(e.target.checked)}
                              className="mt-0.5 h-4 w-4 shrink-0 rounded border-white/20 accent-violet-500"
                            />
                            <span>
                              I trust this source and accept the permissions declared in the plugin
                              manifest.
                            </span>
                          </label>

                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setCustomUrlOpen(false);
                                setCustomConsentAccepted(false);
                              }}
                              className="rounded-lg border border-white/10 bg-white/[0.05] px-3 py-1.5 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1]"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={
                                customInstalling ||
                                !customManifestUrl.trim() ||
                                !customConsentAccepted
                              }
                              onClick={() => void handleInstallCustomPlugin()}
                              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-[11px] font-semibold text-black transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {customInstalling ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                              <span>Install Custom Plugin</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {loadingCatalog && catalogItems.length === 0 ? (
                        <div className="gamify-settings-inset flex items-center justify-center gap-2 rounded-xl px-4 py-6 text-xs text-zinc-400">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          <span>Loading Companion Plugin Hub…</span>
                        </div>
                      ) : catalogItems.length === 0 ? (
                        <div className="gamify-settings-inset rounded-xl px-4 py-5 text-center text-xs text-zinc-400">
                          No catalog items returned by Companion. Try refreshing or check your
                          Companion version.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          {catalogItems.map((item) => {
                            const localMatch = registeredPlugins.find((p) => p.id === item.id);
                            const isInstalledOrBuiltin =
                              item.installState === "builtin" ||
                              item.installState === "installed" ||
                              localMatch?.installState === "builtin" ||
                              localMatch?.installState === "installed";
                            const hasUpdate =
                              item.updateAvailable === true ||
                              Boolean(
                                isInstalledOrBuiltin &&
                                  item.installedVersion &&
                                  item.installedVersion !== item.version
                              );
                            const isBusy = pluginActionBusyId === item.id;
                            const shortSha = item.sha256 ? item.sha256.slice(0, 10) : null;

                            return (
                              <div
                                key={item.id}
                                data-testid={`catalog-card-${item.id}`}
                                className="gamify-settings-inset flex flex-col justify-between gap-3 rounded-xl p-3.5"
                              >
                                <div className="space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-xs font-semibold text-white">
                                      {item.name}
                                    </span>
                                    <span className="font-mono text-[10px] text-zinc-500">
                                      v{item.version}
                                    </span>
                                    <span
                                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                                        item.origin === "official"
                                          ? "border border-emerald-400/25 bg-emerald-500/15 text-emerald-300"
                                          : "border border-amber-400/25 bg-amber-500/15 text-amber-300"
                                      }`}
                                    >
                                      {item.origin === "official" ? "Official" : "Custom"}
                                    </span>
                                    <span className="rounded-md border border-sky-400/25 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
                                      {item.source === "builtin" ? "Built-in" : "Companion"}
                                    </span>
                                  </div>

                                  {item.description && (
                                    <p className="text-[11px] leading-relaxed text-zinc-400">
                                      {item.description}
                                    </p>
                                  )}

                                  {item.permissions.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                      {item.permissions.map((perm) => (
                                        <span
                                          key={perm}
                                          className="rounded border border-indigo-400/25 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-200"
                                        >
                                          {perm}
                                        </span>
                                      ))}
                                    </div>
                                  )}

                                  {shortSha && (
                                    <div
                                      title={`SHA-256: ${item.sha256}`}
                                      className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500"
                                    >
                                      <ShieldCheck className="h-2.5 w-2.5 text-emerald-300" />
                                      <span>sha256:{shortSha}…</span>
                                    </div>
                                  )}
                                </div>

                                <div className="flex items-center justify-end pt-1">
                                  {hasUpdate ? (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleInstallCatalogPlugin(item)}
                                      className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-sky-400 disabled:opacity-50"
                                    >
                                      {isBusy ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <RefreshCw className="h-3 w-3" />
                                      )}
                                      <span>Update</span>
                                    </button>
                                  ) : isInstalledOrBuiltin ? (
                                    <span className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-300">
                                      <Check className="h-3 w-3" />
                                      <span>Installed</span>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleInstallCatalogPlugin(item)}
                                      className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg bg-violet-500 px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
                                    >
                                      {isBusy ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <Download className="h-3 w-3" />
                                      )}
                                      <span>Install</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>

            {/* 9. Keyboard Shortcuts */}
            <section
              className={`gamify-settings-card space-y-3 rounded-2xl p-4 sm:p-5 ${
                !isSectionVisible("appearance") ? "hidden" : ""
              }`}
            >
              <SectionHeading
                icon={<Keyboard className="h-3.5 w-3.5" />}
                title="Keyboard Shortcuts"
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {SHORTCUTS.map((s) => (
                  <div
                    key={s.key}
                    className="gamify-settings-inset flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                  >
                    <span className="text-zinc-300">{s.action}</span>
                    <kbd className="rounded-md bg-white/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-violet-200">
                      {s.key}
                    </kbd>
                  </div>
                ))}
              </div>
            </section>

            {/* Mobile Quick Launch & Updates Card */}
            <section className="gamify-settings-card space-y-3 rounded-2xl p-4 md:hidden">
              <SectionHeading
                icon={<Sparkles className="h-3.5 w-3.5" />}
                title="Quick Actions & Updates"
                badge={
                  <span className="font-mono text-[10px] font-semibold text-zinc-400">
                    v{APP_VERSION}
                  </span>
                }
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    setEqModalOpen(true);
                  }}
                  className="gamify-settings-inset inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40"
                >
                  <Sliders className="h-3.5 w-3.5 text-violet-300" />
                  Equalizer…
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    setCarModeOpen(true);
                  }}
                  className="gamify-settings-inset inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40"
                >
                  <Car className="h-3.5 w-3.5 text-violet-300" />
                  Car Mode
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    setServerModalOpen(true);
                  }}
                  className="gamify-settings-inset inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40"
                >
                  <Server className="h-3.5 w-3.5 text-violet-300" />
                  Server &amp; Connect
                </button>
                <button
                  type="button"
                  onClick={() => void handleCheckUpdate()}
                  disabled={checkingUpdate}
                  className="gamify-settings-inset inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-zinc-200 transition hover:border-violet-400/40 disabled:opacity-50"
                >
                  {checkingUpdate ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5 text-violet-300" />
                  )}
                  Check Updates
                </button>
              </div>
            </section>
          </div>

          {/* Slim Sticky Footer */}
          <footer className="gamify-settings-header flex shrink-0 items-center justify-between gap-3 border-t px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-xl sm:px-6">
            <button
              type="button"
              onClick={resetPreferences}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 py-1.5 text-xs font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset to Defaults</span>
            </button>

            <button
              type="button"
              onClick={handleClose}
              className="inline-flex min-h-[42px] items-center justify-center rounded-xl bg-violet-600 px-6 py-1.5 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500"
            >
              Done
            </button>
          </footer>
        </div>
      </div>
    </div>
  );
}
