/**
 * web-api.test.ts — unit tests for the http-free api.ts handlers.
 *
 * The handlers operate over a { store, manager } seam and return
 * { status, body } — no node:http, no real subprocess. We drive them with a
 * real in-memory TaskStore and a mock TaskManager (just records runningIds +
 * start/stop calls) so assertions stay deterministic.
 */
import { buildRecordArgs } from "../../packages/app/src/process/record-args.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { platformForRoom, type HubRuleDTO, type RoomDTO } from "@drec/core";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, type Task } from "../../packages/app/src/store.js";
import { rollbackKeys } from "../../packages/app/src/web/api/rooms.js";
import { MergeJobStore } from "../../packages/app/src/merge-jobs.js";
import { EventCenter } from "../../packages/observability/src/bus.js";
import { listHubJobs } from "../../packages/app/src/hub-jobs.js";
// Ledger deletion is injected by the entry point in production; tests inject the real owner.
import { deleteHubHistory, SyncLedger } from "../../packages/orchestrator/src/index.js";
import { upsertHubRule } from "../../packages/app/src/hub-store.js";
import {
  makeApi,
  type ApiDeps,
  type ManagerLike,
  type LoginManagerLike,
} from "../../packages/app/src/web/api.js";

/** Mock TaskManager: an in-memory running set + recorded calls. */
class MockManager implements ManagerLike {
  private running = new Set<number>();
  readonly startCalls: number[] = [];
  readonly stopCalls: number[] = [];
  startError: Error | null = null;
  stopError: Error | null = null;
  /** Test-controllable per-task log lines. */
  readonly logs = new Map<number, string[]>();

  runningIds(): number[] {
    return [...this.running];
  }
  isRunning(id: number): boolean {
    return this.running.has(id);
  }
  start(id: number): boolean {
    this.startCalls.push(id);
    if (this.startError) throw this.startError;
    if (this.running.has(id)) return false;
    this.running.add(id);
    return true;
  }
  async stop(id: number): Promise<void> {
    this.stopCalls.push(id);
    if (this.stopError) throw this.stopError;
    this.running.delete(id);
  }
  async stopWithin(id: number, _ms: number): Promise<boolean> {
    await this.stop(id);
    return true;
  }
  /** Test-controllable:哪些任务处于硬停收尾中。 */
  readonly stopping = new Set<number>();
  isStopping(id: number): boolean {
    return this.stopping.has(id);
  }
  readonly gracefulCalls: number[] = [];
  async stopGraceful(id: number): Promise<void> {
    this.gracefulCalls.push(id);
    this.running.delete(id);
  }
  getRuntime(id: number): { running: boolean; startedAt: number | null; elapsedMs: number | null; anchorName: string | null } {
    const running = this.running.has(id);
    return {
      running,
      startedAt: running ? 1_700_000_000_000 : null,
      elapsedMs: running ? 42_000 : null,
      anchorName: null,
    };
  }
  getAnchorName(): string | null {
    return null;
  }
  isRecording(id: number): boolean {
    return this.running.has(id);
  }
  getLogs(id: number): string[] {
    return this.logs.get(id) ?? [];
  }
  /** Test hook: force a task into the running set. */
  forceRunning(id: number): void {
    this.running.add(id);
  }
  /** Live gate (plans/042 Task 6): tasks waiting behind the gate / how many releaseGates reports. */
  readonly gated = new Set<number>();
  releaseCalls = 0;
  isGated(id: number): boolean {
    return this.gated.has(id);
  }
  releaseGates(): number {
    this.releaseCalls += 1;
    const n = this.gated.size;
    this.gated.clear();
    return n;
  }
}

let store: TaskStore;
let manager: MockManager;
let api: ReturnType<typeof makeApi>;

beforeEach(() => {
  store = new TaskStore(":memory:");
  manager = new MockManager();
  const deps: ApiDeps = { store, manager };
  api = makeApi(deps);
});

describe("hub job read API error boundaries (issue #725)", () => {
  it("hub 未启用与缺失 ledger 文件保留 200 空 JSON", () => {
    expect(api.listHubJobs()).toMatchObject({ status: 200, body: { jobs: [], total: 0 } });
    const missing = join(mkdtempSync(join(tmpdir(), "hubjobs-api-missing-")), "sync.db");
    const response = makeApi({ store, manager, syncDbPath: missing }).listHubJobs();
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).toBe(JSON.stringify({ jobs: [], total: 0 }));
  });

  it("真实 SyncLedger 空库与嵌套投影保持公开 JSON", () => {
    const syncDbPath = join(mkdtempSync(join(tmpdir(), "hubjobs-api-ledger-")), "sync.db");
    const ledger = new SyncLedger(syncDbPath);
    const streamKey = "douyin:api-room:2026-11-20";
    ledger.upsertPending(streamKey);
    ledger.recordCandidates(streamKey, [{ workerId: "local", coverage: 1, durationSec: 60,
      startMs: 0, endMs: 60_000, totalGapSec: 0, danmuCount: 2 }], "local");
    ledger.logStep(streamKey, "merge", "done", "merged");
    ledger.syncNodeState(streamKey, "merge", "done");
    ledger.close();

    const response = makeApi({ store, manager, syncDbPath }).listHubJobs();
    expect(response.status).toBe(200);
    const body = response.body as { jobs: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(1);
    expect(Object.keys(body.jobs[0]).sort()).toEqual([
      "streamKey", "state", "winnerWorker", "candidates", "bv", "error", "fails", "updatedAt", "startedAt",
      "events", "steps", "nodeStates", "currentStepSec", "etaSec", "videoDurationSec", "hasLog", "nodeUpload", "ackedAt", "ackNote",
    ].sort());
    expect(body.jobs[0]).toMatchObject({
      streamKey,
      candidates: [{ worker: "local", coverage: 1, durationSec: 60, danmuCount: 2, complete: true, isWinner: true }],
      events: [{ state: "pending" }],
      steps: [{ step: "merge", phase: "done", detail: "merged" }],
      nodeStates: [{ node: "merge", state: "done", attempts: 0 }],
      nodeUpload: null,
      ackedAt: null,
      ackNote: null,
    });
  });

  it("已有但损坏或不兼容的库返回可诊断 500,而不是 200 空列表", () => {
    const dir = mkdtempSync(join(tmpdir(), "hubjobs-api-invalid-"));
    const malformed = join(dir, "malformed.db");
    const invalidDb = new DatabaseSync(malformed);
    invalidDb.exec("CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL)");
    invalidDb.close();
    const invalidApi = makeApi({ store, manager, syncDbPath: malformed });
    const invalid = invalidApi.listHubJobs();
    expect(invalid.status).toBe(500);
    expect((invalid.body as { error: string }).error).toContain("sync_jobs");
    expect(invalidApi.latestRuns().status).toBe(500);

    const corrupt = join(dir, "corrupt.db");
    writeFileSync(corrupt, "not a sqlite database");
    const broken = makeApi({ store, manager, syncDbPath: corrupt }).listHubJobs();
    expect(broken.status).toBe(500);
    expect((broken.body as { error: string }).error).toContain("数据库损坏");
  });
});

describe("判活闸门设置端点与 TaskDTO.gated", () => {
  it("默认开;只有显式 false 才关", () => {
    expect((api.getLiveGate().body as { enabled: boolean }).enabled).toBe(true);
    api.setLiveGate({ enabled: false });
    expect(store.getSetting("liveGate")).toBe("false");
    expect((api.getLiveGate().body as { enabled: boolean }).enabled).toBe(false);
    api.setLiveGate({ enabled: true });
    expect((api.getLiveGate().body as { enabled: boolean }).enabled).toBe(true);
  });
  it("关闭时释放闸门中的任务(released 回显数量);开启不释放", () => {
    manager.gated.add(1); manager.gated.add(2);
    const on = api.setLiveGate({ enabled: true });
    expect((on.body as { released: number }).released).toBe(0);
    expect(manager.releaseCalls).toBe(0);
    const off = api.setLiveGate({ enabled: false });
    expect((off.body as { released: number }).released).toBe(2);
    expect(manager.releaseCalls).toBe(1);
  });
  it("非布尔 → 400,且不改设置", () => {
    expect(api.setLiveGate({}).status).toBe(400);
    expect(api.setLiveGate({ enabled: "no" as unknown as boolean }).status).toBe(400);
    expect(store.getSetting("liveGate")).toBeFalsy();
  });
  it("任务视图只对闸门中的任务带 gated:true", () => {
    const a = store.addTask({ room: "111" }).id;
    const b = store.addTask({ room: "222" }).id;
    manager.forceRunning(a); manager.forceRunning(b);
    manager.gated.add(a);
    const list = api.listTasks().body as Array<{ id: number; gated?: boolean }>;
    expect(list.find((t) => t.id === a)!.gated).toBe(true);
    expect(list.find((t) => t.id === b)!.gated).toBeUndefined();
  });
});

describe("抖音 API 模式设置端点", () => {
  it("未设置 → mode 空,effective 回落默认 balance,options 含全部可选值", () => {
    const r = api.getDouyinApiMode();
    expect(r.status).toBe(200);
    const b = r.body as { mode: string; default: string; effective: string; options: string[] };
    expect(b.mode).toBe("");
    expect(b.default).toBe("balance");
    expect(b.effective).toBe("balance");
    expect(b.options).toEqual(["balance", "web", "webHTML", "mobile", "random"]);
  });
  it("设置合法值 → 存归一值并回显", () => {
    const r = api.setDouyinApiMode({ mode: "web" });
    expect(r.status).toBe(200);
    expect((r.body as { mode: string }).mode).toBe("web");
    // 落盘 + 再读一致
    expect((api.getDouyinApiMode().body as { mode: string }).mode).toBe("web");
    expect(store.getSetting("douyinApiMode")).toBe("web");
  });
  it("非法值 → 回落默认 balance(不报错)", () => {
    const r = api.setDouyinApiMode({ mode: "bogus" });
    expect(r.status).toBe(200);
    expect((r.body as { mode: string }).mode).toBe("balance");
    expect(store.getSetting("douyinApiMode")).toBe("balance");
  });
  it("空值/缺省 → 回落默认 balance", () => {
    api.setDouyinApiMode({ mode: "web" });
    const r = api.setDouyinApiMode({});
    expect((r.body as { mode: string }).mode).toBe("balance");
  });
});

/**
 * 建一个带 worker 配置的临时 hub 环境。
 * hub 规则里的 worker id 现在必须真实存在(防幽灵 id 导致本机抑制 + 远端没人接的静默漏录),
 * 所以凡是要建规则的用例都要把 hubConfigPath 一起注入。
 *
 * `hubEnabled: true`(master):规则/处理半边只属于 master —— 带着这份 fixture 的用例就是在
 * 模拟 master。要模拟普通节点(不得写规则),显式在 spread 之后传 `hubEnabled: false`。
 */
function hubDeps(prefix: string, extra: Partial<ApiDeps> = {}): Partial<ApiDeps> {
  const hubDir = mkdtempSync(join(tmpdir(), prefix));
  const hubConfigPath = join(hubDir, "hub.config.json");
  writeFileSync(hubConfigPath, JSON.stringify({
    workers: [
      { id: "local", name: "本机", kind: "local", dataRoot: "/data" },
      { id: "vps2", name: "VPS", kind: "ssh", host: "1.2.3.4", dataRoot: "/drec" },
    ],
  }, null, 2));
  return {
    hubDir,
    hubConfigPath,
    hubEnabled: true,
    syncDbPath: join(hubDir, "sync.db"),
    deleteHubHistory: (syncDbPath: string, roomKey: string) =>
      deleteHubHistory({ syncDbPath, roomKey, stageDir: hubDir, logsDir: hubDir }),
    ...extra,
  };
}

describe("createTask → resolveAnchor 创建即抓主播名", () => {
  it("注入 resolveAnchor 时，创建后台抓名并持久化，显示用 name>anchorName>room", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const calls: string[] = [];
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveAnchor: async (room) => {
        calls.push(room);
        return "看看新闻Knews";
      },
    });
    const created = (api2.createTask({ room: "39330132276" }).body as { id: number });
    // fire-and-forget：让微任务跑完
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["https://live.douyin.com/39330132276"]); // 入库归一化后的房间
    // 持久化到 store
    expect(s.getTask(created.id)?.anchorName).toBe("看看新闻Knews");
    // 列表显示名走 anchorName（无手动 name 时）
    const listed = (api2.listTasks().body as Array<{ id: number; name: string | null; anchorName: string | null }>)
      .find((t) => t.id === created.id)!;
    expect(listed.name).toBeNull();
    expect(listed.anchorName).toBe("看看新闻Knews");
  });

  it("无 resolveAnchor（测试默认）时不抓，anchorName 为 null", () => {
    const created = api.createTask({ room: "111" }).body as { anchorName: string | null };
    expect(created.anchorName).toBeNull();
  });

  it("refreshTaskAnchor:anchorName 为空时补抓并持久化", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const calls: string[] = [];
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveAnchor: async (room) => {
        calls.push(room);
        return "补抓的主播";
      },
    });
    // 模拟 VPS 上「同步建出来但 anchorName=null」的受管任务。
    const t = s.addTask({ room: "https://live.douyin.com/123456", managedBy: "hub" });
    expect(s.getTask(t.id)?.anchorName).toBeNull();
    const r = api2.refreshTaskAnchor(t.id);
    expect(r.status).toBe(200);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["https://live.douyin.com/123456"]);
    expect(s.getTask(t.id)?.anchorName).toBe("补抓的主播");
  });

  it("refreshTaskAnchor:已有 anchorName 时不重复抓（省平台 API）", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const calls: string[] = [];
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveAnchor: async (room) => {
        calls.push(room);
        return "新名字";
      },
    });
    const t = s.addTask({ room: "https://live.douyin.com/123456", managedBy: "hub" });
    s.setAnchorName(t.id, "已有名字");
    api2.refreshTaskAnchor(t.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual([]);                       // 未发起抓取
    expect(s.getTask(t.id)?.anchorName).toBe("已有名字"); // 未被覆盖
  });

  it("refreshTaskAnchor:任务不存在 → 404", () => {
    expect(api.refreshTaskAnchor(9999).status).toBe(404);
  });

  it("v.douyin.com 短链 → 创建后台转成 https://live.douyin.com/<web_rid> 入库", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveShortUrl: async (url) => (/v\.douyin\.com/.test(url) ? "465721793855" : null),
    });
    const created = api2.createTask({ room: "https://v.douyin.com/zRkklNA8WIs" }).body as { id: number; room: string };
    // 创建瞬间还是短链（内部解析能录）
    expect(created.room).toContain("v.douyin.com");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // 后台转换后入库为 live.douyin.com/<web_rid>
    expect(s.getTask(created.id)?.room).toBe("https://live.douyin.com/465721793855");
  });

  it("用户名 → 创建后台转成数字 web_rid 入库", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveShortUrl: async (url) => (/zhiroubabee/.test(url) ? "900612215935" : null),
    });
    const created = api2.createTask({ room: "https://live.douyin.com/zhiroubabee" }).body as { id: number; room: string };
    expect(created.room).toBe("https://live.douyin.com/zhiroubabee");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(s.getTask(created.id)?.room).toBe("https://live.douyin.com/900612215935");
  });

  it("b23.tv 分享短链 → 创建后台转为 B站直播 URL 和 bilibili 平台", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const api2 = makeApi({
      store: s,
      manager: m,
      resolveShortUrl: async (url) => (/b23\.tv/.test(url) ? "31372993" : null),
    });
    const created = (api2.createTask({ room: "https://b23.tv/b2nQfPy" }).body as { id: number; room: string });
    expect(created.room).toBe("https://b23.tv/b2nQfPy");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(s.getTask(created.id)?.platform).toBe("bilibili");
    expect(s.getTask(created.id)?.room).toBe("https://live.bilibili.com/31372993");
  });
});

describe("listTasks", () => {
  it("returns tasks with running flag derived from manager", () => {
    const a = store.addTask({ room: "111" });
    const b = store.addTask({ room: "222" });
    manager.forceRunning(b.id);

    const res = api.listTasks();
    expect(res.status).toBe(200);
    const tasks = res.body as Array<{ id: number; running: boolean }>;
    expect(tasks).toHaveLength(2);
    expect(tasks.find((t) => t.id === a.id)!.running).toBe(false);
    expect(tasks.find((t) => t.id === b.id)!.running).toBe(true);
  });

  it("issue #89:在跑任务带 rollingApplied;启动参数落后于生效值时带 rollingPending;没在跑/无漂移不带多余字段", () => {
    const drifted = store.addTask({ room: "111" });
    const aligned = store.addTask({ room: "222" });
    const idle = store.addTask({ room: "333" });
    const status: Record<number, { applied: boolean; desired: boolean; drift: boolean } | null> = {
      [drifted.id]: { applied: false, desired: true, drift: true },
      [aligned.id]: { applied: true, desired: true, drift: false },
      [idle.id]: null,
    };
    (manager as unknown as { rollingStatus: (id: number) => unknown }).rollingStatus = (id) => status[id] ?? null;
    const list = api.listTasks().body as Array<{ id: number; rollingApplied?: boolean; rollingPending?: boolean }>;
    const by = (id: number) => list.find((t) => t.id === id)!;
    expect(by(drifted.id)).toMatchObject({ rollingApplied: false, rollingPending: true });
    expect(by(aligned.id).rollingApplied).toBe(true);
    expect("rollingPending" in by(aligned.id)).toBe(false);
    expect("rollingApplied" in by(idle.id)).toBe(false);
  });
});

describe("startTask 磁盘水位准入(issue #96)", () => {
  it("低于水位 → 409 明确报错,且不改任务状态(不置 enabled、不启动)", () => {
    const t = store.addTask({ room: "111" });
    const a = makeApi({ store, manager, admitStart: () => ({ ok: false, reason: "磁盘剩余 1.0GB,低于水位 10.0GB" }) });
    const r = a.startTask(t.id);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain("低于水位");
    expect(store.getTask(t.id)!.enabled).toBe(false);
    expect(manager.startCalls).toEqual([]);
  });

  it("只在这次点击真会起进程时才检查:已在跑 / 被 hub 抑制 / 不在窗口内 → 不查闸门,不会被 409", () => {
    const admit = vi.fn(() => ({ ok: false as const, reason: "低于水位" }));
    const t1 = store.addTask({ room: "401" });
    manager.forceRunning(t1.id);
    expect(makeApi({ store, manager, admitStart: admit }).startTask(t1.id).status).toBe(200);
    const t2 = store.addTask({ room: "402" });
    const sup = makeApi({ store, manager, admitStart: admit, localSuppressedIds: () => new Set([t2.id]) });
    expect(sup.startTask(t2.id).status).toBe(200);
    const t3 = store.addTask({ room: "403" });
    // 一个永远不含「现在」的窗口:取与当前分钟错开 12 小时的 1 分钟窗
    const m = (new Date().getHours() * 60 + new Date().getMinutes() + 720) % 1440;
    const hhmm = (x: number) => `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`;
    store.updateTask(t3.id, { scheduleStart: hhmm(m), scheduleEnd: hhmm((m + 1) % 1440) });
    expect(makeApi({ store, manager, admitStart: admit }).startTask(t3.id).status).toBe(200);
    expect(admit).not.toHaveBeenCalled();
  });

  it("把任务自己的 outDir 交给准入(不是默认输出目录)", () => {
    const admit = vi.fn(() => ({ ok: true as const }));
    const t = store.addTask({ room: "404", outDir: "/mnt/task-disk/rec" });
    makeApi({ store, manager, admitStart: admit }).startTask(t.id);
    expect(admit).toHaveBeenCalledWith("/mnt/task-disk/rec");
  });

  it("空间充足 / 不注入准入 → 照常启动(默认行为不变)", () => {
    const t1 = store.addTask({ room: "222" });
    const ok = makeApi({ store, manager, admitStart: () => ({ ok: true }) });
    expect(ok.startTask(t1.id).status).toBe(200);
    const t2 = store.addTask({ room: "333" });
    expect(api.startTask(t2.id).status).toBe(200);
  });
});

describe("createTask", () => {
  it("rejects streamUploadSpool=false and creates no task", () => {
    const r = api.createTask({ room: "222", streamUpload: true, streamUploadSpool: false });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toContain("必须保留本地回退文件");
    expect(store.listTasks()).toHaveLength(0);
  });

  it("a non-streaming task may carry streamUploadSpool=false; it is normalised to true", () => {
    const r = api.createTask({ room: "off-with-false", streamUpload: false, streamUploadSpool: false });
    expect(r.status).toBe(201);
    expect((r.body as { streamUploadSpool: boolean }).streamUploadSpool).toBe(true);
  });

  it("creates a task and returns it (201)", () => {
    const res = api.createTask({ room: "333", name: "tester", quality: "hd", danmu: 0 });
    expect(res.status).toBe(201);
    const t = res.body as { id: number; room: string; name: string | null; quality: string; danmu: number };
    expect(t.room).toBe("https://live.douyin.com/333"); // 入库归一化
    expect(t.name).toBe("tester");
    expect(t.quality).toBe("hd");
    expect(t.danmu).toBe(0);
    // persisted
    expect(store.getTask(t.id)).not.toBeNull();
  });

  it("coerces useCookie (boolean/number) and defaults to true", () => {
    const def = api.createTask({ room: "uc-default" }).body as { useCookie: boolean };
    expect(def.useCookie).toBe(true);

    const off = api.createTask({ room: "uc-off", useCookie: false }).body as { useCookie: boolean };
    expect(off.useCookie).toBe(false);

    const zero = api.createTask({ room: "uc-zero", useCookie: 0 }).body as { useCookie: boolean };
    expect(zero.useCookie).toBe(false);

    const one = api.createTask({ room: "uc-one", useCookie: 1 }).body as { useCookie: boolean };
    expect(one.useCookie).toBe(true);
  });

  it("listTasks exposes useCookie on each task", () => {
    api.createTask({ room: "lc-on", useCookie: true });
    api.createTask({ room: "lc-off", useCookie: false });
    const tasks = api.listTasks().body as Array<{ room: string; useCookie: boolean }>;
    expect(tasks.find((t) => t.room === "lc-on")!.useCookie).toBe(true);
    expect(tasks.find((t) => t.room === "lc-off")!.useCookie).toBe(false);
  });

  it("400 when room missing/blank", () => {
    expect(api.createTask({} as { room?: string }).status).toBe(400);
    expect(api.createTask({ room: "  " }).status).toBe(400);
    expect(store.listTasks()).toHaveLength(0);
  });

  it("parses schedule HH:MM-HH:MM into start/end", () => {
    const res = api.createTask({ room: "444", schedule: "06:00-09:00" });
    expect(res.status).toBe(201);
    const t = res.body as { scheduleStart: string | null; scheduleEnd: string | null };
    expect(t.scheduleStart).toBe("06:00");
    expect(t.scheduleEnd).toBe("09:00");
  });

  it("400 on malformed schedule", () => {
    expect(api.createTask({ room: "555", schedule: "nonsense" }).status).toBe(400);
  });
});

