import { APP_VERSION } from "../lib/appFlavor";
import { gamifyPluginRegistry, type GamifyPluginRegistry } from "../lib/pluginRegistry";

export const YUBAL_PLUGIN_ID = "yubal-ingest";

/**
 * Built-in Yubal Music Ingest plugin.
 * Opt-in (`defaultEnabled: false`): when enabled in Settings -> Plugins,
 * registers the "sidebar-nav" slot for the Ingest / Discover view.
 */
export function registerYubalIngestPlugin(
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return registry.registerPlugin({
    id: YUBAL_PLUGIN_ID,
    name: "Yubal Music Ingest",
    version: APP_VERSION,
    author: "Gamify",
    description:
      "Download & tag tracks/playlists from YouTube via Companion or GCI-Toolset",
    defaultEnabled: false,
    builtin: true,
    source: "builtin",
    permissions: ["ui-slots", "companion-proxy"],
    navTabId: "ingest",
    iconName: "Compass",
    onActivate(api) {
      api.registerUiSlot({
        id: "yubal-ingest-nav",
        slot: "sidebar-nav",
        label: "Discover",
        order: 80,
        navTabId: "ingest",
        iconName: "Compass",
        description: "Download & tag tracks/playlists from YouTube via Companion or GCI-Toolset",
        badge: "Plugin",
      });
    },
  });
}
