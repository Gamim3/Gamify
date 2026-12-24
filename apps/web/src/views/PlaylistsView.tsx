import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Cloud,
  CloudDownload,
  Download,
  Folder,
  FolderOpen,
  FolderPlus,
  Grid,
  HardDriveDownload,
  Heart,
  Layers,
  List,
  ListMusic,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Share2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { SmartPlaylistBuilderModal } from "../components/SmartPlaylistBuilderModal";
import { PlaylistContextMenu, type PlaylistContextMenuState } from "../components/PlaylistContextMenu";
import {
  SUBPAGE_BTN_CLASS,
  SUBPAGE_PRIMARY_BTN_CLASS,
  SUBPAGE_SELECT_CLASS,
  SubpageToolbar,
} from "../components/SubpageToolbar";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  createLocalPlaylist,
  getLocalPlaylistsAccountKey,
  importServerPlaylist,
  loadLocalPlaylists,
  removeLocalPlaylist,
  resolveLocalPlaylistTracks,
  subscribeLocalPlaylists,
  syncPlaylistsWithCompanion,
  toPlaylistSummary,
  updateLocalPlaylist,
  type LocalPlaylist,
} from "../lib/localPlaylists";
import {
  exportCsvPlaylist,
  exportM3u,
  extractM3uPlaylistName,
  findPlaylistDuplicates,
  matchImportedEntriesToLibrary,
  MAX_PLAYLIST_IMPORT_BYTES,
  parseCsvPlaylist,
  parseM3u,
} from "../lib/playlistFormats";
import {
  evaluateSmartPlaylist,
  loadLocalSmartPlaylists,
  saveLocalSmartPlaylists,
  SMART_PLAYLIST_PRESETS,
  type SmartPlaylistDefinition,
} from "../lib/smartPlaylist";
import {
  companionAuthHeaders,
  getActiveMusicProvider,
  getActiveSubsonicClient,
} from "../store/clientContext";
import { useEmifyStore } from "../store/useEmifyStore";
import { notify } from "../store/useToastStore";
import type { PlaylistSummary, Track } from "../types/music";

type PlaylistSort = "name_asc" | "name_desc" | "tracks_desc" | "pinned";
type PlaylistFilter = "all" | "pinned" | "non_empty";
type PlaylistsViewTab = "my_playlists" | "import_server";

const PLAYLIST_FOLDERS_STORAGE_KEY = "gamify:playlist-folders:v1";

interface PlaylistFoldersState {
  folders: string[];
  assignments: Record<string, string>; // playlistId -> folderName
  collapsed: Record<string, boolean>; // folderName -> collapsed
}

interface LocalPlaylistCardItem {
  local: LocalPlaylist;
  summary: PlaylistSummary;
}

function loadPlaylistFolders(): PlaylistFoldersState {
  if (typeof localStorage === "undefined") {
    return { folders: [], assignments: {}, collapsed: {} };
  }
  try {
    const raw = localStorage.getItem(PLAYLIST_FOLDERS_STORAGE_KEY);
    if (!raw) return { folders: [], assignments: {}, collapsed: {} };
    const parsed = JSON.parse(raw) as Partial<PlaylistFoldersState>;
    return {
      folders: Array.isArray(parsed.folders)
        ? parsed.folders.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        : [],
      assignments:
        parsed.assignments && typeof parsed.assignments === "object" ? parsed.assignments : {},
      collapsed: parsed.collapsed && typeof parsed.collapsed === "object" ? parsed.collapsed : {},
    };
  } catch {
    return { folders: [], assignments: {}, collapsed: {} };
  }
}

function savePlaylistFolders(state: PlaylistFoldersState): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PLAYLIST_FOLDERS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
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

function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").trim() || "playlist";
}

function providerDisplayName(providerType?: string): string {
  if (providerType === "jellyfin") return "Jellyfin";
  if (providerType === "plex") return "Plex";
  return "Navidrome";
}