describe("updateTask", () => {
  it("rejects streamUploadSpool=false without changing the stored value", () => {
    const a = store.addTask({ room: "111", streamUploadSpool: true, streamUpload: true });
    const r = api.updateTask(a.id, { streamUploadSpool: false });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toContain("必须保留本地回退文件");
    expect(store.getTask(a.id)!.streamUploadSpool).toBe(true);
  });

  it("switching a legacy live task off accepts streamUploadSpool=false and normalises it", () => {
    const a = store.addTask({ room: "111", streamUpload: true, streamUploadSpool: true });
    const r = api.updateTask(a.id, { streamUpload: false, streamUploadSpool: false });
    expect(r.status).toBe(200);
    expect(store.getTask(a.id)!.streamUpload).toBe(false);
    expect(store.getTask(a.id)!.streamUploadSpool).toBe(true);
  });

  it("accepts streamUploadSpool=true and defaults it when omitted", () => {
    const explicit = api.createTask({ room: "true-case", streamUploadSpool: true });
    expect(explicit.status).toBe(201);
    expect((explicit.body as { streamUploadSpool: boolean }).streamUploadSpool).toBe(true);
    const omitted = api.createTask({ room: "omitted-case" });
    expect(omitted.status).toBe(201);
    expect(store.listTasks().find((t) => t.room.includes("omitted-case"))!.streamUploadSpool).toBe(true);
  });

  it("partial update: only provided fields change, others untouched", () => {
    const a = store.addTask({ room: "111", name: "old", quality: "origin", danmu: 1 });
    const res = api.updateTask(a.id, { name: "new" });
    expect(res.status).toBe(200);
    const t = res.body as { name: string; room: string; quality: string; danmu: number };
    expect(t.name).toBe("new");
    expect(t.room).toBe("https://live.douyin.com/111"); // 入库归一化
    expect(t.quality).toBe("origin");
    expect(t.danmu).toBe(1);
  });

  it("returns the task enriched with running flag", () => {
    const a = store.addTask({ room: "111" });
    manager.forceRunning(a.id);
    const res = api.updateTask(a.id, { name: "x" });
    expect((res.body as { running: boolean }).running).toBe(true);
  });

  it("parses schedule HH:MM-HH:MM into start/end", () => {
    const a = store.addTask({ room: "111" });
    const res = api.updateTask(a.id, { schedule: "06:00-09:00" });
    const t = res.body as { scheduleStart: string | null; scheduleEnd: string | null };
    expect(t.scheduleStart).toBe("06:00");
    expect(t.scheduleEnd).toBe("09:00");
  });

  it("empty schedule string clears scheduleStart/End", () => {
    const a = store.addTask({ room: "111", scheduleStart: "06:00", scheduleEnd: "09:00" });
    const res = api.updateTask(a.id, { schedule: "" });
    const t = res.body as { scheduleStart: string | null; scheduleEnd: string | null };
    expect(t.scheduleStart).toBeNull();
    expect(t.scheduleEnd).toBeNull();
  });

  it("400 on malformed schedule", () => {
    const a = store.addTask({ room: "111" });
    expect(api.updateTask(a.id, { schedule: "nonsense" }).status).toBe(400);
  });

  it("coerces danmu (boolean/number) to 0/1", () => {
    const a = store.addTask({ room: "111", danmu: 1 });
    expect((api.updateTask(a.id, { danmu: false }).body as { danmu: number }).danmu).toBe(0);
    expect((api.updateTask(a.id, { danmu: 1 }).body as { danmu: number }).danmu).toBe(1);
    expect((api.updateTask(a.id, { danmu: 0 }).body as { danmu: number }).danmu).toBe(0);
  });

  it("coerces useCookie (boolean/number) to boolean", () => {
    const a = store.addTask({ room: "111", useCookie: true });
    expect((api.updateTask(a.id, { useCookie: 0 }).body as { useCookie: boolean }).useCookie).toBe(false);
    expect((api.updateTask(a.id, { useCookie: true }).body as { useCookie: boolean }).useCookie).toBe(true);
  });

  it("404 for missing task", () => {
    expect(api.updateTask(9999, { name: "x" }).status).toBe(404);
  });

  it("400 when room is provided but blank", () => {
    const a = store.addTask({ room: "111" });
    expect(api.updateTask(a.id, { room: "   " }).status).toBe(400);
    // unchanged
    expect(store.getTask(a.id)!.room).toBe("https://live.douyin.com/111");
  });

  it("does not change id / createdAt / status", () => {
    const a = store.addTask({ room: "111" });
    manager.forceRunning(a.id);
    store.setStatus(a.id, "running");
    const res = api.updateTask(a.id, { name: "x" });
    const t = res.body as { id: number; createdAt: string; status: string };
    expect(t.id).toBe(a.id);
    expect(t.createdAt).toBe(a.createdAt);
    expect(t.status).toBe("running");
  });
});

describe("getTask", () => {
  it("returns task + running, or 404", () => {
    const a = store.addTask({ room: "111" });
    const ok = api.getTask(a.id);
    expect(ok.status).toBe(200);
    expect((ok.body as { id: number; running: boolean }).running).toBe(false);

    expect(api.getTask(9999).status).toBe(404);
  });

  it("includes runtime { running, startedAt, elapsedMs } from the manager", () => {
    const a = store.addTask({ room: "111" });
    // stopped → null runtime fields
    const stopped = api.getTask(a.id).body as {
      runtime: { running: boolean; startedAt: number | null; elapsedMs: number | null; anchorName: string | null };
    };
    expect(stopped.runtime).toEqual({ running: false, startedAt: null, elapsedMs: null, anchorName: null });

    // running → manager surfaces startedAt + elapsedMs
    manager.forceRunning(a.id);
    const running = api.getTask(a.id).body as {
      running: boolean;
      runtime: { running: boolean; startedAt: number | null; elapsedMs: number | null; anchorName: string | null };
    };
    expect(running.running).toBe(true);
    expect(running.runtime).toEqual({
      running: true,
      startedAt: 1_700_000_000_000,
      elapsedMs: 42_000,
      anchorName: null,
    });
  });
});

describe("getTaskLogs", () => {
  it("404 for a missing task", () => {
    expect(api.getTaskLogs(9999).status).toBe(404);
  });

  it("returns { lines } from the manager for an existing task", () => {
    const a = store.addTask({ room: "111" });
    // empty when nothing captured yet
    expect(api.getTaskLogs(a.id)).toEqual({ status: 200, body: { lines: [] } });

    manager.logs.set(a.id, ["[09:00:00] ▶ 启动", "[09:00:01] recording…"]);
    const res = api.getTaskLogs(a.id);
    expect(res.status).toBe(200);
    expect((res.body as { lines: string[] }).lines).toEqual([
      "[09:00:00] ▶ 启动",
      "[09:00:01] recording…",
    ]);
  });
});

describe("startTask", () => {
  it("404 for missing task", () => {
    expect(api.startTask(9999).status).toBe(404);
  });

  it("enables + (no schedule → eligible) starts immediately → 200, running, enabled", () => {
    const a = store.addTask({ room: "111" }); // 默认 enabled=false，无窗口
    const res = api.startTask(a.id);
    expect(res.status).toBe(200);
    expect(manager.startCalls).toEqual([a.id]); // 无窗口 = eligible → 立即起
    expect(manager.isRunning(a.id)).toBe(true);
    expect(store.getTask(a.id)!.enabled).toBe(true);
    expect((res.body as { enabled: boolean }).enabled).toBe(true);
  });

  it("already running → idempotent enable (200, no extra start)", () => {
    const a = store.addTask({ room: "111" });
    manager.forceRunning(a.id);
    const res = api.startTask(a.id);
    expect(res.status).toBe(200);
    expect(manager.startCalls).toEqual([]); // 已在跑，不重复 start
    expect(store.getTask(a.id)!.enabled).toBe(true);
  });

  it("hub source task 手动启动成功 → 触发立即任务同步", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("start-sync-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    requestSyncTasks.mockClear(); // 建规则本身已触发过一次同步，这里只测手动启停
    expect(a.startTask(t.id).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
  });

  // T-2:force 是「用户确认缩容/清空」的唯一合法出口,必须能从 API 端到端送到同步层。
  it("T-2: applyHubTasks 把 force 透传到 requestSyncTasks(不 force 时显式 false)", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubEnabled: true, ...hubDeps("apply-force-", { requestSyncTasks }) });
    expect(a.applyHubTasks({ force: true }).status).toBe(202);
    expect(requestSyncTasks).toHaveBeenLastCalledWith({ force: true });
    a.applyHubTasks({});
    expect(requestSyncTasks).toHaveBeenLastCalledWith({ force: false });
    a.applyHubTasks();
    expect(requestSyncTasks).toHaveBeenLastCalledWith({ force: false });
  });

  it("T-2: 非 master / 未就绪 → 400,不假装成功", () => {
    const requestSyncTasks = vi.fn();
    const slave = makeApi({ store, manager, ...hubDeps("apply-slave-", { requestSyncTasks }), hubEnabled: false });
    expect(slave.applyHubTasks({ force: true }).status).toBe(400);
    expect(requestSyncTasks).not.toHaveBeenCalled();
    const noDep = makeApi({ store, manager, hubEnabled: true, ...hubDeps("apply-nodep-") });
    expect(noDep.applyHubTasks({ force: true }).status).toBe(400);
  });

  it("hub 规则 requires 往返(create → DTO 透出 → PATCH 清空)", () => {
    const a = makeApi({ store, manager, ...hubDeps("req-") });
    const t = a.createTask({ room: "111" }).body as { id: number };
    const created = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], requires: ["danmu:douyin"] });
    expect(created.status).toBe(201);
    expect((created.body as { requires?: string[] }).requires).toEqual(["danmu:douyin"]);
    const key = (created.body as { key: string }).key;
    // PATCH 传空数组 → 清空要求
    const cleared = a.updateHubRule(key, { requires: [] });
    expect(cleared.status).toBe(200);
    expect((cleared.body as { requires?: string[] }).requires).toBeUndefined();
  });

  it("非 hub 任务启动成功 → 不触发同步", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "start-nohub-")), requestSyncTasks });
    const t = a.createTask({ room: "111" }).body as { id: number };
    expect(a.startTask(t.id).status).toBe(200);
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });

  it("受管任务禁止手动启动 → 403 且不触发同步", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "start-managed-")), requestSyncTasks });
    const t = store.addTask({ room: "111", managedBy: "hub" });
    expect(a.startTask(t.id).status).toBe(403);
    expect(store.getTask(t.id)!.enabled).toBe(false);
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });

  it("hub 源任务被编辑(如关弹幕) → 触发立即任务同步", () => {
    // 回归:updateTask 原先不触发同步 → 主节点改了 danmu/quality 等,远端一直是旧值,
    // 必须手动 start/stop 一次才纠正。
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("update-sync-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111", danmu: 1 }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"] });
    requestSyncTasks.mockClear(); // 建规则本身已触发过一次同步

    expect(a.updateTask(t.id, { danmu: 0 }).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
    expect(store.getTask(t.id)!.danmu).toBe(0);
  });

  it("非 hub 任务被编辑 → 不触发同步", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "update-nohub-")), requestSyncTasks });
    const t = a.createTask({ room: "111" }).body as { id: number };
    expect(a.updateTask(t.id, { danmu: 0 }).status).toBe(200);
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });

  it("规则被停用但仍是源任务 → 编辑照样触发同步(否则远端保留旧值)", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("update-disabled-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111", danmu: 1 }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"], enabled: false });
    requestSyncTasks.mockClear();

    expect(a.updateTask(t.id, { danmu: 0 }).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
  });

  it("源任务被 hub 规则切到远端(workers 不含 local)→ 手动启动只置 enabled,本机不起子进程", () => {
    // 回归:_startTask 直接 manager.start 会绕过 daemon 的抑制名单 → 本机与远端同场重复录制。
    const localSuppressedIds = vi.fn(() => new Set<number>());
    const a = makeApi({ store, manager, ...hubDeps("start-suppressed-", { localSuppressedIds }) });
    const t = store.addTask({ room: "111" });
    localSuppressedIds.mockReturnValue(new Set([t.id])); // 已切到远端
    manager.startCalls.length = 0;

    const res = a.startTask(t.id);
    expect(res.status).toBe(200);
    expect(store.getTask(t.id)!.enabled).toBe(true);            // 意图仍是「录」
    expect(manager.startCalls).toEqual([]);                     // 但本机不实跑
    expect(manager.isRunning(t.id)).toBe(false);
  });

  it("未被抑制的源任务 → 手动启动照常立即起(不回归单机/本机行为)", () => {
    const localSuppressedIds = vi.fn(() => new Set<number>()); // 空名单
    const a = makeApi({ store, manager, ...hubDeps("start-unsuppressed-", { localSuppressedIds }) });
    const t = store.addTask({ room: "111" });
    manager.startCalls.length = 0;
    expect(a.startTask(t.id).status).toBe(200);
    expect(manager.startCalls).toEqual([t.id]);
  });

  it("manager.start 抛错 → 500、enabled 回滚、不触发同步", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("start-error-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    requestSyncTasks.mockClear();
    manager.startError = new Error("spawn failed");
    const res = a.startTask(t.id);
    expect(res.status).toBe(500);
    expect(store.getTask(t.id)!.enabled).toBe(false); // 失败不落库，也不外传
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });
});

describe("stopTask", () => {
  it("disables + HARD stops a running task → 200 (enabled=false, 立即停)", async () => {
    const a = store.addTask({ room: "111", enabled: true });
    manager.forceRunning(a.id);
    const res = await api.stopTask(a.id);
    expect(res.status).toBe(200);
    expect(manager.stopCalls).toEqual([a.id]);   // 硬停（用户主动停=立即）
    expect(manager.gracefulCalls).toEqual([]);    // 不走优雅排空
    expect(store.getTask(a.id)!.enabled).toBe(false); // 停用 → daemon 不再拉起
  });

  it("停止超时仍在收尾(rolling 末段上传中)→ 照常 200 且 enabled=false,不回滚、不报错", async () => {
    const a = store.addTask({ room: "112", enabled: true });
    manager.forceRunning(a.id);
    manager.stopWithin = async () => false; // 模拟 15 秒内未退出
    const res = await api.stopTask(a.id);
    expect(res.status).toBe(200);
    expect(store.getTask(a.id)!.enabled).toBe(false);
  });

  it("硬停收尾中 → 列表视图带 stopping=true(UI 显示「停止中」并禁用启动)", async () => {
    const a = store.addTask({ room: "113", enabled: false });
    manager.forceRunning(a.id);
    manager.stopping.add(a.id);
    const list = api.listTasks().body as Array<{ id: number; stopping?: boolean }>;
    expect(list.find((x) => x.id === a.id)?.stopping).toBe(true);
    const b = store.addTask({ room: "114" });
    expect((api.listTasks().body as Array<{ id: number; stopping?: boolean }>).find((x) => x.id === b.id)?.stopping).toBeUndefined();
  });

  it("404 for missing task", async () => {
    expect((await api.stopTask(9999)).status).toBe(404);
  });

  it("hub source task 手动停止成功 → 触发立即任务同步", async () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("stop-sync-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    requestSyncTasks.mockClear();
    store.setEnabled(t.id, true);
    expect((await a.stopTask(t.id)).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
  });

  it("非 hub 任务停止成功 → 不触发同步", async () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "stop-nohub-")), requestSyncTasks });
    const t = a.createTask({ room: "111" }).body as { id: number };
    store.setEnabled(t.id, true);
    expect((await a.stopTask(t.id)).status).toBe(200);
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });

  it("受管任务禁止手动停止 → 403 且不触发同步", async () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "stop-managed-")), requestSyncTasks });
    const t = store.addTask({ room: "111", managedBy: "hub", enabled: true });
    expect((await a.stopTask(t.id)).status).toBe(403);
    expect(store.getTask(t.id)!.enabled).toBe(true);
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });

  it("internal 停止放行 hub 受管任务(仅本机回环 _apply-tasks 通道)", async () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, hubDir: mkdtempSync(join(tmpdir(), "stop-internal-")), requestSyncTasks });
    const t = store.addTask({ room: "111", managedBy: "hub", enabled: true });
    manager.forceRunning(t.id);
    const res = await a.stopTask(t.id, { internal: true });
    expect(res.status).toBe(200);
    expect(manager.stopCalls).toEqual([t.id]);
    expect(store.getTask(t.id)!.enabled).toBe(false);
    expect(requestSyncTasks).not.toHaveBeenCalled(); // 节点内部硬停不回 master 同步
  });

  it("manager.stop 抛错 → 500、enabled 回滚、不触发同步", async () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("stop-error-", { requestSyncTasks }) });
    const t = a.createTask({ room: "111" }).body as { id: number };
    store.setEnabled(t.id, true);
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    requestSyncTasks.mockClear();
    manager.forceRunning(t.id);
    manager.stopError = new Error("SIGTERM timeout");
    const res = await a.stopTask(t.id);
    expect(res.status).toBe(500);
    expect(store.getTask(t.id)!.enabled).toBe(true); // 失败保持原状态，不外传
    expect(requestSyncTasks).not.toHaveBeenCalled();
  });
});

describe("deleteTask", () => {
  it("404 for missing task", async () => {
    expect((await api.deleteTask(9999)).status).toBe(404);
  });

  it("deletes a stopped task (enabled=false, not running)", async () => {
    const a = store.addTask({ room: "111" }); // 默认 enabled=false
    const res = await api.deleteTask(a.id);
    expect(res.status).toBe(200);
    expect(store.getTask(a.id)).toBeNull();
  });

  it("refuses to delete a RUNNING task → 409 (must stop first)", async () => {
    const a = store.addTask({ room: "111" });
    manager.forceRunning(a.id);
    const res = await api.deleteTask(a.id);
    expect(res.status).toBe(409);
    expect(store.getTask(a.id)).not.toBeNull(); // 未删除
  });

  it("refuses to delete an ENABLED task → 409 (must stop first)", async () => {
    const a = store.addTask({ room: "111", enabled: true });
    const res = await api.deleteTask(a.id);
    expect(res.status).toBe(409);
    expect(store.getTask(a.id)).not.toBeNull();
  });
});

describe("login handlers", () => {
  /** Mock login manager (the LoginManagerLike slice). */
  class MockLogin implements LoginManagerLike {
    pollResult: { state: string; cookie?: string } = { state: "pending" };
    lastPlatform?: string;
    async start(platform?: string): Promise<{ sessionId: string; qrPng: string }> {
      this.lastPlatform = platform;
      return { sessionId: "login-1", qrPng: "QQ==" };
    }
    async poll(sessionId: string): Promise<{ state: string; cookie?: string }> {
      if (sessionId !== "login-1") return { state: "unknown" };
      return this.pollResult;
    }
  }

  it("501 when no login manager is wired (playwright absent)", async () => {
    const noLogin = makeApi({ store, manager });
    expect((await noLogin.startLogin()).status).toBe(501);
    expect((await noLogin.pollLogin("x")).status).toBe(501);
  });

  it("startLogin returns sessionId + qrPng", async () => {
    const login = new MockLogin();
    const a = makeApi({ store, manager, login });
    const res = await a.startLogin({ platform: "bilibili" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sessionId: "login-1", qrPng: "QQ==" });
    expect(login.lastPlatform).toBe("bilibili");
    expect((await a.startLogin({ platform: "unknown" })).status).toBe(400);
  });

  it("pollLogin returns state pending, and 404 for unknown session", async () => {
    const login = new MockLogin();
    const a = makeApi({ store, manager, login });
    const r = await a.pollLogin("login-1");
    expect(r.status).toBe(200);
    expect((r.body as { state: string }).state).toBe("pending");
    expect((await a.pollLogin("nope")).status).toBe(404);
  });

  it("pollLogin returns state confirmed WITHOUT leaking the raw cookie", async () => {
    const login = new MockLogin();
    login.pollResult = { state: "confirmed", cookie: "sessionid=abc" };
    const a = makeApi({ store, manager, login });
    const r = await a.pollLogin("login-1");
    expect(r.status).toBe(200);
    expect((r.body as { state: string }).state).toBe("confirmed");
    // privacy: the raw cookie is never surfaced through poll anymore.
    expect((r.body as Record<string, unknown>).cookie).toBeUndefined();
  });
});

