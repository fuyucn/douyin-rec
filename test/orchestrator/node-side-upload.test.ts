/**
 * Node upload containment retains rendering, recovery and cleanup scenarios without remote execution.
 * Real SQLite fixtures verify negative holds; configured transport results remain unreachable.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { tryNodeSideUpload, errBrief, estimateNodeUploadTimeoutMs, sumUploadBytes, NODE_UPLOAD_MIN_TIMEOUT_MS, NODE_UPLOAD_MAX_TIMEOUT_MS } from "../../packages/orchestrator/src/node-side-upload.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";
import type { PipelineCfg } from "../../packages/orchestrator/src/pipeline.js";

const NODE_KEY = "douyin:123:2026-10-12";
const nodeLedgers: Array<{ ledger: SyncLedger; root: string; expectedState?: string }> = [];

function expectFinalizationAlert(notify: ReturnType<typeof vi.fn>, outcome: "held" | "changed" = "held"): void {
  const message = outcome === "held" ? UPLOAD_FINALIZATION_HOLD
    : "Upload finalization blocked; durable hold unconfirmed (" + outcome + "); evidence and sources retained for manual review";
  expect(notify.mock.calls).toEqual([[{
    kind: "error", stage: "finalization", message,
    ctx: { streamKey: NODE_KEY, step: "upload-finalization", result: "error", next: "Review native member identity before cleanup" },
  }]]);
}
const nodeTransports: Array<{ transport: object; rmStage: ReturnType<typeof vi.fn> }> = [];
function expectNodeContainment(): void {
  for (const { transport, rmStage } of nodeTransports) {
    for (const name of ["nodePipeline", "nodeResult", "readNodeResult", "abortNodePipeline", "enqueue", "cleanup"]) {
      const callback = (transport as Record<string, unknown>)[name];
      if (vi.isMockFunction(callback)) expect(callback).not.toHaveBeenCalled();
    }
    expect(rmStage).not.toHaveBeenCalled();
  }
  for (const { ledger, expectedState } of nodeLedgers) expect(ledger.get(NODE_KEY)?.state).toBe(expectedState ?? "needs_manual");
}

afterEach(() => {
  nodeTransports.length = 0;
  for (const { ledger, root } of nodeLedgers.splice(0)) { ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

const cfg = {
  stageDir: "/stage",
  uploadMode: "upload",
  steps: { nodeSideUpload: true },
  uploadMeta: { titleTemplate: "{title}_{date}", submissionTitleTemplate: "{title}_{date}" },
} as unknown as PipelineCfg;

/** Isolated SQLite ledger with observable calls and the real hold transaction. */
function createLedgerFixture() {
  const root = mkdtempSync(join(tmpdir(), "node-predispatch-hold-"));
  const ledger = new SyncLedger(join(root, "ledger.db"));
  ledger.upsertPending(NODE_KEY);
  const tracked = Object.assign(ledger, {
    logStep: vi.spyOn(ledger, "logStep"), setState: vi.spyOn(ledger, "setState"),
    syncNodeState: vi.spyOn(ledger, "syncNodeState"), getNodeState: vi.spyOn(ledger, "getNodeState"),
    markFailed: vi.spyOn(ledger, "markFailed"), markDone: vi.spyOn(ledger, "markDone"),
    setBv: vi.spyOn(ledger, "setBv"), holdUnqualifiedFinalization: vi.spyOn(ledger, "holdUnqualifiedFinalization"),
  });
  nodeLedgers.push({ ledger: tracked, root });
  return tracked;
}

function fakeTransport() {
  return {
    nodeCapabilities: async () => ({ biliup: "/usr/local/bin/biliup", cookies: true, diskFreeGB: 100 }),
    nodePipeline: vi.fn(async (spec: unknown) => {
      captured = spec as Record<string, unknown>;
      return { ok: true, bv: "BV1TEST" };
    }),
    cleanup: vi.fn(async () => {}),
  };
}

let captured: Record<string, unknown> | undefined;

/** Dependency fixture registers transport and stage callbacks for explicit containment assertions. */
function fakeDeps(transport: object, rmStage = vi.fn(async () => {})): never {
  nodeTransports.push({ transport, rmStage });
  const workerId = "id" in transport && typeof transport.id === "string" ? transport.id : "w1";
  return { transports: new Map([[workerId, transport]]), rmStage } as never;
}

