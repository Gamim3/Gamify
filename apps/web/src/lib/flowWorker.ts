/**
 * Ephemeral Web Worker hosting the 100% unmodified Gamify Flow Engine
 * (`smartQueueFlowEngine.ts`, `radioEngine.ts`, `dailyMixEngine.ts`).
 *
 * Spawned lazily by `flowWorkerClient.ts` on demand and terminated after 15s
 * of idle so resting renderer/worker heap stays at 0 MiB.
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

export type FlowWorkerRequest =
  | {
      id: number;
      op: "buildFlowQueueBatch";
      seed: Track | null;
      catalog: Track[];
      existingQueue: Track[];
      relatedTracks: Track[];
      mode?: SmartQueueMode;
      count?: number;
      options?: FlowQueueOptions;
    }
  | {
      id: number;
      op: "generateTunableRadio";
      seed: Track;
      tuning: RadioTuning;
      catalog: Track[];
      companionUrl?: string;
      companionConnected?: boolean;
      authHeaders?: Record<string, string>;
      extraSonicMatches?: Track[];
      flowOptions?: TunableRadioFlowOptions;
    }
  | {
      id: number;
      op: "generateDailyMixes";
      tracks: Track[];
      options?: { nowMs?: number; salt?: number; preUsedTrackIds?: string[] };
    };

export type FlowWorkerResponse =
  | { id: number; ok: true; op: "buildFlowQueueBatch"; result: Track[] }
  | { id: number; ok: true; op: "generateTunableRadio"; result: RadioResult }
  | { id: number; ok: true; op: "generateDailyMixes"; result: DailyMixCardData[] }
  | { id: number; ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<FlowWorkerRequest>) => void) | null;
  postMessage: (msg: FlowWorkerResponse) => void;
};

workerScope.onmessage = (ev: MessageEvent<FlowWorkerRequest>) => {
  const req = ev.data;
  if (!req || typeof req.id !== "number") return;

  void (async () => {
    try {
      switch (req.op) {
        case "buildFlowQueueBatch": {
          const result = buildFlowQueueBatch(
            req.seed,
            req.catalog,
            req.existingQueue,
            req.relatedTracks,
            req.mode ?? "balanced",
            req.count ?? 12,
            req.options ?? {}
          );
          workerScope.postMessage({ id: req.id, ok: true, op: "buildFlowQueueBatch", result });
          return;
        }
        case "generateTunableRadio": {
          const result = await generateTunableRadio(
            req.seed,
            req.tuning,
            req.catalog,
            req.companionUrl,
            req.companionConnected,
            req.authHeaders,
            req.extraSonicMatches ?? [],
            req.flowOptions
          );
          workerScope.postMessage({ id: req.id, ok: true, op: "generateTunableRadio", result });
          return;
        }
        case "generateDailyMixes": {
          const result = generateDailyMixes(req.tracks, {
            now: typeof req.options?.nowMs === "number" ? new Date(req.options.nowMs) : undefined,
            salt: req.options?.salt,
            preUsedTrackIds: req.options?.preUsedTrackIds
              ? new Set(req.options.preUsedTrackIds)
              : undefined,
          });
          workerScope.postMessage({ id: req.id, ok: true, op: "generateDailyMixes", result });
          return;
        }
      }
    } catch (err) {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
};