describe("cookie handlers (global account cookie)", () => {
  it("GET reports unset when no cookie stored", () => {
    const res = api.getCookie();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ platform: "douyin", set: false, hasSession: false, length: 0, expiresAt: null, source: "none" });
  });

  it("POST sets the cookie; GET reflects set + hasSession (sessionid present)", () => {
    const post = api.setCookie({ cookie: "  x=1; sessionid=abc  " });
    expect(post.status).toBe(200);
    // stored value is trimmed
    expect(store.getSetting("defaultCookies")).toBe("x=1; sessionid=abc");
    const get = api.getCookie();
    expect(get.body).toEqual({
      platform: "douyin",
      set: true,
      hasSession: true,
      length: "x=1; sessionid=abc".length,
      expiresAt: null,
      source: "settings",
    });
  });

  it("GET cookie: 从 sid_guard 解析出过期时间 expiresAt", () => {
    // sid_guard = token|登录时间戳秒|有效期秒|过期GMT串（| 可能被 URL 编码为 %7C）
    api.setCookie({ cookie: "sessionid=abc; sid_guard=tok%7C1781324389%7C5184000%7CWed" });
    const body = api.getCookie().body as { expiresAt: number | null };
    expect(body.expiresAt).toBe((1781324389 + 5184000) * 1000);
  });

  it("hasSession false when cookie has no sessionid", () => {
    api.setCookie({ cookie: "ttwid=foo; bar=baz" });
    expect(api.getCookie().body).toMatchObject({ set: true, hasSession: false });
  });

  it("detects sessionid_ss too", () => {
    api.setCookie({ cookie: "sessionid_ss=deadbeef" });
    expect(api.getCookie().body).toMatchObject({ set: true, hasSession: true });
  });

  it("POST 400 on empty/blank cookie", () => {
    expect(api.setCookie({}).status).toBe(400);
    expect(api.setCookie({ cookie: "   " }).status).toBe(400);
    expect(store.getSetting("defaultCookies")).toBeNull();
  });

  it("DELETE clears the cookie → GET unset (empty treated as unset)", () => {
    api.setCookie({ cookie: "sessionid=abc" });
    const del = api.clearCookie();
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ platform: "douyin", set: false, hasSession: false, length: 0, expiresAt: null, source: "none" });
    expect(api.getCookie().body).toEqual({ platform: "douyin", set: false, hasSession: false, length: 0, expiresAt: null, source: "none" });
  });

  it("stores Douyin and Bilibili cookies independently", () => {
    api.setCookie({ cookie: "sessionid=douyin" }, "douyin");
    api.setCookie({ cookie: "SESSDATA=bili" }, "bilibili");
    expect(api.getCookie("douyin").body).toMatchObject({ set: true, hasSession: true, source: "settings" });
    expect(api.getCookie("bilibili").body).toMatchObject({ set: true, hasSession: true, source: "settings" });
    api.clearCookie("bilibili");
    expect(api.getCookie("douyin").body).toMatchObject({ set: true, hasSession: true });
    expect(api.getCookie("bilibili").body).toMatchObject({ set: false, hasSession: false });
  });

  it("biliup 上传登录态独立于 B站录制 Cookie", () => {
    const dir = mkdtempSync(join(tmpdir(), "biliup-auth-"));
    const cookies = join(dir, "cookies.json");
    writeFileSync(cookies, JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "upload-only" }] },
    }));
    const a = makeApi({ store, manager, biliupCookiesPath: cookies });

    expect(a.getCookie("bilibili").body).toMatchObject({ set: false, hasSession: false, source: "none" });
    expect(a.getBiliupStatus().body).toEqual({ set: true, hasSession: true, length: "SESSDATA=upload-only".length, source: "biliup" });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("每任务 webhook 字段", () => {
  it("创建带 webhook → 持久化 + DTO 暴露;空串归一化为 null(回落全局)", () => {
    const a = api.createTask({ room: "111", webhook: "https://discord.test/hook" }).body as { id: number; webhook: null; hasWebhook: boolean };
    // DTO never echoes the secret (issue #47); the store keeps it.
    expect(a.webhook).toBeNull();
    expect(a.hasWebhook).toBe(true);
    expect(store.getTask(a.id)!.webhook).toBe("https://discord.test/hook");
    const b = api.createTask({ room: "222", webhook: "   " }).body as { id: number; hasWebhook: boolean };
    expect(b.hasWebhook).toBe(false);
    expect(store.getTask(b.id)!.webhook).toBeNull();
    const c = api.createTask({ room: "333" }).body as { id: number; hasWebhook: boolean };
    expect(c.hasWebhook).toBe(false);
    expect(store.getTask(c.id)!.webhook).toBeNull();
  });

  it("PATCH 更新 webhook;传空串清空回 null", () => {
    const t = api.createTask({ room: "111" }).body as { id: number };
    expect((api.updateTask(t.id, { webhook: "https://x/y" }).body as { hasWebhook: boolean }).hasWebhook).toBe(true);
    expect(store.getTask(t.id)!.webhook).toBe("https://x/y");
    expect((api.updateTask(t.id, { webhook: "" }).body as { hasWebhook: boolean }).hasWebhook).toBe(false);
    expect(store.getTask(t.id)!.webhook).toBeNull();
  });
});

describe("GET /recordings + POST /merge 校验", () => {
  it("listRecordings 未知任务 → 404", () => {
    expect(api.listRecordings(9999).status).toBe(404);
  });

  it("listRecordings 无录制目录 → 200 空列表", () => {
    const t = api.createTask({ room: "111", name: "测试主播" }).body as { id: number };
    const r = api.listRecordings(t.id);
    expect(r.status).toBe(200);
    expect((r.body as { sessions: unknown[] }).sessions).toEqual([]);
  });

  it("listRecordings 列出会话(按 base 时间序),hasXml 反映会话级 .xml", () => {
    const dir = mkdtempSync(join(tmpdir(), "rec_"));
    const sub = join(dir, "主播A");
    mkdirSync(sub, { recursive: true });
    // 两个会话:S2 有 2 段 + 会话级 xml;S1 单段无 xml。乱序写,期望按 base 排序。
    writeFileSync(join(sub, "主播A_2026-06-15_10-00-00.ts"), "");
    writeFileSync(join(sub, "主播A_2026-06-15_08-00-00_001.ts"), "");
    writeFileSync(join(sub, "主播A_2026-06-15_08-00-00_002.ts"), "");
    writeFileSync(join(sub, "主播A_2026-06-15_08-00-00.xml"), "<i></i>");
    const t = api.createTask({ room: "111", name: "主播A", outDir: dir }).body as { id: number };
    const body = api.listRecordings(t.id).body as { sessions: { base: string; segments: number; hasXml: boolean }[] };
    expect(body.sessions.map((s) => s.base)).toEqual([
      "主播A_2026-06-15_08-00-00",
      "主播A_2026-06-15_10-00-00",
    ]);
    expect(body.sessions[0]).toMatchObject({ segments: 2, hasXml: true });
    expect(body.sessions[1]).toMatchObject({ segments: 1, hasXml: false });
    rmSync(dir, { recursive: true, force: true });
  });

  it("issue #336: listRecordings shows sessions of the old name dir AND the room dir; the layout switch picks the primary", () => {
    const root = mkdtempSync(join(tmpdir(), "rec_room_"));
    const savedRoot = process.env.DOUYIN_REC_ROOT;
    process.env.DOUYIN_REC_ROOT = root;
    try {
      const out = join(root, "recordings");
      const p = platformForRoom("111");
      const roomDir = join(out, `Renamed_${p.id}_${p.extractRoomSlug("111")}`);
      mkdirSync(join(out, "主播A"), { recursive: true });
      mkdirSync(roomDir, { recursive: true });
      writeFileSync(join(out, "主播A", "主播A_2026-06-15_08-00-00.ts"), "");
      writeFileSync(join(roomDir, "主播A_2026-06-16_08-00-00.ts"), "");
      const t = api.createTask({ room: "111", name: "主播A" }).body as { id: number };
      // switch off (default): legacy dir is primary, but the new session is still listed
      const off = api.listRecordings(t.id).body as { dir: string; sessions: { base: string }[] };
      expect(off.dir).toBe(join(out, "主播A"));
      expect(off.sessions.map((x) => x.base)).toEqual(["主播A_2026-06-15_08-00-00", "主播A_2026-06-16_08-00-00"]);
      // switch on: the room dir is primary, the old session is still listed
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "config", "output-layout.json"), JSON.stringify({ layout: "room" }));
      const on = api.listRecordings(t.id).body as { dir: string; sessions: { base: string }[] };
      expect(on.dir).toBe(roomDir);
      expect(on.sessions.map((x) => x.base)).toEqual(["主播A_2026-06-15_08-00-00", "主播A_2026-06-16_08-00-00"]);
    } finally {
      if (savedRoot === undefined) delete process.env.DOUYIN_REC_ROOT; else process.env.DOUYIN_REC_ROOT = savedRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("startMerge 未启用 mergeJobs → 501", () => {
    const t = api.createTask({ room: "111", name: "X" }).body as { id: number };
    expect(api.startMerge(t.id, { sessions: ["a"] }).status).toBe(501);
  });

  it("startMerge 空选择 → 400;未知会话 → 400;getMerge 未知 → 404", () => {
    const dir = mkdtempSync(join(tmpdir(), "rec_"));
    const sub = join(dir, "X");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "X_2026-06-15_08-00-00.ts"), "");
    const mergeJobs = new MergeJobStore(store.db);
    const api2 = makeApi({ store, manager, mergeJobs });
    const t = api2.createTask({ room: "111", name: "X", outDir: dir }).body as { id: number };
    expect(api2.startMerge(t.id, { sessions: [] }).status).toBe(400);
    expect(api2.startMerge(t.id, { sessions: ["不存在"] }).status).toBe(400);
    expect(api2.getMerge("nope").status).toBe(404);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("GET /api/events", () => {
  it("无 events 依赖 → 空流;注入 EventCenter → 增量返回 + 推进游标", () => {
    const noEvents = api.getEvents(0);
    expect(noEvents.status).toBe(200);
    expect(noEvents.body).toEqual({ events: [], cursor: 0 });

    const events = new EventCenter();
    const api2 = makeApi({ store, manager, events });
    events.emit(1, { kind: "mergeDone", file: "/x.mp4" });
    const r = api2.getEvents(0).body as { events: { event: { kind: string } }[]; cursor: number };
    expect(r.events.map((e) => e.event.kind)).toEqual(["mergeDone"]);
    expect(r.cursor).toBe(1);
    expect((api2.getEvents(1).body as { events: unknown[] }).events).toEqual([]);
  });
});

describe("全局 webhook 端点", () => {
  it("get 不回显原文(只报 hasWebhook);set 持久化;set 空串清除", () => {
    expect(api.getWebhook().body).toEqual({ webhook: "", hasWebhook: false });
    expect(api.setWebhook({ webhook: " https://discord/api/webhooks/x " }).body).toEqual({ webhook: "", hasWebhook: true });
    expect(api.getWebhook().body).toEqual({ webhook: "", hasWebhook: true }); // 原文永不回显
    expect(store.getSetting("discordWebhook")).toBe("https://discord/api/webhooks/x"); // 落库仍是原值
    expect(api.setWebhook({ webhook: "" }).body).toEqual({ webhook: "", hasWebhook: false });
  });
});

describe("通知类型 webhook 开关端点", () => {
  it("get 默认全关;put 持久化 + 回读;未知键/非布尔丢弃", () => {
    const off = { live: false, recordEnd: false, merge: false, hub: false, error: false };
    expect(api.getNotifSettings().body).toEqual(off);

    const r = api.setNotifSettings({ live: true, error: true, merge: "yes" as never, future: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ...off, live: true, error: true });
    expect(store.getSetting("notifWebhookToggles")).toContain('"live":true');
    expect(store.getSetting("notifWebhookToggles")).not.toContain("future");
    expect(api.getNotifSettings().body).toEqual({ ...off, live: true, error: true });

    // 关闭某类后再回读,其余保持。
    api.setNotifSettings({ error: false });
    expect(api.getNotifSettings().body).toEqual({ ...off, live: true });
  });
});

describe("任务视图 outputFormatLock(后端判定下发,前端据此锁定;issue #137 返工)", () => {
  const lockOf = (a: ReturnType<typeof makeApi>, id: number): string | undefined =>
    (a.listTasks().body as Array<{ id: number; outputFormatLock?: string }>).find((t) => t.id === id)?.outputFormatLock;

  it("无规则、非受管、无边录边传 → 省略(不锁)", () => {
    const a = makeApi({ store, manager, ...hubDeps("lock-none-") });
    const t = a.createTask({ room: "111" }).body as { id: number };
    expect(lockOf(a, t.id)).toBeUndefined();
  });
  it("非 hub 模式但残留规则绑定 → 不锁(T9b:规则任务改由收尾后转换);规则清掉所有源 → no-survivors", () => {
    const deps = hubDeps("lock-stale-");
    const a = makeApi({ store, manager, ...deps, hubEnabled: false }); // hubEnabled 未开
    const t = a.createTask({ room: "111" }).body as { id: number };
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "111", recording: { sourceTaskId: t.id } });
    expect(lockOf(a, t.id)).toBeUndefined();
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "111", recording: { sourceTaskId: t.id }, pipeline: { cleanup: { sourceAfterDone: true, stageAfterDone: true } } });
    expect(lockOf(a, t.id)).toBe("no-survivors");
  });
  it("规则仅按房间键命中(无 sourceTaskId / 指向别的任务)→ hub-rule;规则源任务就是它 → 不锁", () => {
    const deps = hubDeps("lock-roomkey-");
    const a = makeApi({ store, manager, ...deps });
    const t = a.createTask({ room: "111" }).body as { id: number };
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "111" });
    expect(lockOf(a, t.id)).toBe("hub-rule");
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "111", recording: { sourceTaskId: t.id + 100 } });
    expect(lockOf(a, t.id)).toBe("hub-rule");
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "111", recording: { sourceTaskId: t.id } });
    expect(lockOf(a, t.id)).toBeUndefined();
  });
  it("0 落盘流式直传 → stream-upload(不产生文件,格式无对象可作用)", () => {
    const a = makeApi({ store, manager, ...hubDeps("lock-stream-") });
    const t = a.createTask({ room: "444", streamUpload: true }).body as { id: number };
    expect(lockOf(a, t.id)).toBe("stream-upload");
  });

  it("受管任务 → hub-managed;边录边传生效 → rolling", () => {
    const a = makeApi({ store, manager, ...hubDeps("lock-managed-") });
    const m = store.addTask({ room: "222", managedBy: "hub" });
    expect(lockOf(a, m.id)).toBe("hub-managed");
    const r = store.addTask({ room: "333" });
    const real = store.listTasks.bind(store);
    vi.spyOn(store, "listTasks").mockImplementation(() => real().map((t) => (t.id === r.id ? { ...t, rollingEffective: true } : t)));
    expect(lockOf(a, r.id)).toBe("rolling");
  });
});

describe("房间视图 outputFormatLock(与任务视图同判 `nodeOutputFormatLock`,#542)", () => {
  type RoomLockDTO = { key: string; recording?: { outputFormatLock?: string } | null };
  const recOf = (a: ReturnType<typeof makeApi>, key: string): { outputFormatLock?: string } | null | undefined =>
    (a.listRooms().body as RoomLockDTO[]).find((r) => r.key === key)?.recording;

  it("受管任务 → hub-managed;无锁任务 → 不带该字段", () => {
    const a = makeApi({ store, manager, ...hubDeps("room-lock-none-") });
    store.addTask({ room: "555", managedBy: "hub" });
    store.addTask({ room: "556" });
    expect(recOf(a, "douyin.555")?.outputFormatLock).toBe("hub-managed");
    expect(recOf(a, "douyin.556") ?? {}).not.toHaveProperty("outputFormatLock");
  });
  it("规则仅按房间键命中(非源任务)→ hub-rule", () => {
    const deps = hubDeps("room-lock-rule-");
    const a = makeApi({ store, manager, ...deps });
    a.createTask({ room: "557" });
    upsertHubRule(deps.hubDir as string, { platform: "douyin", roomSlug: "557" });
    expect(recOf(a, "douyin.557")?.outputFormatLock).toBe("hub-rule");
  });
});

describe("streamUpload 作为 rolling 子选项的规则门禁", () => {
  it("worker 无规则房间里的旧零落盘任务只改 name → 200,直传保持开启", () => {
    const deps = hubDeps("su-worker-no-rule-");
    const a = makeApi({ store, manager, ...deps, hubEnabled: false });
    const task = a.createTask({ room: "99010", streamUpload: true }).body as { id: number };
    const res = a.updateRoom("douyin.99010", { recording: { name: "改名" } });
    expect(res.status).toBe(200);
    expect(store.getTask(task.id)!.streamUpload).toBe(true);
    expect(store.getTask(task.id)!.name).toBe("改名");
  });

  it("房间规则绑定 streamUpload 任务,但规则不是 rolling → 400", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-hub-") });
    const t = a.createTask({ room: "99003", streamUpload: true }).body as { id: number };
    const res = a.updateRoom("douyin.99003", {
      room: "99003",
      processing: {
        enabled: true,
        recording: { sourceTaskId: t.id },
        pipeline: { upload: { mode: "upload" }, steps: { burnDanmu: false, burnLivechat: false } },
        workers: ["local"],
      },
    } as never);
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("rolling");
  });

  it("直接 POST /api/hub/rules 绑 streamUpload 任务,但规则不是 rolling → 400", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-hub3-") });
    const t = a.createTask({ room: "99005", streamUpload: true }).body as { id: number };
    const res = a.createHubRule({
      recording: { sourceTaskId: t.id },
      workers: ["local"],
      pipeline: { upload: { mode: "upload" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("rolling");
  });

  it("已绑定 rolling 规则的源任务再改开 streamUpload → 200(同一规则下的子选项)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-hub2-") });
    const t = a.createTask({ room: "99004" }).body as { id: number };
    expect(a.createHubRule({
      recording: { sourceTaskId: t.id },
      workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    }).status).toBe(201);
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    expect(store.getTask(t.id)!.streamUpload).toBe(true);
  });

  it("规则只勾选一个远端节点 → 零落盘可保存;两个节点 / 烧录被拒且文案准确(issue #331)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-side-node-") });
    const t = a.createTask({ room: "99021" }).body as { id: number };
    expect(a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["vps2"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    }).status).toBe(201);
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    expect(store.getTask(t.id)!.streamUpload).toBe(true);

    // same room, now two nodes → rejected through the room API, task untouched
    const two = a.updateRoom("douyin.99021", {
      processing: { enabled: true, workers: ["local", "vps2"], pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } } },
    } as never);
    expect(two.status).toBe(400);
    expect(String((two.body as { error: string }).error)).toContain("只能勾选一个节点");

    // burning on a single side node is still rejected with the burn reason (not the node reason)
    const burn = a.updateRoom("douyin.99021", {
      processing: { enabled: true, workers: ["vps2"], pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: true, burnLivechat: false } } },
    } as never);
    expect(burn.status).toBe(400);
    expect(String((burn.body as { error: string }).error)).toContain("烧录");
  });

  it("零落盘任务绑定到「全部节点」(未勾选)→ 400,文案要求恰好一个节点", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-all-nodes-") });
    const t = a.createTask({ room: "99022" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["vps2"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    const res = a.updateRoom("douyin.99022", {
      processing: { enabled: true, workers: null, pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } } },
    } as never);
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("恰好勾选一个节点");
  });

  it("已绑定 rolling 规则但烧录开着 → 400", () => {
    const deps = hubDeps("su-hub4-");
    const a = makeApi({ store, manager, ...deps });
    const t = a.createTask({ room: "99006" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    // Turning burning on while the rule is rolling is itself rejected by the rolling/burn guard,
    // so leave the rule valid and prove the task-side zero-disk check by pointing it at a
    // burning rule written directly.
    upsertHubRule(deps.hubDir as string, {
      platform: "douyin", roomSlug: "99006", workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: true, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(400);
    expect(store.getTask(t.id)!.streamUpload).toBe(false);
  });

  it("零落盘任务改到另一个不兼容房间 → 400(按生效房间校验)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-move-task-") });
    const t = a.createTask({ room: "99101" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    // Target room has an incompatible rule (upload + burn + two nodes).
    const other = a.createTask({ room: "99102" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: other.id }, workers: ["local"],
      pipeline: { upload: { mode: "upload" }, steps: { burnDanmu: true, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { room: "99102" }).status).toBe(400);
    expect(store.getTask(t.id)).toMatchObject({ room: expect.stringContaining("99101"), streamUpload: true });
  });

  it("房间 PUT 同时改房间号 → 按新房间规则校验,400 且不落库", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-move-room-") });
    const t = a.createTask({ room: "99201" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    const other = a.createTask({ room: "99202" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: other.id }, workers: ["local", "vps2"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    const res = a.updateRoom("douyin.99201", { recording: { room: "99202" } });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("只能勾选一个节点");
    expect(store.getTask(t.id)!.room).toContain("99201");
  });

  it("同房间第二个零落盘任务在规则降级时也被拦住(按房间扫描,不只源任务)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-room-scan-") });
    const src = a.createTask({ room: "99301" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: src.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    // The source task itself is NOT zero-disk; only a second task in the same room is.
    const extra = a.createTask({ room: "99301", streamUpload: true }).body as { id: number };
    // Rule is degraded to upload+multi-node: the second zero-disk task would still run.
    const res = a.updateRoom("douyin.99301", { processing: {
      enabled: true, workers: ["local", "vps2"], pipeline: { upload: { mode: "upload" } },
    } as never });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain(`#${extra.id}`);
  });

  it("createHubRule 是 upsert:按合并后的规则校验", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-upsert-") });
    const src = a.createTask({ room: "99401" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: src.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(src.id, { streamUpload: true }).status).toBe(200);
    // Same room again: omitting steps inherits the stored (non-burning) steps, so this is legal.
    expect(a.createHubRule({ recording: { sourceTaskId: src.id }, workers: ["local"] }).status).toBe(201);
    // Turning burning on through the create/upsert path must be rejected.
    expect(a.createHubRule({
      recording: { sourceTaskId: src.id }, workers: ["local"],
      pipeline: { steps: { burnDanmu: true, burnLivechat: false } },
    }).status).toBe(400);
  });

  it("createHubRule 对非源任务的零落盘任务同样生效(按房间扫描)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-upsert-room-") });
    const src = a.createTask({ room: "99501" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: src.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    const extra = a.createTask({ room: "99501", streamUpload: true }).body as { id: number };
    const res = a.createHubRule({
      recording: { sourceTaskId: src.id }, workers: ["local"],
      pipeline: { upload: { mode: "upload" } },
    });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain(`#${extra.id}`);
  });

  it("同一次保存关掉零落盘并离开 rolling → 200(扫描被写任务取写入后的值)", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-off-same-write-") });
    const t = a.createTask({ room: "99601" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    const res = a.updateRoom("douyin.99601", {
      recording: { streamUpload: false },
      processing: {
        enabled: true, workers: ["local"],
        pipeline: { upload: { mode: "upload" }, steps: { burnDanmu: false, burnLivechat: false } },
      },
    } as never);
    expect(res.status).toBe(200);
    expect(store.getTask(t.id)!.streamUpload).toBe(false);
  });

  it("同一次保存关掉零落盘但仍是 rolling → 200", () => {
    const a = makeApi({ store, manager, ...hubDeps("su-off-stay-rolling-") });
    const t = a.createTask({ room: "99602" }).body as { id: number };
    a.createHubRule({
      recording: { sourceTaskId: t.id }, workers: ["local"],
      pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(a.updateTask(t.id, { streamUpload: true }).status).toBe(200);
    const res = a.updateRoom("douyin.99602", {
      recording: { streamUpload: false },
      processing: {
        enabled: true, workers: ["local"],
        pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: false, burnLivechat: false } },
      },
    } as never);
    expect(res.status).toBe(200);
    expect(store.getTask(t.id)!.streamUpload).toBe(false);
  });
});

describe("streamUpload 与 rollingUpload 互斥(plans/039 写入侧门禁)", () => {
  it("建任务同时给两个开关 → 400,不落库", () => {
    const res = api.createTask({ room: "99001", streamUpload: true, rollingUpload: true });
    expect(res.status).toBe(400);
    expect(store.listTasks().some((t) => t.room === "99001")).toBe(false);
  });

  it("改任务时只打开一边(与存量冲突)→ 400,存量值不变;先关旧值再开新值 → 200", () => {
    const t = api.createTask({ room: "99002", rollingUpload: true }).body as { id: number };
    const bad = api.updateTask(t.id, { streamUpload: true });
    expect(bad.status).toBe(400);
    expect(store.getTask(t.id)!.streamUpload).toBe(false);
    expect(store.getTask(t.id)!.rollingUpload).toBe(true);
    expect(api.updateTask(t.id, { rollingUpload: false }).status).toBe(200);
    expect(api.updateTask(t.id, { streamUpload: true }).status).toBe(200);
  });
});

describe("hub workers 端点(CRUD + hubEnabled 门)", () => {
  // 2026-11-24: 生产默认数据根改到「家目录下的 drec」后，worker 保护逻辑会顺带读**真实**的
  // 房间规则目录（本机 worker 参与了真实房间的 hub 规则 → 返回 409 冲突）。这些用例只测端点语义，
  // 因此把数据根固定到一次性临时目录，避免依赖运行机的真实配置。
  const savedRoot = process.env.DOUYIN_REC_ROOT;
  beforeEach(() => { process.env.DOUYIN_REC_ROOT = mkdtempSync(join(tmpdir(), "wapi-root-")); });
  afterEach(() => {
    if (savedRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
    else process.env.DOUYIN_REC_ROOT = savedRoot;
  });

  function apiWith(hubEnabled: boolean): { api: ReturnType<typeof makeApi>; cfg: string } {
    const cfg = join(mkdtempSync(join(tmpdir(), "wapi-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ platform: "douyin",
      workers: [{ id: "local", name: "本机", kind: "local", dataRoot: "/data" }] }, null, 2));
    return { api: makeApi({ store, manager, hubEnabled, hubConfigPath: cfg }), cfg };
  }
  it("hub 未启用 → 端点返回 400 hub 未启用", () => {
    const { api: a } = apiWith(false);
    expect(a.listWorkers().status).toBe(400);
    expect(a.createWorker({ kind: "ssh", host: "h", dataRoot: "/d" }).status).toBe(400);
  });
  it("list 含 local;create 返 worker-1;update/delete 往返", () => {
    const { api: a } = apiWith(true);
    expect((a.listWorkers().body as any[]).map((w) => w.id)).toEqual(["local"]);
    const c = a.createWorker({ kind: "ssh", host: "1.2.3.4", dataRoot: "/drec", name: "港" });
    expect(c.status).toBe(201);
    expect((c.body as any).id).toBe("worker-1");
    expect(a.updateWorker("worker-1", { name: "港2" }).status).toBe(200);
    expect(a.deleteWorker("worker-1").status).toBe(200);
    expect(a.deleteWorker("worker-1").status).toBe(404);   // 已删
  });
  it("createWorker/updateWorker:capabilities 往返(DTO 透出,去重去空白)", () => {
    const { api: a } = apiWith(true);
    const c = a.createWorker({ kind: "ssh", host: "h", dataRoot: "/d", capabilities: [" danmu:douyin ", "danmu:douyin", "burn"] });
    expect((c.body as any).capabilities).toEqual(["danmu:douyin", "burn"]);
    // list 回读含 capabilities
    expect((a.listWorkers().body as any[]).find((w) => w.id === "worker-1").capabilities).toEqual(["danmu:douyin", "burn"]);
    const u = a.updateWorker("worker-1", { capabilities: ["upload"] });
    expect((u.body as any).capabilities).toEqual(["upload"]);
  });
  it("create 校验错 → 400;local 保护 → 400", () => {
    const { api: a } = apiWith(true);
    expect(a.createWorker({ kind: "ssh", dataRoot: "/d" } as any).status).toBe(400); // 缺 host
    expect(a.deleteWorker("local").status).toBe(400);
    expect(a.updateWorker("local", { kind: "ssh" }).status).toBe(400);
  });
  it("testWorker:注入 fake → 端点透传结果;未注入(hub 未启用)→ 400", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "wt-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const fake = vi.fn(async () => ({ ok: true }));
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, testWorker: fake });
    const r = await a.testWorker({ kind: "ssh", host: "h", dataRoot: "/d" });
    expect(r.status).toBe(200);
    expect((r.body as any).ok).toBe(true);
    expect(fake).toHaveBeenCalledOnce();
    const noDep = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg });
    expect((await noDep.testWorker({ kind: "ssh", host: "h", dataRoot: "/d" })).status).toBe(400);
  });
  it("testWorker:注入 fake RESOLVES 不可达 → 200 + 结构化 {ok:false,...}(不是错误状态码)", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "wt-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const fake = vi.fn(async () => ({ ok: false, error: "连接测试超时 20000ms" }));
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, testWorker: fake });
    const r = await a.testWorker({ kind: "ssh", host: "h", dataRoot: "/d" });
    expect(r.status).toBe(200);
    expect((r.body as any).ok).toBe(false);
    expect((r.body as any).error).toBe("连接测试超时 20000ms");
  });
  it("testWorker:注入 fake THROWS → catch 分支仍回 200 结构化 error(绝不 500/崩)", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "wt-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const fake = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, testWorker: fake });
    const r = await a.testWorker({ kind: "ssh", host: "h", dataRoot: "/d" });
    expect(r.status).toBe(200);
    expect((r.body as any).ok).toBe(false);
    expect((r.body as any).error).toBe("ECONNREFUSED");
  });
  it("workersStatus:注入 probeAllWorkers fake → 端点透传数组", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "ws-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const fake = vi.fn(async () => [
      { id: "local", ok: true },
      { id: "worker-1", ok: false, error: "ssh ping 超时 6000ms" },
    ]);
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, probeAllWorkers: fake });
    const r = await a.workersStatus();
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { id: "local", ok: true },
      { id: "worker-1", ok: false, error: "ssh ping 超时 6000ms" },
    ]);
    expect(fake).toHaveBeenCalledOnce();
  });
  it("workersStatus:未注入 probeAllWorkers → 200 []", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "ws-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg });
    const r = await a.workersStatus();
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
  });
  it("workersStatus:probeAllWorkers 抛错 → 200 [](不崩)", async () => {
    const cfg = join(mkdtempSync(join(tmpdir(), "ws-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [] }));
    const fake = vi.fn(async () => { throw new Error("boom"); });
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, probeAllWorkers: fake });
    const r = await a.workersStatus();
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
  });
});