describe("node upload rendering context remains behind the qualification hold", () => {
  it("holds before rendering or dispatching a spec with complete session context", async () => {
    captured = undefined;
    const t = fakeTransport();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg,
      winner: { workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } },
      winnerMembers: [{ workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } }],
      transport: t as never,
      ledger: createLedgerFixture(),
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
      earliest: { rec: { sessionBase: "Lilt_2026-10-12_05-18-36", startMs: 1750000000000, title: "开播啦" } },
      broadcastStartMs: 1749999999999,
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(captured).toBeUndefined();
    expectNodeContainment();
  });

  it("holds without dispatch when earliest-session context is missing", async () => {
    captured = undefined;
    const t = fakeTransport();
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg,
      winner: { workerId: "w1", rec: { tsFiles: ["/r/a.ts"] } },
      winnerMembers: [{ workerId: "w1", rec: { tsFiles: ["/r/a.ts"] } }],
      transport: t as never,
      ledger: createLedgerFixture(),
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
      broadcastStartMs: 1749999999999,
    });
    expect(captured).toBeUndefined();
    expectNodeContainment();
  });
});

/** Cleanup flags never authorize source deletion before native member qualification. */
describe("node upload containment retains sources under every cleanup policy", () => {
  const rec = { tsFiles: ["/r/a.ts", "/r/b.ts"], xmlPath: "/r/a.xml" };
  const baseCfg = {
    ...cfg,
    cleanup: { sourceAfterDone: true, stageAfterDone: true },
  } as unknown as PipelineCfg;

  it("retains winner sources and the last XML despite enabled post-upload cleanup", async () => {
    const t = fakeTransport();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: baseCfg,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: createLedgerFixture(),
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(t.cleanup).not.toHaveBeenCalled();
    expect(rec).toEqual({ tsFiles: ["/r/a.ts", "/r/b.ts"], xmlPath: "/r/a.xml" });
    expectNodeContainment();
  });

  it("retains the last node XML when stage cleanup is disabled", async () => {
    // 常规路径的 xmlKeepRule("node", false)=true 成立的前提是「stage 里有 pull 来的 xml 副本」;
    // 节点侧没有 pull ⇒ 照搬该规则会删掉唯一副本 = 弹幕永久丢失。
    const t = fakeTransport();
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: { ...cfg, cleanup: { sourceAfterDone: true, stageAfterDone: false } } as unknown as PipelineCfg,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: createLedgerFixture(),
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(t.cleanup).not.toHaveBeenCalled();
    expect(rec.xmlPath).toBe("/r/a.xml");
    expectNodeContainment();
  });

  it("retains all sources when source cleanup is disabled", async () => {
    const t = fakeTransport();
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: { ...cfg, cleanup: { stageAfterDone: true } } as unknown as PipelineCfg,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: createLedgerFixture(),
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });
});

/** Remote failure and receipt fixtures must remain unread before node upload qualification. */
describe("node upload containment does not execute or adopt configured remote results", () => {
  const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" };
  const cfgUpload = { ...cfg, cleanup: { sourceAfterDone: true, stageAfterDone: true } } as unknown as PipelineCfg;

  /** Configure an SSH failure and a remote result without granting authority to call either. */
  function sshFailTransport(nodeResult: unknown, cleanup = vi.fn(async () => {})) {
    return {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh: remote command exited with rc=255"); }),
      nodeResult: vi.fn(async () => nodeResult),
      cleanup,
    };
  }

  function fakeLedgerSpy() { return createLedgerFixture(); }

  it("holds before SSH dispatch or reading a configured done receipt", async () => {
    const t = sshFailTransport({ phase: "done", ok: true, bv: "BV1REAL", atMs: 1 });
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markDone).not.toHaveBeenCalled();
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds without reading a configured uploading result or deleting sources", async () => {
    const t = sshFailTransport({ phase: "uploading", ok: false, atMs: 1 });
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("does not adopt an unreachable uploading receipt with BV and progress", async () => {
    const t = sshFailTransport({ phase: "uploading", ok: false, bv: "BV1KILLED", confirmedParts: 1, intentPart: 2, atMs: 1 });
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.setBv).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expect(ledger.get(NODE_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("does not invent a BV from an unreachable uploading receipt without one", async () => {
    const t = sshFailTransport({ phase: "uploading", ok: false, atMs: 1 });
    const ledger = fakeLedgerSpy();
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(ledger.setBv).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds without treating an unreachable done result without BV as proof", async () => {
    const t = sshFailTransport({ phase: "done", ok: true, atMs: 1 });
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result!.state).toBe("needs_manual");
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds before reading a configured failed append result with BV", async () => {
    const t = sshFailTransport({ phase: "failed", ok: false, bv: "BV1PARTIAL", error: "append 失败", atMs: 1 });
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds before dispatch even when no result file is configured", async () => {
    const t = sshFailTransport(null);
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds before dispatch or a failing result-file lookup", async () => {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh rc=255"); }),
      nodeResult: vi.fn(async () => { throw new Error("ssh 也断了"); }),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("does not promote a configured done receipt after a configured command failure", async () => {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => ({ ok: false, error: "回传阶段断线" })),
      nodeResult: vi.fn(async () => ({ phase: "done", ok: true, bv: "BV1REAL2", atMs: 1 })),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = fakeLedgerSpy();
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t),
    });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });
});

