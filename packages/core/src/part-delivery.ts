import { createHash } from "node:crypto";
import type {
  ArchiveRef, CredentialRef, UploadFile, UploadTarget,
} from "./upload-target.js";
import type { SubmitArchiveMeta } from "./upload-submitter.js";
import type {
  ObservedPartReceipt, PartReceipt, PartReceiptPort, PreparedPartReceipt,
  QueuedPartReceipt, SubmittedPartReceipt, PartSubject, PartMemberMetadata,
} from "./part-receipt.js";

export interface ArchiveWriteFence {
  readonly ref: ArchiveRef | null;
  readonly requiredPredecessors: readonly string[];
  readonly prefixHash: string;
  readonly members: ReadonlyArray<PartMemberMetadata & { readonly nativePartKey: string }>;

  readonly predecessorRevisions: ReadonlyArray<Readonly<{ jobId: string; revision: number }>>;
}

export function archivePrefixHash(parts: ReadonlyArray<Readonly<{
  subject: PartSubject; nativePartKey: string; ref: ArchiveRef; member: PartMemberMetadata; transferSha256: string;
}>>): string {
  const identities = parts.map(({ subject, nativePartKey, ref, member, transferSha256 }) => {
    const { origin, account, source } = subject;
    return [subject.jobId, subject.index,
      origin.kind === "hub"
        ? [origin.kind, origin.nodeId, origin.orderKey, origin.planGeneration, origin.journalGeneration]
        : [origin.kind, origin.orderKey, origin.generation],
      [account.targetId, account.accountHash],
      [source.path, source.root, source.rootDev, source.rootIno, source.ctimeMs,
        source.fp.dev, source.fp.ino, source.fp.size, source.fp.mtimeMs],
      nativePartKey, transferSha256, [ref.targetId, ref.id], [member.title, member.description]];
  });
  return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
}

interface DeliveryBase {
  readonly cred: CredentialRef;
  readonly checkpoint: PartReceiptPort;
  readonly signal: AbortSignal;

  readonly assertOwner: () => void;
  /** Job process log sink; receives the platform's raw failure text before it is summarized away. */
  readonly log?: (message: string) => void;
}

export type DeliverPartInput =
  | DeliveryBase & {
    readonly mode: "submit";
    readonly receipt: QueuedPartReceipt | PreparedPartReceipt;
    readonly file: UploadFile;
    readonly archive: SubmitArchiveMeta;
    readonly fence: ArchiveWriteFence;
  }
  | DeliveryBase & {
    readonly mode: "observe";
    readonly receipt: SubmittedPartReceipt;

    readonly file?: never;
    readonly archive?: never;
    readonly fence?: never;
  };

export type DeliverPartResult =
  | { readonly kind: "awaiting-observation"; readonly receipt: SubmittedPartReceipt }
  | { readonly kind: "observed"; readonly receipt: ObservedPartReceipt }
  | {
    readonly kind: "deferred-before-submit";
    readonly receipt: PreparedPartReceipt;
    readonly reason: "unsafe-archive-write";

    readonly nextAt: number;
  }
  | { readonly kind: "hold"; readonly receipt: PartReceipt; readonly reason: string };

export interface QualifiedPartTarget extends UploadTarget {
  deliverPart?(input: DeliverPartInput): Promise<DeliverPartResult>;
}
