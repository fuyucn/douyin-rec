/**
 * issue #429 返工:清理失败的记账 / 告警 / 复位口径(单点 helper + cleanupSourcesShared + finalizeOnly)。
 * 删哪些文件的判定不在此测(见 survivors-cleanup.test.ts);这里只验「失败是否被看见、是否收敛」。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobAbortedError, type NotifyEvent } from "@drec/core";
import { SyncLedger } from "./ledger.js";
import {
  cleanupSourcesShared, clearCleanFailure, finalizeOnly, recordCleanFailure,
  type PipelineCfg, type PipelineDeps,
} from "./pipeline.js";
import type { Transport } from "./transport.js";
import { SshTransport } from "./transport-ssh.js";

const K = "douyin:r1:2026-01-01";
let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const alerts = (ev: NotifyEvent[]): NotifyEvent[] => ev.filter((e) => e.kind === "error" && e.stage === "清理");

describe("recordCleanFailure / clearCleanFailure", () => {
  it("首次失败记 failed 并告警;再次失败(补跑)不重复告警、attempts 原样保留", () => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    const ev: NotifyEvent[] = [];
    const rec = () => recordCleanFailure({ ledger: l, streamKey: K, node: "clean_stage", error: "x", notify: (e) => ev.push(e), log: () => {} });
    rec();
    l.syncNodeState(K, "clean_stage", "failed", { error: "x", attempts: 2 });
    rec();
    expect(l.getNodeState(K, "clean_stage")).toMatchObject({ state: "failed", attempts: 2 });
    expect(alerts(ev)).toHaveLength(1);
  });

  it("用户停止(abort)→ 不记 failed、不告警", () => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    const ev: NotifyEvent[] = []; const logs: string[] = [];
    recordCleanFailure({ ledger: l, streamKey: K, node: "clean_stage", error: "x", cause: new JobAbortedError(), notify: (e) => ev.push(e), log: (m) => logs.push(m) });
    expect(l.getNodeState(K, "clean_stage")).toBeNull();
    expect(ev).toHaveLength(0);
    expect(logs.join()).toContain("用户停止");
  });

  it("clear:仅把 failed 复位 done(attempts 清零);无旧行不造行", () => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    clearCleanFailure(l, K, "clean_stage");
    expect(l.getNodeState(K, "clean_stage")).toBeNull();
    l.syncNodeState(K, "clean_stage", "failed", { error: "x", attempts: 3 });
    clearCleanFailure(l, K, "clean_stage");
    expect(l.getNodeState(K, "clean_stage")).toMatchObject({ state: "done", error: null, attempts: 0 });
  });
});

describe("cleanupSourcesShared:失败记账 + 无可删/开关关 → 复位", () => {
  const mk = (cleanupFn: Transport["cleanup"]) => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    const t = { id: "n1", cleanup: cleanupFn } as unknown as Transport;
    const ev: NotifyEvent[] = [];
    const run = (cleanup: Parameters<typeof cleanupSourcesShared>[0]["cleanup"], extra: { stagePulledSources?: string[]; rmStage?: (p: string[]) => Promise<void> } = {}) =>
      cleanupSourcesShared({
        streamKey: K, ledger: l, transports: new Map([["n1", t]]),
        members: [{ workerId: "n1", rec: { tsFiles: ["/r/a.ts"] } }],
        cleanup, rmStage: extra.rmStage ?? (async () => {}), stagePulledSources: extra.stagePulledSources,
        log: () => {}, notify: (e) => ev.push(e),
      });
    return { l, ev, run };
  };

  it("transport 失败 → clean_source failed + 告警一次;二次失败不再告警", async () => {
    const { l, ev, run } = mk(async () => { throw new Error("只读"); });
    expect((await run({ sourceAfterDone: true })).ok).toBe(false);
    expect((await run({ sourceAfterDone: true })).ok).toBe(false);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("failed");
    expect(alerts(ev)).toHaveLength(1);
  });

  it("transport 抛 abort → 不记 failed、不告警(outcome 仍 ok=false,不会被当成已删净)", async () => {
    const { l, ev, run } = mk(async () => { throw new JobAbortedError(); });
    expect((await run({ sourceAfterDone: true })).ok).toBe(false);
    expect(l.getNodeState(K, "clean_source")).toBeNull();
    expect(ev).toHaveLength(0);
  });

  it("成功 → 旧 failed 的 clean_source 复位 done", async () => {
    const { l, run } = mk(async () => {});
    l.syncNodeState(K, "clean_source", "failed", { error: "旧", attempts: 2 });
    expect((await run({ sourceAfterDone: true })).ok).toBe(true);
    expect(l.getNodeState(K, "clean_source")).toMatchObject({ state: "done", attempts: 0 });
  });

  it("开关已关(sourceAfterDone / stageSourceAfterMerge 关)→ 旧 failed 行复位 done,不能无限补跑", async () => {
    const { l, run } = mk(async () => {});
    l.syncNodeState(K, "clean_source", "failed", { error: "旧" });
    l.syncNodeState(K, "clean_stage_src", "failed", { error: "旧" });
    await run({ sourceAfterDone: false, stageSourceAfterMerge: false }, { stagePulledSources: ["/s/a.ts"] });
    expect(l.getNodeState(K, "clean_source")?.state).toBe("done");
    expect(l.getNodeState(K, "clean_stage_src")?.state).toBe("done");
  });

  it("clean_stage_src:rmStage 失败 → failed + 告警;成功 → 复位 done", async () => {
    const { l, ev, run } = mk(async () => {});
    const cfg = { stageSourceAfterMerge: true };
    await run(cfg, { stagePulledSources: ["/s/a.ts"], rmStage: async () => { throw new Error("busy"); } });
    expect(l.getNodeState(K, "clean_stage_src")?.state).toBe("failed");
    expect(alerts(ev)).toHaveLength(1);
    await run(cfg, { stagePulledSources: ["/s/a.ts"] });
    expect(l.getNodeState(K, "clean_stage_src")?.state).toBe("done");
  });

  it("an empty staged-source selection resets an eligible stage failure without deleting XML", async () => {
    dir = mkdtempSync(join(tmpdir(), "cv-empty-"));
    const xml = join(dir, "a.xml"); writeFileSync(xml, "retained XML");
    const { l: ledger, ev, run } = mk(async () => {});
    const rmStage = vi.fn(async (_paths: string[]) => {});
    try {
      ledger.syncNodeState(K, "clean_stage_src", "failed", { error: "old failure", attempts: 2 });
      expect(await run({ stageSourceAfterMerge: true }, { stagePulledSources: [], rmStage })).toEqual({ ok: true, failed: [] });
      expect(ledger.getNodeState(K, "clean_stage_src")).toMatchObject({ state: "done", error: null, attempts: 0 });
      expect(rmStage).not.toHaveBeenCalled();
      expect(readFileSync(xml, "utf8")).toBe("retained XML");
      expect(ledger.get(K)).toMatchObject({ state: "pending", bv: null });
      expect(ev).toEqual([]);
    } finally { ledger.close(); }
  });

  it("an eligible staged-source abort preserves files without recording a cleanup failure", async () => {
    dir = mkdtempSync(join(tmpdir(), "cv-abort-"));
    const source = join(dir, "a.ts"), xml = join(dir, "a.xml");
    writeFileSync(source, "retained source"); writeFileSync(xml, "retained XML");
    const { l: ledger, ev, run } = mk(async () => {});
    const rmStage = vi.fn(async (_paths: string[]) => { throw new JobAbortedError(); });
    try {
      const outcome = await run({ stageSourceAfterMerge: true }, { stagePulledSources: [source], rmStage });
      expect(outcome.ok).toBe(false);
      expect(outcome.failed).toEqual([expect.objectContaining({ aborted: true })]);
      expect(rmStage).toHaveBeenCalledTimes(1);
      expect(rmStage).toHaveBeenCalledWith([source]);
      expect(ledger.getNodeState(K, "clean_stage_src")).toBeNull();
      expect(ledger.getSteps(K)).toContainEqual(expect.objectContaining({ step: "clean_stage_src", phase: "done" }));
      expect(readFileSync(source, "utf8")).toBe("retained source");
      expect(readFileSync(xml, "utf8")).toBe("retained XML");
      expect(ev).toEqual([]);
    } finally { ledger.close(); }
  });
});

describe("clean_source 失败节点集合(同场多节点,#429 二轮)", () => {
  const mk = (failing: Set<string>, abortFor: Set<string> = new Set()) => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    const ev: NotifyEvent[] = [];
    const transport = (id: string) => ({
      id,
      cleanup: async () => { if (abortFor.has(id)) throw new JobAbortedError(); if (failing.has(id)) throw new Error(`${id} 只读`); },
    }) as unknown as Transport;
    const run = (ids: string[]) => cleanupSourcesShared({
      streamKey: K, ledger: l, transports: new Map(ids.map((id) => [id, transport(id)])),
      members: ids.map((id) => ({ workerId: id, rec: { tsFiles: [`/r/${id}.ts`] } })),
      cleanup: { sourceAfterDone: true }, rmStage: async () => {}, log: () => {}, notify: (e) => ev.push(e),
    });
    return { l, ev, run, failing, abortFor };
  };

  it("A、B 双录都失败 → 下轮 A 失联、B 删净 → 行仍 failed(不复位、不重复告警);A、B 都在且删净才复位", async () => {
    const { l, ev, run, failing } = mk(new Set(["A", "B"]));
    await run(["A", "B"]);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("failed");
    failing.clear();
    await run(["B"]); // A 失联:只含可达成员
    expect(l.getNodeState(K, "clean_source")?.state).toBe("failed");
    expect(alerts(ev)).toHaveLength(1);
    await run(["B"]);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("failed");
    await run(["A", "B"]);
    expect(l.getNodeState(K, "clean_source")).toMatchObject({ state: "done", attempts: 0 });
  });

  it("A 失败 B 成功 → 失败集只含 A;下轮 A 回来删净 → 复位", async () => {
    const { l, run, failing } = mk(new Set(["A"]));
    await run(["A", "B"]);
    expect(JSON.parse(l.getNodeState(K, "clean_source")!.error!).nodes).toEqual(["A"]);
    failing.clear();
    await run(["A", "B"]);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("done");
  });

  it("本轮 B 失败、上轮失败的 A 不在成员内 → 失败集 = A ∪ B(旧失败不丢)", async () => {
    const { l, run, failing } = mk(new Set(["A"]));
    await run(["A"]);
    failing.clear(); failing.add("B");
    await run(["B"]);
    expect(JSON.parse(l.getNodeState(K, "clean_source")!.error!).nodes.sort()).toEqual(["A", "B"]);
  });

  it("老行(error 是纯文本、无节点集合)→ 成功后照旧整行复位(向后兼容)", async () => {
    const { l, run } = mk(new Set());
    l.syncNodeState(K, "clean_source", "failed", { error: "磁盘满", attempts: 1 });
    await run(["B"]);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("done");
  });

  it("混合:A abort、B 真失败 → 按真实失败记 failed(集合只含 B)并告警一次;全是 abort 才跳过记账", async () => {
    const { l, ev, run, failing, abortFor } = mk(new Set(["B"]), new Set(["A"]));
    await run(["A", "B"]);
    expect(l.getNodeState(K, "clean_source")?.state).toBe("failed");
    expect(JSON.parse(l.getNodeState(K, "clean_source")!.error!).nodes).toEqual(["B"]);
    expect(alerts(ev)).toHaveLength(1);

    const only = mk(new Set(), new Set(["A", "B"]));
    await only.run(["A", "B"]);
    expect(only.l.getNodeState(K, "clean_source")).toBeNull();
    expect(failing.size + abortFor.size).toBeGreaterThan(0);
  });
});

describe("真实 SshTransport 包装路径:用户停止的远端删源(#429 三轮)", () => {
  it("rm 抛 JobAbortedError → clean_source 不记 failed、不告警、时间线收尾 done", async () => {
    const l = new SyncLedger(":memory:"); l.upsertPending(K);
    const ev: NotifyEvent[] = [];
    const t = new SshTransport({ id: "A", host: "h", dataRoot: "/d", run: async () => { throw new JobAbortedError(); }, rsync: async () => {} });
    await cleanupSourcesShared({
      streamKey: K, ledger: l, transports: new Map([["A", t]]),
      members: [{ workerId: "A", rec: { tsFiles: ["/r/a.ts"] } }],
      cleanup: { sourceAfterDone: true }, rmStage: async () => {}, log: () => {}, notify: (e) => ev.push(e),
    });
    expect(l.getNodeState(K, "clean_source")?.state).not.toBe("failed");
    expect(alerts(ev)).toHaveLength(0);
    expect(l.getSteps(K).find((s) => s.step === "clean_source" && s.phase === "done")).toBeTruthy();
  });
});

describe("finalizeOnly holds historical cleanup without consuming retained evidence", () => {
  const setup = (cleanup: PipelineCfg["cleanup"], rmStage: (paths: string[]) => Promise<void>, withLeftover: boolean) => {
    dir = mkdtempSync(join(tmpdir(), "cv-"));
    const stageSub = join(dir, "sub"); mkdirSync(stageSub);
    const source = join(dir, "source.ts");
    const evidence = new Map([[source, "retained source"]]);
    if (withLeftover) {
      evidence.set(join(stageSub, "a.ts"), "retained stage video");
      evidence.set(join(stageSub, "a.xml"), "retained XML");
    }
    for (const [filename, contents] of evidence) writeFileSync(filename, contents);
    if (withLeftover) {
      mkdirSync(join(stageSub, ".upload"));
      const alias = join(stageSub, ".upload", "source.ts"); linkSync(source, alias);
      evidence.set(alias, "retained source");
    }
    const ledger = new SyncLedger(":memory:"); ledger.upsertPending(K);
    ledger.markDone(K, "BV1");
    ledger.markPartDone(K, "plain", 0);
    ledger.logStep(K, "upload_plain", "done", "historical archive submission");
    const ev: NotifyEvent[] = [];
    const notify = vi.fn((event: NotifyEvent) => { ev.push(event); });
    const countParts = vi.fn(async () => 0), removeStage = vi.fn(rmStage);
    const deps = {
      ledger, transports: new Map(), cfg: { stageDir: dir, cleanup } as PipelineCfg,
      rmStage: removeStage, notify, countParts, sleep: async () => {},
    } as unknown as PipelineDeps;
    const run = () => finalizeOnly(K, "BV1", deps, () => {}, notify, [], stageSub);
    return { ledger, ev, run, notify, countParts, rmStage: removeStage, evidence, stageSub };
  };

  const assertHeld = async (fixture: ReturnType<typeof setup>) => {
    const before = fixture.ledger.get(K)!;
    const nodes = fixture.ledger.getNodeStates(K), steps = fixture.ledger.getSteps(K), parts = fixture.ledger.doneParts(K, "plain");
    expect(await fixture.run()).toEqual({ state: "needs_manual", bv: "BV1" });
    expect(fixture.ledger.get(K)).toEqual({
      ...before, state: "needs_manual", error: expect.stringContaining("native member identity"), updatedAt: expect.any(Number),
    });
    expect(fixture.ledger.getNodeStates(K)).toEqual(nodes);
    expect(fixture.ledger.getSteps(K)).toEqual(steps);
    expect(fixture.ledger.doneParts(K, "plain")).toEqual(parts);
    expect(fixture.rmStage).not.toHaveBeenCalled();
    expect(fixture.countParts).not.toHaveBeenCalled();
    expect(alerts(fixture.ev)).toHaveLength(0);
    expect(fixture.notify).toHaveBeenCalledTimes(1);
    expect(fixture.notify).toHaveBeenCalledWith(expect.objectContaining({
      kind: "error", stage: "finalization", ctx: expect.objectContaining({ streamKey: K }),
    }));
    for (const [filename, contents] of fixture.evidence) expect(readFileSync(filename, "utf8")).toBe(contents);
    return fixture.ledger.captureFinalizationSnapshot(K);
  };

  it("retains an existing cleanup failure even after its remover becomes available", async () => {
    let fail = true;
    const fixture = setup({ stageAfterDone: true }, async () => { if (fail) throw new Error("busy"); }, true);
    try {
      fixture.ledger.syncNodeState(K, "clean_stage", "failed", { error: "busy", attempts: 2 });
      const held = await assertHeld(fixture);
      expect(fixture.ledger.getNodeState(K, "clean_stage")).toMatchObject({ state: "failed", error: "busy", attempts: 2 });
      fail = false;
      await assertHeld(fixture);
      expect(fixture.ledger.captureFinalizationSnapshot(K)).toEqual(held);
    } finally { fixture.ledger.close(); }
  });

  it("an empty historical stage does not reset the prior cleanup failure", async () => {
    const fixture = setup({ stageAfterDone: true }, async () => { throw new Error("must not run"); }, false);
    try {
      fixture.ledger.syncNodeState(K, "clean_stage", "failed", { error: "old failure", attempts: 2 });
      expect(readdirSync(fixture.stageSub)).toEqual([]);
      const held = await assertHeld(fixture);
      await assertHeld(fixture);
      expect(fixture.ledger.captureFinalizationSnapshot(K)).toEqual(held);
      expect(fixture.ledger.getNodeState(K, "clean_stage")).toMatchObject({ state: "failed", error: "old failure", attempts: 2 });
    } finally { fixture.ledger.close(); }
  });

  it("disabling historical stage cleanup does not erase its failure", async () => {
    const fixture = setup({ stageAfterDone: false }, async () => {}, true);
    try {
      fixture.ledger.syncNodeState(K, "clean_stage", "failed", { error: "old failure" });
      const held = await assertHeld(fixture);
      await assertHeld(fixture);
      expect(fixture.ledger.captureFinalizationSnapshot(K)).toEqual(held);
      expect(fixture.ledger.getNodeState(K, "clean_stage")).toMatchObject({ state: "failed", error: "old failure" });
    } finally { fixture.ledger.close(); }
  });

  it("holds before an aborting remover and does not fabricate a cleanup failure", async () => {
    const fixture = setup({ stageAfterDone: true }, async () => { throw new JobAbortedError(); }, true);
    try {
      const held = await assertHeld(fixture);
      await assertHeld(fixture);
      expect(fixture.ledger.captureFinalizationSnapshot(K)).toEqual(held);
      expect(fixture.ledger.getNodeState(K, "clean_stage")).toBeNull();
      expect(alerts(fixture.ev)).toHaveLength(0);
    } finally { fixture.ledger.close(); }
  });
});
