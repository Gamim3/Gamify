import { create } from "zustand";

export interface ToastItem {
  id: string;
  message: string;
  detail?: string;
  tone?: "default" | "success" | "warning";
  undoLabel?: string;
  onUndo?: () => void;
}

interface ToastState {
  toasts: ToastItem[];
  pushToast: (toast: Omit<ToastItem, "id">, durationMs?: number) => string;
  dismissToast: (id: string) => void;
}

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  pushToast: (toast, durationMs = 3600) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { ...toast, id }] }));
    if (typeof window !== "undefined" && durationMs > 0) {
      window.setTimeout(() => {
        get().dismissToast(id);
      }, durationMs);
    }
    return id;
  },
  dismissToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export function notify(
  message: string,
  opts?: { detail?: string; tone?: ToastItem["tone"]; undoLabel?: string; onUndo?: () => void }
) {
  useToastStore.getState().pushToast({ message, ...opts });
}
