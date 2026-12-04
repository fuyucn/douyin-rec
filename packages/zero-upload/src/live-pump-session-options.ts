import type { PartSubmitter, LivePumpReporter } from "@drec/core";
import type { DtsGap } from "@drec/post-process";
import type { SubmitGate } from "./live-pump-legacy-publication.js";
import type { LivePumpObservationPolicy } from "./live-pump-state.js";
import type { LivePumpTransferProof } from "./live-pump-transfer-proof.js";
export interface LivePumpSessionOpts {
  cookiesPath: string;
  room: string;
  liveSessionId?: string;
  spoolDir: string;
  title: string;
  tid: number;
  tag: string;
  desc?: string;
  private?: boolean;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  cleanupConfirmedSpool?: boolean;
  sleep?: (ms: number) => Promise<void>;
  submitter?: PartSubmitter;
  submitterTargetId?: string;
  requireAccountBinding?: boolean;
  qualifiedDelivery?: boolean;
  rateLimitBaseMs?: number;
  rateLimitAttempts?: number;
  line?: string;
  onChunk?: (streamedBytes: number, chunksDone: number) => void;
  probeDuration?: (path: string) => Promise<number>;
  scanDtsGap?: (path: string) => Promise<DtsGap | null | undefined>;
  seasonSectionId?: number;
  reporter?: LivePumpReporter;
  onAlert?: (message: string) => void;
  submitGate?: SubmitGate;
  observationPolicy?: LivePumpObservationPolicy;
  observationNow?: () => number;
}
export type SpoolResubmitResult = PartSubmitResult & {
  held?: boolean;
};
export type PartSubmitInput = {
  transferProof?: LivePumpTransferProof;
  index: number;
  spoolPath: string;
  stem: string;
  title: string;
  bytes: number;
  durationSec: number;
};
export type PartSubmitResult = {
  ok: boolean;
  disposition?: "accepted-pending" | "predecessor-held";
  observationHeld?: true;
  bvid?: string;
  aid?: number;
  error?: string;
  needsManual?: boolean;
  retryable?: boolean;
};
