import type { ArchiveRef } from "./upload-target.js";
import type { SubmissionAccountIdentity } from "./upload-submitter.js";

export interface LiveDailyDraftBinding {
  platform: string;
  roomSlug: string;
  account: SubmissionAccountIdentity;
  owner: string;
  timeZone: string;
  sessionId: string;
  startMs: number;
}

export interface LiveDailyDraftPart {
  localPartId: number;
  nativeKey: string;
  title: string;
  desc?: string;
}

export interface LiveDailyDraftOperation {
  opId: string;
  sessionId: string;
  expectedRevision: number;
  part: LiveDailyDraftPart;
}

export interface LiveDailyDraftReceipt extends LiveDailyDraftOperation {
  ref: ArchiveRef;
  proof: "accepted" | "observed";
}

export interface LiveDailyDraftSnapshot {
  dayKey: string;
  date: string;
  binding: LiveDailyDraftBinding;
  revision: number;
  ref?: ArchiveRef;
  activeOpId?: string;
  prefix: LiveDailyDraftReceipt[];
}

export type LiveDailyDraftClaim = {
  action: "publish" | "recover" | "accepted";
  snapshot: LiveDailyDraftSnapshot;
};

export interface LiveDailyDraftLedger {
  bind(input: LiveDailyDraftBinding): LiveDailyDraftSnapshot;
  get(sessionId: string): LiveDailyDraftSnapshot | undefined;
  getOperation(sessionId: string, opId: string): LiveDailyDraftOperation | undefined;
  beginPublication(operation: LiveDailyDraftOperation): LiveDailyDraftClaim;
  commitAccepted(operation: LiveDailyDraftOperation, ref: ArchiveRef): LiveDailyDraftSnapshot;
  recordObserved(operation: LiveDailyDraftOperation, ref: ArchiveRef): LiveDailyDraftSnapshot;
}
