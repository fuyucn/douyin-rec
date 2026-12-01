import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PART_KINDS, jobIdOf,
  type ObservationPolicy, type PartReceipt, type PartReceiptPort, type ProcessContext,
  type ProcessJob, type ReceiptTransition, type SubmittedPartReceipt,
} from "@drec/core";
import { ProcQueueStore } from "@drec/proc-queue";
import { createUposTarget, UPOS_TARGET_ID } from "@drec/bilibili-upload";
import { readLivePumpAccountIdentity, type StudioVideo } from "@drec/zero-upload";

export const nativeBv = "BV" + "1NativeTest1";
export const nativePolicy: ObservationPolicy = { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] };
export const nativeBytes = Buffer.from("abcdefghij");
export const nativeDigest = createHash("sha256").update(nativeBytes).digest("hex");
export const nativeArchive = { targetId: UPOS_TARGET_ID, id: nativeBv };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

export function nativeFixture(policy: ObservationPolicy | null = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-receipt-")));
  const cookies = join(root, "cookies.json");
  const dbPath = join(root, "drec.db");
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const owner = "native-owner";
  const stores: ProcQueueStore[] = [];
  const setAccount = (id = "42") => writeFileSync(cookies, JSON.stringify({ cookies: [
    { name: "DedeUserID", value: id }, { name: "SESSDATA", value: "fixture-session" }, { name: "bili_jct", value: "fixture-csrf" },
  ] }));
  setAccount();
  const open = () => {
    const store = new ProcQueueStore(dbPath, { now });
    stores.push(store);
    return store;
  };
  const store = open();
  store.acquireLease(PART_KINDS.upload, owner, { pid: process.pid, leaseMs: 3_600_000 });
  const enrolled = (index = 1, order = "native-order"): ProcessJob => {
    const file = join(root, order + "-" + index + ".ts");
    writeFileSync(file, nativeBytes);
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const source = statSync(file), directory = statSync(root);
    const origin = { kind: "local" as const, orderKey: order, generation: 1 };
    const logicalKey = order + ":part:" + index;
    const job: ProcessJob = {
      jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), logicalKey, generation: 1, kind: PART_KINDS.upload,
      inputs: [file], replaceInputs: false, owner: {}, createdAt: now(), orderKey: order, seq: index,
      params: { cookies, title: "Native archive", tid: 21, tag: "fixture", partReceiptVersion: 1,
        partWorkflow: "whole-order", partOrigin: origin, observationPolicy: policy,
        ctx: { v: 1, orderKey: order, index, file, fp: { size: source.size, mtimeMs: source.mtimeMs } } },
    };
    const result = store.enqueue(job, { allowedRoots: [root], partReceipt: { policy, subject: {
      jobId: job.jobId, index, origin, account: readLivePumpAccountIdentity(cookies, UPOS_TARGET_ID),
      source: { path: file, root, rootDev: directory.dev, rootIno: directory.ino, ctimeMs: source.ctimeMs,
        fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } },
    } } });
    if (!result.partReceipt) throw new Error(result.error ?? "Fixture enrollment failed");
    return job;
  };
  const receiptOf = (job: ProcessJob, database = store): PartReceipt => {
    const read = database.readPartReceipt(job.jobId);
    if (read.kind !== "qualified") throw new Error("Fixture receipt missing");
    return read.receipt;
  };
  const claim = (job: ProcessJob, database = store) => {
    if (!database.claim({ kinds: [PART_KINDS.upload], owner, accept: row => row.jobId === job.jobId }))
      throw new Error("Fixture job did not claim");
  };
  const portFor = (job: ProcessJob, database = store, before?: (change: ReceiptTransition) => void): PartReceiptPort => {
    let revision = receiptOf(job, database).revision;
    const attempts = database.get(job.jobId)!.attempts;
    const current = () => database.assertPartReceiptCurrent(job.jobId, { owner, attempts, expectedRevision: revision });
    return {
      current,
      assertCurrent: expected => { if (expected !== revision) throw new Error("Stale fixture callback"); current(); },
      commit: (expected, change) => {
        if (expected !== revision) throw new Error("Stale fixture transition");
        before?.(change);
        const next = database.checkpointPartReceipt(job.jobId, { owner, attempts, expectedRevision: revision }, change);
        revision = next.revision;
        return next;
      },
    };
  };
  const net = {
    calls: [] as Array<{ url: string; method: string; body?: Record<string, unknown>; bytes?: Buffer }>,
    visible: [] as StudioVideo[],
    viewOverride: undefined as (() => Response) | undefined,
    preuploadOverride: undefined as (() => Response) | undefined,
    metadataOverride: undefined as (() => Response) | undefined,
    chunkOverride: undefined as ((bytes: Uint8Array) => Response) | undefined,
    onMetadata: undefined as (() => void) | undefined,
    transfers: 0,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const transferred = init?.body instanceof ArrayBuffer ? new Uint8Array(init.body)
      : init?.body instanceof Uint8Array ? init.body : undefined;
    net.calls.push({ url, method, ...(body ? { body } : {}), ...(transferred ? { bytes: Buffer.from(transferred) } : {}) });
    if (url.includes("/preupload")) {
      net.transfers++;
      return net.preuploadOverride?.() ?? json({ OK: 1, chunk_size: 4, auth: "fixture-auth", endpoint: "//upos.example", biz_id: 90001,
        upos_uri: "upos://fixture/native-" + net.transfers + ".ts" });
    }
    if (new URL(url).searchParams.has("uploads")) return json({ upload_id: "fixture-upload" });
    if (method === "PUT") return net.chunkOverride?.(transferred!) ?? json({ OK: 1 });
    if (url.includes("biz_id=")) return json({ OK: 1, key: "fixture/native-" + net.transfers + ".ts" });
    if (url.includes("archive/view")) return net.viewOverride?.() ?? json({ code: 0, data: {
      archive: { aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21, tag: "fixture", desc: "", mid: 42, is_only_self: 1 },
      videos: net.visible,
    } });
    if (url.includes("/x/vu/web/")) {
      net.onMetadata?.();
      return net.metadataOverride?.() ?? json({ code: 0, data: { aid: 90001, bvid: nativeBv } });
    }
    throw new Error("Unexpected fixture endpoint");
  };
  const target = createUposTarget({ fetchImpl, now });
  const submit = (job: ProcessJob, port = portFor(job)) => {
    const receipt = port.current();
    if (receipt.stage !== "queued" && receipt.stage !== "prepared") throw new Error("Fixture submit requires fresh receipt");
    return target.deliverPart!({ mode: "submit", receipt, checkpoint: port, signal: new AbortController().signal,
      assertOwner: () => {}, cred: { targetId: UPOS_TARGET_ID, locator: cookies },
      file: { path: job.inputs[0]!, title: "Part " + job.seq }, archive: { title: "Native archive", tid: 21, tags: ["fixture"] },
      fence: store.writeFenceForPart(job.jobId)!,
    });
  };
  const observe = (job: ProcessJob, port = portFor(job)) => target.deliverPart!({ mode: "observe",
    receipt: port.current() as SubmittedPartReceipt, checkpoint: port, signal: new AbortController().signal,
    assertOwner: () => {}, cred: { targetId: UPOS_TARGET_ID, locator: cookies },
  });
  const settle = (job: ProcessJob) => store.settlePartExecution(job.jobId, {
    owner, attempts: store.get(job.jobId)!.attempts, expectedRevision: receiptOf(job).revision,
  });
  const context = (job: ProcessJob, port = portFor(job)): ProcessContext => ({
    signal: new AbortController().signal, assertLease: () => {}, markProgress: () => {}, log: () => {}, alert: () => {},
    partDelivery: port, partWriteFence: store.writeFenceForPart(job.jobId)!,
  });
  return { root, cookies, dbPath, clock, now, owner, store, open, enrolled, receiptOf, claim, portFor, net, target, fetchImpl,
    submit, observe, settle, context, setAccount,
    cleanup: () => { for (const database of stores) database.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