export function PlaylistsView() {
  const serverPlaylists = useEmifyStore((s) => s.playlists);
  const tracks = useEmifyStore((s) => s.tracks);
  const offlineTrackIds = useEmifyStore((s) => s.offlineTrackIds);
  const favoritePlaylistIds = useEmifyStore((s) => s.favoritePlaylistIds);
  const toggleFavoritePlaylist = useEmifyStore((s) => s.toggleFavoritePlaylist);
  const navigate = useEmifyStore((s) => s.navigate);
  const playTrack = useEmifyStore((s) => s.playTrack);
  const layout = useEmifyStore((s) => s.pageLayouts.playlists);
  const setPageLayout = useEmifyStore((s) => s.setPageLayout);
  const companionUrl = useEmifyStore((s) => s.serverConfig.companionUrl);
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const serverConfig = useEmifyStore((s) => s.serverConfig);

  const accountKey = useMemo(() => getLocalPlaylistsAccountKey(serverConfig), [serverConfig]);

  const [activeTab, setActiveTab] = useState<PlaylistsViewTab>("my_playlists");
  const [localPlaylists, setLocalPlaylists] = useState<LocalPlaylist[]>(() =>
    loadLocalPlaylists(accountKey)
  );
  const [syncing, setSyncing] = useState(false);
  const [, setLastSyncedAt] = useState<number | null>(null);
  const [serverQuery, setServerQuery] = useState("");
  const [importingServerId, setImportingServerId] = useState<string | null>(null);

  const offlineBackupTracks = useMemo(() => {
    if (offlineTrackIds.length === 0) return [];
    const offlineSet = new Set(offlineTrackIds);
    return tracks.filter((t) => offlineSet.has(t.id));
  }, [offlineTrackIds, tracks]);

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<PlaylistSort>("name_asc");
  const [filter, setFilter] = useState<PlaylistFilter>("all");
  const [letter, setLetter] = useState("All");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const createInputRef = useRef<HTMLInputElement>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [folderState, setFolderState] = useState<PlaylistFoldersState>(loadPlaylistFolders);
  const [busyPlaylistId, setBusyPlaylistId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [smartPlaylists, setSmartPlaylists] = useState<SmartPlaylistDefinition[]>(
    loadLocalSmartPlaylists
  );
  const [builderOpen, setBuilderOpen] = useState(false);
  const [smartOpen, setSmartOpen] = useState(false);
  const [editingSmart, setEditingSmart] = useState<SmartPlaylistDefinition | null>(null);
  const [openCardMenuId, setOpenCardMenuId] = useState<string | null>(null);
  const [playlistMenu, setPlaylistMenu] = useState<PlaylistContextMenuState | null>(null);

  useEffect(() => {
    if (!openCardMenuId) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest("[data-playlist-card-menu]")) {
        setOpenCardMenuId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenCardMenuId(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openCardMenuId]);

  // Reload local playlists whenever account changes or another view mutates them
  useEffect(() => {
    setLocalPlaylists(loadLocalPlaylists(accountKey));
    return subscribeLocalPlaylists(() => {
      setLocalPlaylists(loadLocalPlaylists(accountKey));
    });
  }, [accountKey]);

  const runCompanionSync = useCallback(async () => {
    const base = companionUrl?.trim().replace(/\/+$/, "");
    if (!base) return;
    setSyncing(true);
    try {
      const result = await syncPlaylistsWithCompanion(
        base,
        companionAuthHeaders(serverConfig),
        accountKey
      );
      setLocalPlaylists(result.playlists);
      if (result.synced) {
        setLastSyncedAt(result.updatedAt ?? Date.now());
      }
    } finally {
      setSyncing(false);
    }
  }, [companionUrl, serverConfig, accountKey]);

  // Automatic account sync with Companion on mount & when account/companion changes
  useEffect(() => {
    if (!companionUrl?.trim()) return;
    void runCompanionSync();
  }, [companionUrl, companionConnected, accountKey, runCompanionSync]);

  // Smart playlists sync with Companion
  useEffect(() => {
    const base = companionUrl?.trim().replace(/\/+$/, "");
    if (!base || !companionConnected) return;
    let cancelled = false;
    void fetch(`${base}/api/v1/smart-playlists`, {
      headers: companionAuthHeaders(serverConfig),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((rows: { id: string; name: string; definitionJson: SmartPlaylistDefinition; updatedAtMs: number }[] | null) => {
        if (cancelled || !Array.isArray(rows) || rows.length === 0) return;
        const remote = rows
          .filter((r) => r.definitionJson && Array.isArray(r.definitionJson.rules))
          .map((r) => ({ ...r.definitionJson, id: r.id, name: r.name, updatedAt: r.updatedAtMs }));
        if (remote.length > 0) {
          setSmartPlaylists((prev) => {
            const byId = new Map(prev.map((p) => [p.id, p]));
            for (const item of remote) byId.set(item.id, item);
            const merged = Array.from(byId.values());
            saveLocalSmartPlaylists(merged);
            return merged;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [companionUrl, companionConnected, serverConfig]);

  const handleSaveSmartPlaylist = (def: SmartPlaylistDefinition) => {
    setSmartPlaylists((prev) => {
      const next = [def, ...prev.filter((p) => p.id !== def.id)];
      saveLocalSmartPlaylists(next);
      return next;
    });
    const base = companionUrl?.trim().replace(/\/+$/, "");
    if (base && companionConnected) {
      void fetch(`${base}/api/v1/smart-playlists`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...companionAuthHeaders(serverConfig),
        },
        body: JSON.stringify({ id: def.id, name: def.name, definitionJson: def }),
      }).catch(() => {});
    }
    notify(`Saved smart playlist "${def.name}"`, { tone: "success" });
  };

  const handleDeleteSmartPlaylist = (id: string) => {
    setSmartPlaylists((prev) => {
      const next = prev.filter((p) => p.id !== id);
      saveLocalSmartPlaylists(next);
      return next;
    });
    const base = companionUrl?.trim().replace(/\/+$/, "");
    if (base && companionConnected) {
      void fetch(`${base}/api/v1/smart-playlists/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: companionAuthHeaders(serverConfig),
      }).catch(() => {});
    }
  };

  const pinnedSet = useMemo(() => new Set(favoritePlaylistIds), [favoritePlaylistIds]);

  const localItems = useMemo<LocalPlaylistCardItem[]>(
    () =>
      localPlaylists.map((local) => ({
        local,
        summary: toPlaylistSummary(local, tracks),
      })),
    [localPlaylists, tracks]
  );

  // Lookup imported local copies by their source server playlist id
  const importedByServerId = useMemo(() => {
    const map = new Map<string, LocalPlaylist>();
    for (const pl of localPlaylists) {
      if (pl.origin === "imported_server" && pl.sourceServerPlaylistId) {
        map.set(pl.sourceServerPlaylistId, pl);
      }
    }
    return map;
  }, [localPlaylists]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = localItems.filter(({ summary: pl }) => {
      if (filter === "pinned" && !pinnedSet.has(pl.id)) return false;
      if (filter === "non_empty" && (pl.songCount ?? 0) === 0) return false;
      if (q && !pl.name.toLowerCase().includes(q)) {
        return false;
      }
      if (letter !== "All") {
        const ch = (pl.name.trim()[0] || "#").toUpperCase();
        if (letter === "#") {
          if (/[A-Z]/.test(ch)) return false;
        } else if (ch !== letter) {
          return false;
        }
      }
      return true;
    });

    list = [...list].sort((a, b) => {
      switch (sort) {
        case "name_desc":
          return b.summary.name.localeCompare(a.summary.name);
        case "tracks_desc":
          return (
            (b.summary.songCount ?? 0) - (a.summary.songCount ?? 0) ||
            a.summary.name.localeCompare(b.summary.name)
          );
        case "pinned": {
          const ap = pinnedSet.has(a.summary.id) ? 0 : 1;
          const bp = pinnedSet.has(b.summary.id) ? 0 : 1;
          return ap - bp || a.summary.name.localeCompare(b.summary.name);
        }
        case "name_asc":
        default:
          return a.summary.name.localeCompare(b.summary.name);
      }
    });

    return list;
  }, [localItems, query, sort, filter, letter, pinnedSet]);

  const filteredServerPlaylists = useMemo(() => {
    const q = serverQuery.trim().toLowerCase();
    if (!q) return serverPlaylists;
    return serverPlaylists.filter((pl) => pl.name.toLowerCase().includes(q));
  }, [serverPlaylists, serverQuery]);

  const openLocalPlaylist = (localPl: LocalPlaylist) => {
    const resolved = resolveLocalPlaylistTracks(localPl, tracks);
    useEmifyStore.setState({
      selectedPlaylistId: localPl.id,
      selectedPlaylistTracks: resolved,
      loadingDetail: false,
    });
    navigate("playlist_detail", { id: localPl.id });
  };

  const handleSharePlaylist = (item: LocalPlaylistCardItem, e: React.MouseEvent) => {
    e.stopPropagation();
    const plTracks = resolveLocalPlaylistTracks(item.local, tracks);
    useEmifyStore.getState().openShareModal({
      kind: "playlist",
      id: item.local.id,
      title: item.local.name,
      subtitle: `${plTracks.length || item.summary.songCount} tracks`,
      coverArtUrl: item.summary.coverArtUrl,
      tracks: plTracks,
    });
  };

  const handlePlayPlaylist = (item: LocalPlaylistCardItem, e: React.MouseEvent) => {
    e.stopPropagation();
    if (playingId === item.local.id) return;
    setPlayingId(item.local.id);
    try {
      const plTracks = resolveLocalPlaylistTracks(item.local, tracks);
      if (plTracks.length > 0) {
        playTrack(plTracks[0], plTracks, 0);
      } else {
        notify(`"${item.local.name}" has no tracks to play`, { tone: "warning" });
      }
    } finally {
      setPlayingId(null);
    }
  };

  const closeCreateModal = useCallback(() => {
    setCreating(false);
    setNewName("");
    setNewDescription("");
  }, []);

  useEffect(() => {
    if (!creating) return;
    createInputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeCreateModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating, closeCreateModal]);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    const desc = newDescription.trim();
    createLocalPlaylist(accountKey, trimmed, desc ? { description: desc } : undefined);
    setLocalPlaylists(loadLocalPlaylists(accountKey));
    void runCompanionSync();
    notify(`Created local playlist "${trimmed}"`, { tone: "success" });
    closeCreateModal();
  };

  const handleRemoveLocal = (pl: LocalPlaylist, e?: React.MouseEvent) => {
    e?.stopPropagation();
    removeLocalPlaylist(accountKey, pl.id);
    setLocalPlaylists(loadLocalPlaylists(accountKey));
    void runCompanionSync();
    notify(`Removed "${pl.name}" from My Playlists (server untouched)`, { tone: "default" });
  };

  const resolveServerTracks = async (pl: PlaylistSummary): Promise<Track[]> => {
    const provider = getActiveMusicProvider();
    const client = getActiveSubsonicClient();
    if (!serverConfig.demoMode && !pl.id.startsWith("pl-")) {
      try {
        if (provider && typeof provider.getPlaylistTracks === "function") {
          const fetched = await provider.getPlaylistTracks(pl.id);
          if (fetched.length > 0) return fetched;
        } else if (client) {
          const fetched = await client.getPlaylistTracks(pl.id);
          if (fetched.length > 0) return fetched;
        }
      } catch {
        // fallback to library trackIds
      }
    }
    const trackById = new Map(tracks.map((t) => [t.id, t]));
    return (pl.trackIds ?? [])
      .map((id) => trackById.get(id))
      .filter((t): t is Track => Boolean(t));
  };

  const handleImportFromServer = async (srvPl: PlaylistSummary) => {
    if (importingServerId === srvPl.id) return;
    setImportingServerId(srvPl.id);
    try {
      const resolvedTracks = await resolveServerTracks(srvPl);
      importServerPlaylist(accountKey, srvPl, resolvedTracks);
      setLocalPlaylists(loadLocalPlaylists(accountKey));
      void runCompanionSync();
      notify(`Imported "${srvPl.name}" to My Playlists`, { tone: "success" });
    } catch {
      notify(`Could not import "${srvPl.name}"`, { tone: "warning" });
    } finally {
      setImportingServerId(null);
    }
  };

  const updateFolderState = (updater: (prev: PlaylistFoldersState) => PlaylistFoldersState) => {
    setFolderState((prev) => {
      const next = updater(prev);
      savePlaylistFolders(next);
      return next;
    });
  };

  const handleCreateFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    if (folderState.folders.some((f) => f.toLowerCase() === trimmed.toLowerCase())) {
      notify(`Folder "${trimmed}" already exists`, { tone: "warning" });
      return;
    }
    updateFolderState((prev) => ({
      ...prev,
      folders: [...prev.folders, trimmed],
      collapsed: { ...prev.collapsed, [trimmed]: false },
    }));
    notify(`Created folder "${trimmed}"`, { tone: "success" });
    setNewFolderName("");
    setCreatingFolder(false);
  };

  const handleDeleteFolder = (folderName: string) => {
    updateFolderState((prev) => {
      const nextAssignments = { ...prev.assignments };
      for (const [plId, assigned] of Object.entries(nextAssignments)) {
        if (assigned === folderName) delete nextAssignments[plId];
      }
      const nextCollapsed = { ...prev.collapsed };
      delete nextCollapsed[folderName];
      return {
        folders: prev.folders.filter((f) => f !== folderName),
        assignments: nextAssignments,
        collapsed: nextCollapsed,
      };
    });
    notify(`Removed folder "${folderName}"`, { tone: "default" });
  };

  const handleToggleFolderCollapse = (folderName: string) => {
    updateFolderState((prev) => ({
      ...prev,
      collapsed: { ...prev.collapsed, [folderName]: !prev.collapsed[folderName] },
    }));
  };

  const handleAssignPlaylistFolder = (playlistId: string, folderName: string) => {
    updateFolderState((prev) => {
      const nextAssignments = { ...prev.assignments };
      if (!folderName) {
        delete nextAssignments[playlistId];
      } else {
        nextAssignments[playlistId] = folderName;
      }
      return { ...prev, assignments: nextAssignments };
    });
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    if (file.size > MAX_PLAYLIST_IMPORT_BYTES) {
      notify("Playlist file exceeds 2 MB limit", { tone: "warning" });
      return;
    }

    setImporting(true);
    try {
      const text = await file.text();
      const lowerName = file.name.toLowerCase();
      const isCsv =
        lowerName.endsWith(".csv") ||
        (!lowerName.endsWith(".m3u") &&
          !lowerName.endsWith(".m3u8") &&
          !text.trimStart().startsWith("#EXTM3U"));

      const entries = isCsv ? parseCsvPlaylist(text) : parseM3u(text);
      if (entries.length === 0) {
        notify("No playlist entries found in file", { tone: "warning" });
        return;
      }

      const result = matchImportedEntriesToLibrary(entries, tracks);
      if (result.matched.length === 0) {
        notify(`0 of ${result.totalCount} entries matched tracks in your library`, {
          tone: "warning",
        });
        return;
      }

      const fallbackName = file.name.replace(/\.(m3u8?|csv)$/i, "").trim() || "Imported Playlist";
      const playlistName = (!isCsv && extractM3uPlaylistName(text)) || fallbackName;
      createLocalPlaylist(accountKey, playlistName, {
        tracks: result.matched,
        trackIds: result.matched.map((t) => t.id),
      });
      setLocalPlaylists(loadLocalPlaylists(accountKey));
      void runCompanionSync();
      notify(
        `Imported "${playlistName}" (${result.matchedCount}/${result.totalCount} tracks matched)`,
        { tone: "success" }
      );
    } catch {
      notify("Failed to import playlist file", { tone: "warning" });
    } finally {
      setImporting(false);
    }
  };

  const handleExportPlaylist = (
    item: LocalPlaylistCardItem,
    format: "m3u8" | "csv",
    e: React.MouseEvent
  ) => {
    e.stopPropagation();
    if (busyPlaylistId === item.local.id) return;
    setBusyPlaylistId(item.local.id);
    try {
      const plTracks = resolveLocalPlaylistTracks(item.local, tracks);
      if (plTracks.length === 0) {
        notify(`"${item.local.name}" has no tracks to export`, { tone: "warning" });
        return;
      }
      const baseName = sanitizeFilename(item.local.name);
      if (format === "m3u8") {
        const content = exportM3u(item.local.name, plTracks);
        triggerFileDownload(
          `${baseName}.m3u8`,
          content,
          "application/vnd.apple.mpegurl;charset=utf-8"
        );
      } else {
        const content = exportCsvPlaylist(plTracks);
        triggerFileDownload(`${baseName}.csv`, content, "text/csv;charset=utf-8");
      }
      notify(`Exported "${item.local.name}" as ${format.toUpperCase()}`, { tone: "success" });
    } catch {
      notify(`Could not export "${item.local.name}"`, { tone: "warning" });
    } finally {
      setBusyPlaylistId(null);
    }
  };

  const handleDeduplicatePlaylist = (item: LocalPlaylistCardItem, e: React.MouseEvent) => {
    e.stopPropagation();
    if (busyPlaylistId === item.local.id) return;
    setBusyPlaylistId(item.local.id);
    try {
      const plTracks = resolveLocalPlaylistTracks(item.local, tracks);
      const report = findPlaylistDuplicates(plTracks);
      if (report.duplicateIndices.length === 0) {
        notify(`No duplicate tracks found in "${item.local.name}"`, { tone: "default" });
        return;
      }

      const uniqueIds = report.uniqueTracks.map((t) => t.id);
      updateLocalPlaylist(accountKey, item.local.id, {
        trackIds: uniqueIds,
        tracksSnapshot: report.uniqueTracks,
      });
      setLocalPlaylists(loadLocalPlaylists(accountKey));
      void runCompanionSync();

      notify(
        `Removed ${report.duplicateIndices.length} duplicate track${report.duplicateIndices.length === 1 ? "" : "s"} from "${item.local.name}"`,
        { tone: "success" }
      );
    } catch {
      notify(`Could not deduplicate "${item.local.name}"`, { tone: "warning" });
    } finally {
      setBusyPlaylistId(null);
    }
  };

  const groupedByFolder = useMemo(() => {
    if (folderState.folders.length === 0) return null;
    const validFolders = new Set(folderState.folders);
    const byFolder = new Map<string, LocalPlaylistCardItem[]>();
    for (const f of folderState.folders) byFolder.set(f, []);
    const unfiled: LocalPlaylistCardItem[] = [];

    for (const item of filtered) {
      const assigned = folderState.assignments[item.local.id];
      if (assigned && validFolders.has(assigned)) {
        byFolder.get(assigned)!.push(item);
      } else {
        unfiled.push(item);
      }
    }
    return { byFolder, unfiled };
  }, [filtered, folderState]);

  const renderPlaylistItems = (items: LocalPlaylistCardItem[]) =>
    layout === "grid" ? (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-4 @xl:grid-cols-[repeat(auto-fill,minmax(156px,1fr))]">
        {items.map((item) => {
          const { local, summary: pl } = item;
          const pinned = pinnedSet.has(pl.id);
          const busy = busyPlaylistId === pl.id;
          const assignedFolder = folderState.assignments[pl.id] ?? "";
          const menuOpen = openCardMenuId === pl.id;
          return (
            <div
              key={pl.id}
              onClick={() => openLocalPlaylist(local)}
              onContextMenu={(e) => {
                e.preventDefault();
                setPlaylistMenu({
                  x: e.clientX,
                  y: e.clientY,
                  playlist: pl,
                  local,
                  onOpen: () => openLocalPlaylist(local),
                });
              }}
              className="group relative cursor-pointer rounded-2xl border border-white/[0.06] bg-white/[0.025] p-2.5 transition hover:border-white/[0.14] hover:bg-white/[0.055]"
            >
              <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-zinc-900 shadow-lg shadow-black/40 ring-1 ring-white/[0.08]">
                {pl.coverArtUrl ? (
                  <img
                    src={pl.coverArtUrl}
                    alt={pl.name}
                    loading="lazy"
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-950/70 to-zinc-900">
                    <ListMusic className="h-10 w-10 text-violet-300/40" />
                  </div>
                )}

                {/* Origin pill */}
                <span
                  className={`absolute bottom-2 left-2 rounded-full border px-2 py-0.5 text-[9px] font-semibold backdrop-blur-md ${
                    local.origin === "imported_server"
                      ? "border-sky-400/35 bg-black/60 text-sky-200"
                      : "border-violet-400/35 bg-black/60 text-violet-200"
                  }`}
                >
                  {local.origin === "imported_server" ? "Imported" : "Local"}
                </span>

                {/* Favorite/Pin Heart tucked into top-left corner of cover art */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFavoritePlaylist(pl.id);
                  }}
                  aria-label={pinned ? `Unpin ${pl.name}` : `Pin ${pl.name}`}
                  className={`absolute left-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full border backdrop-blur-md transition ${
                    pinned
                      ? "border-violet-400/50 bg-black/60 text-violet-400"
                      : "border-white/15 bg-black/45 text-white/80 opacity-0 hover:bg-black/70 hover:text-white group-hover:opacity-100"
                  }`}
                >
                  <Heart
                    className={`h-3.5 w-3.5 ${pinned ? "fill-violet-400 text-violet-400" : ""}`}
                  />
                </button>

                {/* Top-right ⋯ popover trigger */}
                <button
                  type="button"
                  data-playlist-card-menu="true"
                  aria-label={`Playlist actions for ${pl.name}`}
                  aria-expanded={menuOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenCardMenuId((cur) => (cur === pl.id ? null : pl.id));
                  }}
                  className={`absolute right-2 top-2 flex h-7 w-7 shrink-0 aspect-square items-center justify-center rounded-full border border-white/15 bg-black/60 text-zinc-100 backdrop-blur-md transition hover:bg-black/85 ${
                    menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                  }`}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>

                {/* Hover Play Button */}
                <button
                  type="button"
                  onClick={(e) => handlePlayPlaylist(item, e)}
                  aria-label={`Play ${pl.name}`}
                  className="absolute bottom-2 right-2 flex h-9 w-9 shrink-0 aspect-square translate-y-1 items-center justify-center rounded-full bg-violet-500 text-white opacity-0 shadow-xl shadow-black/60 transition hover:scale-105 hover:bg-violet-400 group-hover:translate-y-0 group-hover:opacity-100"
                >
                  <Play className="ml-0.5 h-4 w-4 fill-current" />
                </button>
              </div>

              {menuOpen && (
                <div
                  data-playlist-card-menu="true"
                  role="menu"
                  aria-label={`Actions for ${pl.name}`}
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-2.5 top-11 z-40 w-48 overflow-hidden rounded-xl border border-white/12 bg-[#12131f]/95 p-1 text-xs shadow-2xl backdrop-blur-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(e) => {
                      setOpenCardMenuId(null);
                      handleSharePlaylist(item, e);
                    }}
                    aria-label={`Share ${pl.name}`}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-white/10"
                  >
                    <Share2 className="h-3.5 w-3.5 text-violet-300" />
                    <span>Share Playlist</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={(e) => {
                      setOpenCardMenuId(null);
                      handleExportPlaylist(item, "m3u8", e);
                    }}
                    aria-label={`Export ${pl.name} as M3U8`}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-white/10 disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5 text-zinc-400" />
                    <span>Export M3U8</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={(e) => {
                      setOpenCardMenuId(null);
                      handleExportPlaylist(item, "csv", e);
                    }}
                    aria-label={`Export ${pl.name} as CSV`}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-white/10 disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5 text-zinc-400" />
                    <span>Export CSV</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={(e) => {
                      setOpenCardMenuId(null);
                      handleDeduplicatePlaylist(item, e);
                    }}
                    aria-label={`Deduplicate ${pl.name}`}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 transition hover:bg-white/10 disabled:opacity-40"
                  >
                    <Layers className="h-3.5 w-3.5 text-emerald-300" />
                    <span>Deduplicate Tracks</span>
                  </button>
                  {folderState.folders.length > 0 && (
                    <div className="my-1 border-t border-white/[0.08] px-2 pt-1.5 pb-0.5">
                      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        Folder
                      </label>
                      <select
                        aria-label={`Folder for ${pl.name}`}
                        value={assignedFolder}
                        onChange={(e) => {
                          handleAssignPlaylistFolder(pl.id, e.target.value);
                          setOpenCardMenuId(null);
                        }}
                        className="h-7 w-full rounded-md border border-white/[0.1] bg-zinc-900/90 px-1.5 text-[11px] text-zinc-200 outline-none focus:border-violet-400/50"
                      >
                        <option value="">Unfiled</option>
                        {folderState.folders.map((fname) => (
                          <option key={fname} value={fname}>
                            {fname}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="my-1 border-t border-white/[0.08]" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(e) => {
                      setOpenCardMenuId(null);
                      handleRemoveLocal(local, e);
                    }}
                    aria-label={`Remove ${pl.name}`}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-300 transition hover:bg-rose-500/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Remove Playlist</span>
                  </button>
                </div>
              )}

              <div className="mt-2.5 min-w-0">
                <div className="truncate text-xs font-semibold text-white group-hover:text-violet-200">
                  {pl.name}
                </div>
                <div className="mt-0.5 truncate text-[11px] tabular-nums text-zinc-400">
                  {pl.songCount} {pl.songCount === 1 ? "track" : "tracks"}
                  {pl.durationLabel ? ` · ${pl.durationLabel}` : ""}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    ) : (
      <div className="glass-panel overflow-hidden rounded-2xl border border-white/[0.06]">
        <div className="divide-y divide-white/[0.04]">
          {items.map((item) => {
            const { local, summary: pl } = item;
            const pinned = pinnedSet.has(pl.id);
            const busy = busyPlaylistId === pl.id;
            const assignedFolder = folderState.assignments[pl.id] ?? "";
            return (
              <div
                key={pl.id}
                onClick={() => openLocalPlaylist(local)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setPlaylistMenu({
                    x: e.clientX,
                    y: e.clientY,
                    playlist: pl,
                    local,
                    onOpen: () => openLocalPlaylist(local),
                  });
                }}
                className="group flex cursor-pointer flex-wrap items-center gap-2.5 px-3.5 py-2.5 transition hover:bg-white/[0.05] sm:flex-nowrap sm:gap-3"
              >
                <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10">
                  {pl.coverArtUrl ? (
                    <img
                      src={pl.coverArtUrl}
                      alt={pl.name}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-violet-950/60">
                      <ListMusic className="h-4 w-4 text-violet-300/60" />
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-white group-hover:text-violet-200">
                      {pl.name}
                    </span>
                    <span
                      className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${
                        local.origin === "imported_server"
                          ? "border-sky-400/30 bg-sky-500/10 text-sky-300"
                          : "border-violet-400/30 bg-violet-500/10 text-violet-300"
                      }`}
                    >
                      {local.origin === "imported_server" ? "Imported" : "Local"}
                    </span>
                  </div>
                </div>
                <span className="shrink-0 text-xs tabular-nums text-zinc-400">
                  {pl.songCount} tracks
                </span>
                {pl.durationLabel && (
                  <span className="hidden w-14 shrink-0 text-right text-xs tabular-nums text-zinc-500 sm:inline">
                    {pl.durationLabel}
                  </span>
                )}
                <div
                  className="flex shrink-0 items-center gap-1"
                  onClick={(e) => e.stopPropagation()}
                >
                  {folderState.folders.length > 0 && (
                    <select
                      aria-label={`Folder for ${pl.name}`}
                      value={assignedFolder}
                      onChange={(e) => handleAssignPlaylistFolder(pl.id, e.target.value)}
                      className="h-7 max-w-[100px] rounded-md border border-white/[0.08] bg-zinc-900/90 px-1.5 text-[11px] text-zinc-300 outline-none focus:border-violet-400/50"
                    >
                      <option value="">Unfiled</option>
                      {folderState.folders.map((fname) => (
                        <option key={fname} value={fname}>
                          {fname}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => handleExportPlaylist(item, "m3u8", e)}
                    aria-label={`Export ${pl.name} as M3U8`}
                    title="Export M3U8"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 transition hover:border-violet-400/40 hover:text-white disabled:opacity-40"
                  >
                    <Download className="h-3 w-3" />
                    M3U8
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => handleExportPlaylist(item, "csv", e)}
                    aria-label={`Export ${pl.name} as CSV`}
                    title="Export CSV"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 transition hover:border-violet-400/40 hover:text-white disabled:opacity-40"
                  >
                    <Download className="h-3 w-3" />
                    CSV
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => handleDeduplicatePlaylist(item, e)}
                    aria-label={`Deduplicate ${pl.name}`}
                    title="Remove Duplicate Tracks"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-300 transition hover:border-emerald-400/40 hover:text-emerald-200 disabled:opacity-40"
                  >
                    <Layers className="h-3 w-3" />
                    <span className="hidden md:inline">Deduplicate</span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => handleRemoveLocal(local, e)}
                    aria-label={`Remove ${pl.name}`}
                    title="Remove from My Playlists"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[10px] font-medium text-zinc-400 transition hover:border-rose-400/40 hover:text-rose-200"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={(e) => handleSharePlaylist(item, e)}
                  aria-label={`Share ${pl.name}`}
                  title="Share Playlist"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-violet-300"
                >
                  <Share2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFavoritePlaylist(pl.id);
                  }}
                  aria-label={pinned ? `Unpin ${pl.name}` : `Pin ${pl.name}`}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-violet-300"
                >
                  <Heart
                    className={`h-3.5 w-3.5 ${pinned ? "fill-violet-400 text-violet-400" : ""}`}
                  />
                </button>
                <button
                  type="button"
                  onClick={(e) => handlePlayPlaylist(item, e)}
                  aria-label={`Play ${pl.name}`}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-white transition hover:bg-violet-500"
                >
                  <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    );

  const serverLabel = providerDisplayName(serverConfig.providerType);

  return (
    <div className="@container min-w-0 space-y-2.5 pb-6 sm:space-y-4">
      <input
        ref={importInputRef}
        type="file"
        accept=".m3u,.m3u8,.csv,audio/x-mpegurl,application/vnd.apple.mpegurl,text/csv"
        onChange={(e) => void handleImportFile(e)}
        className="hidden"
        aria-label="Import M3U or CSV playlist file"
      />
      <SubpageToolbar
        eyebrow="LIBRARY · PLAYLISTS"
        title="Playlists"
        countLabel={`${activeTab === "my_playlists" ? filtered.length : filteredServerPlaylists.length}`}
        statsStrip={
          <>
            <span>{localPlaylists.length} Local</span>
            {!IS_GAMIFY_LITE && (
              <>
                <span aria-hidden="true">·</span>
                <span>{smartPlaylists.length} Smart</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>{serverPlaylists.length} Server</span>
          </>
        }
        primaryActions={
          <>
            <button
              type="button"
              onClick={() => {
                setActiveTab("my_playlists");
                setCreating(true);
              }}
              title="New Playlist"
              aria-label="New Playlist"
              className={SUBPAGE_PRIMARY_BTN_CLASS}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Playlist</span>
            </button>
            {!IS_GAMIFY_LITE && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab("my_playlists");
                  setEditingSmart(null);
                  setBuilderOpen(true);
                }}
                title="New Smart Playlist"
                aria-label="New Smart Playlist"
                className={SUBPAGE_BTN_CLASS}
              >
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                <span className="hidden @xl:inline">Smart Playlist</span>
              </button>
            )}
            <button
              type="button"
              disabled={importing}
              onClick={() => importInputRef.current?.click()}
              title="Import M3U / CSV Playlist"
              aria-label="Import M3U or CSV"
              className={`${SUBPAGE_BTN_CLASS} disabled:opacity-50`}
            >
              <Upload className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden @xl:inline">{importing ? "Importing…" : "Import M3U/CSV"}</span>
            </button>
          </>
        }
        underlineTabs={[
          {
            id: "my_playlists",
            label: "My Playlists",
            count: localPlaylists.length,
            icon: <ListMusic className="h-3.5 w-3.5" />,
          },
          {
            id: "import_server",
            label: "Import from Server",
            count: serverPlaylists.length,
            icon: <CloudDownload className="h-3.5 w-3.5" />,
          },
        ]}
        activeTabId={activeTab}
        onTabChange={(id) => setActiveTab(id as PlaylistsViewTab)}
        tabsAriaLabel="Playlist collections"
        searchValue={activeTab === "my_playlists" ? query : serverQuery}
        onSearchChange={activeTab === "my_playlists" ? setQuery : setServerQuery}
        searchPlaceholder={
          activeTab === "my_playlists" ? "Filter my playlists…" : `Search ${serverLabel} playlists…`
        }
        letterValue={activeTab === "my_playlists" && localPlaylists.length >= 10 ? letter : undefined}
        onLetterChange={activeTab === "my_playlists" && localPlaylists.length >= 10 ? setLetter : undefined}
        headerActions={
          <>
            {activeTab === "my_playlists" && (
              <div className="flex h-8 items-center rounded-lg border border-white/[0.08] bg-white/[0.04] p-0.5">
                <button
                  type="button"
                  onClick={() => setPageLayout("playlists", "grid")}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    layout === "grid" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
                  }`}
                  title="Grid View"
                  aria-label="Grid View"
                >
                  <Grid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setPageLayout("playlists", "table")}
                  className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
                    layout === "table" ? "bg-white/12 text-white" : "text-zinc-400 hover:text-white"
                  }`}
                  title="Table View"
                  aria-label="Table View"
                >
                  <List className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div className="relative">
              <button
                type="button"
                aria-label="More playlist tools"
                aria-expanded={toolsMenuOpen}
                onClick={() => setToolsMenuOpen((v) => !v)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.09] bg-white/[0.04] text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
              {toolsMenuOpen && (
                <div className="absolute right-0 top-full z-40 mt-1.5 w-48 overflow-hidden rounded-xl border border-white/12 bg-[#12131f]/95 p-1 shadow-2xl backdrop-blur-xl">
                  {companionUrl?.trim() && (
                    <button
                      type="button"
                      disabled={syncing}
                      onClick={() => {
                        setToolsMenuOpen(false);
                        void runCompanionSync();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/10 disabled:opacity-50"
                    >
                      {syncing ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin text-violet-300" />
                      ) : (
                        <Cloud className="h-3.5 w-3.5 text-emerald-400" />
                      )}
                      <span>{syncing ? "Syncing…" : "Sync Playlists"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => {
                      setToolsMenuOpen(false);
                      importInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/10 disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5 text-violet-300" />
                    <span>{importing ? "Importing…" : "Import M3U / CSV"}</span>
                  </button>
                  {activeTab === "my_playlists" && (
                    <button
                      type="button"
                      onClick={() => {
                        setToolsMenuOpen(false);
                        setCreatingFolder((v) => !v);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 transition hover:bg-white/10"
                    >
                      <FolderPlus className="h-3.5 w-3.5 text-amber-300" />
                      <span>New Folder</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        }
        filters={
          activeTab === "my_playlists" ? (
            <select
              aria-label="Sort playlists"
              value={sort}
              onChange={(e) => setSort(e.target.value as PlaylistSort)}
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="name_asc">Name (A–Z)</option>
              <option value="name_desc">Name (Z–A)</option>
              <option value="pinned">Pinned First</option>
              <option value="tracks_desc">Most Tracks</option>
            </select>
          ) : undefined
        }
        secondaryFilters={
          activeTab === "my_playlists" ? (
            <select
              aria-label="Filter playlists"
              value={filter}
              onChange={(e) => setFilter(e.target.value as PlaylistFilter)}
              className={SUBPAGE_SELECT_CLASS}
            >
              <option value="all">All Playlists</option>
              <option value="pinned">Pinned Favorites</option>
              <option value="non_empty">With Tracks</option>
            </select>
          ) : undefined
        }
        activeSecondaryFilterCount={activeTab === "my_playlists" && filter !== "all" ? 1 : 0}
      />

      {/* Inline Create Folder Form */}
      {creatingFolder && activeTab === "my_playlists" && (
        <form
          onSubmit={handleCreateFolder}
          className="glass-card flex flex-wrap items-center gap-2 rounded-xl border border-amber-400/30 p-3"
        >
          <FolderPlus className="h-4 w-4 shrink-0 text-amber-300" />
          <input
            type="text"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="Folder name (e.g. Workout, Chill, Road Trip)…"
            autoFocus
            className="h-8 min-w-[180px] flex-1 rounded-lg border border-white/10 bg-white/[0.05] px-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-amber-400/50"
          />
          <button
            type="submit"
            className="h-8 rounded-lg bg-amber-500 px-3.5 text-xs font-semibold text-black transition hover:bg-amber-400"
          >
            Add Folder
          </button>
          <button
            type="button"
            onClick={() => {
              setCreatingFolder(false);
              setNewFolderName("");
            }}
            className="h-8 rounded-lg border border-white/10 bg-white/[0.05] px-3 text-xs text-zinc-300 hover:text-white"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Centered Create Playlist Modal (avoids disconnected top-of-page jump) */}
      {creating && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={closeCreateModal}
          data-testid="create-playlist-modal-backdrop"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-playlist-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="glass-panel w-full max-w-md rounded-2xl border border-white/12 bg-[#141520]/95 p-5 shadow-2xl shadow-black/70"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300">
                  <ListMusic className="h-4 w-4" />
                </div>
                <h2
                  id="create-playlist-modal-title"
                  className="text-sm font-bold tracking-tight text-white"
                >
                  Create Playlist
                </h2>
              </div>
              <button
                type="button"
                onClick={closeCreateModal}
                aria-label="Close create playlist modal"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreate} className="mt-4 space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="create-playlist-name-input"
                  className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Playlist Name
                </label>
                <input
                  id="create-playlist-name-input"
                  ref={createInputRef}
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Late Night Synthwave, Workout…"
                  autoFocus
                  className="h-10 w-full rounded-xl border border-white/12 bg-white/[0.05] px-3.5 text-sm text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/60 focus:bg-white/[0.07]"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="create-playlist-desc-input"
                  className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Description <span className="font-normal lowercase text-zinc-500">(optional)</span>
                </label>
                <input
                  id="create-playlist-desc-input"
                  type="text"
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Short vibe note or theme…"
                  maxLength={140}
                  className="h-10 w-full rounded-xl border border-white/10 bg-white/[0.04] px-3.5 text-xs text-white placeholder-zinc-500 outline-none transition focus:border-violet-400/50 focus:bg-white/[0.06]"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeCreateModal}
                  className="h-9 rounded-xl border border-white/10 bg-white/[0.05] px-4 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newName.trim()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white shadow-lg shadow-violet-600/25 transition hover:bg-violet-500 disabled:opacity-45"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Create Playlist
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* IMPORT FROM SERVER TAB */}
      {activeTab === "import_server" ? (
        <section className="space-y-3" aria-label="Import from Server">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.025] px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-300">
                <Server className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-xs font-semibold text-white">
                  {serverLabel} Server Playlists
                </h2>
                <p className="text-[11px] text-zinc-400">
                  Import only the playlists you want into My Playlists. Removing a local copy never deletes anything on {serverLabel}.
                </p>
              </div>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={serverQuery}
                onChange={(e) => setServerQuery(e.target.value)}
                placeholder={`Filter ${serverLabel} playlists…`}
                aria-label="Filter server playlists"
                className="w-full rounded-lg border border-white/[0.08] bg-white/[0.04] py-1.5 pl-8 pr-3 text-xs text-white placeholder-zinc-500 outline-none focus:border-violet-500/50"
              />
            </div>
          </div>

          {filteredServerPlaylists.length === 0 ? (
            <div className="glass-panel flex flex-col items-center justify-center gap-2 rounded-2xl px-6 py-14 text-center">
              <Server className="h-8 w-8 text-zinc-600" />
              <p className="text-sm font-semibold text-zinc-300">
                {serverPlaylists.length === 0
                  ? `No playlists found on ${serverLabel}`
                  : "No server playlists match your search"}
              </p>
              <p className="text-xs text-zinc-500">
                {serverPlaylists.length === 0
                  ? "Connect to Navidrome, Jellyfin, or Plex to browse server playlists."
                  : "Try a different search keyword."}
              </p>
            </div>
          ) : (
            <div className="glass-panel overflow-hidden rounded-2xl border border-white/[0.06]">
              <div className="divide-y divide-white/[0.05]">
                {filteredServerPlaylists.map((srvPl) => {
                  const importedCopy = importedByServerId.get(srvPl.id);
                  const isBusy = importingServerId === srvPl.id;
                  return (
                    <div
                      key={srvPl.id}
                      className="flex flex-wrap items-center gap-3 px-4 py-3 transition hover:bg-white/[0.04] sm:flex-nowrap"
                    >
                      <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-zinc-900 ring-1 ring-white/10">
                        {srvPl.coverArtUrl ? (
                          <img
                            src={srvPl.coverArtUrl}
                            alt={srvPl.name}
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center bg-sky-950/50">
                            <ListMusic className="h-4 w-4 text-sky-300/60" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-white">
                          {srvPl.name}
                        </div>
                        <div className="text-[11px] tabular-nums text-zinc-400">
                          {srvPl.songCount} {srvPl.songCount === 1 ? "track" : "tracks"}
                          {srvPl.durationLabel ? ` · ${srvPl.durationLabel}` : ""}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {importedCopy ? (
                          <>
                            <span className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-300">
                              <Check className="h-3.5 w-3.5" />
                              Imported ✓
                            </span>
                            <button
                              type="button"
                              onClick={() => openLocalPlaylist(importedCopy)}
                              className="inline-flex h-8 items-center rounded-lg border border-white/10 bg-white/[0.06] px-2.5 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.12]"
                            >
                              Open
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveLocal(importedCopy)}
                              aria-label={`Remove ${srvPl.name}`}
                              className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-2.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Remove
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleImportFromServer(srvPl)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:opacity-50"
                          >
                            <CloudDownload className="h-3.5 w-3.5" />
                            {isBusy ? "Importing…" : "Import to My Playlists"}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Automatic Offline Backup Playlist (zero-signal safety net) */}
          {offlineBackupTracks.length > 0 && (
            <section className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-400/25 bg-emerald-500/[0.06] px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-300">
                  <HardDriveDownload className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-white">Offline Backup</span>
                    <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      {offlineBackupTracks.length} cached
                    </span>
                  </div>
                  <p className="truncate text-[11px] text-zinc-400">
                    Auto-built from pre-cached &amp; downloaded tracks — plays instantly with zero signal
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => playTrack(offlineBackupTracks[0], offlineBackupTracks, 0)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-500 px-3 text-xs font-semibold text-black transition hover:bg-emerald-400"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Play Offline
              </button>
            </section>
          )}

          {/* Smart Playlists Collapsible Dropdown */}
          <section className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-2.5 sm:p-3">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setSmartOpen((v) => !v)}
                aria-expanded={smartOpen}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:text-white"
              >
                <ChevronDown
                  className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
                    smartOpen ? "rotate-180 text-violet-300" : ""
                  }`}
                />
                <Sparkles className="h-4 w-4 shrink-0 text-violet-400" />
                <h2 className="truncate text-sm font-bold tracking-tight text-zinc-100">
                  Smart Playlists
                </h2>
                <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] tabular-nums text-zinc-400">
                  {smartPlaylists.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingSmart(null);
                  setBuilderOpen(true);
                }}
                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-2.5 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/25 hover:text-white"
              >
                <Sparkles className="h-3 w-3" />
                <span className="hidden sm:inline">New Smart Playlist</span>
                <span className="sm:hidden">New</span>
              </button>
            </div>

            {smartOpen && (
              <div className="mt-2.5 space-y-2.5 border-t border-white/[0.06] pt-2.5">
                {smartPlaylists.length === 0 && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {SMART_PLAYLIST_PRESETS.map((preset) => (
                      <button
                        key={preset.name}
                        type="button"
                        onClick={() => {
                          const def: SmartPlaylistDefinition = {
                            ...preset,
                            id: `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
                            updatedAt: Date.now(),
                          };
                          handleSaveSmartPlaylist(def);
                        }}
                        className="flex flex-col items-start rounded-2xl border border-dashed border-violet-400/25 bg-violet-500/[0.04] p-3 text-left transition hover:border-violet-400/50 hover:bg-violet-500/[0.1]"
                      >
                        <span className="text-xs font-semibold text-violet-200">
                          + {preset.name}
                        </span>
                        <span className="mt-0.5 text-[11px] text-zinc-400">
                          {preset.description}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {smartPlaylists.length > 0 && (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                    {smartPlaylists.map((sp) => {
                      const matched = evaluateSmartPlaylist(sp, tracks);
                      return (
                        <div
                          key={sp.id}
                          onClick={() => {
                            setEditingSmart(sp);
                            setBuilderOpen(true);
                          }}
                          className="group flex cursor-pointer items-center justify-between gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3 transition hover:border-violet-400/40 hover:bg-white/[0.06]"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-white">
                              {sp.name}
                            </div>
                            <div className="truncate text-[11px] text-zinc-400">
                              {matched.length} track{matched.length === 1 ? "" : "s"} ·{" "}
                              {sp.rules.length} rule{sp.rules.length === 1 ? "" : "s"} (
                              {sp.match.toUpperCase()})
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={matched.length === 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (matched.length > 0) playTrack(matched[0], matched, 0);
                              }}
                              aria-label={`Play ${sp.name}`}
                              className="flex h-8 w-8 items-center justify-center rounded-full bg-violet-600 text-white transition hover:bg-violet-500 disabled:opacity-40"
                            >
                              <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteSmartPlaylist(sp.id);
                              }}
                              aria-label={`Delete ${sp.name}`}
                              className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          <SmartPlaylistBuilderModal
            open={builderOpen}
            initial={editingSmart}
            onClose={() => setBuilderOpen(false)}
            onSave={handleSaveSmartPlaylist}
          />

          {/* Empty State or Collapsible Folders / Flat Collection */}
          {filtered.length === 0 ? (
            <div className="glass-panel flex flex-col items-center justify-center gap-3 rounded-2xl px-6 py-16 text-center">
              <ListMusic className="h-9 w-9 text-zinc-600" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-zinc-200">
                  {localPlaylists.length === 0 ? "Your My Playlists library is clean" : "No playlists found"}
                </p>
                <p className="max-w-md text-xs text-zinc-500">
                  {query || filter !== "all" || letter !== "All"
                    ? "Try clearing your search or filters."
                    : `Create a local-first playlist synced to your account, or hand-pick playlists from ${serverLabel} without cluttering your library.`}
                </p>
              </div>
              {localPlaylists.length === 0 && (
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCreating(true)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-4 text-xs font-semibold text-white transition hover:bg-violet-500"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Create Playlist
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab("import_server")}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-4 text-xs font-semibold text-zinc-200 transition hover:bg-white/[0.12]"
                  >
                    <CloudDownload className="h-3.5 w-3.5 text-sky-300" />
                    Import from Server ({serverPlaylists.length})
                  </button>
                </div>
              )}
            </div>
          ) : groupedByFolder ? (
            <div className="space-y-3">
              {folderState.folders.map((folderName) => {
                const folderItems = groupedByFolder.byFolder.get(folderName) ?? [];
                const isCollapsed = Boolean(folderState.collapsed[folderName]);
                return (
                  <section
                    key={folderName}
                    className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-2.5 sm:p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => handleToggleFolderCollapse(folderName)}
                        aria-expanded={!isCollapsed}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:text-white"
                      >
                        <ChevronDown
                          className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
                            isCollapsed ? "-rotate-90" : ""
                          }`}
                        />
                        {isCollapsed ? (
                          <Folder className="h-4 w-4 shrink-0 text-amber-300" />
                        ) : (
                          <FolderOpen className="h-4 w-4 shrink-0 text-amber-300" />
                        )}
                        <h3 className="truncate text-sm font-bold tracking-tight text-zinc-100">
                          {folderName}
                        </h3>
                        <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] tabular-nums text-zinc-400">
                          {folderItems.length}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteFolder(folderName)}
                        title={`Delete folder ${folderName}`}
                        aria-label={`Delete folder ${folderName}`}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {!isCollapsed && (
                      <div className="mt-2.5 border-t border-white/[0.06] pt-2.5">
                        {folderItems.length === 0 ? (
                          <p className="px-2 py-3 text-xs text-zinc-500">
                            Empty folder — assign playlists using the folder selector on any playlist.
                          </p>
                        ) : (
                          renderPlaylistItems(folderItems)
                        )}
                      </div>
                    )}
                  </section>
                );
              })}

              {groupedByFolder.unfiled.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center gap-2 px-1">
                    <ListMusic className="h-3.5 w-3.5 text-zinc-400" />
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Unfiled ({groupedByFolder.unfiled.length})
                    </h3>
                  </div>
                  {renderPlaylistItems(groupedByFolder.unfiled)}
                </section>
              )}
            </div>
          ) : (
            renderPlaylistItems(filtered)
          )}
        </>
      )}
      <PlaylistContextMenu state={playlistMenu} onClose={() => setPlaylistMenu(null)} />
    </div>
  );
}