/** Predispatch holds must not fabricate node_upload or pull execution history. */
describe("node predispatch holds do not invent execution steps", () => {
  const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" };
  const cfgUpload = { ...cfg, cleanup: { sourceAfterDone: true, stageAfterDone: true } } as unknown as PipelineCfg;

  /** Reuse the real SQLite fixture with observable ledger methods. */
  function spyLedger() { return createLedgerFixture(); }

  async function run(ledger: ReturnType<typeof spyLedger>, t: unknown) {
    return tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t as { id?: string }),
    });
  }

  it("creates no node-upload or pull execution steps before qualification", async () => {
    const t = fakeTransport();
    const ledger = spyLedger();
    const result = await run(ledger, t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.logStep).not.toHaveBeenCalled();
    expect(ledger.getSteps(NODE_KEY)).toEqual([]);
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(ledger.getNodeStates(NODE_KEY)).toEqual([]);
    expectNodeContainment();
  });

  it("does not fabricate failed execution steps from an uncalled SSH failure", async () => {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh: rc=255"); }),
      nodeResult: vi.fn(async () => null),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = spyLedger();
    const result = await run(ledger, t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.logStep).not.toHaveBeenCalled();
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("creates no done execution steps from an unread remote receipt", async () => {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh: rc=255"); }),
      nodeResult: vi.fn(async () => ({ phase: "done", ok: true, bv: "BV1REAL", atMs: 1 })),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = spyLedger();
    const result = await run(ledger, t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.logStep).not.toHaveBeenCalled();
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expectNodeContainment();
  });
});


