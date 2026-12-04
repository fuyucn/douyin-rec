/**
 * upos-target.ts — the in-process UPOS transport as an UploadTarget (plans/049 stage 2).
 *
 * Bilibili has two transports. Stage 1a wrapped the first one (an external biliup child process).
 * This file wraps the second: preupload -> chunk PUTs -> complete -> member web submit, all in
 * process. The protocol itself is owned by @drec/zero-upload; nothing is re-implemented here — the
 * file only maps contract input to protocol calls and protocol outcome to proof.
 *
 * Why it exists: a zero-disk live upload has no readable file, so the biliup target cannot serve it.
 * UploadFile.source carries the bytes (memory buffer in zero-disk mode), while path stays a name
 * used for the UPOS file name and the part title.
 *
 * Hard rules carried over from the protocol layer (both are irreversible when wrong):
 *   - watermark off + copyright self are not configurable through this target;
 *   - private is the default and only an explicit public policy overrides it;
 *   - a submit whose outcome we cannot read is unknown (hand to a human), never a retry.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  appendStudioPart,
  complete,
  findArchiveByTitle,
  lookupArchive,
  preupload,
  submitStudio,
  uploadChunks,
  UposRateLimited,
  type PreuploadResult,
  type StudioArchive,
  type StudioInput,
  type SubmitResult,
  type UposPart,
} from "@drec/zero-upload";
import {
  isAppendAmbiguous,
  isPlainNoBv,
  isUploadRateLimited,
  type AppendPartsInput,
  type AppendPartsResult,
  type ArchiveInfo,
  type CreateArchiveInput,
  type CreateArchiveResult,
  type PublishStreamedInput,
  type PublishStreamedResult,
  type CredentialRef,
  type UploadErrorClass,
  type UploadFile,
  type UploadTarget,
} from "@drec/core";
import { DEFAULT_TID, TITLE_MAX_LENGTH } from "./biliup-target.js";
import { accountKeyFor, cookieLocator } from "./credential.js";
import { deliverNativePart } from "./native-part-delivery.js";

/** Registered id for the in-process transport. Distinct from the biliup target: same platform,
 * different wire protocol, and the queue stores this id in its checkpoint. */
export const UPOS_TARGET_ID = "bilibili-upos";

/** UPOS line (upcdn). Same default as the live pump; overridable for tests and manual runs. */
export const UPOS_DEFAULT_LINE = "txa";

export interface UposTargetDeps {
  now?: () => number;
  /** Fake network for tests; forwarded to every protocol call. */
  fetchImpl?: typeof fetch;
  /** Credential seams (same semantics as the biliup target). */
  env?: (key: string) => string | undefined;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string | null;
  /** File size seam: tests never create multi-MB files. */
  statSize?: (path: string) => number;
  /** Chunk reader seam for on-disk files: (path, start, length) -> bytes. */
  readSlice?: (path: string, start: number, length: number) => Uint8Array;
  log?: (msg: string) => void;
  /** Override the upcdn line (default UPOS_DEFAULT_LINE). */
  line?: string;
}

function messageOf(err: unknown): string {
  return String((err as Error)?.message ?? err);
}

/** Read an exact byte range from a file without loading the whole recording into memory. */
function defaultReadSlice(path: string, start: number, length: number): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const got = readSync(fd, buf, 0, length, start);
    return got === length ? buf : buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function archiveInfoOf(ref: ArchiveInfo["ref"], a: StudioArchive): ArchiveInfo {
  return {
    ref,
    title: a.title,
    // The view endpoint reports the archive's own flag: keep it instead of guessing.
    visibility: a.private ? "private" : "public",
    partCount: a.videos.length,
    parts: a.videos.map((v, i) => ({ index: i + 1, name: v.filename, ...(v.title ? { title: v.title } : {}) })),
  };
}