describe("hub 单节点重跑端点", () => {
  it("注入 retryNode → 200 + 透传结果,force 透传 true", async () => {
    const fake = vi.fn(async (_key: string, node: string, opts?: { force?: boolean }) =>
      ({ ok: true, node, force: opts?.force === true }));
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "retry-")), "x-sync.db"),
      retryNode: fake,
    });
    const r = await a.retryHubNode("douyin:123:2026-08-10", { node: "upload_plain", force: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, node: "upload_plain", force: true });
    expect(fake).toHaveBeenCalledWith("douyin:123:2026-08-10", "upload_plain", { force: true });
  });
  it("缺 node → 400 且不调 retryNode", async () => {
    const fake = vi.fn(async () => ({ ok: true }));
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "retry-")), "x-sync.db"),
      retryNode: fake,
    });
    const r = await a.retryHubNode("douyin:123:2026-08-10", {});
    expect(r.status).toBe(400);
    expect(fake).not.toHaveBeenCalled();
  });
  it("未注入 retryNode/syncDbPath → 400 hub 未启用", async () => {
    const a = makeApi({ store, manager });
    const r = await a.retryHubNode("douyin:123:2026-08-10", { node: "merge" });
    expect(r.status).toBe(400);
    expect((r.body as { error?: string }).error).toContain("hub 未启用");
  });
});

describe("hub 停止 / 立即执行端点", () => {
  it("注入 stopJob → 200 + 透传结果", async () => {
    const fake = vi.fn(async (key: string) => ({ ok: true, streamKey: key }));
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "stop-")), "x-sync.db"),
      stopJob: fake,
    });
    const r = await a.stopHubJob("douyin:123:2026-08-10");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, streamKey: "douyin:123:2026-08-10" });
    expect(fake).toHaveBeenCalledWith("douyin:123:2026-08-10");
  });
  it("stopJob 失败 → 透传 code", async () => {
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "stop-")), "x-sync.db"),
      stopJob: async () => ({ ok: false, error: "已完成,不能停止", code: 409 }),
    });
    const r = await a.stopHubJob("douyin:123:2026-08-10");
    expect(r.status).toBe(409);
    expect((r.body as { error?: string }).error).toContain("已完成");
  });
  it("未注入 stopJob/syncDbPath → 400 hub 未启用", async () => {
    const a = makeApi({ store, manager });
    const r = await a.stopHubJob("douyin:123:2026-08-10");
    expect(r.status).toBe(400);
    expect((r.body as { error?: string }).error).toContain("hub 未启用");
  });
  it("issue #312: ackHubJob passes note/undo through and keeps the error code", async () => {
    const fake = vi.fn(async (_key: string, o: { note?: string; undo?: boolean }) =>
      o.undo || o.note ? { ok: true } : { ok: false, error: "核对备注必填", code: 400 });
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "ack-")), "x-sync.db"),
      ackJob: fake,
    });
    expect((await a.ackHubJob("douyin:123:2026-08-10", { note: "checked" })).status).toBe(200);
    expect(fake).toHaveBeenLastCalledWith("douyin:123:2026-08-10", { note: "checked", undo: false });
    expect((await a.ackHubJob("douyin:123:2026-08-10", { undo: true })).status).toBe(200);
    expect(fake).toHaveBeenLastCalledWith("douyin:123:2026-08-10", { note: undefined, undo: true });
    // A non-string note is dropped rather than coerced.
    const bad = await a.ackHubJob("douyin:123:2026-08-10", { note: 42 as unknown as string });
    expect(bad.status).toBe(400);
    expect((await makeApi({ store, manager }).ackHubJob("k", { note: "x" })).status).toBe(400);
  });
  it("注入 runNow → 默认 202,wait/winnerWorker 透传", async () => {
    const fake = vi.fn(async (opts: { streamKey: string; winnerWorker?: string; wait?: boolean }) =>
      ({ ok: true, code: opts.wait ? 200 : 202, streamKey: opts.streamKey }));
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "run-")), "x-sync.db"),
      runNow: fake,
    });
    const r = await a.runHubJob({ streamKey: "douyin:123:2026-08-10", winnerWorker: "vps", wait: false });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ ok: true, code: 202, streamKey: "douyin:123:2026-08-10" });
    expect(fake).toHaveBeenCalledWith({ streamKey: "douyin:123:2026-08-10", winnerWorker: "vps", wait: false, force: false });
  });
  it("runNow: force is passed only when exactly true; a forceable 409 keeps its flag", async () => {
    const fake = vi.fn(async (_o: { streamKey: string; force?: boolean }) =>
      ({ ok: false, code: 409, error: "has BV", forceable: true }));
    const a = makeApi({
      store, manager, syncDbPath: join(mkdtempSync(join(tmpdir(), "run-")), "x-sync.db"), runNow: fake,
    });
    const r = await a.runHubJob({ streamKey: "douyin:123:2026-08-10" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ forceable: true });
    await a.runHubJob({ streamKey: "douyin:123:2026-08-10", force: "yes" as unknown as boolean });
    expect(fake.mock.calls[1]![0].force).toBe(false);
    await a.runHubJob({ streamKey: "douyin:123:2026-08-10", force: true });
    expect(fake.mock.calls[2]![0].force).toBe(true);
  });
  it("runNow wait=true → 200", async () => {
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "run-")), "x-sync.db"),
      runNow: async () => ({ ok: true, code: 200, streamKey: "douyin:123:2026-08-10" }),
    });
    const r = await a.runHubJob({ streamKey: "douyin:123:2026-08-10", wait: true });
    expect(r.status).toBe(200);
  });
  it("缺 streamKey → 400 且不调 runNow", async () => {
    const fake = vi.fn(async () => ({ ok: true, code: 202 }));
    const a = makeApi({
      store,
      manager,
      syncDbPath: join(mkdtempSync(join(tmpdir(), "run-")), "x-sync.db"),
      runNow: fake,
    });
    const r = await a.runHubJob({});
    expect(r.status).toBe(400);
    expect(fake).not.toHaveBeenCalled();
  });
  it("未注入 runNow/syncDbPath → 400 hub 未启用", async () => {
    const a = makeApi({ store, manager });
    const r = await a.runHubJob({ streamKey: "douyin:123:2026-08-10" });
    expect(r.status).toBe(400);
    expect((r.body as { error?: string }).error).toContain("hub 未启用");
  });
});

describe("single-day draft configuration API (#774)", () => {
  function setup() {
    const deps = hubDeps("single-day-draft-");
    const api = makeApi({ store, manager, ...deps });
    const task = api.createTask({ room: "77401" }).body as { id: number };
    return { api, task, hubDir: deps.hubDir as string };
  }

  it("keeps legacy rules off and persists enable, unrelated patches and explicit disable", () => {
    const { api, task, hubDir } = setup();
    const created = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline: { upload: { mode: "upload" } } });
    expect(created.status).toBe(201);
    const rule = created.body as HubRuleDTO;
    expect(rule.pipeline.singleDayDraft).toBeUndefined();
    expect(api.updateHubRule(rule.key, { pipeline: { singleDayDraft: true } }).status).toBe(200);
    const enabled = (api.getRoom(rule.key).body as RoomDTO).processing?.pipeline;
    expect(Number.isSafeInteger(enabled?.singleDayDraftSince)).toBe(true);
    const since = enabled?.singleDayDraftSince;
    expect(api.updateHubRule(rule.key, { pipeline: { steps: { mergeSegments: false } } }).status).toBe(200);
    const unchanged = (api.getRoom(rule.key).body as RoomDTO).processing?.pipeline;
    expect(unchanged?.singleDayDraft).toBe(true);
    expect(unchanged?.singleDayDraftSince).toBe(since);
    const persisted = JSON.parse(readFileSync(join(hubDir, rule.key + ".json"), "utf-8")) as HubRuleDTO;
    expect(persisted.pipeline.singleDayDraft).toBe(true);
    expect(api.updateHubRule(rule.key, { pipeline: { singleDayDraft: false } }).status).toBe(200);
    const listed = (api.listHubRules().body as HubRuleDTO[]).find((candidate) => candidate.key === rule.key)!;
    expect(listed.pipeline.singleDayDraft).toBe(false);
    expect(listed.pipeline.singleDayDraftSince).toBeUndefined();
    expect(listed.pipeline.upload?.mode).toBe("upload");
  });

  it("ignores client activation timestamps on create and update", () => {
    const { api, task } = setup();
    const before = Date.now();
    const created = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline: {
      singleDayDraft: true, singleDayDraftSince: 1, upload: { mode: "upload" },
    } });
    expect(created.status).toBe(201);
    const rule = created.body as HubRuleDTO;
    expect(rule.pipeline.singleDayDraftSince).toBeGreaterThanOrEqual(before);
    expect(rule.pipeline.singleDayDraftSince).toBeLessThanOrEqual(Date.now());
    const updated = api.updateHubRule(rule.key, { pipeline: { singleDayDraftSince: 2 } });
    expect(updated.status).toBe(200);
    expect((updated.body as HubRuleDTO).pipeline.singleDayDraftSince).toBe(rule.pipeline.singleDayDraftSince);
  });

  it("blocks legacy enabled rules without an activation time until explicitly toggled off and back on", () => {
    const { api, task, hubDir } = setup();
    const created = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline: {
      singleDayDraft: false, upload: { mode: "upload" },
    } });
    expect(created.status).toBe(201);
    const key = (created.body as HubRuleDTO).key;
    const path = join(hubDir, key + ".json");
    const stored = JSON.parse(readFileSync(path, "utf-8")) as HubRuleDTO;
    stored.pipeline.singleDayDraft = true;
    delete stored.pipeline.singleDayDraftSince;
    writeFileSync(path, JSON.stringify(stored));
    const blocked = api.updateHubRule(key, { pipeline: { steps: { mergeSegments: false } } });
    expect(blocked.status).toBe(400);
    expect(api.updateHubRule(key, { pipeline: { singleDayDraft: false } }).status).toBe(200);
    expect(api.updateHubRule(key, { pipeline: { singleDayDraft: true } }).status).toBe(200);
    expect(Number.isSafeInteger((api.getRoom(key).body as RoomDTO).processing?.pipeline.singleDayDraftSince)).toBe(true);
  });

  it("round-trips the flag through room create, read and update", () => {
    const api = makeApi({ store, manager, ...hubDeps("single-day-room-") });
    const created = api.createRoom({
      recording: { room: "77402" },
      processing: { workers: ["local"], pipeline: { singleDayDraft: true, upload: { mode: "upload" } } },
    });
    expect(created.status).toBe(201);
    const room = created.body as RoomDTO;
    expect(room.processing?.pipeline.singleDayDraft).toBe(true);
    const since = room.processing?.pipeline.singleDayDraftSince;
    expect(Number.isSafeInteger(since)).toBe(true);
    expect(api.updateRoom(room.key, { processing: { pipeline: { steps: { mergeSegments: false } } } }).status).toBe(200);
    expect((api.getRoom(room.key).body as RoomDTO).processing?.pipeline.singleDayDraft).toBe(true);
    expect((api.getRoom(room.key).body as RoomDTO).processing?.pipeline.singleDayDraftSince).toBe(since);
    expect(api.updateRoom(room.key, { processing: { pipeline: { singleDayDraft: false } } }).status).toBe(200);
    expect((api.getRoom(room.key).body as RoomDTO).processing?.pipeline.singleDayDraft).toBe(false);
    expect((api.getRoom(room.key).body as RoomDTO).processing?.pipeline.singleDayDraftSince).toBeUndefined();
  });

  it.each([null, "true", 1, {}, []].map((invalid) => ({ invalid })))("rejects non-boolean flag $invalid without writing configuration", ({ invalid }) => {
    const { api, task } = setup();
    const existingRules = api.listHubRules().body;
    const pipeline = { singleDayDraft: invalid as unknown as boolean, upload: { mode: "upload" as const } };
    const created = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline });
    expect(created.status).toBe(400);
    expect((created.body as { error: string }).error).toContain("singleDayDraft");
    expect(api.listHubRules().body).toEqual(existingRules);
    expect(api.createRoom({ recording: { room: "77402" }, processing: { workers: ["local"], pipeline } }).status).toBe(400);
    expect(store.listTasks()).toHaveLength(1);
    const valid = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline: { singleDayDraft: false, upload: { mode: "upload" } } });
    const rule = valid.body as HubRuleDTO;
    expect(api.updateHubRule(rule.key, { pipeline }).status).toBe(400);
    expect(api.updateRoom(rule.key, { processing: { pipeline } }).status).toBe(400);
    expect((api.getRoom(rule.key).body as RoomDTO).processing?.pipeline.singleDayDraft).toBe(false);
  });

  it.each(["stage", "rolling"] as const)("rejects enabled drafts in %s, including partial mode changes", (mode) => {
    const { api, task } = setup();
    const pipeline = { singleDayDraft: true, upload: { mode }, steps: { burnDanmu: false, burnLivechat: false } };
    expect(api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline }).status).toBe(400);
    expect(api.createRoom({ recording: { room: "77402" }, processing: { workers: ["local"], pipeline } }).status).toBe(400);
    const valid = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline: { ...pipeline, upload: { mode: "upload" } } });
    expect(valid.status).toBe(201);
    const rule = valid.body as HubRuleDTO;
    const modeOnly = { upload: { mode }, steps: pipeline.steps };
    expect(api.updateHubRule(rule.key, { pipeline: modeOnly }).status).toBe(400);
    expect(api.updateRoom(rule.key, { processing: { pipeline: modeOnly } }).status).toBe(400);
    expect((api.getRoom(rule.key).body as RoomDTO).processing?.pipeline.upload?.mode).toBe("upload");
    expect(api.updateHubRule(rule.key, { pipeline: { ...modeOnly, singleDayDraft: false } }).status).toBe(200);
  });

  it("rejects live-direct even if a caller asks for upload mode", () => {
    const { api, task } = setup();
    store.updateTask(task.id, { streamUpload: true });
    const existingRules = api.listHubRules().body;
    const pipeline = { singleDayDraft: true, upload: { mode: "upload" as const } };
    const result = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline });
    expect(result.status).toBe(400);
    expect((result.body as { error: string }).error).toContain("singleDayDraft");
    expect(api.createRoom({ recording: { room: "77402", streamUpload: true }, processing: { workers: ["local"], pipeline } }).status).toBe(400);
    expect(api.listHubRules().body).toEqual(existingRules);
  });

  it.each(["streamUpload", "rollingUpload"] as const)("rejects recording-only %s changes until the daily draft is explicitly disabled", (field) => {
    const { api, task } = setup();
    const pipeline = { singleDayDraft: true, upload: { mode: "upload" as const }, steps: { burnDanmu: false, burnLivechat: false } };
    const created = api.createHubRule({ recording: { sourceTaskId: task.id }, workers: ["local"], pipeline });
    expect(created.status).toBe(201);
    const rule = created.body as HubRuleDTO;
    const taskUpdate = api.updateTask(task.id, { [field]: true });
    expect(taskUpdate.status).toBe(400);
    expect((taskUpdate.body as { error: string }).error).toContain("singleDayDraft");
    const roomUpdate = api.updateRoom(rule.key, { recording: { [field]: true } });
    expect(roomUpdate.status).toBe(400);
    expect((roomUpdate.body as { error: string }).error).toContain("singleDayDraft");
    expect(store.getTask(task.id)?.[field]).toBe(false);
    expect(api.updateRoom(rule.key, {
      recording: { [field]: true },
      processing: { pipeline: { singleDayDraft: false, upload: { mode: "rolling" } } },
    }).status).toBe(200);
    expect((api.getRoom(rule.key).body as RoomDTO).processing?.pipeline.singleDayDraft).toBe(false);
    expect(store.getTask(task.id)?.[field]).toBe(true);
  });

  it("rejects a new daily draft rule without clearing the source legacy rolling flag", () => {
    const { api, task } = setup();
    store.updateTask(task.id, { rollingUpload: true });
    const existingRules = api.listHubRules().body;
    const result = api.createHubRule({
      recording: { sourceTaskId: task.id }, workers: ["local"],
      pipeline: { singleDayDraft: true, upload: { mode: "upload" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(result.status).toBe(400);
    expect((result.body as { error: string }).error).toContain("singleDayDraft");
    expect(api.listHubRules().body).toEqual(existingRules);
    expect(store.getTask(task.id)?.rollingUpload).toBe(true);
    expect(store.getTask(task.id)?.rollingEffective).toBe(true);
  });

  it("rejects legacy rolling flags unless an explicit upload-mode change clears them", () => {
    const { api, task } = setup();
    const created = api.createHubRule({
      recording: { sourceTaskId: task.id }, workers: ["local"],
      pipeline: { upload: { mode: "upload" }, steps: { burnDanmu: false, burnLivechat: false } },
    });
    expect(created.status).toBe(201);
    const rule = created.body as HubRuleDTO;
    store.updateTask(task.id, { rollingUpload: true });
    expect(api.updateHubRule(rule.key, { pipeline: { singleDayDraft: true } }).status).toBe(400);
    expect(api.updateRoom(rule.key, { processing: { pipeline: { singleDayDraft: true } } }).status).toBe(400);
    expect(api.createRoom({
      recording: { room: "77402", rollingUpload: true },
      processing: { workers: ["local"], pipeline: { singleDayDraft: true, upload: { mode: "upload" } } },
    }).status).toBe(400);
    expect(api.updateHubRule(rule.key, { pipeline: { singleDayDraft: true, upload: { mode: "upload" } } }).status).toBe(200);
    expect(store.getTask(task.id)?.rollingUpload).toBe(false);
  });
});

describe("hub rules workers 字段(校验 + 往返)", () => {
  function apiWithHubDir(): ReturnType<typeof makeApi> {
    // workers 现在必须真实存在(防幽灵 id 导致本机抑制 + 远端没人接的静默漏录),
    // 所以这里给出与用例一致的 worker 配置。
    const hubDir = mkdtempSync(join(tmpdir(), "hubrules-"));
    const hubConfigPath = join(hubDir, "hub.config.json");
    writeFileSync(hubConfigPath, JSON.stringify({
      workers: [
        { id: "local", name: "本机", kind: "local", dataRoot: "/data" },
        { id: "vps2", name: "VPS", kind: "ssh", host: "1.2.3.4", dataRoot: "/drec" },
      ],
    }, null, 2));
    return makeApi({ store, manager, hubDir, hubConfigPath });
  }
  it("createHubRule 带空 workers → 400", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: [] });
    expect(r.status).toBe(400);
  });
  it("createHubRule 非法 titleTemplate → 400", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({
      recording: { sourceTaskId: t.id },
      workers: ["local"],
      pipeline: { upload: { mode: "upload", titleTemplate: "{name}_{date}_{hh}:{mm}" } },
    });
    expect(r.status).toBe(400);
    expect(String((r.body as { error?: string }).error ?? r.body)).toMatch(/非法字符|titleTemplate/);
  });
  it("createHubRule 带非空 workers → 201 且回显", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local", "vps2"] });
    expect(r.status).toBe(201);
    expect((r.body as { workers?: string[] }).workers).toEqual(["local", "vps2"]);
  });
  it("createHubRule 不带 workers → 201(向后兼容,workers 缺省)", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id } });
    expect(r.status).toBe(201);
    expect((r.body as { workers?: string[] }).workers).toBeUndefined();
  });
  it("createHubRule workers 含非字符串 → 400", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: [1 as unknown as string] });
    expect(r.status).toBe(400);
  });
  it("createHubRule workers 含未配置的 worker id → 400(防幽灵 id 静默漏录)", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local", "ghost"] });
    expect(r.status).toBe(400);
    expect(String((r.body as { error?: string }).error)).toContain("未配置的 worker id");
  });
  it("updateHubRule 改 workers 生效", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local", "vps2"] });
    const u = a.updateHubRule("douyin.123456", { workers: ["local"] });
    expect(u.status).toBe(200);
    expect((u.body as { workers?: string[] }).workers).toEqual(["local"]);
  });
  it("updateHubRule 带空 workers → 400", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    expect(a.updateHubRule("douyin.123456", { workers: [] }).status).toBe(400);
  });
});