/** A configured historical child does not authorize dispatch, abort or readback. */
describe("historical child fixtures remain untouched before node dispatch", () => {
  const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" };
  const cfgUpload = { ...cfg, cleanup: { sourceAfterDone: true, stageAfterDone: true } } as unknown as PipelineCfg;


  function sshFail(nodeResult: unknown, cleanup = vi.fn(async () => {})) {
    return {
      nodeCapabilities: async () => ({ biliup: "/biliup", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh: remote command exited with rc=255"); }),
      nodeResult: vi.fn(async () => nodeResult),
      cleanup,
    };
  }
  function ledgerSpy() { return createLedgerFixture(); }

  async function run(t: unknown, ledger = ledgerSpy()) {
    const result = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: cfgUpload,
      winner: { workerId: "w1", rec },
      winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: () => {},
      deps: fakeDeps(t as { id?: string }),
    });
    return { result, ledger };
  }

  it("does not dispatch, abort or read back a configured started child", async () => {
    const order: string[] = [];
    const abort = vi.fn(async () => { order.push("abort"); return { aborted: true }; });
    const nodeResult = vi.fn(async () => { order.push("read"); return { phase: "started", ok: false, atMs: 1 }; });
    const t = { ...sshFail(null), abortNodePipeline: abort, nodeResult };
    const { result, ledger } = await run(t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(t.cleanup).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds before invoking an abort callback that would report false", async () => {
    const abort = vi.fn(async () => ({ aborted: false, detail: "非 Linux/权限,读不到 cmdline" }));
    const t = { ...sshFail({ phase: "started", ok: false, atMs: 1 }), abortNodePipeline: abort };
    const { result, ledger } = await run(t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(ledger.syncNodeState).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds without dispatch when the old transport has no abort capability", async () => {
    const t = sshFail({ phase: "started", ok: false, atMs: 1 }); // 不含 abortNodePipeline
    expect("abortNodePipeline" in t).toBe(false);
    const { result, ledger } = await run(t);
    expect(result!.state).toBe("needs_manual");
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("does not invoke a failing abort callback or fabricate a transport failure", async () => {
    const abort = vi.fn(async () => { throw new Error("ssh 也断了"); });
    const t = { ...sshFail({ phase: "uploading", ok: false, atMs: 1 }), abortNodePipeline: abort };
    const { result, ledger } = await run(t);
    expect(result!.state).toBe("needs_manual");
    expect(abort).not.toHaveBeenCalled();
    expect(ledger.get(NODE_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expectNodeContainment();
  });

  it("holds before dispatch despite a missing result and configured stop acknowledgement", async () => {
    const abort = vi.fn(async () => ({ aborted: true }));
    const t = { ...sshFail(null), abortNodePipeline: abort };
    const { result, ledger } = await run(t);
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expectNodeContainment();
  });
});


describe("existing archive facts cannot authorize another node dispatch", () => {
  const run = (ledger: ReturnType<typeof createLedgerFixture>, notify: () => void) => {
    const t = fakeTransport();
    return tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg,
      winner: { workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } },
      winnerMembers: [{ workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify,
      deps: fakeDeps(t),
    }).then((r) => ({ r, t }));
  };

  it("historical done holds rather than authorizing node-side dispatch or cleanup", async () => {
    const ledger = createLedgerFixture();
    ledger.markDone(NODE_KEY, "BV1X");
    ledger.markDone.mockClear();
    const notify = vi.fn();
    const { r, t } = await run(ledger, notify);
    expect(r).toEqual({ state: "needs_manual", bv: "BV1X" });
    expect(ledger.setState).not.toHaveBeenCalled();
    expect(ledger.get(NODE_KEY)?.bv).toBe("BV1X");
    expectFinalizationAlert(notify);
    expect(t.nodePipeline).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("holds an existing BV with one finalization alert and no dispatch or duplicate checkpoint", async () => {
    const ledger = createLedgerFixture();
    ledger.setBv(NODE_KEY, "BV1X");
    ledger.setBv.mockClear();
    const notify = vi.fn();
    const { r, t } = await run(ledger, notify);
    expect(r).toEqual({ state: "needs_manual", bv: "BV1X" });
    expect(ledger.holdUnqualifiedFinalization).toHaveBeenCalledWith(expect.objectContaining({ streamKey: NODE_KEY }), UPLOAD_FINALIZATION_HOLD);
    expect(ledger.setBv).not.toHaveBeenCalled();
    expectFinalizationAlert(notify);
    expect(t.nodePipeline).not.toHaveBeenCalled();
    expectNodeContainment();
  });

  it("retains the concurrent ledger image when the negative hold CAS is rejected", async () => {
    const ledger = createLedgerFixture();
    ledger.setBv(NODE_KEY, "BV1X");
    const original = ledger.captureFinalizationSnapshot(NODE_KEY);
    ledger.holdUnqualifiedFinalization.mockReturnValue("changed");
    const notify = vi.fn();
    const { r, t } = await run(ledger, notify);
    expect(r).toEqual({ state: "needs_manual", bv: "BV1X" });
    expect(ledger.captureFinalizationSnapshot(NODE_KEY)).toEqual(original);
    expect(t.nodePipeline).not.toHaveBeenCalled();
    expectFinalizationAlert(notify, "changed");
    nodeLedgers.find((entry) => entry.ledger === ledger)!.expectedState = "pending";
    expectNodeContainment();
  });
});

describe("successful-result fixtures do not authorize cleanup", () => {
  it("does not dispatch a configured successful node result or schedule count-based cleanup", async () => {
    const ledger = createLedgerFixture();
    const t = fakeTransport();
    const scheduled: number[] = [];
    const deps = {
      transports: new Map([["w1", t]]), rmStage: vi.fn(async () => {}),
      countParts: async () => 1,
      scheduleSideCheck: (_fn: () => void, ms: number) => { scheduled.push(ms); },
    };
    const r = await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12",
      cfg: { ...cfg, cleanup: { sourceAfterDone: true } } as never,
      winner: { workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } },
      winnerMembers: [{ workerId: "w1", rec: { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" } }],
      transport: t as never,
      ledger: ledger as never,
      jlog: () => {},
      notify: vi.fn(),
      deps: deps as never,
    });
    expect(r?.state).toBe("needs_manual");
    expect(t.cleanup).not.toHaveBeenCalled();
    expect(scheduled).toEqual([]);
    for (const group of ["plain", "append_danmu", "append_livechat"] as const) {
      expect(ledger.doneParts(NODE_KEY, group)).toEqual(new Set());
    }
    expectNodeContainment();
  });
});

describe("estimateNodeUploadTimeoutMs(issue #25 ①:超时按字节估算)", () => {
  const MIN = 30 * 60_000;
  it("字节数未知 / 非法 → 回落下限 30 分钟(旧 bundle 清单不带字节数)", () => {
    for (const v of [undefined, 0, -5, NaN, Infinity]) expect(estimateNodeUploadTimeoutMs(v as number)).toBe(MIN);
    expect(NODE_UPLOAD_MIN_TIMEOUT_MS).toBe(MIN);
  });
  it("小场次不低于下限", () => {
    expect(estimateNodeUploadTimeoutMs(10e6)).toBe(MIN);
  });
  it("线上出事的 2.4GB 多分 P 场次:预算 ≥ 60 分钟(固定 30 分钟必被杀)", () => {
    expect(estimateNodeUploadTimeoutMs(2.4e9)).toBeGreaterThanOrEqual(60 * 60_000);
  });
  it("预算随字节单调增长,并封顶 6 小时", () => {
    expect(estimateNodeUploadTimeoutMs(1.5e9)).toBeGreaterThan(estimateNodeUploadTimeoutMs(1e9));
    expect(estimateNodeUploadTimeoutMs(2.4e9)).toBe(NODE_UPLOAD_MAX_TIMEOUT_MS); // 0.1MB/s 口径下 2.4GB 已触顶
    expect(estimateNodeUploadTimeoutMs(1e12)).toBe(NODE_UPLOAD_MAX_TIMEOUT_MS);
    expect(NODE_UPLOAD_MAX_TIMEOUT_MS).toBe(6 * 3_600_000);
  });
});

describe("pure timeout estimates remain valid while node dispatch is held", () => {
  async function run(totalBytes: number | undefined) {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/b", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => ({ ok: true, bv: "BV1T" })),
      cleanup: vi.fn(async () => {}),
    };
    const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml", ...(totalBytes != null ? { totalBytes } : {}) };
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12", cfg, winner: { workerId: "w1", rec }, winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never, ledger: createLedgerFixture(), jlog: () => {}, notify: () => {}, deps: fakeDeps(t),
    });
    return t.nodePipeline;
  }
  it("retains byte-based timeout estimates without dispatching either size fixture", async () => {
    const big = await run(2.4e9);
    const unknownSize = await run(undefined);
    expect(big).not.toHaveBeenCalled();
    expect(unknownSize).not.toHaveBeenCalled();
    expect(estimateNodeUploadTimeoutMs(2.4e9)).toBe(NODE_UPLOAD_MAX_TIMEOUT_MS);
    expect(estimateNodeUploadTimeoutMs()).toBe(30 * 60_000);
    expectNodeContainment();
  });
});

describe("errBrief:失败原因保留末尾、去掉 known_hosts 噪声", () => {
  const warn = "Warning: Permanently added 'h' (ED25519) to the list of known hosts.\r\n";
  it("去掉 known_hosts 提示与 \\r,换行合并", () => {
    expect(errBrief(`ssh rc=1: ${warn}[node-pipeline] a\n[node-pipeline] b`)).toBe("ssh rc=1: [node-pipeline] a | [node-pipeline] b");
  });
  it("过长保留**末尾**(真正的报错在末尾),并以省略号标记", () => {
    const long = `${warn}${"开头噪声 ".repeat(100)}\nffmpeg 失败: 真正的原因`;
    const r = errBrief(long, 60);
    expect(r.startsWith("…")).toBe(true);
    expect(r.endsWith("ffmpeg 失败: 真正的原因")).toBe(true);
    expect(r.length).toBeLessThanOrEqual(61);
  });
  it("短文本原样返回", () => {
    expect(errBrief("rc=255")).toBe("rc=255");
  });
});

describe("configured transport errors remain unexecuted and independently formattable", () => {
  it("does not dispatch a long SSH failure fixture; the pure formatter retains its cause", async () => {
    const long = "ssh rc=1: Warning: Permanently added 'h' (ED25519) to the list of known hosts.\r\n" + "[node-pipeline] 起手日志 ".repeat(40) + "\nffmpeg 失败: Invalid data found";
    const t = {
      nodeCapabilities: async () => ({ biliup: "/b", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error(long); }),
      readNodeResult: vi.fn(async () => null),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = createLedgerFixture();
    const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" };
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12", cfg, winner: { workerId: "w1", rec }, winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never, ledger: ledger as never, jlog: () => {}, notify: () => {}, deps: fakeDeps(t),
    });
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(t.nodePipeline).not.toHaveBeenCalled();
    expect(t.readNodeResult).not.toHaveBeenCalled();
    const message = errBrief(long);
    expect(message).toContain("ffmpeg 失败: Invalid data found");
    expect(message).not.toContain("Permanently added");
    expectNodeContainment();
  });
});

describe("issue #202:预算按胜出方全部会话字节求和", () => {
  it("sumUploadBytes:累加已知会话;非法/缺失忽略;全部未知 → undefined", () => {
    expect(sumUploadBytes([{ rec: { totalBytes: 443e6 } }, { rec: { totalBytes: 300e6 } }])).toBe(743e6);
    expect(sumUploadBytes([{ rec: { totalBytes: 443e6 } }, { rec: {} }, { rec: { totalBytes: NaN } }, { rec: { totalBytes: -1 } }])).toBe(443e6);
    expect(sumUploadBytes([{ rec: {} }])).toBeUndefined();
    expect(sumUploadBytes([])).toBeUndefined();
  });

  it("同节点并发抢带宽到实测下界 0.1MB/s 时,743MB 的预算仍够传完", () => {
    expect(estimateNodeUploadTimeoutMs(743e6)).toBeGreaterThan(743e6 / 100_000 * 1000);
  });

  async function runWith(winnerMembers: { workerId: string; rec: Record<string, unknown> }[], members?: typeof winnerMembers) {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/b", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => ({ ok: true, bv: "BV1T" })),
      cleanup: vi.fn(async () => {}),
    };
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12", cfg, winner: winnerMembers[0] as never, winnerMembers: winnerMembers as never, members: members as never,
      transport: t as never, ledger: createLedgerFixture(), jlog: () => {}, notify: () => {}, deps: fakeDeps(t),
    });
    return t.nodePipeline;
  }

  it("retains the combined-session timeout estimate without node dispatch", async () => {
    const m = [
      { workerId: "w1", rec: { tsFiles: ["/r/a.ts"], totalBytes: 443e6 } },
      { workerId: "w1", rec: { tsFiles: ["/r/b.ts"], totalBytes: 300e6 } },
    ];
    const call = await runWith(m);
    expect(call).not.toHaveBeenCalled();
    expect(sumUploadBytes(m)).toBe(743e6);
    expect(estimateNodeUploadTimeoutMs(743e6)).toBeGreaterThan(estimateNodeUploadTimeoutMs(443e6));
    expectNodeContainment();
  });

  it("excludes losing-node bytes from the estimate without node dispatch", async () => {
    const win = [{ workerId: "w1", rec: { tsFiles: ["/r/a.ts"], totalBytes: 443e6 } }];
    const loser = { workerId: "w2", rec: { tsFiles: ["/q/a.ts"], totalBytes: 9e9 } };
    const call = await runWith(win, [...win, loser]);
    expect(call).not.toHaveBeenCalled();
    expect(sumUploadBytes(win)).toBe(443e6);
    expect(estimateNodeUploadTimeoutMs(sumUploadBytes(win))).toBe(estimateNodeUploadTimeoutMs(443e6));
    expectNodeContainment();
  });
});

