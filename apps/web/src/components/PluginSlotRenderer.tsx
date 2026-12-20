import { Fragment, useSyncExternalStore, type ReactNode } from "react";
import {
  gamifyPluginRegistry,
  type GamifyPluginRegistry,
  type GamifyUiSlotDescriptor,
  type GamifyUiSlotId,
} from "../lib/pluginRegistry";

/**
 * React hook that reactively returns enabled UI slot descriptors for a given slot.
 */
export function usePluginSlots(
  slot: GamifyUiSlotId,
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): GamifyUiSlotDescriptor[] {
  useSyncExternalStore(
    (onStoreChange) => registry.subscribe(onStoreChange),
    () => registry.getSnapshotVersion(),
    () => registry.getSnapshotVersion()
  );
  return registry.getUiSlots(slot);
}

/**
 * React hook that reactively tracks whether a specific plugin is enabled.
 */
export function usePluginEnabled(
  pluginId: string,
  registry: GamifyPluginRegistry = gamifyPluginRegistry
): boolean {
  return useSyncExternalStore(
    (onStoreChange) => registry.subscribe(onStoreChange),
    () => registry.isPluginEnabled(pluginId),
    () => registry.isPluginEnabled(pluginId)
  );
}

export interface PluginSlotRendererProps {
  slot: GamifyUiSlotId;
  registry?: GamifyPluginRegistry;
  renderItem?: (descriptor: GamifyUiSlotDescriptor) => ReactNode;
  className?: string;
  emptyFallback?: ReactNode;
}

/**
 * Reactively renders all enabled UI slots registered for `slot`.
 * Automatically updates whenever plugins are registered, unregistered, or toggled.
 */
export function PluginSlotRenderer({
  slot,
  registry = gamifyPluginRegistry,
  renderItem,
  className,
  emptyFallback = null,
}: PluginSlotRendererProps) {
  const slots = usePluginSlots(slot, registry);

  if (slots.length === 0) {
    return <>{emptyFallback}</>;
  }

  const content = slots.map((descriptor) => {
    const key = `${descriptor.pluginId}:${descriptor.slot}:${descriptor.id}`;
    if (renderItem) {
      return <Fragment key={key}>{renderItem(descriptor)}</Fragment>;
    }
    if (descriptor.render) {
      return <Fragment key={key}>{descriptor.render()}</Fragment>;
    }
    return (
      <span
        key={key}
        data-plugin-slot={descriptor.slot}
        data-plugin-id={descriptor.pluginId}
        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs font-medium text-zinc-200"
      >
        {descriptor.label}
        {descriptor.badge && (
          <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-violet-300">
            {descriptor.badge}
          </span>
        )}
      </span>
    );
  });

  if (className) {
    return (
      <div className={className} data-plugin-slot-container={slot}>
        {content}
      </div>
    );
  }

  return <>{content}</>;
}
