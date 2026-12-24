import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { decodePartReceipt, PART_KINDS, type SubmittedPartReceipt } from "@drec/core";
import { createUposTarget, makeUploadPartProcessor, UPOS_TARGET_ID } from "@drec/bilibili-upload";
import { lookupArchive, UposRateLimited } from "@drec/zero-upload";
import { nativeArchive, nativeBv, nativeBytes, nativeDigest, nativeFixture, nativePolicy } from "./native-part-fixture.js";

const fixtures: ReturnType<typeof nativeFixture>[] = [];
const fixture = (policy: typeof nativePolicy | null = null) => {
  const value = nativeFixture(policy);
  fixtures.push(value);
  return value;
};
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });
const posts = (value: ReturnType<typeof nativeFixture>) => value.net.calls.filter(call => call.url.includes("/x/vu/web/"));
const gets = (value: ReturnType<typeof nativeFixture>) => value.net.calls.filter(call => call.url.includes("archive/view"));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe("qualified native delivery through the real same-row receipt store", () => {
  it("keeps legacy archive reads permissive without granting the same incomplete view strict replacement authority", async () => {
    const value = fixture();
    value.net.viewOverride = () => json({ code: 0, data: {
      archive: { aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21 }, videos: [],
    } });
    const input = { cookiesPath: value.cookies, bvid: nativeBv, fetchImpl: value.fetchImpl };
    expect((await lookupArchive(input)).ok).toBe(true);
    expect((await lookupArchive({ ...input, strict: true })).ok).toBe(false);
    expect(posts(value)).toEqual([]);
  });
  it("retains the queued enrollment discriminator on reopen and rejects same-inode/size/restored-mtime rewrite before first transfer", async () => {
    const value = fixture(), job = value.enrolled();
    const original = value.receiptOf(job), before = statSync(job.inputs[0]!);
    expect(original.subject.source.ctimeMs).toBe(before.ctimeMs);
    writeFileSync(job.inputs[0]!, "0123456789");
    utimesSync(job.inputs[0]!, before.atimeMs / 1000, before.mtimeMs / 1000);
    const changed = statSync(job.inputs[0]!);
    expect({ ino: changed.ino, size: changed.size, mtimeMs: changed.mtimeMs })
      .toEqual({ ino: before.ino, size: before.size, mtimeMs: before.mtimeMs });
    expect(changed.ctimeMs).not.toBe(before.ctimeMs);
    const reopened = value.open();
    expect(value.receiptOf(job, reopened)).toEqual(original);
    value.claim(job, reopened);
    expect((await value.submit(job, value.portFor(job, reopened))).kind).toBe("hold");
    expect(value.net.calls).toEqual([]);
    expect(value.receiptOf(job, reopened)).toEqual(original);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("HOLDs unusable strict archive metadata case=case before edit (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["is_only_self", undefined], ["is_only_self", null], ["is_only_self", false], ["is_only_self", 2],
    ["is_only_self", "private"], ["is_only_self", {}], ["desc", undefined], ["desc", null], ["desc", 12],
    ["tag", undefined], ["tag", null], ["tag", ["tag"]],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (field, invalid) => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first); await value.submit(first); value.settle(first); value.claim(next);
    value.net.viewOverride = () => json({ code: 0, data: { archive: {
      aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21, tag: "preserved-tag", desc: "preserved-description",
      is_only_self: 1, [field as string]: invalid,
    }, videos: [{ filename: "native-1", title: "Part 1" }] } });
    expect((await value.submit(next)).kind).toBe("hold");
    expect(posts(value)).toHaveLength(1);
    expect(value.receiptOf(next).stage).toBe("prepared");
    expect(existsSync(next.inputs[0]!)).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("preserves recognized visibility case and explicit archive description/tags (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([0, 1, "0", "1"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async visibility => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first); await value.submit(first); value.settle(first); value.claim(next);
    value.net.viewOverride = () => json({ code: 0, data: { archive: {
      aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21,
      tag: visibility === 0 ? "kept-tag" : "", desc: visibility === 0 ? "kept-description" : "", is_only_self: visibility,
    }, videos: [{ filename: "native-1", title: "Part 1" }] } });
    await value.submit(next);
    expect(posts(value)[1]!.body).toMatchObject({ is_only_self: Number(visibility),
      tag: visibility === 0 ? "kept-tag" : "", desc: visibility === 0 ? "kept-description" : "" });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("binds the exact completion stem and unique transferred bytes before durable intent and metadata POST", async () => {
    const value = fixture(), job = value.enrolled();
    value.claim(job);
    value.net.onMetadata = () => expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "intent" },
      nativePartKey: "native-1", transferSha256: nativeDigest, transferredBytes: nativeBytes.length,
      member: { title: "Part 1", description: "" } });
    expect((await value.submit(job)).kind).toBe("awaiting-observation");
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "accepted", ref: nativeArchive },
      observation: { state: "held" }, policy: null });
    expect(Buffer.concat(value.net.calls.flatMap(call => call.bytes ? [call.bytes] : []))).toEqual(nativeBytes);
    expect(posts(value)[0]!.body).toMatchObject({ videos: [{ filename: "native-1", title: "Part 1", desc: "" }],
      copyright: 1, watermark: { state: 0 }, is_only_self: 1 });
    expect(gets(value)).toHaveLength(0);
    value.settle(job);
    expect(value.store.get(job.jobId)?.state).toBe("reconciling");
    expect(value.store.list({ kind: "cleanup-part" })).toEqual([]);
    expect(readFileSync(job.inputs[0]!)).toEqual(nativeBytes);
  });

  it("hashes retried PUT bytes once rather than counting the same chunk twice", async () => {
    const value = fixture(), job = value.enrolled();
    value.claim(job);
    let attempts = 0;
    value.net.chunkOverride = () => ++attempts === 1 ? json({}, 503) : json({ OK: 1 });
    await value.submit(job);
    const puts = value.net.calls.filter(call => call.method === "PUT");
    expect(puts).toHaveLength(4);
    expect(puts[0]!.bytes).toEqual(puts[1]!.bytes);
    expect(value.receiptOf(job)).toMatchObject({ transferredBytes: nativeBytes.length, transferSha256: nativeDigest });
    expect(posts(value)).toHaveLength(1);
  });

  it("makes zero metadata POSTs when the case checkpoint fails (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["prepared", "intent"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async failure => {
    const value = fixture(), job = value.enrolled();
    value.claim(job);
    const port = value.portFor(job, value.store, change => { if (change.kind === failure) throw new Error("Injected checkpoint failure"); });
    await expect(value.submit(job, port)).rejects.toThrow("Injected checkpoint failure");
    expect(posts(value)).toHaveLength(0);
    expect(value.receiptOf(job).stage).toBe(failure === "prepared" ? "queued" : "prepared");
    expect(existsSync(job.inputs[0]!)).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains durable intent after lost acceptance-write ACK and never repeats create on reopen", async () => {
    const value = fixture(nativePolicy), job = value.enrolled();
    value.claim(job);
    const port = value.portFor(job, value.store, change => { if (change.kind === "accepted") throw new Error("Injected acceptance write failure"); });
    await expect(value.submit(job, port)).rejects.toThrow("Injected acceptance write failure");
    expect(posts(value)).toHaveLength(1);
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "intent" }, intent: { archive: null } });
    value.settle(job);
    const reopened = value.open();
    const result = await value.observe(job, value.portFor(job, reopened));
    expect(result).toMatchObject({ kind: "hold", reason: expect.stringContaining("No exact archive reference") });
    expect(posts(value)).toHaveLength(1);
    expect(gets(value)).toHaveLength(0);
    expect(value.net.transfers).toBe(1);
    expect(value.receiptOf(job, reopened)).toMatchObject({ observation: { state: "held" } });
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("keeps a lost P1 create response unknown and never discovers by title or count", async () => {
    const value = fixture(nativePolicy), job = value.enrolled();
    value.claim(job);
    value.net.metadataOverride = () => { throw new TypeError("Simulated lost metadata response"); };
    await value.submit(job);
    value.settle(job);
    expect(value.receiptOf(job)).toMatchObject({ submission: { state: "unknown" } });
    expect((await value.observe(job)).kind).toBe("hold");
    expect(value.net.calls.some(call => call.url.includes("/x/web/archives"))).toBe(false);
    expect(gets(value)).toHaveLength(0);
    expect(posts(value)).toHaveLength(1);
  });

  it("hands the platform's raw failure to the job log with secrets redacted", async () => {
    for (const [override, raw] of [
      [() => json({ code: -101, message: "账号未登录", access_token: "S3CRETtoken" }), "账号未登录"],
      [() => { throw new TypeError("Simulated lost metadata response, SESSDATA=S3CRETsess"); }, "Simulated lost metadata response"],
    ] as const) {
      const value = fixture(nativePolicy), job = value.enrolled(), lines: string[] = [];
      value.claim(job);
      value.net.metadataOverride = override;
      await makeUploadPartProcessor({ targetFor: () => value.target, localCookies: () => value.cookies })
        .run({ ...job, params: { ...job.params, partReceiptVersion: 1, partWorkflow: "rolling",
          observationPolicy: nativePolicy, partOrigin: value.receiptOf(job).subject.origin } },
        { ...value.context(job), log: line => lines.push(line) });
      expect(lines.join("\n")).toContain(raw);
      expect(lines.join("\n")).not.toContain("S3CRET");
    }
  });

  it("makes zero metadata POSTs when durable intent is written but its local ACK is lost", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job);
    const original = value.portFor(job);
    const port = { ...original, commit: ((revision, change) => {
      const saved = original.commit(revision, change);
      if (change.kind === "intent") throw new Error("Lost durable intent ACK");
      return saved;
    }) satisfies typeof original.commit };
    await expect(value.submit(job, port)).rejects.toThrow("Lost durable intent ACK");
    expect(posts(value)).toHaveLength(0);
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "intent" } });
    value.settle(job);
    expect((await value.observe(job, value.portFor(job, value.open()))).kind).toBe("hold");
    expect(posts(value)).toHaveLength(0);
    expect(value.net.transfers).toBe(1);
  });

  it("recovers durable acceptance after a lost local ACK without replaying metadata", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job);
    const original = value.portFor(job);
    const port = { ...original, commit: ((revision, change) => {
      const saved = original.commit(revision, change);
      if (change.kind === "accepted") throw new Error("Lost durable acceptance ACK");
      return saved;
    }) satisfies typeof original.commit };
    await expect(value.submit(job, port)).rejects.toThrow("Lost durable acceptance ACK");
    value.settle(job);
    value.net.visible = [{ filename: "native-1", title: "Part 1" }];
    expect((await value.observe(job, value.portFor(job, value.open()))).kind).toBe("observed");
    expect(posts(value)).toHaveLength(1);
    expect(value.net.transfers).toBe(1);
  });

  it("resumes ref-known case with only GET, never transfer or metadata replay (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["intent", "accepted", "unknown"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async state => {
    const value = fixture(nativePolicy), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first); await value.submit(first); value.settle(first); value.claim(next);
    if (state === "unknown") value.net.metadataOverride = () => { throw new TypeError("Lost edit response"); };
    const port = value.portFor(next, value.store, change => {
      if (state === "intent" && change.kind === "accepted") throw new Error("Lost accepted write");
    });
    if (state === "intent") await expect(value.submit(next, port)).rejects.toThrow("Lost accepted write");
    else await value.submit(next, port);
    value.settle(next);
    value.net.visible = [{ filename: "native-1", title: "Part 1" }, { filename: "native-2", title: "Part 2" }];
    const before = value.net.calls.length;
    expect((await value.observe(next, value.portFor(next, value.open()))).kind).toBe("observed");
    expect(value.net.calls.slice(before).map(call => call.method)).toEqual(["GET"]);
    expect(posts(value)).toHaveLength(2);
    expect(value.net.transfers).toBe(2);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("continues an immutable accepted prefix while GET visibility is empty, without asserting observation", async () => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first);
    await value.submit(first);
    value.settle(first);
    value.claim(next);
    await value.submit(next);
    expect(posts(value)).toHaveLength(2);
    expect(posts(value)[1]!.url).toContain("/edit");
    expect(posts(value)[1]!.body?.videos).toEqual([
      { filename: "native-1", title: "Part 1", desc: "" }, { filename: "native-2", title: "Part 2", desc: "" },
    ]);
    expect(gets(value)).toHaveLength(1);
    expect(value.receiptOf(first)).toMatchObject({ submission: { state: "accepted" }, observation: { state: "held" } });
    expect(value.receiptOf(next)).toMatchObject({ submission: { state: "accepted" }, observation: { state: "held" } });
    expect(existsSync(first.inputs[0]!)).toBe(true);
    expect(existsSync(next.inputs[0]!)).toBe(true);
  });

  it("holds case remote replacement state with zero edit POST (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["foreign", "duplicate", "wrong-title", "wrong-description", "wrong-account", "wrong-archive", "malformed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async conflict => {
      const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
      value.claim(first); await value.submit(first); value.settle(first); value.claim(next);
      const own = { filename: "native-1", title: "Part 1", desc: "" };
      value.net.visible = conflict === "foreign" ? [own, { filename: "external-native", title: "Other" }]
        : conflict === "duplicate" ? [own, own]
        : conflict === "wrong-title" ? [{ ...own, title: "Changed" }]
        : conflict === "wrong-description" ? [{ ...own, desc: "Changed" }] : [own];
      if (conflict === "wrong-account" || conflict === "wrong-archive" || conflict === "malformed")
        value.net.viewOverride = () => json({ code: 0, data: { archive: {
          aid: 90001, bvid: conflict === "wrong-archive" ? "DifferentArchive" : nativeBv,
          title: "Native archive", tid: 21, tag: "fixture", desc: "", is_only_self: 1, mid: conflict === "wrong-account" ? 99 : 42,
        }, videos: conflict === "malformed" ? "not-a-list" : value.net.visible } });
      expect((await value.submit(next)).kind).toBe("hold");
      expect(posts(value)).toHaveLength(1);
      expect(value.receiptOf(next).stage).toBe("prepared");
      expect(existsSync(next.inputs[0]!)).toBe(true);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rechecks the account immediately before metadata dispatch rather than trusting the cookie path", async () => {
    const value = fixture(), job = value.enrolled();
    value.claim(job);
    const port = value.portFor(job, value.store, change => { if (change.kind === "intent") value.setAccount("99"); });
    await value.submit(job, port);
    expect(posts(value)).toHaveLength(0);
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "unknown" } });
  });

  it("holds substituted source/account before any transfer", async () => {
    for (const change of ["source", "account"]) {
      const value = fixture(), job = value.enrolled(); value.claim(job);
      if (change === "source") writeFileSync(job.inputs[0]!, "replacement-source"); else value.setAccount("99");
      expect((await value.submit(job)).kind).toBe("hold");
      expect(value.net.calls).toEqual([]);
    }
  });

  it("rejects source mutation during the transfer before complete or metadata submission", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    value.net.chunkOverride = () => {
      writeFileSync(job.inputs[0]!, "0123456789");
      utimesSync(job.inputs[0]!, 1_700_000_000, 1_700_000_000);
      return json({ OK: 1 });
    };
    await expect(value.submit(job)).rejects.toThrow(/source changed/);
    expect(value.receiptOf(job).stage).toBe("queued");
    expect(posts(value)).toHaveLength(0);
    expect(value.net.calls.some(call => call.url.includes("biz_id="))).toBe(false);
  });

  it("holds prepared bytes changed with identical size/inode/restored mtime instead of submitting them", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const port = value.portFor(job);
    port.commit(port.current().revision, { kind: "prepared", nativePartKey: "native-1", transferSha256: nativeDigest,
      transferredBytes: nativeBytes.length, member: { title: "Part 1", description: "" } });
    const before = statSync(job.inputs[0]!);
    writeFileSync(job.inputs[0]!, "0123456789");
    utimesSync(job.inputs[0]!, before.atimeMs / 1000, before.mtimeMs / 1000);
    expect(statSync(job.inputs[0]!).mtimeMs).toBe(before.mtimeMs);
    expect(statSync(job.inputs[0]!).ino).toBe(before.ino);
    expect((await value.submit(job)).kind).toBe("hold");
    expect(value.net.calls).toEqual([]);
  });

  it("makes the intent CAS reject a prefix changed after the preflight read", async () => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first); await value.submit(first); value.settle(first); value.claim(next);
    const port = value.portFor(next, value.store, change => {
      if (change.kind !== "intent") return;
      const previous = value.receiptOf(first);
      if (previous.stage !== "submitted") throw new Error("Missing accepted prefix");
      const database = new DatabaseSync(value.dbPath);
      try { database.prepare("UPDATE proc_jobs SET partReceipt=? WHERE jobId=?").run(
        JSON.stringify({ ...previous, member: { ...previous.member, title: "Changed after read" } }), first.jobId); }
      finally { database.close(); }
    });
    await expect(value.submit(next, port)).rejects.toThrow(/predecessor fence changed/);
    expect(posts(value)).toHaveLength(1);
    expect(value.receiptOf(next).stage).toBe("prepared");
  });

  it("rejects short transfer coverage before complete or metadata submission", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const target = createUposTarget({ now: value.now, fetchImpl: value.fetchImpl, readSlice: () => new Uint8Array(1) });
    const receipt = value.receiptOf(job);
    if (receipt.stage !== "queued") throw new Error("Expected fresh fixture");
    await expect(target.deliverPart!({ mode: "submit", receipt, checkpoint: value.portFor(job), signal: new AbortController().signal,
      assertOwner: () => {}, cred: { targetId: UPOS_TARGET_ID, locator: value.cookies }, file: { path: job.inputs[0]! },
      archive: { title: "Native archive" }, fence: value.store.writeFenceForPart(job.jobId)!,
    })).rejects.toThrow(/coverage changed/);
    expect(value.net.calls.filter(call => call.url.includes("biz_id="))).toHaveLength(0);
    expect(posts(value)).toHaveLength(0);
  });

  it("rejects a stale checkpoint callback without making any network call", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const old = value.portFor(job), active = value.portFor(job);
    const receipt = old.current();
    if (receipt.stage !== "queued") throw new Error("Expected fresh fixture");
    active.commit(active.current().revision, { kind: "prepared", nativePartKey: "reserved-native", transferredBytes: nativeBytes.length,
      transferSha256: nativeDigest, member: { title: "Part 1", description: "" } });
    await expect(value.target.deliverPart!({ mode: "submit", receipt, checkpoint: old, signal: new AbortController().signal,
      assertOwner: () => {}, cred: { targetId: UPOS_TARGET_ID, locator: value.cookies }, file: { path: job.inputs[0]! },
      archive: { title: "Native archive" }, fence: value.store.writeFenceForPart(job.jobId)!,
    })).rejects.toThrow(/stale/i);
    expect(value.net.calls).toEqual([]);
  });

  it("does not turn an HTTP failure with a success-shaped body into accepted proof", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    value.net.metadataOverride = () => json({ code: 0, data: { aid: 90001, bvid: nativeBv } }, 503);
    await value.submit(job);
    expect(value.receiptOf(job)).toMatchObject({ submission: { state: "unknown" } });
    expect(posts(value)).toHaveLength(1);
  });

  it("rolls a pre-submit rate limit back to prepared and retries without transferring twice", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    value.net.metadataOverride = () => json({ code: 601, message: "upload rate limit" });
    await expect(value.submit(job)).rejects.toBeInstanceOf(UposRateLimited);
    expect(value.receiptOf(job)).toMatchObject({ stage: "prepared" });
    expect(value.receiptOf(job)).not.toHaveProperty("submission");
    value.net.metadataOverride = undefined;
    expect((await value.submit(job)).kind).toBe("awaiting-observation");
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "accepted", ref: nativeArchive } });
    expect(posts(value)).toHaveLength(2);
    expect(value.net.transfers).toBe(1);
  });

  it("keeps legacy create/append callers compatible with the transfer envelope", async () => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    const cred = { targetId: UPOS_TARGET_ID, locator: value.cookies };
    const policy = value.target.hardPolicy();
    expect(await value.target.create({ cred, title: "Native archive", files: [{ path: first.inputs[0]!, title: "Part 1" }], policy }))
      .toMatchObject({ proof: "created", ref: nativeArchive });
    value.net.visible = [{ filename: "native-1", title: "Part 1" }];
    expect(await value.target.append({ cred, ref: nativeArchive, files: [{ path: next.inputs[0]!, title: "Part 2" }], policy }))
      .toMatchObject({ proof: "accepted" });
    expect(posts(value)[0]!.body?.videos).toEqual([{ filename: "native-1", title: "Part 1", desc: "" }]);
    expect(posts(value)[1]!.body?.videos).toEqual([
      { filename: "native-1", title: "Part 1", desc: "" }, { filename: "native-2", title: "Part 2", desc: "" },
    ]);
    expect(value.receiptOf(first).stage).toBe("queued");
  });
});

