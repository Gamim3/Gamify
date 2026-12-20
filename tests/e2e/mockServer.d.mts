import type { MockServerHandle } from "./harness.ts";

export interface StartMockServerOptions {
  host?: string;
  navidromePort?: number;
  companionPort?: number;
  splitPorts?: boolean;
  stressTracks?: number;
  audioDurationSec?: number;
  ingestStepMs?: number;
  users?: Record<string, string>;
  allowedUploadUsers?: string[] | null;
}

export function startMockServer(options?: StartMockServerOptions): Promise<MockServerHandle>;
