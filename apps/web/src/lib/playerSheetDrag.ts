/**
 * Lightweight 60fps gesture bridge between the floating mobile PlayerBar and
 * fullscreen NowPlayingOverlay so dragging up on the mini-player pulls the
 * fullscreen sheet right behind the user's finger with zero hard clamp.
 */

export interface SheetDragEventDetail {
  /** Whether an interactive vertical drag from the mini-player is active */
  active: boolean;
  /** 0 = fully collapsed at bottom, 1 = fully expanded at top */
  progress: number;
  /** Current pixel offset from the top of the viewport (vh * (1 - progress)) */
  translateY: number;
}

type Listener = (detail: SheetDragEventDetail) => void;

const listeners = new Set<Listener>();

let currentState: SheetDragEventDetail = {
  active: false,
  progress: 0,
  translateY: 0,
};

export function emitPlayerSheetDrag(detail: SheetDragEventDetail): void {
  currentState = detail;
  for (const listener of listeners) {
    listener(detail);
  }
}

export function subscribePlayerSheetDrag(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPlayerSheetDragState(): SheetDragEventDetail {
  return currentState;
}
