import { useMemo, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, RotateCcw } from "lucide-react";
import { IS_GAMIFY_LITE } from "../lib/appFlavor";
import {
  setSidebarNavOrder,
  sortItemsByNavOrder,
  togglePinnedMoreNav,
  useFeatureConfig,
  type MoreNavPinId,
} from "../lib/featurePacks";
import { gamifyPluginRegistry, isPluginVisibleInExperience } from "../lib/pluginRegistry";
import { pushSidebarOrderToServer } from "../lib/uiPrefsSync";
import { PICARD_TAGGER_PLUGIN_ID } from "../plugins/picardTaggerPlugin";
import { useEmifyStore } from "../store/useEmifyStore";

interface ReorderNavItem {
  id: string;
  label: string;
  movable: boolean;
  isPlugin?: boolean;
}

const CORE_IDS = new Set(["favorites", "ingest", "albums", "artists", "playlists"]);

export function SidebarReorderPanel() {
  const featureConfig = useFeatureConfig();
  const companionConnected = useEmifyStore((s) => s.companionConnected);
  const serverConfig = useEmifyStore((s) => s.serverConfig);
  const pluginSnapshot = useSyncExternalStore(
    (cb) => gamifyPluginRegistry.subscribe(cb),
    () => gamifyPluginRegistry.getSnapshotVersion(),
    () => gamifyPluginRegistry.getSnapshotVersion()
  );

  const hasCompanionFeatures = Boolean(
    !IS_GAMIFY_LITE && (companionConnected || serverConfig.companionUrl?.trim())
  );
  const picardPluginEnabled = gamifyPluginRegistry.isPluginEnabled(PICARD_TAGGER_PLUGIN_ID);

  const { libraryItems, moreItems } = useMemo(() => {
    void pluginSnapshot;
    const pinnedSet = new Set<string>(featureConfig.pinnedMoreNavIds);

    // Default Library order: Favorites -> Discover -> Albums -> Artists -> Playlists
    const core: ReorderNavItem[] = [{ id: "favorites", label: "Favorites", movable: false }];
    if (!IS_GAMIFY_LITE) {
      core.push({ id: "ingest", label: "Discover", movable: false });
    }
    core.push(
      { id: "albums", label: "Albums", movable: false },
      { id: "artists", label: "Artists", movable: false },
      { id: "playlists", label: "Playlists", movable: false }
    );

    const moreCandidates: ReorderNavItem[] = [{ id: "tracks", label: "Tracks", movable: true }];
    if (featureConfig.insightsRadio) {
      moreCandidates.push(
        { id: "stats", label: "Stats", movable: true },
        { id: "radio", label: "Internet Radio", movable: true }
      );
    }
    if (hasCompanionFeatures && featureConfig.socialLive) {
      moreCandidates.push({ id: "connect", label: "Link & Rooms", movable: true });
    }
    if (picardPluginEnabled && featureConfig.libraryTools) {
      const slotLabel =
        gamifyPluginRegistry
          .getUiSlots("sidebar-nav")
          .find((s) => s.pluginId === PICARD_TAGGER_PLUGIN_ID || s.navTabId === "tagger")?.label ??
        "Tag Studio";
      moreCandidates.push({ id: "tagger", label: slotLabel, movable: true });
    }
    for (const p of gamifyPluginRegistry.getEnabledUiViewPlugins()) {
      if (isPluginVisibleInExperience(p, featureConfig)) {
        moreCandidates.push({
          id: `plugin:${p.id}`,
          label: p.uiView?.navLabel ?? p.name,
          movable: true,
          isPlugin: true,
        });
      }
    }

    const pinned: ReorderNavItem[] = [];
    const remainingMore: ReorderNavItem[] = [];
    for (const item of moreCandidates) {
      if (pinnedSet.has(item.id)) {
        pinned.push(item);
      } else {
        remainingMore.push(item);
      }
    }

    return {
      libraryItems: sortItemsByNavOrder([...core, ...pinned], featureConfig.libraryNavOrder),
      moreItems: sortItemsByNavOrder(remainingMore, featureConfig.moreNavOrder),
    };
  }, [featureConfig, hasCompanionFeatures, picardPluginEnabled, pluginSnapshot]);

  const moveItem = (section: "library" | "more", index: number, delta: -1 | 1) => {
    const list = section === "library" ? libraryItems : moreItems;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    const ids = list.map((i) => i.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(nextIdx, 0, moved);
    const updated = setSidebarNavOrder(section, ids);
    pushSidebarOrderToServer(updated.libraryNavOrder, updated.moreNavOrder);
  };

  const handleToggleSection = (id: string) => {
    if (CORE_IDS.has(id)) return;
    togglePinnedMoreNav(id as MoreNavPinId);
  };

  const handleResetOrder = () => {
    setSidebarNavOrder("library", []);
    const updated = setSidebarNavOrder("more", []);
    pushSidebarOrderToServer(updated.libraryNavOrder, updated.moreNavOrder);
  };

  const hasCustomOrder =
    featureConfig.libraryNavOrder.length > 0 || featureConfig.moreNavOrder.length > 0;

  return (
    <div className="space-y-2.5" data-testid="sidebar-reorder-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-zinc-300">Sidebar Layout &amp; Order</div>
          <div className="text-[11px] text-zinc-400">
            Reorder items (including pinned tracks &amp; plugins), or drag directly in the desktop sidebar.
          </div>
        </div>
        {hasCustomOrder && (
          <button
            type="button"
            onClick={handleResetOrder}
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] font-semibold text-zinc-300 transition hover:bg-white/[0.1] hover:text-white"
          >
            <RotateCcw className="h-3 w-3" />
            Reset Order
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {/* Library column */}
        <div className="space-y-1 rounded-xl border border-white/[0.08] bg-white/[0.025] p-2.5">
          <div className="mb-1 flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            <span>Library</span>
            <span className="tabular-nums text-zinc-500">{libraryItems.length}</span>
          </div>
          {libraryItems.map((item, idx) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-1.5 rounded-lg bg-white/[0.035] px-2.5 py-1.5 text-xs text-zinc-200"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium">{item.label}</span>
                {item.isPlugin && (
                  <span className="shrink-0 rounded bg-violet-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-violet-200">
                    Plugin
                  </span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-0.5">
                {item.movable && (
                  <button
                    type="button"
                    onClick={() => handleToggleSection(item.id)}
                    title={`Move ${item.label} to More`}
                    aria-label={`Move ${item.label} to More`}
                    className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => moveItem("library", idx, -1)}
                  aria-label={`Move ${item.label} up`}
                  className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-30"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={idx === libraryItems.length - 1}
                  onClick={() => moveItem("library", idx, 1)}
                  aria-label={`Move ${item.label} down`}
                  className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-30"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </span>
            </div>
          ))}
        </div>

        {/* More column */}
        <div className="space-y-1 rounded-xl border border-white/[0.08] bg-white/[0.025] p-2.5">
          <div className="mb-1 flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            <span>More</span>
            <span className="tabular-nums text-zinc-500">{moreItems.length}</span>
          </div>
          {moreItems.length === 0 ? (
            <div className="rounded-lg bg-white/[0.02] px-2.5 py-3 text-center text-[11px] text-zinc-500">
              All optional items are in Library.
            </div>
          ) : (
            moreItems.map((item, idx) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-1.5 rounded-lg bg-white/[0.035] px-2.5 py-1.5 text-xs text-zinc-200"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">{item.label}</span>
                  {item.isPlugin && (
                    <span className="shrink-0 rounded bg-violet-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-violet-200">
                      Plugin
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => handleToggleSection(item.id)}
                    title={`Move ${item.label} to Library`}
                    aria-label={`Move ${item.label} to Library`}
                    className="rounded p-0.5 text-violet-300 hover:bg-violet-500/20 hover:text-violet-100"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveItem("more", idx, -1)}
                    aria-label={`Move ${item.label} up`}
                    className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-30"
                  >
                    <ChevronUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === moreItems.length - 1}
                    onClick={() => moveItem("more", idx, 1)}
                    aria-label={`Move ${item.label} down`}
                    className="rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-30"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
