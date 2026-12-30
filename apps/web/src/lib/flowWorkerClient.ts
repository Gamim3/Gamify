/**
 * Ephemeral client for `flowWorker.ts`.
 *
 * - Spawns the Web Worker lazily on demand.
 * - Caches nothing permanently.
 * - Terminates the worker automatically after 15 seconds of idle (`0 MiB` resting heap).
 * - Falls back cleanly to direct in-thread calls in test/SSR environments without `Worker`.
 */

import type { Track } from "../types/music";
import type { SmartQueueMode } from "./smartQueueEngine";
import {
  buildFlowQueueBatch,
  type FlowQueueOptions,
} from "./smartQueueFlowEngine";
import {
  generateTunableRadio,
  type RadioResult,
  type RadioTuning,
  type TunableRadioFlowOptions,
} from "./radioEngine";
import { generateDailyMixes, type DailyMixCardData } from "./dailyMixEngine";
import type { FlowWorkerRequest, FlowWorkerResponse } from "./flowWorker";

const IDLE_TERMINATE_MS = 15_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

let activeWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();

function canUseWebWorker(): boolean {
  return typeof Worker !== "undefined" && typeof window !== "undefined";
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTerminate(): void {
  clearIdleTimer();
  if (!activeWorker || pending.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0 && activeWorker) {
      terminateFlowWorker();
    }
  }, IDLE_TERMINATE_MS);
}

export function terminateFlowWorker(): void {
  clearIdleTimer();
  if (activeWorker) {
    try {
      activeWorker.terminate();
    } catch {
      // ignore terminate errors
    }
    activeWorker = null;
  }
  if (pending.size > 0) {
    const err = new Error("Flow worker terminated");
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  }
}

function ensureWorker(): Worker | null {
  if (!canUseWebWorker()) return null;
  if (activeWorker) {
    clearIdleTimer();
    return activeWorker;
  }
  try {
    const worker = new Worker(new URL("./flowWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (ev: MessageEvent<FlowWorkerResponse>) => {
      const msg = ev.data;
      if (!msg || typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || "Flow worker error"));
      }
      scheduleIdleTerminate();
    };
    worker.onerror = (ev: ErrorEvent) => {
      const err = new Error(ev.message || "Flow worker crashed");
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
      terminateFlowWorker();
    };
    activeWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

function dispatchToWorker<T>(req: FlowWorkerRequest): Promise<T> {
  const worker = ensureWorker();
  if (!worker) {
    return Promise.reject(new Error("Web Worker unavailable"));
  }
  clearIdleTimer();
  return new Promise<T>((resolve, reject) => {
    pending.set(req.id, {
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    try {
      worker.postMessage(req);
    } catch (err) {
      pending.delete(req.id);
      scheduleIdleTerminate();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function buildFlowQueueBatchInWorker(
  seed: Track | null,
  catalog: Track[],
  existingQueue: Track[],
  relatedTracks: Track[],
  mode: SmartQueueMode = "balanced",
  count = 12,
  options: FlowQueueOptions = {}
): Promise<Track[]> {
  if (!canUseWebWorker()) {
    return buildFlowQueueBatch(seed, catalog, existingQueue, relatedTracks, mode, count, options);
  }
  const id = nextRequestId++;
  try {
    return await dispatchToWorker<Track[]>({
      id,
      op: "buildFlowQueueBatch",
      seed,
      catalog,
      existingQueue,
      relatedTracks,
      mode,
      count,
      options,
    });
  } catch {
    return buildFlowQueueBatch(seed, catalog, existingQueue, relatedTracks, mode, count, options);
  }
}

export async function generateTunableRadioInWorker(
  seed: Track,
  tuning: RadioTuning,
  catalog: Track[],
  companionUrl?: string,
  companionConnected?: boolean,
  authHeaders?: Record<string, string>,
  extraSonicMatches: Track[] = [],
  flowOptions?: TunableRadioFlowOptions
): Promise<RadioResult> {
  if (!canUseWebWorker()) {
    return generateTunableRadio(
      seed,
      tuning,
      catalog,
      companionUrl,
      companionConnected,
      authHeaders,
      extraSonicMatches,
      flowOptions
    );
  }
  const id = nextRequestId++;
  try {
    return await dispatchToWorker<RadioResult>({
      id,
      op: "generateTunableRadio",
      seed,
      tuning,
      catalog,
      companionUrl,
      companionConnected,
      authHeaders,
      extraSonicMatches,
      flowOptions,
    });
  } catch {
    return generateTunableRadio(
      seed,
      tuning,
      catalog,
      companionUrl,
      companionConnected,
      authHeaders,
      extraSonicMatches,
      flowOptions
    );
  }
}

export async function generateDailyMixesInWorker(
  tracks: Track[],
  options?: { now?: Date; salt?: number; preUsedTrackIds?: Set<string> }
): Promise<DailyMixCardData[]> {
  if (!canUseWebWorker()) {
    return generateDailyMixes(tracks, options);
  }
  const id = nextRequestId++;
  try {
    return await dispatchToWorker<DailyMixCardData[]>({
      id,
      op: "generateDailyMixes",
      tracks,
      options: options
        ? {
            nowMs: options.now?.getTime(),
            salt: options.salt,
            preUsedTrackIds: options.preUsedTrackIds ? [...options.preUsedTrackIds] : undefined,
          }
        : undefined,
    });
  } catch {
    return generateDailyMixes(tracks, options);
  }
}