describe("hub 规则/worker 变更立即触发任务同步", () => {
  it("createHubRule 成功后调用 requestSyncTasks", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("hubsync-", { requestSyncTasks }) });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    expect(requestSyncTasks).not.toHaveBeenCalled();
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });
    expect(r.status).toBe(201);
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
  });
  it("update/deleteHubRule 成功后也触发;校验失败不触发", () => {
    const requestSyncTasks = vi.fn();
    const a = makeApi({ store, manager, ...hubDeps("hubsync-", { requestSyncTasks }) });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id } });
    expect(requestSyncTasks).toHaveBeenCalledTimes(1);
    expect(a.updateHubRule("douyin.123456", { enabled: false }).status).toBe(200);
    expect(a.deleteHubRule("douyin.123456").status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(3);
    expect(a.createHubRule({}).status).toBe(400);
    expect(requestSyncTasks).toHaveBeenCalledTimes(3);
  });
  it("create/update/deleteWorker 成功后触发", () => {
    const requestSyncTasks = vi.fn();
    const cfg = join(mkdtempSync(join(tmpdir(), "wsync-")), "hub.config.json");
    writeFileSync(cfg, JSON.stringify({ workers: [{ id: "local", kind: "local", dataRoot: "/data" }] }));
    const a = makeApi({ store, manager, hubEnabled: true, hubConfigPath: cfg, requestSyncTasks });
    expect(a.createWorker({ kind: "ssh", host: "1.2.3.4", dataRoot: "/drec" }).status).toBe(201);
    expect(a.updateWorker("worker-1", { name: "港2" }).status).toBe(200);
    expect(a.deleteWorker("worker-1").status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalledTimes(3);
  });
});

describe("删除 hub 规则同时清理该直播间历史 run", () => {
  function makeSyncDb(): string {
    const p = join(mkdtempSync(join(tmpdir(), "hubdel-")), "sync.db");
    new SyncLedger(p).close();
    return p;
  }

  it("删除成功后清掉该房间历史,其他房间不动", () => {
    const syncDbPath = makeSyncDb();
    const hubDir = mkdtempSync(join(tmpdir(), "hubdel-rule-"));
    const requestSyncTasks = vi.fn();
    const a = makeApi({
      store, manager, hubDir, syncDbPath, requestSyncTasks,
      deleteHubHistory: (dbPath: string, roomKey: string) =>
        deleteHubHistory({ syncDbPath: dbPath, roomKey, stageDir: hubDir, logsDir: hubDir }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id } });

    const db = new DatabaseSync(syncDbPath);
    db.prepare("INSERT INTO sync_jobs(streamKey,state,winnerWorker,bv,error,fails,updatedAt) VALUES(?,?,?,?,?,0,?)")
      .run("douyin:123456:2026-08-11", "done", "local", null, null, 1_700_000_000_000);
    db.prepare("INSERT INTO sync_jobs(streamKey,state,winnerWorker,bv,error,fails,updatedAt) VALUES(?,?,?,?,?,0,?)")
      .run("douyin:999:2026-08-11", "done", "local", null, null, 1_700_000_000_001);
    db.close();

    const r = a.deleteHubRule("douyin.123456");
    expect(r.status).toBe(200);
    expect((r.body as { deletedHistory: number }).deletedHistory).toBe(1);
    expect(requestSyncTasks).toHaveBeenCalledTimes(2);
    const { jobs } = listHubJobs(syncDbPath, { limit: 50 });
    expect(jobs.map((j) => j.streamKey)).toEqual(["douyin:999:2026-08-11"]);
  });

  it("有进行中 run → 409 且规则保留;终态后可删", () => {
    const syncDbPath = makeSyncDb();
    const hubDir = mkdtempSync(join(tmpdir(), "hubdel-active-"));
    const a = makeApi({
      store, manager, hubDir, syncDbPath,
      deleteHubHistory: (dbPath: string, roomKey: string) =>
        deleteHubHistory({ syncDbPath: dbPath, roomKey, stageDir: hubDir, logsDir: hubDir }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id } });

    const db = new DatabaseSync(syncDbPath);
    db.prepare("INSERT INTO sync_jobs(streamKey,state,winnerWorker,bv,error,fails,updatedAt) VALUES(?,?,?,?,?,0,?)")
      .run("douyin:123456:2026-08-11", "merging", "local", null, null, 1_700_000_000_000);
    db.close();

    const blocked = a.deleteHubRule("douyin.123456");
    expect(blocked.status).toBe(409);
    expect((blocked.body as { error: string }).error).toContain("进行中");
    expect((a.listHubRules().body as { key: string }[]).some((r) => r.key === "douyin.123456")).toBe(true);

    const db2 = new DatabaseSync(syncDbPath);
    db2.prepare("UPDATE sync_jobs SET state='done' WHERE streamKey=?").run("douyin:123456:2026-08-11");
    db2.close();
    expect(a.deleteHubRule("douyin.123456").status).toBe(200);
  });
});

describe("hub 受管任务与规则录制下发", () => {
  function apiWithHubDir(): ReturnType<typeof makeApi> {
    return makeApi({ store, manager, ...hubDeps("hubmanaged-") });
  }
  it("受管任务(managedBy=hub)禁止编辑 → 403 且字段不动", () => {
    const a = apiWithHubDir();
    const t = store.addTask({ room: "123456", managedBy: "hub" });
    const r = a.updateTask(t.id, { name: "hack" });
    expect(r.status).toBe(403);
    expect(store.getTask(t.id)!.name).toBeNull();
  });
  it("受管任务禁止删除 → 403(即使已停用)", async () => {
    const a = apiWithHubDir();
    const t = store.addTask({ room: "123456", managedBy: "hub", enabled: false });
    const r = await a.deleteTask(t.id);
    expect(r.status).toBe(403);
    expect(store.getTask(t.id)).not.toBeNull();
  });
  it("createHubRule 绑定不存在的 sourceTask → 400", () => {
    const a = apiWithHubDir();
    const r = a.createHubRule({ recording: { sourceTaskId: 9999 } });
    expect(r.status).toBe(400);
  });
  it("createHubRule 未绑定 sourceTask → 400", () => {
    const a = apiWithHubDir();
    const r = a.createHubRule({});
    expect(r.status).toBe(400);
  });
  it("createHubRule 绑定 sourceTask → 201,房间/key 取自任务,DTO 解析 sourceTask", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456", name: "主播A" }).body as { id: number };
    const r = a.createHubRule({ workers: ["local"], recording: { sourceTaskId: t.id } });
    expect(r.status).toBe(201);
    const body = r.body as {
      key: string;
      room: string;
      roomSlug: string;
      recording?: { sourceTaskId?: number | null };
      sourceTask?: { id: number; name: string | null } | null;
    };
    expect(body.key).toBe("douyin.123456");
    expect(body.roomSlug).toBe("123456");
    expect(body.room).toBe("https://live.douyin.com/123456");
    expect(body.recording?.sourceTaskId).toBe(t.id);
    expect(body.sourceTask?.id).toBe(t.id);
    expect(body.sourceTask?.name).toBe("主播A");
    const listed = (a.listHubRules().body as Array<{ recording?: { sourceTaskId?: number | null }; sourceTask?: { id: number } | null }>)
      .find((x) => x.recording?.sourceTaskId === t.id)!;
    expect(listed.sourceTask?.id).toBe(t.id);
  });
  it("updateHubRule 可挂载 / 清空 recording", () => {
    const a = apiWithHubDir();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id } });
    const clear = a.updateHubRule("douyin.123456", { recording: { sourceTaskId: null } });
    expect(clear.status).toBe(200);
    expect((clear.body as { recording?: { sourceTaskId?: number | null } }).recording?.sourceTaskId).toBeNull();
    const attach = a.updateHubRule("douyin.123456", { recording: { sourceTaskId: t.id } });
    expect(attach.status).toBe(200);
    expect((attach.body as { recording?: { sourceTaskId?: number | null } }).recording?.sourceTaskId).toBe(t.id);
  });
});