export function createUposTarget(deps: UposTargetDeps = {}): UploadTarget {
  const env = deps.env ?? ((k: string) => process.env[k]);
  const exists = deps.exists ?? existsSync;
  const readText = deps.readText ?? ((p: string) => (exists(p) ? readFileSync(p, "utf-8") : null));
  const statSize = deps.statSize ?? ((p: string) => statSync(p).size);
  const readSlice = deps.readSlice ?? defaultReadSlice;
  const log = deps.log ?? (() => {});
  const line = deps.line ?? UPOS_DEFAULT_LINE;
  const fetchImpl = deps.fetchImpl;

  const credPath = (cred: CredentialRef): string => cred.locator;

  /** Declared part size. UPOS preupload needs the number before any byte moves. */
  function sizeOf(file: UploadFile): number {
    const size = file.source?.size ?? file.size ?? statSize(file.path);
    if (!Number.isFinite(size) || size <= 0) throw new Error("part size unknown or zero: " + basename(file.path));
    return size;
  }

  /**
   * Upload one part and return the UPOS stem Studio needs.
   *
   * Every failure here happens **before** any submission: chunk PUTs and complete only move
   * bytes. That is why the caller can safely retry them; the submit is the irreversible step and
   * is handled separately.
   */
  async function uploadPart(file: UploadFile, cookiesPath: string, control?: {
    signal: AbortSignal; assertCurrent: () => void; fetchImpl: typeof fetch;
  }): Promise<{
    video: StudioInput["videos"][number]; transferSha256: string; transferredBytes: number;
  }> {
    const totalSize = sizeOf(file);
    control?.assertCurrent();
    const chunkHashes = new Map<number, { digest: string; length: number }>();
    const wire = control?.fetchImpl ?? fetchImpl ?? fetch;
    const checkedFetch: typeof fetch = async (request, init) => {
      control?.signal.throwIfAborted();
      control?.assertCurrent();
      if (control && init?.method === "PUT") {
        const url = new URL(request instanceof Request ? request.url : String(request));
        const index = Number(url.searchParams.get("chunk"));
        const expected = chunkHashes.get(index);
        const bytes = init.body instanceof ArrayBuffer ? new Uint8Array(init.body)
          : ArrayBuffer.isView(init.body) ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength) : null;
        if (!bytes || !expected || bytes.byteLength !== expected.length
          || createHash("sha256").update(bytes).digest("hex") !== expected.digest) throw new Error("Transfer retry bytes do not match the sealed chunk");
      }
      return wire(request, init);
    };
    const fileName = basename(file.path) || "part";
    const session: PreuploadResult = await preupload({
      cookiesPath,
      fileName,
      totalSize,
      line,
      fetchImpl: checkedFetch,
      ...(control ? { signal: control.signal } : {}),
    });
    const chunkSize = session.bucket.chunkSize;
    if (chunkSize <= 0 || (control && !Number.isSafeInteger(chunkSize))) throw new Error("preupload returned no usable chunk_size");
    const transferHash = createHash("sha256");
    const firstChunkHashes = new Map<number, string>();
    let uniqueBytes = 0;
    let nextIndex = 0;
    const readChunk = async (i: number, size: number): Promise<Uint8Array> => {
      control?.assertCurrent();
      const source = file.source
        ? await file.source.readChunk(i, size)
        : readSlice(file.path, i * chunkSize, size);
      const bytes = Buffer.from(source);
      control?.assertCurrent();
      if (control && (size !== Math.min(chunkSize, totalSize - i * chunkSize) || bytes.length !== size)) throw new Error("Sealed transfer chunk coverage changed");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const first = firstChunkHashes.get(i);
      if (first !== undefined) {
        if (first !== digest) throw new Error("upload source changed while retrying a transfer chunk");
      } else {
        if (i !== nextIndex++) throw new Error("Transfer chunk order is not contiguous");
        firstChunkHashes.set(i, digest);
        chunkHashes.set(i, { digest, length: bytes.length });
        uniqueBytes += bytes.length;
        transferHash.update(bytes);
      }
      return bytes;
    };
    const parts: UposPart[] = await uploadChunks({
      session,
      totalSize,
      readChunk,
      retries: 3,
      fetchImpl: checkedFetch,
      ...(control ? { signal: control.signal } : {}),
    });
    if (control && (uniqueBytes !== totalSize || parts.length !== Math.ceil(totalSize / chunkSize)
      || parts.some((part, offset) => part.partNumber !== offset + 1))) throw new Error("Sealed transfer coverage is incomplete");
    control?.assertCurrent();
    const done = await complete({ session, parts, fetchImpl: checkedFetch, ...(control ? { signal: control.signal } : {}) });
    if (!done.ok || !done.stem) {
      throw new Error("UPOS complete failed: " + JSON.stringify(done.raw).slice(-300));
    }
    log("[upos] part uploaded " + fileName + " (" + done.stem + ", " + parts.length + " chunks)");
    return {
      video: { filename: done.stem, ...(file.title ? { title: file.title } : {}) },
      transferSha256: transferHash.digest("hex"),
      transferredBytes: uniqueBytes,
    };
  }

  /** Any submit response we cannot read is unknown: the archive may exist, retrying duplicates it. */
  function submitFailure(res: SubmitResult, what: string): Error {
    // The message carries the raw body so classifyError can still see the rate-limit codes.
    return new Error(what + " rejected: " + JSON.stringify(res.raw).slice(0, 300));
  }

  /**
   * Errors that happen after (or while) a request is on the wire.
   *
   * A create that dies here is NOT provably "not submitted": the POST may have reached the server
   * and built the archive while the response was lost. Retrying it is exactly how a second
   * archive gets created next to the first one, so it must surface as proof "unknown" and go to a
   * human instead of through the driver's transient retry (plans/049 §8.5).
   *
   * Shared with `classifyError` so the two lists cannot drift: a transport failure is judged by
   * whether it happened before or after an irreversible submit, never by which function raised it.
   */
  function isTransport(err: unknown): boolean {
    return TRANSPORT_RE.test(messageOf(err));
  }

  /**
   * Everything that means "the wire, not the server, decided the outcome".
   */
  const TRANSPORT_RE = /econnreset|etimedout|timeout|timed out|connection reset|socket hang up|unexpected eof|fetch failed|aborted|network/i;

  /**
   * Which submit responses are safe to retry is decided per call site: a rate-limit body throws so
   * the driver cools, every other non-ok body is unknown (the request may have landed). No proof
   * here is built from a guessed code list.
   */
  return {
    id: UPOS_TARGET_ID,
    platformIds: ["bilibili"],
    // Group append is biliup's argv shape; UPOS appends one part per edit call, by construction.
    capabilities: { appendGranularity: "single", seasons: false, streamPublish: true, acceptedStreamPrefix: true },

    deliverPart: input => deliverNativePart(input, {
      fetchImpl: fetchImpl ?? fetch, now: deps.now ?? Date.now,
      transfer: (file, control) => uploadPart(file, input.cred.locator, control),
    }),

    resolveCredential({ dataRoot, explicitPath }): CredentialRef {
      const locator = cookieLocator(
        UPOS_TARGET_ID,
        { dataRoot, ...(explicitPath ? { explicitPath } : {}) },
        { env, exists },
      );
      return { targetId: UPOS_TARGET_ID, locator };
    },

    accountKey(cred: CredentialRef): string {
      return accountKeyFor(UPOS_TARGET_ID, cred.locator, { readText });
    },

    hardPolicy() {
      return { visibility: "private", watermark: false, copyright: "self" };
    },

    defaults() {
      return { tid: DEFAULT_TID, tags: [], titleMaxLength: TITLE_MAX_LENGTH, maxParts: null };
    },

    async create(input: CreateArchiveInput): Promise<CreateArchiveResult> {
      if (input.proofOnly) return { proof: "unknown", ref: null };
      const cookiesPath = credPath(input.cred);
      const videos: StudioInput["videos"] = [];
      for (const file of input.files) videos.push((await uploadPart(file, cookiesPath)).video);
      let res: SubmitResult;
      try {
        res = await submitStudio({
          cookiesPath,
          title: input.title,
          tid: input.tid ?? DEFAULT_TID,
          tag: (input.tags ?? []).join(","),
          ...(input.desc ? { desc: input.desc } : {}),
          private: input.policy.visibility !== "public",
          videos,
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      } catch (e) {
        // The POST may already have built the archive; classifying a transport error as transient
        // made the driver POST the create again. Unknown, never retried (same rule as the streamed
        // publish below).
        if (isTransport(e)) return { proof: "unknown", ref: null };
        throw e;
      }
      if (!res.ok) {
        // Only a rate limit provably did not create the archive. Any other rejection body may
        // merely *mention* timeout; classifying it as transient made the driver POST the create
        // again and could build a second archive. Stop and hand it to a human.
        if (!isUploadRateLimited(JSON.stringify(res.raw))) return { proof: "unknown", ref: null };
        throw submitFailure(res, "create");
      }
      // ok but no bvid: the archive exists and we cannot name it. Never retry, never guess.
      if (!res.bvid) return { proof: "unknown", ref: null };
      return { proof: "created", ref: { targetId: UPOS_TARGET_ID, id: res.bvid } };
    },

    async append(input: AppendPartsInput): Promise<AppendPartsResult> {
      if (input.proofOnly) return { proof: "unknown", ref: input.ref };
      const cookiesPath = credPath(input.cred);
      let appended = 0;
      let allAlreadyObserved = true;
      for (const file of input.files) {
        const { video } = await uploadPart(file, cookiesPath);
        let res: SubmitResult;
        try {
          res = await appendStudioPart({
            cookiesPath,
            bvid: input.ref.id,
            video,
            ...(fetchImpl ? { fetchImpl } : {}),
          });
        } catch {
          // The edit request may have reached the server. With a part already appended in this
          // batch the archive state is unreadable either way: hand both cases to a human.
          return { proof: "unknown" };
        }
        if (!res.ok) {
          // A rejected edit did not take effect, but a previous file in this batch may have landed.
          if (appended > 0) return { proof: "unknown" };
          // Only a rate limit is safe to retry after a cooldown; any other rejection (even one
          // whose text mentions timeout) is not provably "not submitted". Legacy stops here.
          if (!isUploadRateLimited(JSON.stringify(res.raw))) return { proof: "unknown" };
          throw submitFailure(res, "append");
        }
        if (res.raw.idempotent !== true) allAlreadyObserved = false;
        appended++;
      }
      return { proof: allAlreadyObserved ? "observed" : "accepted" };
    },

    /**
     * Publish metadata for bytes the streaming transport already uploaded (plans/049 stage 2b-2b).
     *
     * live-pump already runs preupload -> chunks -> complete while the part is still recording, so
     * there is nothing left to transfer here. Mapping proof is the same as create/append: an
     * unreadable submit is unknown, a rate limit throws so the driver can cool and retry, and a
     * create response we cannot prove did not land is unknown rather than a guessed retry.
     */
    async publishStreamed(input: PublishStreamedInput): Promise<PublishStreamedResult> {
      const cookiesPath = credPath(input.cred);
      const video: StudioInput["videos"][number] = {
        filename: input.name,
        ...(input.title ? { title: input.title } : {}),
      };
      if (!input.ref) {
        const archive = input.archive;
        if (!archive) throw new Error("publishStreamed: archive metadata is required to create");
        let res: SubmitResult;
        try {
          res = await submitStudio({
            cookiesPath,
            title: archive.title,
            tid: archive.tid ?? DEFAULT_TID,
            tag: (archive.tags ?? []).join(","),
            ...(archive.desc ? { desc: archive.desc } : {}),
            private: (archive.policy?.visibility ?? "private") !== "public",
            videos: [video],
            ...(fetchImpl ? { fetchImpl } : {}),
          });
        } catch (e) {
          // The request may already have created the archive; a retry would create a second one.
          if (isTransport(e)) return { proof: "unknown", ref: null };
          throw e;
        }
        if (!res.ok) {
          // A rate limit provably did not create the archive and is the only rejection the
          // legacy path retries (after a cooldown). Any other non-ok body — a validation error,
          // an HTTP error page, or a body whose text merely mentions "timeout" — cannot prove
          // that the POST did not land. Matching that text as transient retried the create five
          // times, which is how a second archive is born. Report unknown and stop instead.
          const body = JSON.stringify(res.raw);
          if (isUploadRateLimited(body)) throw submitFailure(res, "create");
          return { proof: "unknown", ref: null };
        }
        if (!res.bvid) return { proof: "unknown", ref: null };
        return { proof: "created", ref: { targetId: UPOS_TARGET_ID, id: res.bvid } };
      }
      let res: SubmitResult;
      try {
        res = await appendStudioPart({
          cookiesPath,
          bvid: input.ref.id,
          video,
          ...(input.mustContain !== undefined ? { mustContain: input.mustContain } : {}),
          ...(input.acceptedPrefix !== undefined ? { acceptedPrefix: input.acceptedPrefix } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        });
      } catch (e) {
        // A transport failure during the edit may still have applied it (the legacy path stops
        // here and leaves the intent pending). A lost read is also not provably an untouched
        // archive. Either way: unknown, never a blind POST retry.
        if (isAppendAmbiguous(e) || isPlainNoBv(e) || isTransport(e)) return { proof: "unknown", ref: null };
        throw e;
      }
      if (!res.ok) {
        // The classifier predicates read a message. Handing them the wrapper object made
        // String(res) "[object Object]", so every code (601/21540/...) silently missed and a
        // rate-limited edit looked like a plain rejection. Serialize the raw body instead.
        const body = JSON.stringify(res.raw);
        // A rate limit provably did not take effect and is the one rejection we may retry: keep
        // the raw body so classification cools the account like the legacy path.
        if (isUploadRateLimited(body)) throw submitFailure(res, "append");
        // Everything else — including a recognised validation rejection — stops here. The legacy
        // path never retried a non-rate-limited rejection; retrying a 21001 five times only
        // submits an invalid payload again, and an unknown body may already have applied.
        return { proof: "unknown", ref: null };
      }
      return { proof: res.raw.idempotent === true ? "confirmed" : "accepted", ref: input.ref };
    },

    async inspect({ ref, cred }): Promise<ArchiveInfo | null> {
      const r = await lookupArchive({
        cookiesPath: credPath(cred),
        bvid: ref.id,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      if (!r.ok || !r.archive) return null;
      if (r.archive.bvid !== ref.id) return null;
      return archiveInfoOf(ref, r.archive);
    },

    async findRecent({ cred, title }): Promise<ArchiveInfo | "none" | "unknown"> {
      const r = await findArchiveByTitle({
        cookiesPath: credPath(cred),
        title,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      // A read that never succeeded stays unknown: only a real empty listing may allow a new archive.
      if (r.searched === false) return "unknown";
      if (r.matches === 0) return "none";
      if (r.matches > 1 || !r.archive) return "unknown";
      const ref = { targetId: UPOS_TARGET_ID, id: r.archive.bvid ?? String(r.archive.aid) };
      return archiveInfoOf(ref, r.archive);
    },

    classifyError(err: unknown): UploadErrorClass {
      const msg = messageOf(err);
      // Ambiguity first: a rate-limited hint suggests retry later, but retrying an ambiguous
      // submit is exactly how duplicate parts and duplicate archives get created.
      if (isAppendAmbiguous(err) || isPlainNoBv(err)) return { kind: "ambiguous", reason: msg };
      if (err instanceof UposRateLimited || isUploadRateLimited(err)) return { kind: "rate-limited" };
      // A transport error during a pre-submit step (preupload/chunk PUT) is retryable: no archive
      // exists yet, so a retry cannot duplicate one. Submit-path transport errors never reach this
      // classifier — their call sites map them to proof unknown first.
      if (TRANSPORT_RE.test(msg)) return { kind: "transient", reason: msg };
      return { kind: "permanent", reason: msg };
    },
  };
}

