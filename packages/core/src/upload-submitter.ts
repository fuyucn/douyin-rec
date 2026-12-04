/**
 * upload-submitter.ts - the seam a streaming runner uses to hand a finished part to an upload
 * target (plans/049 stage 2b).
 *
 * It lives in core (rank 0) because @drec/zero-upload (rank 0.35) has to accept it while it may
 * not depend on @drec/upload-runtime (rank 0.5). The assembly layer builds the implementation
 * from a target and a driver and injects it; runners keep their own streaming state and only
 * borrow the decision rules.
 *
 * Credentials are deliberately absent: the implementation is already bound to one account, so a
 * runner cannot switch accounts between parts.
 */
import type { ArchiveRef, StreamedArchivePrefix, UploadPolicy } from "./upload-target.js";

export interface SubmitArchiveMeta {
  title: string;
  tid?: number;
  tags?: string[];
  desc?: string;
  policy?: UploadPolicy;
}

export interface SubmissionAccountIdentity {
  targetId: string;
  accountHash: string;
}

export interface PartSubmitter {
  accountIdentity?(): SubmissionAccountIdentity;
  /** Create the archive, or reuse the one findRecent proves already exists. Bytes are not sent. */
  ensureStreamedArchive(req: {
    account?: SubmissionAccountIdentity;
    archive: SubmitArchiveMeta;
    name: string;
    title?: string;
    expectedDurationSec?: number;
    /**
     * Skip the title-based dedupe before creating. Set on the FIRST part of a fresh broadcast: the
     * legacy path never dedupes a create either (it only searches by title during crash recovery),
     * and reusing an older same-title archive would attach this broadcast's parts to it.
     */
    skipFindRecent?: boolean;
    /** Hard-stop: once aborted, no new attempt is made and no further irreversible request fires. */
    signal?: AbortSignal;
  }): Promise<{ ref: ArchiveRef; reused: boolean; partProof?: "accepted" | "observed" }>;
  /** Publish one part whose bytes the runner already uploaded. Bytes are not sent. */
  appendStreamedPart(req: {
    account?: SubmissionAccountIdentity;
    ref: ArchiveRef;
    mustContain?: readonly string[];
    acceptedPrefix?: StreamedArchivePrefix;
    name: string;
    title?: string;
    size?: number;
    /** Hard-stop: once aborted, no new attempt is made and no further irreversible request fires. */
    signal?: AbortSignal;
  }): Promise<{ confirmed: number[]; accepted: number[] }>;
  /** Persist positive observation for the same exact archive and frozen target-native part key. */
  observeStreamedPart(req: { ref: ArchiveRef; name: string; account?: SubmissionAccountIdentity }): void;
  verify(req: { ref: ArchiveRef; expectedParts: number | null; account?: SubmissionAccountIdentity }):
    Promise<{ ok: boolean; observedParts: number | null }>;
}