describe("GET-only native member observation", () => {
  it("never auto-observes explicit null policy or promotes acceptance to completion", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
    value.net.visible = [{ filename: "native-1", title: "Part 1" }];
    expect((await value.observe(job)).kind).toBe("awaiting-observation");
    expect(gets(value)).toHaveLength(0);
    expect(value.store.get(job.jobId)?.state).toBe("reconciling");
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "held", accounting: { attempts: 0 } } });
  });

  it("reserves selected observation before a fresh authenticated GET and proves only its own exact member", async () => {
    const value = fixture(nativePolicy), first = value.enrolled(), next = value.enrolled(2);
    value.claim(first); await value.submit(first); value.settle(first);
    value.claim(next); await value.submit(next); value.settle(next);
    value.net.visible = [{ filename: "native-1", title: "Part 1" }, { filename: "native-2", title: "Part 2" }];
    const before = value.net.calls.length;
    expect((await value.observe(first)).kind).toBe("observed");
    expect(value.net.calls.slice(before).map(call => call.method)).toEqual(["GET"]);
    expect(value.receiptOf(first)).toMatchObject({ observation: { state: "observed", nativePartKey: "native-1",
      ref: nativeArchive, basis: "authenticated-member-view", accounting: { attempts: 1, activeDeadlineAt: null } } });
    expect(value.receiptOf(next)).toMatchObject({ observation: { state: "pending" } });
    expect(value.net.transfers).toBe(2);
    expect(posts(value)).toHaveLength(2);
    expect(existsSync(first.inputs[0]!)).toBe(true);
    expect(value.store.list({ kind: "cleanup-part" })).toEqual([]);
  });

  it("keeps a missing own member unresolved and uses a later GET without retransfer or POST", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
    expect((await value.observe(job)).kind).toBe("awaiting-observation");
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "pending", accounting: { attempts: 1 } } });
    value.net.visible = [{ filename: "native-1", title: "Part 1" }];
    expect((await value.observe(job, value.portFor(job, value.open()))).kind).toBe("observed");
    expect(posts(value)).toHaveLength(1);
    expect(value.net.transfers).toBe(1);
    expect(value.receiptOf(job)).toMatchObject({ observation: { accounting: { attempts: 2 } } });
  });

  it("does not observe case responses or infer proof from part count (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["duplicate", "malformed", "wrong-key", "wrong-title", "wrong-archive", "wrong-account"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async conflict => {
      const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
      const own = { filename: "native-1", title: "Part 1" };
      value.net.viewOverride = () => json({ code: 0, data: { archive: {
        aid: 90001, bvid: conflict === "wrong-archive" ? "OtherArchive" : nativeBv,
        title: "Native archive", tid: 21, tag: "fixture", desc: "", is_only_self: 1, mid: conflict === "wrong-account" ? 99 : 42,
      }, videos: conflict === "malformed" ? [{}] : conflict === "duplicate" ? [own, own]
        : [{ ...own, filename: conflict === "wrong-key" ? "unrelated-native" : own.filename,
          title: conflict === "wrong-title" ? "Changed title" : own.title }] } });
      expect((await value.observe(job)).kind).not.toBe("observed");
      expect((value.receiptOf(job) as SubmittedPartReceipt).observation.state).not.toBe("observed");
      expect(posts(value)).toHaveLength(1);
      expect(existsSync(job.inputs[0]!)).toBe(true);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not adopt an unqualified account after a same-path cookie replacement", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
    value.setAccount("99");
    expect((await value.observe(job)).kind).toBe("hold");
    expect(gets(value)).toHaveLength(0);
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "held" } });
  });

  it("charges each fallback GET and stops before an unselected extra attempt", async () => {
    const value = fixture({ ...nativePolicy, maxAttempts: 1 }), job = value.enrolled();
    value.claim(job); await value.submit(job); value.settle(job);
    value.net.viewOverride = () => { throw new Error("Simulated transport loss"); };
    expect((await value.observe(job)).kind).toBe("awaiting-observation");
    expect(gets(value)).toHaveLength(1);
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "held", accounting: { attempts: 1, exhausted: true } } });
    expect(posts(value)).toHaveLength(1);
  });

  it("rejects a late response without resetting the persisted active budget", async () => {
    const value = fixture({ ...nativePolicy, maxActiveMs: 60_000 }), job = value.enrolled();
    value.claim(job); await value.submit(job); value.settle(job);
    value.net.viewOverride = () => {
      value.clock.now += 60_001;
      return json({ code: 0, data: { archive: { aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21, tag: "fixture", desc: "", is_only_self: 1 },
        videos: [{ filename: "native-1", title: "Part 1" }] } });
    };
    expect((await value.observe(job)).kind).toBe("awaiting-observation");
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "held", accounting: { attempts: 1, consumedActiveMs: 60_000, exhausted: true } } });
    expect(decodePartReceipt(value.receiptOf(job)).kind).toBe("qualified");
  });

  it("cannot commit a late GET after the queue owner is fenced", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
    value.net.viewOverride = () => {
      value.store.releaseLease(PART_KINDS.upload, value.owner);
      return json({ code: 0, data: { archive: { aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21, tag: "fixture", desc: "", is_only_self: 1 },
        videos: [{ filename: "native-1", title: "Part 1" }] } });
    };
    await expect(value.observe(job)).rejects.toThrow(/stale|lease/i);
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "pending", accounting: { attempts: 1 } } });
    expect(posts(value)).toHaveLength(1);
    expect(value.net.transfers).toBe(1);
  });

  it("conservatively exhausts the active reservation if the clock moves backward during GET", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job); await value.submit(job); value.settle(job);
    value.net.viewOverride = () => {
      value.clock.now--;
      return json({ code: 0, data: { archive: { aid: 90001, bvid: nativeBv, title: "Native archive", tid: 21, tag: "fixture", desc: "", is_only_self: 1 },
        videos: [{ filename: "native-1", title: "Part 1" }] } });
    };
    expect((await value.observe(job)).kind).toBe("awaiting-observation");
    expect(value.receiptOf(job)).toMatchObject({ observation: { state: "held", accounting: {
      attempts: 1, consumedActiveMs: nativePolicy.maxActiveMs, exhausted: true,
    } } });
    expect(posts(value)).toHaveLength(1);
  });
});