describe("negative qualification holds do not adopt unreachable remote failures", () => {
  it("holds before reading or replacing evidence with a configured SSH timeout result", async () => {
    const t = {
      nodeCapabilities: async () => ({ biliup: "/b", cookies: true, diskFreeGB: 100 }),
      nodePipeline: vi.fn(async () => { throw new Error("ssh 超时 1800000ms 被杀: h -- node | 节点 stderr 末尾: biliup 上传分块停滞"); }),
      nodeResult: vi.fn(async () => ({ phase: "uploading", ok: false, atMs: 1 })),
      cleanup: vi.fn(async () => {}),
    };
    const ledger = createLedgerFixture();
    const rec = { tsFiles: ["/r/a.ts"], xmlPath: "/r/a.xml" };
    await tryNodeSideUpload({
      streamKey: "douyin:123:2026-10-12", cfg, winner: { workerId: "w1", rec }, winnerMembers: [{ workerId: "w1", rec }],
      transport: t as never, ledger: ledger as never, jlog: () => {}, notify: () => {}, deps: fakeDeps(t),
    });
    expect(ledger.get(NODE_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(ledger.setState).not.toHaveBeenCalled();
    expect(ledger.logStep).not.toHaveBeenCalled();
    expect(t.nodePipeline).not.toHaveBeenCalled();
    expect(t.nodeResult).not.toHaveBeenCalled();
    expectNodeContainment();
  });
});