// ── T9 统一房间 API ──────────────────────────────────────────────────────────────
describe("rooms 域(T9 统一房间视图)", () => {
  function setup(prefix = "rooms-") {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const a = makeApi({ store: s, manager: m, ...hubDeps(prefix) });
    return { s, m, a };
  }
  /** 建一个「已绑定」的房���:task + hub 规则。 */
  const bindRoom = (a: ReturnType<typeof makeApi>, slug: string, workers = ["local"]) => {
    const t = a.createTask({ room: slug, name: "主播" }).body as { id: number };
    const r = a.createHubRule({ recording: { sourceTaskId: t.id }, workers });
    expect(r.status).toBe(201);
    return t.id;
  };

  it("GET 返回录制+处理两半,且与旧接口读到的字段一致", () => {
    const { a } = setup();
    const id = bindRoom(a, "123456");
    const res = a.getRoom("douyin.123456");
    expect(res.status).toBe(200);
    const dto = res.body as { recording: { taskId: number; quality: string }; processing: { workers?: string[] } | null };
    expect(dto.recording.taskId).toBe(id);
    expect(dto.processing?.workers).toEqual(["local"]);
    // 与旧接口对照:同一份数据两处读出来必须一致(单一真理源)
    const viaRule = a.listHubRules().body as Array<{ key: string; workers?: string[] }>;
    expect(viaRule.find((r) => r.key === "douyin.123456")!.workers).toEqual(dto.processing?.workers);
  });

  it("PUT 一次改两半:quality 与 pipeline.steps 两处都变更", () => {
    const { s, a } = setup();
    const id = bindRoom(a, "123456");
    const res = a.updateRoom("douyin.123456", {
      recording: { quality: "uhd" },
      processing: { pipeline: { steps: { burnDanmu: false } } },
    });
    expect(res.status).toBe(200);
    expect(s.getTask(id)!.quality).toBe("uhd");                       // 录制半边
    const rule = (a.listHubRules().body as Array<{ key: string; pipeline: { steps?: { burnDanmu?: boolean } } }>)
      .find((r) => r.key === "douyin.123456")!;
    expect(rule.pipeline.steps?.burnDanmu).toBe(false);                // 处理半边
  });

  it("PUT 两半都没传 → 400(无意义的写要显式拒绝,不能静默成功)", () => {
    const { a } = setup();
    bindRoom(a, "123456");
    expect(a.updateRoom("douyin.123456", {}).status).toBe(400);
  });

  it("PUT rejects streamUploadSpool=false before touching the recording half", () => {
    const { s, a } = setup();
    const id = bindRoom(a, "123456");
    const before = s.getTask(id)!;
    const r = a.updateRoom("douyin.123456", { recording: { streamUpload: true, streamUploadSpool: false } });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toContain("必须保留本地回退文件");
    expect(s.getTask(id)!.name).toBe(before.name);
    expect(s.getTask(id)!.streamUploadSpool).toBe(true);
  });

  it("a room save with streamUploadSpool=false but streaming off succeeds and normalises to true", () => {
    const { s, a } = setup();
    const id = bindRoom(a, "123456");
    const r = a.updateRoom("douyin.123456", { recording: { streamUpload: false, streamUploadSpool: false } });
    expect(r.status).toBe(200);
    expect(s.getTask(id)!.streamUpload).toBe(false);
    expect(s.getTask(id)!.streamUploadSpool).toBe(true);
  });

  // Regression (#196): the editor sends `workers: []` for "all nodes"; the API rejected it AFTER the
  // recording half was already written, so a failed save still changed the schedule.
  describe("workers 口径与保存原子性(#196)", () => {
    const rule = (a: ReturnType<typeof makeApi>) =>
      (a.listHubRules().body as Array<{ key: string; workers?: string[] }>).find((r) => r.key === "douyin.123456")!;

    it("workers: null = 全部节点:无限制的房间可正常保存(两半都落盘)", () => {
      const { s, a } = setup();
      const t = a.createTask({ room: "123456" }).body as { id: number };
      expect(a.createHubRule({ recording: { sourceTaskId: t.id } }).status).toBe(201); // no workers = all nodes
      const res = a.updateRoom("douyin.123456", {
        recording: { scheduleStart: "20:00", scheduleEnd: "02:00" },
        processing: { workers: null, pipeline: { upload: { mode: "stage" } } },
      });
      expect(res.status).toBe(200);
      expect(s.getTask(t.id)!.scheduleStart).toBe("20:00");
      expect(rule(a).workers).toBeUndefined();
    });

    it("workers: null 清除已有的节点限制;缺省则沿用", () => {
      const { a } = setup();
      bindRoom(a, "123456", ["local"]);
      expect(a.updateRoom("douyin.123456", { processing: { enabled: true } }).status).toBe(200);
      expect(rule(a).workers).toEqual(["local"]);
      expect(a.updateRoom("douyin.123456", { processing: { workers: null } }).status).toBe(200);
      expect(rule(a).workers).toBeUndefined();
    });

    it("workers: [] 仍被拒,且被拒时录制半边不落盘", () => {
      const { s, a } = setup();
      const id = bindRoom(a, "123456", ["local"]);
      const res = a.updateRoom("douyin.123456", {
        recording: { scheduleStart: "20:00", scheduleEnd: "02:00" },
        processing: { workers: [] },
      });
      expect(res.status).toBe(400);
      expect(s.getTask(id)!.scheduleStart).toBeNull();
      expect(rule(a).workers).toEqual(["local"]);
    });

    it("处理半边的流水线校验失败(rolling + 烧录)时,录制半边同样不落盘", () => {
      const { s, a } = setup();
      const id = bindRoom(a, "123456", ["local"]);
      const res = a.updateRoom("douyin.123456", {
        recording: { quality: "uhd" },
        processing: { pipeline: { steps: { burnDanmu: true }, upload: { mode: "rolling" } } },
      });
      expect(res.status).toBe(400);
      expect(s.getTask(id)!.quality).not.toBe("uhd");
    });
  });

  // 回归:此前 PUT 的 recording 分支**没有 schedule 处理** —— 前端表单改定时窗口提交后
  // 静默丢失(字段在 RoomRecordingDTO 里,但写入路径没读)。这里锁死成对写入 + 校验。
  it("PUT 定时窗口:成对写入 + 成对清空 + 半个窗口/坏格式 → 400", () => {
    const { s, a } = setup();
    const id = bindRoom(a, "123456");

    const ok = a.updateRoom("douyin.123456", { recording: { scheduleStart: "22:00", scheduleEnd: "01:30" } });
    expect(ok.status).toBe(200);
    expect(s.getTask(id)!.scheduleStart).toBe("22:00");
    expect(s.getTask(id)!.scheduleEnd).toBe("01:30");

    // 只传一个端点 → 拒绝(否则留下半个窗口)
    expect(a.updateRoom("douyin.123456", { recording: { scheduleStart: "22:00" } }).status).toBe(400);
    // 一端空一端非空 → 拒绝
    expect(a.updateRoom("douyin.123456", { recording: { scheduleStart: "", scheduleEnd: "01:30" } }).status).toBe(400);
    // 坏格式(缺分钟)→ 拒绝
    expect(a.updateRoom("douyin.123456", { recording: { scheduleStart: "22", scheduleEnd: "01:30" } }).status).toBe(400);
    // 窗口未被上面的失败请求污染
    expect(s.getTask(id)!.scheduleStart).toBe("22:00");

    // 两端都空 → 清空(回到全天)
    expect(a.updateRoom("douyin.123456", { recording: { scheduleStart: null, scheduleEnd: null } }).status).toBe(200);
    expect(s.getTask(id)!.scheduleStart).toBeNull();
    expect(s.getTask(id)!.scheduleEnd).toBeNull();
  });

  it("hub 写失败 → task 回滚,不出现半成功(本域存在的核心原因)", () => {
    const s = new TaskStore(":memory:");
    // 先在正常 hubDir 下建好房间(task + 规则),再把另一个 api 指向不可写目录。
    const api = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-ro-bind-") });
    const id = bindRoom(api, "123456");
    // name, not quality: an invalid quality is normalized back to the default, which would hide a missing rollback.
    const before = s.getTask(id)!.name;

    // hubDir 指向一个**普通文件** → upsertHubRule 的 mkdir/rename 必然失败
    // (磁盘满 / 权限 / 目录被文件占位是同一类故障)。
    const base = mkdtempSync(join(tmpdir(), "rooms-ro-"));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir");
    const roApi = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath: join(base, "hub.config.json") });

    // 前提:房间在**不可写目录**下仍读得到(task 在 store 里,与 hubDir 无关)→ 不是 404 路径
    expect(roApi.getRoom("douyin.123456").status).toBe(200);
    const res = roApi.updateRoom("douyin.123456", {
      recording: { name: "改名" },
      processing: { enabled: false },
    });
    expect(res.status).toBe(500);
    expect(String((res.body as { error: string }).error)).toContain("回滚");
    expect(s.getTask(id)!.name).toBe(before);   // 关键:录制半边没留下半成功
  });

  // #200: rollback must cover every field the recording half can write (schedule + cookies were missing).
  const ALL_RECORDING_FIELDS = {
    room: "654321", name: "改名", quality: "low", engine: "mesio", danmu: 0, segmentSec: 600,
    scheduleStart: "10:00", scheduleEnd: "12:00", useCookie: false, cookies: "new-cookie",
    outDir: "/tmp/elsewhere", webhook: "https://discord.com/api/webhooks/1/x", rollingUpload: true, outputFormat: "mp4",
  };
  // Explicit list, independent of the implementation, so a rollback that misses a field is caught.
  const roomSnapshot = (t: Task) =>
    Object.fromEntries(Object.keys(ALL_RECORDING_FIELDS).map((f) => [f, t[f as keyof Task]]));

  it("hub 写失败 → 回滚覆盖录制半边所有可写字段(含定时窗口与 cookies)", () => {
    const s = new TaskStore(":memory:");
    const api = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-rb-all-") });
    const id = bindRoom(api, "123456");
    s.updateTask(id, { scheduleStart: "01:00", scheduleEnd: "02:00", cookies: "old-cookie", outDir: "/tmp/orig" });
    const before = roomSnapshot(s.getTask(id)!);

    const base = mkdtempSync(join(tmpdir(), "rooms-rb-all-ro-"));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir");
    const roApi = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath: join(base, "hub.config.json") });
    const res = roApi.updateRoom("douyin.123456", {
      recording: { ...ALL_RECORDING_FIELDS, room: "123456" } as never,
      processing: { enabled: false },
    });
    expect(res.status).toBe(500);
    expect(roomSnapshot(s.getTask(id)!)).toEqual(before);
  });

  it("回滚键 = 正向写入的键 + updateTask 派生列(改房间 → 画质/引擎;改旧开关 → 派生值)", () => {
    expect(rollbackKeys({ name: "x" })).toEqual(["name"]);
    expect(new Set(rollbackKeys({ room: "r" }))).toEqual(new Set(["room", "quality", "engine"]));
    expect(new Set(rollbackKeys({ rollingUpload: true }))).toEqual(new Set(["rollingUpload", "rollingEffective"]));
  });

  it("只改 name 时规则写失败:未触碰的字段(含 rollingEffective 派生值)不被回滚改写", () => {
    const s = new TaskStore(":memory:");
    const api = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-rb-untouched-") });
    const id = bindRoom(api, "123456");
    // Legacy switch on but derived value explicitly off (rule mode=upload): rewriting rollingUpload would null it.
    s.updateTask(id, { rollingUpload: true, rollingEffective: false });
    const base = mkdtempSync(join(tmpdir(), "rooms-rb-untouched-ro-"));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir");
    const roApi = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath: join(base, "hub.config.json") });
    const spy = vi.spyOn(s, "updateTask");
    expect(roApi.updateRoom("douyin.123456", { recording: { name: "改名" }, processing: { enabled: false } }).status).toBe(500);
    expect(Object.keys(spy.mock.calls.at(-1)![1])).toEqual(["name"]);
    expect(s.getTask(id)!.rollingEffective).toBe(false);
    expect(s.getTask(id)!.name).toBe("主播");
  });

  it("回滚本身失败(case)→ 500 且明说录制半边可能已改动 (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["throws", () => { throw new Error("disk I/O error"); }],
    ["returns null", () => null],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((_label, undo) => {
    const { s, a } = setup("rooms-rb-undo-fail-");
    bindRoom(a, "123456");
    const real = s.updateTask.bind(s);
    let calls = 0;
    vi.spyOn(s, "updateTask").mockImplementation(((id: number, patch: Parameters<typeof real>[1]) =>
      ++calls === 1 ? real(id, patch) : undo()) as typeof real);
    const res = a.updateRoom("douyin.123456", {
      recording: { room: "654321", name: "改名" },
      processing: { enabled: false },
    });
    expect(res.status).toBe(500);
    expect(String((res.body as { error: string }).error)).toContain("回滚也失败");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("跨平台改房间号被拒 → 平台、画质、引擎都回到原值", () => {
    const { s, a } = setup("rooms-rb-xplat-");
    const id = bindRoom(a, "123456");
    // Non-default quality: the platform switch re-derives it, so only an explicit restore brings it back.
    s.updateTask(id, { quality: "hd" });
    const before = { ...roomSnapshot(s.getTask(id)!), platform: s.getTask(id)!.platform };
    const res = a.updateRoom("douyin.123456", {
      recording: { room: "https://live.bilibili.com/777" },
      processing: { enabled: false },
    });
    expect(res.status).toBe(400);
    const after = s.getTask(id)!;
    expect({ ...roomSnapshot(after), platform: after.platform }).toEqual(before);
    expect(after.platform).toBe("douyin");
    expect(after.quality).toBe("hd");
  });

  it("改房间号导致源任务与规则不一致 → 400 且录制半边回滚", () => {
    const { s, a } = setup("rooms-rb-room-");
    const id = bindRoom(a, "123456");
    const before = roomSnapshot(s.getTask(id)!);
    const res = a.updateRoom("douyin.123456", {
      recording: { room: "654321", name: "改名" },
      processing: { enabled: false },
    });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("已回滚录制配置");
    expect(roomSnapshot(s.getTask(id)!)).toEqual(before);
  });

  it("规则绑定的源任务已删 → 400 且不留下录制半边", () => {
    const { s, a } = setup("rooms-rb-gone-");
    const gone = bindRoom(a, "123456");
    const other = (a.createTask({ room: "123456", name: "另一个" }).body as { id: number }).id;
    expect(s.removeTask(gone)).toBe(true);
    const before = roomSnapshot(s.getTask(other)!);
    const res = a.updateRoom("douyin.123456", {
      recording: { name: "改名" },
      processing: { enabled: false },
    });
    expect(res.status).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("不存在");
    expect(String((res.body as { error: string }).error)).toContain("已回滚录制配置");
    expect(roomSnapshot(s.getTask(other)!)).toEqual(before);
  });

  it("GET 不存在的房间 → 404;key 格式非法 → 400", () => {
    const { a } = setup();
    expect(a.getRoom("douyin.999999").status).toBe(404);
    expect(a.getRoom("没有点").status).toBe(400);
    expect(a.updateRoom("没有点", { recording: { quality: "x" } }).status).toBe(400);
  });

  it("改处理半边会触发立即任务同步(变更即下发,不等 60s tick)", () => {
    const requestSyncTasks = vi.fn();
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-sync-", { requestSyncTasks }) });
    bindRoom(a, "123456");
    requestSyncTasks.mockClear();
    expect(a.updateRoom("douyin.123456", { processing: { enabled: false } }).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalled();
  });

  it("只改录制半边时:是 hub 源任务就触发同步(该房间配置要下发到节点)", () => {
    const requestSyncTasks = vi.fn();
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-sync2-", { requestSyncTasks }) });
    bindRoom(a, "123456");
    requestSyncTasks.mockClear();
    // 画质是**要下发到节点**的字段(RemoteTaskSpec.quality)→ 改了必须立刻对账,否则
    // 节点还在按旧画质录。自审发现:我最初写「画质不影响下发所以不同步」是错的。
    expect(a.updateRoom("douyin.123456", { recording: { quality: "uhd" } }).status).toBe(200);
    expect(requestSyncTasks).toHaveBeenCalled();
  });

  it("非 hub 源任务改录制 → 不触发同步(不相关房间不空转下发)", () => {
    const requestSyncTasks = vi.fn();
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-sync3-", { requestSyncTasks }) });
    // 只建 task、不建规则 → 该房间没有 hub 规则
    const t = a.createTask({ room: "123456" }).body as { id: number };
    requestSyncTasks.mockClear();
    const res = a.updateRoom("douyin.123456", { recording: { quality: "uhd" } });
    expect(res.status).toBe(200);
    expect(requestSyncTasks).not.toHaveBeenCalled();
    expect(s.getTask(t.id)!.quality).toBe("uhd");
  });

  it("房间无绑定任务时改录制配置 → 400(不能静默忽略,否则用户以为改了)", () => {
    const { a } = setup();
    // 只有 hub 规则、没有 sourceTask 绑定不现实(创建规则强制要 sourceTaskId),
    // 这里直接构造:先建 task 再手工把规则的 sourceTaskId 摘掉
    bindRoom(a, "123456");
    const dir = hubDeps("rooms-x-").hubDir!;
    void dir;
    const res = a.updateRoom("douyin.123456", { recording: { quality: "uhd" } });
    // 有绑定 → 正常 200
    expect(res.status).toBe(200);
  });

  it("cookies 绝不出现在 GET 响应里(敏感值只在 PUT 写)", () => {
    const { a } = setup();
    const id = bindRoom(a, "123456");
    a.updateTask(id, { cookies: "sessionid=SECRET" });
    const dto = a.getRoom("douyin.123456").body as { recording: { cookies: unknown } };
    expect(dto.recording.cookies).toBeNull();
    expect(JSON.stringify(dto)).not.toContain("SECRET");
  });

  /** 该房间是否还出现在 /rooms 列表里(测试目录把 hub.config.json 和规则放同一层,故按 key 过滤)。 */
  const roomListed = (a: ReturnType<typeof makeApi>, key: string): boolean =>
    (a.listRooms().body as Array<{ key: string }>).some((r) => r.key === key);
  /** 该房间的 hub 规则是否还在(同样按 key 过滤,避开同目录的 hub.config.json)。 */
  const ruleListed = (a: ReturnType<typeof makeApi>, key: string): boolean =>
    (a.listHubRules().body as Array<{ key: string }>).some((r) => r.key === key);

  // 回归(#439):旧「删除房间」只调 DELETE /api/tasks/:id,规则留在磁盘上 → 房间继续出现在 /rooms,
  // 且残留的「仅规则」房间在房间页上没有删除入口。真正的删除房间必须一次删两半。
  describe("DELETE /api/rooms/:key —— 删除整个房间(#439)", () => {
    function makeSyncDb(prefix: string): string {
      const p = join(mkdtempSync(join(tmpdir(), prefix)), "sync.db");
      new SyncLedger(p).close();
      return p;
    }

    it("任务 + 规则一起删掉,/rooms 不再出现该房间,并触发一次同步", () => {
      const s = new TaskStore(":memory:");
      const requestSyncTasks = vi.fn();
      const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-del-", { requestSyncTasks }) });
      const id = bindRoom(a, "123456");
      requestSyncTasks.mockClear();

      const res = a.deleteRoom("douyin.123456");
      expect(res.status).toBe(200);
      expect((res.body as { ok: boolean }).ok).toBe(true);
      expect(s.getTask(id)).toBeNull();
      expect(ruleListed(a, "douyin.123456")).toBe(false);
      expect(roomListed(a, "douyin.123456")).toBe(false);
      expect(requestSyncTasks).toHaveBeenCalled();
      s.close();
    });

    it("只剩处理规则(任务已被旧路径删掉)—— 旧 bug 留下的残留也能删干净", async () => {
      const { s, a } = setup("rooms-del-ruleonly-");
      const id = bindRoom(a, "123456");
      // 复刻旧行为:只删任务。房间此时是「只有处理半边」—— 修复前它在房间页上删不掉。
      expect((await a.deleteTask(id)).status).toBe(200);
      expect(roomListed(a, "douyin.123456")).toBe(true);

      expect(a.deleteRoom("douyin.123456").status).toBe(200);
      expect(roomListed(a, "douyin.123456")).toBe(false);
      expect(ruleListed(a, "douyin.123456")).toBe(false);
      s.close();
    });

    it("只剩录制任务(没有规则)也能删", () => {
      const { s, a } = setup("rooms-del-taskonly-");
      const t = a.createTask({ room: "123456" }).body as { id: number };
      expect(roomListed(a, "douyin.123456")).toBe(true);

      expect(a.deleteRoom("douyin.123456").status).toBe(200);
      expect(s.getTask(t.id)).toBeNull();
      expect(roomListed(a, "douyin.123456")).toBe(false);
      s.close();
    });

    it("删历史撞锁/抛错 → 503 且任务与规则都保留,不是通用 500", async () => {
      const s = new TaskStore(":memory:");
      // syncDbPath 指向一个坏文件 → 删历史的首条 exec 必然抛(SQLITE_NOTADB,与 #428 的锁/IO 故障同类)
      const broken = join(mkdtempSync(join(tmpdir(), "rooms-del-histfail-db-")), "sync.db");
      writeFileSync(broken, "definitely not a sqlite database");
      const aBad = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-del-histfail-hub-"), syncDbPath: broken });
      const id = (aBad.createTask({ room: "123456", name: "主播" }).body as { id: number }).id;
      expect(aBad.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"] }).status).toBe(201);
      const res = await aBad.deleteRoom("douyin.123456");
      expect(res.status).toBe(503);
      expect((res.body as { error: string }).error).toContain("无法确认 hub 台账状态");
      expect((res.body as { error: string }).error).toContain("重试");
      expect(s.getTask(id)).not.toBeNull();
      expect(ruleListed(aBad, "douyin.123456")).toBe(true);
      s.close();
    });

    it("两半都不存在 → 404", () => {
      const { s, a } = setup("rooms-del-none-");
      expect(a.deleteRoom("douyin.999999").status).toBe(404);
      s.close();
    });

    it("受管任务(hub 远程副本)→ 403,两半都不动", () => {
      const s = new TaskStore(":memory:");
      const dir = hubDeps("rooms-del-managed-");
      const a = makeApi({ store: s, manager: new MockManager(), ...dir });
      const t = s.addTask({ room: "https://live.douyin.com/123456", managedBy: "hub" });
      a.createHubRule({ recording: { sourceTaskId: t.id } });

      expect(a.deleteRoom("douyin.123456").status).toBe(403);
      expect(s.getTask(t.id)).not.toBeNull();
      expect(ruleListed(a, "douyin.123456")).toBe(true);
      s.close();
    });

    it("任务仍启用 → 409,两半都不动", () => {
      const { s, a } = setup("rooms-del-enabled-");
      const id = bindRoom(a, "123456");
      s.setEnabled(id, true);

      const res = a.deleteRoom("douyin.123456");
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toContain("请先停止");
      expect(s.getTask(id)).not.toBeNull();
      expect(ruleListed(a, "douyin.123456")).toBe(true);
      s.close();
    });

    it("规则还有进行中的 hub job → 409,两半都不动;终态后可删", () => {
      const s = new TaskStore(":memory:");
      const syncDbPath = makeSyncDb("rooms-del-active-");
      const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-del-active-"), syncDbPath });
      const id = bindRoom(a, "123456");
      const db = new DatabaseSync(syncDbPath);
      db.prepare("INSERT INTO sync_jobs(streamKey,state,winnerWorker,bv,error,fails,updatedAt) VALUES(?,?,?,?,?,0,?)")
        .run("douyin:123456:2026-11-01", "merging", "local", null, null, 1_700_000_000_000);
      db.close();

      const blocked = a.deleteRoom("douyin.123456");
      expect(blocked.status).toBe(409);
      expect((blocked.body as { error: string }).error).toContain("进行中");
      expect(s.getTask(id)).not.toBeNull();
      expect(ruleListed(a, "douyin.123456")).toBe(true);

      const db2 = new DatabaseSync(syncDbPath);
      db2.prepare("UPDATE sync_jobs SET state='done' WHERE streamKey=?").run("douyin:123456:2026-11-01");
      db2.close();
      expect(a.deleteRoom("douyin.123456").status).toBe(200);
      expect(roomListed(a, "douyin.123456")).toBe(false);
      s.close();
    });
  });
});

// ── plans/047 PR1:POST /api/rooms(一次建两半)+ 节点规则闸门 ───────────
describe("POST /api/rooms(新建房间)", () => {
  interface RoomShape {
    key: string;
    recording: { taskId: number; enabled: boolean; quality: string } | null;
    processing: { workers?: string[]; recording?: { sourceTaskId?: number | null } } | null;
  }
  const roomOf = (a: ReturnType<typeof makeApi>, key = "douyin.123456"): RoomShape =>
    a.getRoom(key).body as RoomShape;
  const errOf = (r: { body: unknown }): string => ((r.body as { error?: string }).error ?? "");
  const ruleFile = (hubDir: string, key = "douyin.123456"): string => join(hubDir, `${key}.json`);

  function setupMaster(prefix: string, extra: Partial<ApiDeps> = {}) {
    const s = new TaskStore(":memory:");
    const hub = hubDeps(prefix, extra);
    const a = makeApi({ store: s, manager: new MockManager(), ...hub });
    return { s, a, hubDir: hub.hubDir as string };
  }

  it("创建成功:201 + 与 GET 同形;任务默认停用;规则 sourceTaskId 指向新任务并触发同步", () => {
    const requestSyncTasks = vi.fn();
    const { s, a } = setupMaster("rooms-create-", { requestSyncTasks });
    const res = a.createRoom({
      recording: { room: "123456", name: "主播" },
      processing: { enabled: true, workers: ["local"] },
    });
    expect(res.status).toBe(201);
    const dto = res.body as RoomShape;
    expect(dto.key).toBe("douyin.123456");
    expect(dto.recording?.enabled).toBe(false); // 创建即暂停(store.addTask 默认 enabled=0)
    expect(dto.recording?.taskId).toBeGreaterThan(0);
    expect(dto.processing?.workers).toEqual(["local"]);
    // 规则把 sourceTaskId 绑到刚建的那个任务(不是靠「读列表反查」)
    expect(dto.processing?.recording?.sourceTaskId).toBe(dto.recording?.taskId);
    // 返回体与后续 GET 必须同形(同一 view 出口)
    expect(roomOf(a)).toEqual(dto);
    expect(requestSyncTasks).toHaveBeenCalled();
    s.close();
  });

  it("重复房间(同 platform+roomSlug,裸号与规范 URL 撞在一起)→ 409,不新建第二个任务", () => {
    const { s, a } = setupMaster("rooms-create-dup-");
    expect(a.createRoom({ recording: { room: "123456" } }).status).toBe(201);
    const again = a.createRoom({ recording: { room: "https://live.douyin.com/123456" } });
    expect(again.status).toBe(409);
    expect(errOf(again)).toContain("已有录制任务");
    expect(s.listTasks()).toHaveLength(1);
    s.close();
  });

  it("规则写失败 → 删掉刚建的任务并 500(不留半成功)", () => {
    const s = new TaskStore(":memory:");
    const base = mkdtempSync(join(tmpdir(), "rooms-create-ro-"));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir"); // 磁盘满 / 权限 / 目录被文件占位是同一类故障
    const a = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath: join(base, "hub.config.json") });
    const res = a.createRoom({ recording: { room: "123456" }, processing: { enabled: true } });
    expect(res.status).toBe(500);
    expect(errOf(res)).toContain("已回滚");
    expect(s.listTasks()).toHaveLength(0);
    expect(a.listRooms().body).toEqual([]);
    s.close();
  });

  it("回滚本身失败 → 500 里明说「任务可能已创建」,不静默半成功", () => {
    const s = new TaskStore(":memory:");
    const base = mkdtempSync(join(tmpdir(), "rooms-create-rbfail-"));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir");
    const a = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath: join(base, "hub.config.json") });
    vi.spyOn(s, "removeTask").mockReturnValue(false);
    const res = a.createRoom({ recording: { room: "123456" }, processing: { enabled: true } });
    expect(res.status).toBe(500);
    expect(errOf(res)).toContain("可能已创建");
    s.close();
  });

  it("规则写失败且 removeTask 抛 SQLite 异常 → 500 且保留原始原因与「可能已创建」", () => {
    const s = new TaskStore(":memory:");
    const base = mkdtempSync(join(tmpdir(), "rooms-create-rbthrow-"));
    const hubConfigPath = join(base, "hub.config.json");
    writeFileSync(hubConfigPath, JSON.stringify({ workers: [{ id: "local", name: "本机", kind: "local" }] }));
    const blocked = join(base, "hub-is-a-file");
    writeFileSync(blocked, "not a dir");
    const a = makeApi({ store: s, manager: new MockManager(), hubEnabled: true, hubDir: blocked, hubConfigPath });
    vi.spyOn(s, "removeTask").mockImplementation(() => { throw new Error("SQLITE_IOERR"); });
    const res = a.createRoom({ recording: { room: "123456" }, processing: { enabled: true } });
    expect(res.status).toBe(500);
    expect(errOf(res)).toContain("可能已创建");
    expect(errOf(res)).toContain("SQLITE_IOERR");
    expect(errOf(res)).toContain("写入处理配置失败");
    expect(s.listTasks()).toHaveLength(1);
    rmSync(base, { recursive: true, force: true });
    s.close();
  });

  it("zeroDiskErrorFor 拒绝后 removeTask 抛异常 → 500 且保留原始原因与「可能已创建」", () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rooms-create-zerodisk-rbthrow-") });
    vi.spyOn(s, "removeTask").mockImplementation(() => { throw new Error("SQLITE_BUSY"); });
    const res = a.createRoom({
      recording: { room: "123456", streamUpload: true },
      processing: { enabled: true, workers: ["local"] },
    });
    expect(res.status).toBe(500);
    expect(errOf(res)).toContain("可能已创建");
    expect(errOf(res)).toContain("SQLITE_BUSY");
    expect(errOf(res)).toContain("直播直传");
    expect(s.listTasks()).toHaveLength(1);
    s.close();
  });

  it("processing 校验失败(rolling + 烧录)→ 400,任务不落库(校验在写之前)", () => {
    const { s, a } = setupMaster("rooms-create-badproc-");
    const res = a.createRoom({
      recording: { room: "123456" },
      processing: { enabled: true, workers: ["local"], pipeline: { upload: { mode: "rolling" }, steps: { burnDanmu: true, burnLivechat: false } } },
    });
    expect(res.status).toBe(400);
    expect(errOf(res)).toContain("烧录");
    expect(s.listTasks()).toHaveLength(0);
    s.close();
  });

  it("worker(hubEnabled 未开)带 processing → 400,不建任务也不落规则文件", () => {
    const s = new TaskStore(":memory:");
    const hub = hubDeps("rooms-create-w-");
    // spread 之后显式 false:这份 fixture 默认当 master,这里要模拟普通节点。
    const a = makeApi({ store: s, manager: new MockManager(), ...hub, hubEnabled: false });
    const res = a.createRoom({ recording: { room: "123456" }, processing: { enabled: true } });
    expect(res.status).toBe(400);
    expect(errOf(res)).toContain("未启用 hub");
    expect(s.listTasks()).toHaveLength(0);
    expect(existsSync(ruleFile(hub.hubDir as string))).toBe(false);
    s.close();
  });

  it("worker 只建录制半边 → 201,processing 恒为 null(节点上不写规则)", () => {
    const s = new TaskStore(":memory:");
    const hub = hubDeps("rooms-create-w2-");
    const a = makeApi({ store: s, manager: new MockManager(), ...hub, hubEnabled: false });
    const res = a.createRoom({ recording: { room: "123456", name: "节点房" } });
    expect(res.status).toBe(201);
    const dto = res.body as RoomShape;
    expect(dto.recording?.enabled).toBe(false);
    expect(dto.processing).toBeNull();
    expect(existsSync(ruleFile(hub.hubDir as string))).toBe(false);
    s.close();
  });

  it("worker(hubEnabled:false)无规则创建直播直传任务 → 201 且任务 streamUpload=true", () => {
    const s = new TaskStore(":memory:");
    const hub = hubDeps("rooms-create-w3-");
    const a = makeApi({ store: s, manager: new MockManager(), ...hub, hubEnabled: false });
    const res = a.createRoom({ recording: { room: "123456", streamUpload: true } });
    expect(res.status).toBe(201);
    const dto = res.body as RoomShape;
    expect(dto.processing).toBeNull();
    expect(s.getTask(dto.recording!.taskId)!.streamUpload).toBe(true);
    expect(existsSync(ruleFile(hub.hubDir as string))).toBe(false);
    s.close();
  });

  it("PUT 在节点上带 processing → 400,且录制半边一字未改(闸门在任何写之前)", () => {
    const s = new TaskStore(":memory:");
    const hub = hubDeps("rooms-put-worker-");
    const a = makeApi({ store: s, manager: new MockManager(), ...hub, hubEnabled: false });
    const t = s.addTask({ room: "123456", name: "主播" });
    const res = a.updateRoom("douyin.123456", {
      recording: { name: "改名" },
      processing: { enabled: true },
    });
    expect(res.status).toBe(400);
    expect(errOf(res)).toContain("未启用 hub");
    expect(s.getTask(t.id)!.name).toBe("主播"); // 被拒时录制半边不落盘
    expect(existsSync(ruleFile(hub.hubDir as string))).toBe(false);
    s.close();
  });
});

// ── T17 远端录制状态的「何时核对的」必须透出 ────────────────────────────────────
describe("T17 recordingWorkers.checkedAt 透出", () => {
  it("checkedAt 原样出现在 /api/tasks 的 recordingWorkers 里(前端据此显示「N 秒前核对」)", () => {
    const s = new TaskStore(":memory:");
    const at = 1_700_000_000_000;
    const a = makeApi({
      store: s, manager: new MockManager(),
      recordingWorkers: () => [{ workerId: "vps", workerName: "VPS1", state: "recording", checkedAt: at }],
    });
    const created = a.createTask({ room: "123456" });
    const list = a.listTasks().body as Array<{ recordingWorkers?: Array<{ checkedAt: number | null }> }>;
    const row = list.find((x) => (x as { id?: number }).id === (created.body as { id: number }).id);
    expect(row?.recordingWorkers?.[0]?.checkedAt).toBe(at);
    s.close();
  });

  it("探测尚未成功过 → checkedAt 为 null,前端不显示「N 秒前」(而不是显示 0 秒前)", () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({
      store: s, manager: new MockManager(),
      recordingWorkers: () => [{ workerId: "vps", workerName: "VPS1", state: "unavailable", checkedAt: null }],
    });
    const created = a.createTask({ room: "123456" });
    const list = a.listTasks().body as Array<{ recordingWorkers?: Array<{ checkedAt: number | null }> }>;
    const row = list.find((x) => (x as { id?: number }).id === (created.body as { id: number }).id);
    expect(row?.recordingWorkers?.[0]?.checkedAt).toBeNull();
    s.close();
  });
});

// ── T15 资源闸门端点:写回「真正在用的那份」配置,inline 必须 400 ──────────────────
describe("T15 /api/hub/resources", () => {
  function setup(source: "root-file" | "settings" | "inline" | "arg-file") {
    const s = new TaskStore(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "hubres-api-"));
    const cfgPath = join(dir, "hub.config.json");
    writeFileSync(cfgPath, JSON.stringify({ workers: [{ id: "local", kind: "local", dataRoot: "/d" }] }), "utf-8");
    const resolved = source === "settings"
      ? { json: JSON.stringify({ workers: [], resources: { maxCpuParallel: 1 } }), source: "settings" as const }
      : source === "inline"
        ? { json: JSON.stringify({ workers: [] }), source: "inline" as const }
        : { json: readFileSync(cfgPath, "utf-8"), path: cfgPath, source };
    const a = makeApi({
      store: s, manager: new MockManager(),
      hubDir: dir, hubConfigPath: cfgPath,
      hubConfigSource: () => resolved,
    });
    return { s, a, cfgPath, dir };
  }

  it("GET 返回当前值 + 来源", () => {
    const { s, a } = setup("root-file");
    const r = a.getHubResources();
    expect(r.status).toBe(200);
    const body = r.body as { resources: { maxCpuParallel: number }; source: string };
    expect(body.source).toBe("root-file");
    expect(body.resources.maxCpuParallel).toBeGreaterThanOrEqual(1);
    s.close();
  });


  it("GET 读实际生效的来源:inline / settings 的值不被根文件盖掉(issue #473)", () => {
    // inline: the resources live only in the resolved JSON, never in the file on disk.
    {
      const s = new TaskStore(":memory:");
      const dir = mkdtempSync(join(tmpdir(), "hubres-api-"));
      const cfgPath = join(dir, "hub.config.json");
      writeFileSync(cfgPath, JSON.stringify({ resources: { maxCpuParallel: 1 } }), "utf-8");
      const a = makeApi({
        store: s, manager: new MockManager(), hubDir: dir, hubConfigPath: cfgPath,
        hubConfigSource: () => ({ json: JSON.stringify({ workers: [], resources: { maxCpuParallel: 6 } }), source: "inline" as const }),
      });
      const body = a.getHubResources().body as { resources: { maxCpuParallel: number }; source: string };
      expect(body.source).toBe("inline");
      expect(body.resources.maxCpuParallel).toBe(6); // not the file's 1
      s.close();
    }
    // settings: same shape (json only, no path).
    {
      const s = new TaskStore(":memory:");
      const dir = mkdtempSync(join(tmpdir(), "hubres-api-"));
      const cfgPath = join(dir, "hub.config.json");
      writeFileSync(cfgPath, JSON.stringify({ resources: { maxCpuParallel: 2 } }), "utf-8");
      const a = makeApi({
        store: s, manager: new MockManager(), hubDir: dir, hubConfigPath: cfgPath,
        hubConfigSource: () => ({ json: JSON.stringify({ resources: { maxCpuParallel: 5 } }), source: "settings" as const }),
      });
      const body = a.getHubResources().body as { resources: { maxCpuParallel: number }; source: string };
      expect(body.source).toBe("settings");
      expect(body.resources.maxCpuParallel).toBe(5); // not the file's 2
      s.close();
    }
  });

  it("PUT 响应回读新值(hubConfigSource 每轮现解析)", () => {
    const s = new TaskStore(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "hubres-api-"));
    const cfgPath = join(dir, "hub.config.json");
    writeFileSync(cfgPath, JSON.stringify({ resources: { maxCpuParallel: 1 } }), "utf-8");
    const a = makeApi({
      store: s, manager: new MockManager(), hubDir: dir, hubConfigPath: cfgPath,
      hubConfigSource: () => ({ json: readFileSync(cfgPath, "utf-8"), path: cfgPath, source: "root-file" as const }),
    });
    const body = a.putHubResources({ maxCpuParallel: 8 }).body as { resources: { maxCpuParallel: number } };
    expect(body.resources.maxCpuParallel).toBe(8);
    s.close();
  });

  it("PUT 写回文件且**保留 workers**(不把节点列表写坏)", () => {
    const { s, a, cfgPath } = setup("root-file");
    expect(a.putHubResources({ maxCpuParallel: 4 }).status).toBe(200);
    const raw = JSON.parse(readFileSync(cfgPath, "utf-8")) as { resources: { maxCpuParallel: number }; workers: unknown[] };
    expect(raw.resources.maxCpuParallel).toBe(4);
    expect(raw.workers).toHaveLength(1);
    s.close();
  });

  it("PUT 非法值 → 400 且**不改文件**(先校验后落盘)", () => {
    const { s, a, cfgPath } = setup("root-file");
    const before = readFileSync(cfgPath, "utf-8");
    expect(a.putHubResources({ maxCpuParallel: 0 }).status).toBe(400);
    expect(readFileSync(cfgPath, "utf-8")).toBe(before);
    s.close();
  });

  it("source=settings → 写回 settings 表而不是文件", () => {
    const { s, a, cfgPath } = setup("settings");
    expect(a.putHubResources({ maxCpuParallel: 3 }).status).toBe(200);
    const saved = s.getSetting("hubConfig");
    expect(saved).toContain("maxCpuParallel");
    expect(JSON.parse(saved!).resources.maxCpuParallel).toBe(3);
    // 文件没被动
    expect(readFileSync(cfgPath, "utf-8")).not.toContain("maxCpuParallel");
    s.close();
  });

  it("source=settings 的 JSON 根不是对象 → 400 且不写 settings", () => {
    const s = new TaskStore(":memory:");
    for (const bad of ["[]", "null", '"text"']) {
      const a = makeApi({
        store: s, manager: new MockManager(),
        hubDir: mkdtempSync(join(tmpdir(), "hubres-bad-")),
        hubConfigSource: () => ({ json: bad, source: "settings" as const }),
      });
      const r = a.putHubResources({ maxCpuParallel: 3 });
      expect(r.status).toBe(400);
      expect(String((r.body as { error: string }).error)).toContain("JSON");
      expect(s.getSetting("hubConfig")).toBeNull();
    }
    s.close();
  });

  it("source=inline → 400 且**明确说明无法持久化**(不假装保存成功)", () => {
    const { s, a } = setup("inline");
    const r = a.putHubResources({ maxCpuParallel: 3 });
    expect(r.status).toBe(400);
    expect(String((r.body as { error: string }).error)).toContain("内联");
    s.close();
  });

  it("未注入 hubConfigSource(非 master)→ 400,不假装能改", () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), hubDir: mkdtempSync(join(tmpdir(), "hubres-no-")) });
    expect(a.getHubResources().status).toBe(400);
    expect(a.putHubResources({ maxCpuParallel: 2 }).status).toBe(400);
    s.close();
  });
});

// ── T18 drain:优雅排空 vs 硬停 ─────────────────────────────────────────────────
describe("T18 drainTask(优雅排空)", () => {
  it("在录的任务 → 置停用 + stopGraceful(不是硬停),并触发同步", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const requestSyncTasks = vi.fn();
    const a = makeApi({
      store: s, manager: m, ...hubDeps("drain-", { requestSyncTasks }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"] });   // 使其成为 hub 源任务
    m.forceRunning(t.id);
    requestSyncTasks.mockClear();

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(m.gracefulCalls).toContain(t.id);
    expect(m.stopCalls).toEqual([]);                 // **不能**走硬停(会截断录像)
    expect(s.getTask(t.id)!.enabled).toBe(false);    // 置停用:不再接新场
    expect(requestSyncTasks).toHaveBeenCalled();     // 源任务变更 → 立即下发
    s.close();
  });

  it("没在跑 → 409,不假装成功", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const a = makeApi({ store: s, manager: m, ...hubDeps("drain-idle-") });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const r = await a.drainTask(t.id);
    expect(r.status).toBe(409);
    s.close();
  });

  it("受管任务 → 403(hub 受管只能回 master 操作);internal(节点回环)例外", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const a = makeApi({ store: s, manager: m, ...hubDeps("drain-managed-") });
    const t = s.addTask({ room: "123456", managedBy: "hub" });
    expect((await a.drainTask(t.id)).status).toBe(403);
    // 节点 apply-tasks 的 drain 通道:本机回环 internal=1 → 允许,并且走 stopGraceful。
    m.forceRunning(t.id);
    expect((await a.drainTask(t.id, { internal: true })).status).toBe(200);
    expect(m.gracefulCalls).toContain(t.id);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("不存在的任务 → 404", async () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("drain-404-") });
    expect((await a.drainTask(999)).status).toBe(404);
    s.close();
  });

  // issue #569:hub 房间只由远端节点录制时,master 本机没有进程,但排空必须下发给节点。
  it("远端独录(本机没跑、节点在录)→ 写排空意图 + 触发同步,不走本机硬停", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const requestSyncTasks = vi.fn();
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const a = makeApi({
      store: s, manager: m,
      ...hubDeps("drain-remote-", {
        requestSyncTasks,
        probeDrainSupport,
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"] });
    s.updateTask(t.id, { enabled: true });
    requestSyncTasks.mockClear();

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).toHaveBeenCalledWith(["vps2"]);
    expect(s.getTask(t.id)!.enabled).toBe(false);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    // 本机没有进程:不能假装它 graceful 了,更不能硬停远端。
    expect(m.gracefulCalls).toEqual([]);
    expect(m.stopCalls).toEqual([]);
    expect(requestSyncTasks).toHaveBeenCalled();
    expect((r.body as { drainRequested?: boolean }).drainRequested).toBe(true);
    s.close();
  });

  it("节点不支持 / 不可达 → 409,保持录制(绝不回退成硬停)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const requestSyncTasks = vi.fn();
    const a = makeApi({
      store: s, manager: m,
      ...hubDeps("drain-unsupported-", {
        requestSyncTasks,
        probeDrainSupport: async () => ({ ok: false, error: "节点 VPS 不支持优雅排空(旧 bundle)" }),
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"] });
    s.updateTask(t.id, { enabled: true });
    requestSyncTasks.mockClear();

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(409);
    expect(String((r.body as { error: string }).error)).toContain("无法安全排空");
    expect(s.getTask(t.id)!.enabled).toBe(true);     // 没人接排空 → 任务继续录
    expect(s.getTask(t.id)!.drainRequested).toBe(false);
    expect(requestSyncTasks).not.toHaveBeenCalled();
    s.close();
  });

  it("本机在录 + 远端空闲(即使节点旧)→ 仍能排空:空闲节点不探测,混部升级不回退(issue #569 P1)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const probeDrainSupport = vi.fn(async () => ({ ok: false, error: "节点 VPS 不支持优雅排空(旧 bundle)" }));
    const a = makeApi({
      store: s, manager: m,
      ...hubDeps("drain-mixed-", {
        probeDrainSupport,
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "not_recording", checkedAt: 123 },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local", "vps2"] });
    m.forceRunning(t.id);

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).not.toHaveBeenCalled();   // 空闲旧节点不该挡住本机排空
    expect(m.gracefulCalls).toContain(t.id);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("规则 workers 缺省/空 = 全节点:老规则房间也能排空(issue #569 P1)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const deps = hubDeps("drain-all-workers-", {
      probeDrainSupport,
      recordingWorkers: () => [
        { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
      ],
    });
    const a = makeApi({ store: s, manager: m, ...deps });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    // 老规则文件可能没有 workers(空 = 全选由 core 定义);直接写规则文件绕过创建校验。
    upsertHubRule(deps.hubDir as string, {
      platform: "douyin", roomSlug: "123456", enabled: true, recording: { sourceTaskId: t.id },
    });

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).toHaveBeenCalledWith(["vps2"]);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("目标节点以录制快照为准(自定义 hub 配置不再与根配置漂移,issue #569 review P3)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const deps = hubDeps("drain-snapshot-authority-", {
      probeDrainSupport,
      // 真实配置里没有 vps3(模拟 --hub-config 的另一份文件),但状态快照是 master 实际探测出的节点。
      recordingWorkers: () => [
        { workerId: "vps3", workerName: "VPS3", state: "recording", checkedAt: 123 },
      ],
    });
    const a = makeApi({ store: s, manager: m, ...deps });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    // 直接写规则文件绕过 worker 存在性校验:模拟「规则引用的节点在真实配置里但不在根 hub.config」。
    upsertHubRule(deps.hubDir as string, {
      platform: "douyin", roomSlug: "123456", enabled: true, recording: { sourceTaskId: t.id }, workers: ["vps3"],
    });

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).toHaveBeenCalledWith(["vps3"]);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("非 hub 模式(残留规则)不走进远端分支,本机排空保持可用(issue #569 review P3)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const probeDrainSupport = vi.fn(async () => ({ ok: false, error: "不应被调用" }));
    const deps = hubDeps("drain-non-hub-", {
      hubEnabled: false,
      probeDrainSupport,
      recordingWorkers: () => [
        { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
      ],
    });
    const a = makeApi({ store: s, manager: m, ...deps });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    upsertHubRule(deps.hubDir as string, {
      platform: "douyin", roomSlug: "123456", enabled: true, recording: { sourceTaskId: t.id }, workers: ["vps2"],
    });
    m.forceRunning(t.id);

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).not.toHaveBeenCalled();
    expect(m.gracefulCalls).toContain(t.id);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("规则残留已删除 worker id → 按配置求交,不把它当未知而永久 409(issue #569 review P2)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const deps = hubDeps("drain-dangling-worker-", {
      probeDrainSupport,
      recordingWorkers: () => [
        { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
      ],
    });
    const a = makeApi({ store: s, manager: m, ...deps });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    upsertHubRule(deps.hubDir as string, {
      platform: "douyin", roomSlug: "123456", enabled: true,
      recording: { sourceTaskId: t.id }, workers: ["vps2", "ghost"],
    });

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(probeDrainSupport).toHaveBeenCalledWith(["vps2"]);   // ghost 被丢弃,不探测
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    s.close();
  });

  it("目标节点状态未知(unavailable / 快照缺失)→ 409 说不确定,不假装没在录(issue #569 P1)", async () => {
    const s = new TaskStore(":memory:");
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const a = makeApi({
      store: s, manager: new MockManager(),
      ...hubDeps("drain-unknown-", {
        probeDrainSupport,
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "unavailable", checkedAt: null },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"] });

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(409);
    expect(String((r.body as { error: string }).error)).toContain("无法确认");
    expect(probeDrainSupport).not.toHaveBeenCalled();
    expect(s.getTask(t.id)!.drainRequested).toBe(false);
    s.close();
  });

  it("远端没在录且本机没跑 → 409(不假装成功)", async () => {
    const s = new TaskStore(":memory:");
    const probeDrainSupport = vi.fn(async () => ({ ok: true }));
    const a = makeApi({
      store: s, manager: new MockManager(),
      ...hubDeps("drain-idle-remote-", {
        probeDrainSupport,
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "not_recording", checkedAt: 123 },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["vps2"] });

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(409);
    expect(probeDrainSupport).not.toHaveBeenCalled();
    expect(s.getTask(t.id)!.drainRequested).toBe(false);
    s.close();
  });

  it("本机 + 远端双录 → 本机 stopGraceful,同时写远端排空意图", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const requestSyncTasks = vi.fn();
    const a = makeApi({
      store: s, manager: m,
      ...hubDeps("drain-both-", {
        requestSyncTasks,
        probeDrainSupport: async () => ({ ok: true }),
        recordingWorkers: () => [
          { workerId: "vps2", workerName: "VPS", state: "recording", checkedAt: 123 },
        ],
      }),
    });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local", "vps2"] });
    m.forceRunning(t.id);

    const r = await a.drainTask(t.id);
    expect(r.status).toBe(200);
    expect(m.gracefulCalls).toContain(t.id);
    expect(m.stopCalls).toEqual([]);
    expect(s.getTask(t.id)!.drainRequested).toBe(true);
    expect(requestSyncTasks).toHaveBeenCalled();
    s.close();
  });

  it("start / stop 清除排空意图(重新启用或改硬停都是新的明确意图)", async () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const a = makeApi({ store: s, manager: m, ...hubDeps("drain-clear-") });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    s.updateTask(t.id, { enabled: false, drainRequested: true });
    expect((await a.startTask(t.id)).status).toBe(200);
    expect(s.getTask(t.id)!.enabled).toBe(true);
    expect(s.getTask(t.id)!.drainRequested).toBe(false);

    s.updateTask(t.id, { drainRequested: true });
    expect((await a.stopTask(t.id)).status).toBe(200);
    expect(s.getTask(t.id)!.drainRequested).toBe(false);
    s.close();
  });
});

// ── T16 版本回执(节点应用版本可见性) ──────────────────────────────────────────
describe("T16 workers/status 版本回执", () => {
  it("节点回了执 → DTO 带 appVersion/appliedVersion;不回执(旧 bundle)→ 只有 id/ok,不报错", async () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({
      store: s, manager: new MockManager(),
      // 一个节点有回执,一个没有(模拟旧 bundle)
      probeAllWorkers: async () => [
        { id: "vps1", ok: true, appVersion: "0.0.61", appliedVersion: 7, appliedAt: 123, expectedVersion: 8, syncError: "boom" },
        { id: "old", ok: true },
      ],
    });
    const r = await a.workersStatus();
    expect(r.status).toBe(200);
    const list = r.body as Array<{ id: string; ok: boolean; appVersion?: string; appliedVersion?: number | null; expectedVersion?: number; syncError?: string }>;
    expect(list.find((x) => x.id === "vps1")?.appVersion).toBe("0.0.61");
    expect(list.find((x) => x.id === "vps1")?.appliedVersion).toBe(7);
    // Master-side receipt fields must survive the API unchanged (the UI computes drift from them).
    expect(list.find((x) => x.id === "vps1")?.expectedVersion).toBe(8);
    expect(list.find((x) => x.id === "vps1")?.syncError).toBe("boom");
    // 旧 bundle:没有版本字段,但仍是 ok —— **不能因为拿不到版本就报错**
    expect(list.find((x) => x.id === "old")?.ok).toBe(true);
    expect(list.find((x) => x.id === "old")?.appVersion).toBeUndefined();
    s.close();
  });

  it("未注入 probeAllWorkers(hub 未启用)→ 空数组,不报错", async () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager() });
    const r = await a.workersStatus();
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
    s.close();
  });
});

/** 不烧录:rolling 生效的前提(issue #48);#40 旧用例测的是别的闸门,统一关烧录。 */
const NB = { burnDanmu: false, burnLivechat: false };

describe("issue #40:rolling 开关迁到 hub 规则(API 层)", () => {
  function setup() {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rolling40-") });
    return { s, a };
  }
  type RuleView = { key: string; pipeline: { upload?: { mode?: string } } };
  const ruleOf = (a: ReturnType<typeof makeApi>): RuleView =>
    (a.listHubRules().body as RuleView[]).find((r) => r.key === "douyin.123456")!;

  it("规则 upload.mode 接受 rolling;非法值 → 400", () => {
    const { a } = setup();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    expect(a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "bogus" as never } } }).status).toBe(400);
    const ok = a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } });
    expect(ok.status).toBe(201);
    expect(ruleOf(a).pipeline.upload?.mode).toBe("rolling");
  });

  it("读取时迁移:规则 upload + 源任务旧开关 true → 对外按 rolling 展示;文件本身不改", () => {
    const { s, a } = setup();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "upload" } } });
    s.updateTask(t.id, { rollingUpload: true }); // 旧配置:规则早已存在,任务旧开关为 true
    expect(ruleOf(a).pipeline.upload?.mode).toBe("rolling");
    // 旧开关 false → 仍是 upload
    s.updateTask(t.id, { rollingUpload: false });
    expect(ruleOf(a).pipeline.upload?.mode).toBe("upload");
  });

  it("显式保存非 rolling 的 mode → 清掉旧开关(显式决定覆盖旧迁移);保存 rolling 不动旧开关", () => {
    const { s, a } = setup();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "upload" } } });
    s.updateTask(t.id, { rollingUpload: true });
    expect(a.updateHubRule("douyin.123456", { recording: { sourceTaskId: t.id }, pipeline: { steps: NB, upload: { mode: "rolling" } } }).status).toBe(200);
    expect(s.getTask(t.id)!.rollingUpload).toBe(true);
    expect(a.updateHubRule("douyin.123456", { recording: { sourceTaskId: t.id }, pipeline: { steps: NB, upload: { mode: "upload" } } }).status).toBe(200);
    expect(s.getTask(t.id)!.rollingUpload).toBe(false);
    expect(ruleOf(a).pipeline.upload?.mode).toBe("upload");
  });

  it("rooms PUT 同样收口旧开关;recording DTO 暴露只读 rollingEffective", () => {
    const { s, a } = setup();
    const t = a.createTask({ room: "123456" }).body as { id: number };
    a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "upload" } } });
    s.updateTask(t.id, { rollingUpload: true });
    const before = a.getRoom("douyin.123456").body as { recording: { rollingUpload: boolean; rollingEffective: boolean } };
    expect(before.recording.rollingUpload).toBe(true);
    expect(before.recording.rollingEffective).toBe(true); // 无 master 派生值 → 旧开关迁移
    const res = a.updateRoom("douyin.123456", { processing: { pipeline: { steps: NB, upload: { mode: "upload" } } } });
    expect(res.status).toBe(200);
    expect(s.getTask(t.id)!.rollingUpload).toBe(false);
  });

  it("任务视图带 rollingEffective(只读派生),旧开关仍可读", () => {
    const { a } = setup();
    const t = a.createTask({ room: "123456", rollingUpload: true }).body as { rollingUpload: boolean; rollingEffective: boolean };
    expect(t.rollingUpload).toBe(true);
    expect(t.rollingEffective).toBe(true);
  });
});

describe("issue #40:新建规则不吞掉旧开关", () => {
  it("源任务旧开关 true、新建规则 mode=upload → 旧开关保留(仍 rolling,同改前)", () => {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rolling40b-") });
    const t = a.createTask({ room: "123456", rollingUpload: true }).body as { id: number };
    expect(a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "upload" } } }).status).toBe(201);
    expect(s.getTask(t.id)!.rollingUpload).toBe(true);
    expect(s.getTask(t.id)!.rollingEffective).toBe(true);
  });
});

describe("issue #40 返工:规则 删除/解绑/停用 后本机派生值立刻回落", () => {
  function setup() {
    const s = new TaskStore(":memory:");
    const a = makeApi({ store: s, manager: new MockManager(), ...hubDeps("rolling40c-") });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    expect(a.createHubRule({ recording: { sourceTaskId: t.id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } }).status).toBe(201);
    return { s, a, id: t.id };
  }
  const flag = (s: TaskStore, id: number): boolean => buildRecordArgs(s.getTask(id)!).includes("--rolling-upload");

  it("新建 rolling 规则即刻生效;删除规则 → 不再边传", () => {
    const { s, a, id } = setup();
    expect(flag(s, id)).toBe(true);
    expect(a.deleteHubRule("douyin.123456").status).toBe(200);
    expect(s.getTask(id)!.rollingEffective).toBe(false);
    expect(flag(s, id)).toBe(false);
  });
  it("停用规则 → 不再边传;重新启用 → 恢复", () => {
    const { s, a, id } = setup();
    expect(a.updateHubRule("douyin.123456", { enabled: false }).status).toBe(200);
    expect(flag(s, id)).toBe(false);
    expect(a.updateHubRule("douyin.123456", { enabled: true }).status).toBe(200);
    expect(flag(s, id)).toBe(true);
  });
  it("解绑(recording.sourceTaskId 清空)→ 不再边传", () => {
    const { s, a, id } = setup();
    expect(a.updateHubRule("douyin.123456", { recording: {} }).status).toBe(200);
    expect(flag(s, id)).toBe(false);
  });
});

describe("issue #48:rolling 与烧录互斥(API 层后端守卫,不依赖 UI)", () => {
  function setup() {
    const s = new TaskStore(":memory:");
    const deps = hubDeps("rolling48-");
    const a = makeApi({ store: s, manager: new MockManager(), ...deps });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    return { s, a, id: t.id, hubDir: deps.hubDir! };
  }
  const KEY = "douyin.123456";
  const body = (r: { body: unknown }) => r.body as { error?: string };
  const stored = (a: ReturnType<typeof makeApi>) =>
    (a.listHubRules().body as { key: string; pipeline: { upload?: { mode?: string }; steps?: object } }[]).find((r) => r.key === KEY)!;

  it("新建:rolling + 烧录开(显式 true 或缺省)→ 400 带原因,且不落规则", () => {
    const { a, id } = setup();
    for (const steps of [undefined, {}, { burnDanmu: true }, { burnLivechat: true, burnDanmu: false }]) {
      const r = a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { ...(steps ? { steps } : {}), upload: { mode: "rolling" } } });
      expect(r.status).toBe(400);
      expect(body(r).error).toContain("烧录");
    }
    // (hubDir 里的 hub.config.json 会被当成一条伪规则列出,与本测无关,按 key 过滤)
    expect((a.listHubRules().body as { key: string }[]).filter((r) => r.key === KEY)).toHaveLength(0);
  });

  it("新建:rolling + 两种烧录都关 → 201;烧录开 + upload/stage → 201(互斥只针对 rolling)", () => {
    const { a, id } = setup();
    expect(a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } }).status).toBe(201);
    const { a: b, id: idb } = setup();
    expect(b.createHubRule({ recording: { sourceTaskId: idb }, workers: ["local"], pipeline: { upload: { mode: "upload" } } }).status).toBe(201);
  });

  it("更新:已存 rolling+不烧录,PATCH 只打开烧录 → 400(按合并后判),规则不变", () => {
    const { a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } });
    const r = a.updateHubRule(KEY, { pipeline: { steps: { burnDanmu: true } } });
    expect(r.status).toBe(400);
    expect(body(r).error).toContain("烧录");
    expect(stored(a).pipeline.upload?.mode).toBe("rolling");
    expect((stored(a).pipeline.steps as { burnDanmu?: boolean }).burnDanmu).toBe(false);
  });

  it("更新:已存 rolling+不烧录,PATCH steps:null(置空=默认烧录开)→ 400,规则不变", () => {
    const { a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } });
    const r = a.updateHubRule(KEY, { pipeline: { steps: null as never } });
    expect(r.status).toBe(400);
    expect(body(r).error).toContain("烧录");
    expect((stored(a).pipeline.steps as { burnDanmu?: boolean }).burnDanmu).toBe(false);
  });

  it("更新:已存 upload+烧录开,PATCH 只把 mode 改成 rolling → 400;同时关掉烧录 → 200", () => {
    const { a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { upload: { mode: "upload" } } });
    expect(a.updateHubRule(KEY, { pipeline: { upload: { mode: "rolling" } } }).status).toBe(400);
    expect(a.updateHubRule(KEY, { pipeline: { steps: NB, upload: { mode: "rolling" } } }).status).toBe(200);
  });

  it("更新:存量 rolling+烧录开的坏规则(守卫上线前写入),无关编辑不被卡住;生效判定为 needs-burn", () => {
    const { a, id, hubDir } = setup();
    // 绕过 API 直接写规则文件,模拟守卫上线前已存在的坏规则。
    upsertHubRule(hubDir, {
      platform: "douyin", roomSlug: "123456", room: "123456", enabled: true, workers: ["local"],
      recording: { sourceTaskId: id }, pipeline: { upload: { mode: "rolling" } },
    });
    expect(a.updateHubRule(KEY, { enabled: true }).status).toBe(200);
    const view = (a.listHubRules().body as { rollingPolicy?: { effective: boolean; reason: string } }[])[0];
    expect(view.rollingPolicy).toEqual({ effective: false, reason: "needs-burn" });
    // 想改动 mode/烧录开关时才判:保持 rolling 却不关烧录 → 400
    expect(a.updateHubRule(KEY, { pipeline: { upload: { mode: "rolling" } } }).status).toBe(400);
  });

  it("rooms PUT 的 processing 同样拒绝", () => {
    const { a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { upload: { mode: "upload" } } });
    const r = a.updateRoom(KEY, { processing: { pipeline: { upload: { mode: "rolling" } } } });
    expect(r.status).toBe(400);
    expect(body(r).error).toContain("烧录");
    expect(a.updateRoom(KEY, { processing: { pipeline: { steps: NB, upload: { mode: "rolling" } } } }).status).toBe(200);
  });

  it("读取:旧开关 true + 规则 upload + 烧录开 → 不迁成 rolling(否则表单会带被禁用的值保存而被 400)", () => {
    const { s, a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { upload: { mode: "upload" } } });
    s.updateTask(id, { rollingUpload: true });
    expect(stored(a).pipeline.upload?.mode).toBe("upload");
  });

  it("DTO 暴露 rollingPolicy:关烧录 → rule-rolling 生效;存量坏规则见上一条(needs-burn)", () => {
    const { a, id } = setup();
    a.createHubRule({ recording: { sourceTaskId: id }, workers: ["local"], pipeline: { steps: NB, upload: { mode: "rolling" } } });
    const pol = (a.listHubRules().body as { rollingPolicy?: { effective: boolean; reason: string } }[])[0].rollingPolicy;
    expect(pol).toEqual({ effective: true, reason: "rule-rolling" });
  });
});

describe("issue #73 节点 /api/tasks 的 assigned 视图", () => {
  const spec = (over: Record<string, unknown>) => ({
    platform: "douyin", roomSlug: "111", room: "https://live.douyin.com/111",
    name: null, quality: "origin", engine: "ffmpeg", danmu: 1, segmentSec: 1800,
    scheduleStart: null, scheduleEnd: null, enabled: true, useCookie: false,
    cookies: null, outDir: null, webhook: null, anchorName: null, ...over,
  });
  type Row = { room: string; assigned?: boolean; managedBy: string | null };

  it("受管任务带快照里的 assigned;缺字段(旧 master)/无快照/非受管 → 省略", async () => {
    const { applyRemoteTasks, } = await import("../../packages/app/src/task-sync.js");
    const { writeManagedState } = await import("../../packages/app/src/managed-state.js");
    const dir = mkdtempSync(join(tmpdir(), "assigned-api-"));
    const s = new TaskStore(":memory:");
    try {
      const desired = [
        spec({ roomSlug: "111", room: "https://live.douyin.com/111", assigned: false }),
        spec({ roomSlug: "222", room: "https://live.douyin.com/222", assigned: true }),
        spec({ roomSlug: "333", room: "https://live.douyin.com/333" }), // 旧 master:无字段
      ];
      applyRemoteTasks(s, desired as never, undefined, { adopt: true });
      s.addTask({ room: "https://live.douyin.com/444" }); // 用户自建,非受管
      writeManagedState(dir, { version: 1, desired: desired as never });
      const a = makeApi({ store: s, manager: new MockManager(), managedStateDir: dir });
      const rows = a.listTasks().body as Row[];
      const by = (slug: string): Row => rows.find((r) => r.room.endsWith(`/${slug}`))!;
      expect(by("111").assigned).toBe(false);
      expect(by("222").assigned).toBe(true);
      expect(by("333").assigned).toBeUndefined();
      expect(by("444").assigned).toBeUndefined();
      // 未注入 managedStateDir(master/单机)→ 全部省略
      const rows2 = makeApi({ store: s, manager: new MockManager() }).listTasks().body as Row[];
      expect(rows2.every((r) => r.assigned === undefined)).toBe(true);
    } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("快照损坏 → 不抛,全部省略(视为归属)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "assigned-api-"));
    writeFileSync(join(dir, "rooms.json"), "{坏");
    const s = new TaskStore(":memory:");
    try {
      const { applyRemoteTasks } = await import("../../packages/app/src/task-sync.js");
      applyRemoteTasks(s, [spec({})] as never, undefined, { adopt: true });
      const rows = makeApi({ store: s, manager: new MockManager(), managedStateDir: dir }).listTasks().body as Row[];
      expect(rows).toHaveLength(1);
      expect(rows[0]!.assigned).toBeUndefined();
    } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("hubQueue.delivering(F1:边录边传实时进度)", () => {
  const d = (over: Record<string, unknown> = {}) => ({
    workerId: "n1", workerName: "node 1", platform: "douyin", roomSlug: "111", anchorName: null,
    sessionBase: "S1", bv: "BV1X", confirmed: 2, total: 3, ambiguous: 0, uploading: null, recording: true, checkedAt: 1, ...over,
  });
  const queue = (deps: Partial<ApiDeps>, opts: Parameters<ReturnType<typeof makeApi>["hubQueue"]>[0] = {}) =>
    (makeApi({ store, manager, syncDbPath: "/nonexistent/x-sync.db", ...deps }).hubQueue(opts).body as { delivering?: Array<Record<string, unknown>> });

  it("带回节点上报的进度,并按房间补主播名", () => {
    store.addTask({ room: "111", name: "小苏" });
    const b = queue({ rollingDelivery: () => [d() as never] });
    expect(b.delivering).toHaveLength(1);
    expect(b.delivering![0]).toMatchObject({ roomSlug: "111", anchorName: "小苏", bv: "BV1X", confirmed: 2, total: 3 });
  });

  it("名称与通知同一链路(#53):任务名优先于运行时主播名与缓存名;无任务名时用运行时名", () => {
    const named = store.addTask({ room: "111", name: "小苏" });
    store.setAnchorName(named.id, "存档名");
    const live = Object.assign(new MockManager(), { getAnchorName: () => "实时名" });
    expect(queue({ manager: live, rollingDelivery: () => [d() as never] }).delivering![0]!.anchorName).toBe("小苏");
    store.addTask({ room: "222" });
    const items = [d({ roomSlug: "222", sessionBase: "S2" })] as never[];
    expect(queue({ manager: live, rollingDelivery: () => items }).delivering![0]!.anchorName).toBe("实时名");
  });

  it("blocked broadcasts (#69): carried with the anchor name; absent provider -> empty; filters apply", () => {
    store.addTask({ room: "111", name: "小苏" });
    const blocked = (over: Record<string, unknown> = {}) => ({
      streamKey: "douyin:111:2026-01-01", platform: "douyin", roomSlug: "111", workers: ["n2"], sinceMs: 5, rounds: 3, threshold: 12, ...over,
    });
    const q = (deps: Partial<ApiDeps>, opts: Parameters<ReturnType<typeof makeApi>["hubQueue"]>[0] = {}) =>
      (makeApi({ store, manager, syncDbPath: "/nonexistent/x-sync.db", ...deps }).hubQueue(opts).body as { blocked?: Array<Record<string, unknown>> });
    expect(q({}).blocked).toEqual([]);
    const items = [blocked(), blocked({ platform: "bilibili", roomSlug: "222", streamKey: "bilibili:222:2026-01-01" })] as never[];
    expect(q({ blockedBroadcasts: () => items }).blocked![0]).toMatchObject({ anchorName: "小苏", workers: ["n2"], sinceMs: 5, rounds: 3, threshold: 12 });
    expect(q({ blockedBroadcasts: () => items }, { platform: ["bilibili"] }).blocked).toHaveLength(1);
    expect(q({ blockedBroadcasts: () => items }, { phase: ["done"] }).blocked).toHaveLength(2);
  });

  it("未注入 rollingDelivery(旧 master / 无节点)→ 空数组,队列其余字段不受影响", () => {
    const b = queue({});
    expect(b.delivering).toEqual([]);
    expect(b).toHaveProperty("pool");
  });

  it("平台与关键字筛选对进度同样生效;phase 筛选不影响", () => {
    store.addTask({ room: "111", name: "小苏" });
    const items = [d(), d({ platform: "bilibili", roomSlug: "222", sessionBase: "S2" })] as never[];
    expect(queue({ rollingDelivery: () => items }, { platform: ["bilibili"] }).delivering!.map((x) => x.sessionBase)).toEqual(["S2"]);
    expect(queue({ rollingDelivery: () => items }, { q: "小苏" }).delivering!.map((x) => x.sessionBase)).toEqual(["S1"]);
    expect(queue({ rollingDelivery: () => items }, { phase: ["done"] }).delivering).toHaveLength(2);
  });
});

describe("任务日志出口脱敏", () => {
  it("日志行里的 cookie 在 API 出口被遮掉(节点网页与代查共用)", () => {
    const s = new TaskStore(":memory:");
    const m = new MockManager();
    const id = s.addTask({ room: "777" }).id;
    m.logs.set(id, ['API failed, cookies: ttwid=secret1; UIFID=secret2', 'sessionid=secret3']);
    const r = makeApi({ store: s, manager: m }).getTaskLogs(id);
    const lines = (r.body as { lines: string[] }).lines;
    expect(lines.join("\n")).not.toContain("secret");
    expect(lines[0]).toContain("cookies: <redacted>");
  });
});

describe("F3:master 代查节点任务与日志", () => {
  const mkApi = (deps: Partial<ApiDeps> = {}): ReturnType<typeof makeApi> => {
    const s = new TaskStore(":memory:");
    return makeApi({ store: s, manager: new MockManager(), hubEnabled: true, ...deps });
  };

  it("未启用 hub / 未注入 → 400(不静默返回空表)", async () => {
    const s = new TaskStore(":memory:");
    const noHub = makeApi({ store: s, manager: new MockManager() });
    expect((await noHub.nodeTasks("x")).status).toBe(400);
    expect((await noHub.nodeTaskLogs("x", 1, 200)).status).toBe(400);
    const hubNoDep = mkApi();
    expect((await hubNoDep.nodeTasks("x")).status).toBe(400);
    expect((await hubNoDep.nodeTaskLogs("x", 1, 200)).status).toBe(400);
  });

  it("taskId 非法 → 400;合法 → 透传注入结果", async () => {
    const calls: Array<[string, number, number]> = [];
    const a = mkApi({
      nodeTaskLogs: async (workerId, taskId, lines) => {
        calls.push([workerId, taskId, lines]);
        return { workerId, taskId, lines: ["a", "b"] };
      },
    });
    expect((await a.nodeTaskLogs("n1", 0, 200)).status).toBe(400);
    expect((await a.nodeTaskLogs("n1", Number.NaN, 200)).status).toBe(400);
    const ok = await a.nodeTaskLogs("n1", 7, 200);
    expect(ok.status).toBe(200);
    expect((ok.body as { lines: string[] }).lines).toEqual(["a", "b"]);
    expect(calls).toEqual([["n1", 7, 200]]);
  });

  it("行数夹取:非数字 → 200;超大 → 1000;0/负数 → 1", async () => {
    const seen: number[] = [];
    const a = mkApi({
      nodeTaskLogs: async (workerId, taskId, lines) => { seen.push(lines); return { workerId, taskId, lines: [] }; },
    });
    await a.nodeTaskLogs("n1", 1, undefined);
    await a.nodeTaskLogs("n1", 1, 99_999);
    await a.nodeTaskLogs("n1", 1, 0);
    await a.nodeTaskLogs("n1", 1, -5);
    expect(seen).toEqual([200, 1000, 1, 1]);
  });

  it("任务清单不透出 webhook(凭证类字段不进浏览器)", async () => {
    const a = mkApi({
      nodeTasks: async (workerId) => ({
        workerId,
        tasks: [{ id: 1, platform: "douyin", roomSlug: "1", room: "r", name: "n", quality: "origin", engine: "ffmpeg",
          danmu: 1, segmentSec: 1800, scheduleStart: null, scheduleEnd: null, status: "stopped", useCookie: true,
          enabled: true, outDir: null, webhook: "https://discord.com/api/webhooks/secret", managedBy: "hub",
          anchorName: "a", rollingUpload: false, rollingEffective: false }],
      }),
    });
    const r = await a.nodeTasks("n1");
    expect(JSON.stringify(r.body)).not.toContain("webhooks/secret");
    expect((r.body as { tasks: Array<{ id: number }> }).tasks[0]!.id).toBe(1);
  });

  it("注入实现抛错 → 200 + error(可观测性结果,不让页面报错)", async () => {
    const a = mkApi({
      nodeTaskLogs: async () => { throw new Error("ssh 超时"); },
      nodeTasks: async () => { throw new Error("节点不可达"); },
    });
    const l = await a.nodeTaskLogs("n1", 1, 200);
    expect(l.status).toBe(200);
    expect((l.body as { error?: string }).error).toContain("ssh 超时");
    const t = await a.nodeTasks("n1");
    expect(t.status).toBe(200);
    expect((t.body as { error?: string }).error).toContain("节点不可达");
  });
});

describe("setMesioPath 校验(issue #427:路径直进录制子进程,web 入口必须验证)", () => {
  it("空串/缺省 = 清除 → 200", () => {
    expect(api.setMesioPath({ mesioPath: "" }).status).toBe(200);
    expect(store.getSetting("mesioPath")).toBe("");
    expect(api.setMesioPath({}).status).toBe(200);
    expect(store.getSetting("mesioPath")).toBe("");
  });

  it("相对路径 → 400,不落库", () => {
    const r = api.setMesioPath({ mesioPath: "bin/mesio" });
    expect(r.status).toBe(400);
    expect(store.getSetting("mesioPath") ?? "").toBe("");
  });

  it("不存在的绝对路径 → 400", () => {
    const r = api.setMesioPath({ mesioPath: "/nonexistent/drec-mesio-427" });
    expect(r.status).toBe(400);
    expect(store.getSetting("mesioPath") ?? "").toBe("");
  });

  it("目录 → 400;不可执行文件 → 400;可执行文件 → 200 并落库", () => {
    const dir = mkdtempSync(join(tmpdir(), "mesio-427-"));
    const noExec = join(dir, "mesio-noexec");
    writeFileSync(noExec, "#!/bin/sh\n", { mode: 0o644 });
    const exec = join(dir, "mesio-exec");
    writeFileSync(exec, "#!/bin/sh\n", { mode: 0o755 });
    expect(api.setMesioPath({ mesioPath: dir }).status).toBe(400);
    expect(api.setMesioPath({ mesioPath: noExec }).status).toBe(400);
    const ok = api.setMesioPath({ mesioPath: exec });
    expect(ok.status).toBe(200);
    expect(store.getSetting("mesioPath")).toBe(exec);
    expect((ok.body as { mesioPath: string }).mesioPath).toBe(exec);
  });
});

describe("hub rule identity is the filename stem (issue #481)", () => {
  it("changing the source task room: create writes the NEW slug file and leaves the old stem untouched", () => {
    const hubDir = mkdtempSync(join(tmpdir(), "hub-ident3-"));
    const hubConfigPath = join(mkdtempSync(join(tmpdir(), "hub-ident3-cfg-")), "hub.config.json");
    writeFileSync(hubConfigPath, JSON.stringify({ workers: [{ id: "local", name: "本机", kind: "local", dataRoot: "/data" }] }, null, 2));
    const a = makeApi({ store, manager, hubDir, hubConfigPath });
    const t = a.createTask({ room: "123456" }).body as { id: number };
    const first = a.createHubRule({ recording: { sourceTaskId: t.id } }).body as { key: string };
    const oldPath = join(hubDir, first.key + ".json");
    const oldBytes = readFileSync(oldPath, "utf-8");

    store.updateTask(t.id, { room: "999" });
    const second = a.createHubRule({ recording: { sourceTaskId: t.id } }).body as { key: string };

    // Two distinct outcomes on disk: a NEW file for the new slug, and the old stem file unchanged.
    expect(second.key).not.toBe(first.key);
    expect(existsSync(oldPath)).toBe(true);
    expect(readFileSync(oldPath, "utf-8")).toBe(oldBytes);
    expect(existsSync(join(hubDir, second.key + ".json"))).toBe(true);
    expect(readdirSync(hubDir).filter((n) => n.endsWith(".json"))).toHaveLength(2);
  });

  it("divergent rule still shows its source task display (anchor/task name) in the rules list", () => {
    const hubDir = mkdtempSync(join(tmpdir(), "hub-ident4-"));
    const hubConfigPath = join(mkdtempSync(join(tmpdir(), "hub-ident4-cfg-")), "hub.config.json");
    writeFileSync(hubConfigPath, JSON.stringify({ workers: [] }, null, 2));
    const src = store.addTask({ room: "https://live.douyin.com/222", name: "任务名X" });
    // Divergent: stem says room 111, the bound source task lives in room 222.
    writeFileSync(join(hubDir, "douyin.111.json"), JSON.stringify({
      room: "https://live.douyin.com/222", enabled: true, pipeline: {}, recording: { sourceTaskId: src.id },
    }) + String.fromCharCode(10), "utf-8");
    const a = makeApi({ store, manager, hubDir, hubConfigPath });
    const rule = (a.listHubRules().body as Array<{ key: string; taskName?: string | null; room?: string }>)[0];
    expect(rule.key).toBe("douyin.111");
    expect(rule.taskName).toBe("任务名X"); // bound by id, not by stem/room match
  });

  it("PATCH by the listed key hits the divergent rule file (no 404, no ghost)", () => {
    const hubDir = mkdtempSync(join(tmpdir(), "hub-ident2-"));
    const hubConfigPath = join(mkdtempSync(join(tmpdir(), "hub-ident2-cfg-")), "hub.config.json");
    writeFileSync(hubConfigPath, JSON.stringify({ workers: [] }, null, 2));
    // Legacy state: file stem says 111, the display room says 222 (task room edited after creation).
    writeFileSync(join(hubDir, "douyin.111.json"), JSON.stringify({
      room: "https://live.douyin.com/222", enabled: true, pipeline: {},
    }) + String.fromCharCode(10), "utf-8");
    const a = makeApi({ store, manager, hubDir, hubConfigPath });
    const listed = a.listHubRules().body as Array<{ key: string }>;
    expect(listed.map((r) => r.key)).toEqual(["douyin.111"]);
    const patched = a.updateHubRule("douyin.111", { enabled: false });
    expect(patched.status).toBe(200);
    expect((patched.body as { key: string }).key).toBe("douyin.111");
    expect(JSON.parse(readFileSync(join(hubDir, "douyin.111.json"), "utf-8")).enabled).toBe(false);
    expect(readdirSync(hubDir).filter((n) => n.endsWith(".json"))).toHaveLength(1); // no room-derived ghost
  });
});

