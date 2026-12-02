import { describe, it, expect, vi } from "vitest";
import { decide, TaskDaemon, resolveDiskWatermarkBytes, resolveDiskWatermark } from "../../packages/app/src/daemon.js";
import { TaskManager } from "../../packages/app/src/task-manager.js";
import { TaskStore, type Task } from "../../packages/app/src/store.js";
import type { Spawner } from "../../packages/app/src/process/spawner.js";
import type { RecorderProcess, ExitInfo } from "../../packages/app/src/process/recorder-process.js";

function mkTask(
  id: number,
  scheduleStart: string | null,
  scheduleEnd: string | null,
  enabled = true,
): Task {
  return {
    id,
    room: `room${id}`,
    name: `anchor${id}`,
    quality: "origin",
    recorder: "bililive",
    danmu: 1,
    segmentSec: 1800,
    cookies: null,
    outDir: null,
    scheduleStart,
    scheduleEnd,
    status: "stopped",
    useCookie: true,
    rollingUpload: false, rollingEffective: false,
    enabled,
    createdAt: "2026-06-12T00:00:00.000Z",
  };
}

/** Build a local Date at the given hour/minute today. */
const localAt = (h: number, m = 0): Date => new Date(2026, 5, 12, h, m, 0);

describe("decide — pure scheduling decision", () => {
  it("starts an eligible task that is not yet active | stops an active task that left its window", async () => {
  await (() => {
    const tasks = [mkTask(1, "06:00", "09:00")];
    const d = decide(tasks, localAt(7), new Set());
    expect(d.start).toEqual([1]);
    expect(d.stop).toEqual([]);
  })();
  await (() => {
    const tasks = [mkTask(1, "06:00", "09:00")];
    const d = decide(tasks, localAt(10), new Set([1]));
    expect(d.start).toEqual([]);
    expect(d.stop).toEqual([1]);
  })();
}, 10000);

  it("no-op for eligible+active | no-op for ineligible+inactive", async () => {
  await (() => {
    const tasks = [mkTask(1, "06:00", "09:00")];
    const d = decide(tasks, localAt(7), new Set([1]));
    expect(d).toEqual({ start: [], stop: [] });
  })();
  await (() => {
    const tasks = [mkTask(1, "06:00", "09:00")];
    const d = decide(tasks, localAt(3), new Set());
    expect(d).toEqual({ start: [], stop: [] });
  })();
}, 10000);

  it("null schedule → always starts (always eligible) | disabled task is NEVER started, even in-window / no-window", async () => {
  await (() => {
    const tasks = [mkTask(1, null, null)];
    const d = decide(tasks, localAt(3), new Set());
    expect(d.start).toEqual([1]);
  })();
  await (() => {
    const tasks = [
      mkTask(1, "06:00", "09:00", false), // in window but disabled
      mkTask(2, null, null, false),       // no window but disabled
    ];
    const d = decide(tasks, localAt(7), new Set());
    expect(d.start).toEqual([]);
  })();
}, 10000);

  it("disabled task that is somehow active gets stopped | overnight window 22:30-01:00 is eligible at 00:30", async () => {
  await (() => {
    const tasks = [mkTask(1, null, null, false)];
    const d = decide(tasks, localAt(7), new Set([1]));
    expect(d.stop).toEqual([1]);
  })();
  await (() => {
    const tasks = [mkTask(1, "22:30", "01:00")];
    const d = decide(tasks, localAt(0, 30), new Set());
    expect(d.start).toEqual([1]);
  })();
}, 10000);

  it("overnight window stops at 02:00 when active | handles multiple tasks independently", async () => {
  await (() => {
    const tasks = [mkTask(1, "22:30", "01:00")];
    const d = decide(tasks, localAt(2), new Set([1]));
    expect(d.stop).toEqual([1]);
  })();
  await (() => {
    const tasks = [
      mkTask(1, "06:00", "09:00"), // eligible at 07:00, inactive → start
      mkTask(2, "06:00", "09:00"), // eligible, active → noop
      mkTask(3, "10:00", "12:00"), // ineligible, active → stop
      mkTask(4, "10:00", "12:00"), // ineligible, inactive → noop
    ];
    const d = decide(tasks, localAt(7), new Set([2, 3]));
    expect(d.start).toEqual([1]);
    expect(d.stop).toEqual([3]);
  })();
}, 10000);
});

/** Minimal controllable fake for composition tests. */
class FakeProc implements RecorderProcess {
  readonly pid = 1;
  started = false;
  draining = false;
  /**
   * When true (default), stopGraceful() exits immediately — models a window-end
   * with no live broadcast (drain completes at once). Set false to simulate a
   * still-live broadcast that keeps draining until endBroadcast() is called.
   */
  autoEndOnGraceful = true;
  private cbs: ((i: ExitInfo) => void)[] = [];
  constructor(readonly taskId: number) {}
  start(): void {
    this.started = true;
  }
  async stop(): Promise<void> {
    this.fireExit();
  }
  async stopGraceful(): Promise<void> {
    this.draining = true;
    if (this.autoEndOnGraceful) this.fireExit();
  }
  /** Simulate the drained broadcast ending naturally → the subprocess exits. */
  endBroadcast(): void {
    this.fireExit();
  }
  private fireExit(): void {
    for (const cb of this.cbs) cb({ code: 0, signal: null, expected: true });
  }
  onExit(cb: (i: ExitInfo) => void): void {
    this.cbs.push(cb);
  }
  onLog(): void {}
}

class MockSpawner implements Spawner {
  readonly spawned: FakeProc[] = [];
  spawn(task: { id: number }): RecorderProcess {
    const p = new FakeProc(task.id);
    this.spawned.push(p);
    return p;
  }
}

describe("TaskDaemon — composition with TaskManager", () => {
  it("does not restart a task the manager gave up on until the cooldown passes (#308) | starts an eligible task via the manager (spawns a subprocess) on tick", async () => {
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    const id = store.addTask({ room: "r", enabled: true }).id;
    const spawner = new MockSpawner();
    let now = 5_000_000;
    const logs: string[] = [];
    const mgr = new TaskManager(store, spawner, {
      autoRestart: true, maxRestarts: 1, restartDelayMs: 0, giveUpCooldownMs: 600_000,
      schedule: (cb) => cb(), log: () => {}, clock: () => now,
    });
    const daemon = new TaskDaemon(store, mgr, { now: () => localAt(7), log: (m) => logs.push(m) });
    const crash = (): void => {
      const p = spawner.spawned.at(-1)!;
      (p as unknown as { cbs: ((i: ExitInfo) => void)[] }).cbs.forEach((cb) => cb({ code: 1, signal: null, expected: false }));
    };

    await daemon.tick(); // spawn #1
    crash(); // restart #1 -> spawn #2
    crash(); // gives up
    expect(spawner.spawned).toHaveLength(2);
    await daemon.tick();
    await daemon.tick();
    expect(spawner.spawned).toHaveLength(2); // the old loop restarted it here (~20s later)
    expect(logs.filter((m) => m.includes("重启次数已耗尽"))).toHaveLength(1);
    now += 600_000;
    await daemon.tick();
    expect(spawner.spawned).toHaveLength(3);
  })();
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    const id = store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true }).id;
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const daemon = new TaskDaemon(store, mgr, { now: () => localAt(7), log: () => {} });

    await daemon.tick();
    expect(spawner.spawned).toHaveLength(1);
    expect(daemon.activeIds()).toEqual(new Set([id]));
    expect(store.getTask(id)!.status).toBe("running");
  })();
}, 10000);

  it("does NOT spawn anything when the window is closed | T-33:磁盘低于水位 → 拒绝启动新任务,但已在录的场照常停/不收影响", async () => {
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    store.addTask({ room: "r", scheduleStart: "03:00", scheduleEnd: "03:01", enabled: true });
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const daemon = new TaskDaemon(store, mgr, { now: () => localAt(7), log: () => {} });

    await daemon.tick();
    expect(spawner.spawned).toHaveLength(0);
    expect(daemon.activeIds()).toEqual(new Set());
  })();
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true });
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    // 剩余 2GB < 水位 10GB → 拒绝启动。
    const daemon = new TaskDaemon(store, mgr, {
      now: () => localAt(7), log: () => {},
      freeBytes: () => 2e9, diskWatermarkBytes: 10e9,
    });
    await daemon.tick();
    expect(spawner.spawned).toHaveLength(0);
    expect(daemon.activeIds()).toEqual(new Set());
  })();
}, 10000);

  it("T-33:磁盘达到水位 → 启动新任务;查不到剩余(返回 null)→ 不拦(保守放行,已有看门狗告警) | stops a running task once it leaves its window", async () => {
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true });
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    // 达到水位(2GB == 2GB)→ 放行。
    const daemonOk = new TaskDaemon(store, mgr, {
      now: () => localAt(7), log: () => {},
      freeBytes: () => 2e9, diskWatermarkBytes: 2e9,
    });
    await daemonOk.tick();
    expect(spawner.spawned).toHaveLength(1);

    // 新实例:查不到剩余 → 不拦(避免把「探测失败」当「爆盘」误停)。
    const spawner2 = new MockSpawner();
    const mgr2 = new TaskManager(store, spawner2, { log: () => {} });
    const daemonUnknown = new TaskDaemon(store, mgr2, {
      now: () => localAt(7), log: () => {},
      freeBytes: () => null, diskWatermarkBytes: 10e9,
    });
    await daemonUnknown.tick();
    expect(spawner2.spawned).toHaveLength(1);
  })();
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    const id = store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true }).id;
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const clock = { d: localAt(7) };
    const daemon = new TaskDaemon(store, mgr, { now: () => clock.d, log: () => {} });

    await daemon.tick(); // in window → start
    expect(mgr.isRunning(id)).toBe(true);
    clock.d = localAt(10); // out of window
    await daemon.tick(); // → graceful drain; FakeProc ends immediately (no live broadcast)
    expect(mgr.isRunning(id)).toBe(false);
    expect(store.getTask(id)!.status).toBe("stopped");
  })();
}, 10000);

  it("window-end uses GRACEFUL drain: a still-live broadcast keeps recording (status=draining) | P0 overrun: a draining task whose NEW window opened is NOT restarted (warns), then self-heals", async () => {
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    const id = store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true }).id;
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const clock = { d: localAt(7) };
    const daemon = new TaskDaemon(store, mgr, { now: () => clock.d, log: () => {} });

    await daemon.tick(); // in window → start
    const proc = spawner.spawned[0];
    proc.autoEndOnGraceful = false; // simulate a broadcast still live at window-end

    clock.d = localAt(10); // out of window
    await daemon.tick(); // → graceful drain, but the broadcast hasn't ended
    expect(mgr.isRunning(id)).toBe(true); // NOT cut off
    expect(mgr.isDraining(id)).toBe(true);
    expect(store.getTask(id)!.status).toBe("draining");

    await daemon.tick(); // idempotent: re-issuing drain does nothing new
    expect(mgr.isDraining(id)).toBe(true);

    proc.endBroadcast(); // broadcast ends naturally → subprocess exits
    expect(mgr.isRunning(id)).toBe(false);
    expect(mgr.isDraining(id)).toBe(false);
    expect(store.getTask(id)!.status).toBe("stopped");
  })();
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    // Overnight-ish: window 06:00-09:00; we'll re-open the window after drain.
    const id = store.addTask({ room: "r", scheduleStart: "06:00", scheduleEnd: "09:00", enabled: true }).id;
    const spawner = new MockSpawner();
    const logs: string[] = [];
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const clock = { d: localAt(7) };
    const daemon = new TaskDaemon(store, mgr, { now: () => clock.d, log: (m) => logs.push(m) });

    await daemon.tick(); // start
    const proc = spawner.spawned[0];
    proc.autoEndOnGraceful = false; // long broadcast

    clock.d = localAt(10); // leave window → drain (still recording)
    await daemon.tick();
    expect(mgr.isDraining(id)).toBe(true);

    clock.d = localAt(7); // NEW window opens while still draining
    await daemon.tick();
    expect(spawner.spawned).toHaveLength(1); // did NOT spawn a second recorder
    expect(logs.some((l) => l.includes("仍在收尾上一场直播"))).toBe(true);

    await daemon.tick(); // warning is logged only once
    expect(logs.filter((l) => l.includes("仍在收尾上一场直播"))).toHaveLength(1);

    proc.endBroadcast(); // old broadcast ends → proc exits
    await daemon.tick(); // self-heal: eligible && !active → start fresh
    expect(spawner.spawned).toHaveLength(2);
    expect(mgr.isRunning(id)).toBe(true);
  })();
}, 10000);

  it("localSuppressedIds:抑制名单中的任务不启动;在跑的立即硬停(让位远端节点) | stop() stops all recorders and is idempotent", async () => {
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    const idA = store.addTask({ room: "a", enabled: true }).id; // 无窗口 = 始终 eligible
    const idB = store.addTask({ room: "b", enabled: true }).id;
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    // idA 已被 hub 规则切到其他节点录制 → 本机抑制
    const daemon = new TaskDaemon(store, mgr, {
      now: () => localAt(7), log: () => {},
      localSuppressedIds: () => new Set([idA]),
    });

    await daemon.tick();
    expect(mgr.isRunning(idA)).toBe(false); // 抑制:不启动
    expect(mgr.isRunning(idB)).toBe(true);  // 未抑制:正常启动

    // 中途把 idB 也切走 → 下个 tick 立即硬停(不等 drain)
    const daemon2 = new TaskDaemon(store, mgr, {
      now: () => localAt(8), log: () => {},
      localSuppressedIds: () => new Set([idA, idB]),
    });
    await daemon2.tick();
    expect(mgr.isRunning(idB)).toBe(false);
    expect(spawner.spawned).toHaveLength(1); // 全程只 spawn 过 idB 一次
  })();
  await (async () => {
    const store = new TaskStore(":memory:");
    store.setSetting("liveGate", "false"); // gate behaviour: test/app/live-gate.test.ts
    store.addTask({ room: "a", enabled: true });
    store.addTask({ room: "b", enabled: true });
    const spawner = new MockSpawner();
    const mgr = new TaskManager(store, spawner, { log: () => {} });
    const daemon = new TaskDaemon(store, mgr, { now: () => localAt(7), log: () => {} });
    await daemon.tick(); // both have null schedule → always eligible
    expect(mgr.runningIds().length).toBe(2);
    await daemon.stop();
    expect(mgr.runningIds()).toEqual([]);
    await daemon.stop(); // idempotent
  })();
}, 10000);
});

describe("resolveDiskWatermarkBytes — worker 无 hub 配置时水位不得静默为 0", () => {
  it("无配置(worker)→ 默认 10GB | 配置里没有 resources.diskMinGB → 默认 10GB", async () => {
  await (() => {
    expect(resolveDiskWatermarkBytes(undefined)).toBe(10e9);
  })();
  await (() => {
    expect(resolveDiskWatermarkBytes("{}")).toBe(10e9);
    expect(resolveDiskWatermarkBytes('{"resources":{}}')).toBe(10e9);
  })();
}, 10000);
  it("配置值照常生效 | 显式 <=0 = 关闭(与 reconciler 同语义)", async () => {
  await (() => {
    expect(resolveDiskWatermarkBytes('{"resources":{"diskMinGB":25}}')).toBe(25e9);
  })();
  await (() => {
    expect(resolveDiskWatermarkBytes('{"resources":{"diskMinGB":0}}')).toBe(0);
    expect(resolveDiskWatermarkBytes('{"resources":{"diskMinGB":-1}}')).toBe(0);
  })();
}, 10000);
  it("非数字 / JSON 损坏 → 回落默认(宁可拦) | JSON 损坏 / 非数字 → warn 被调用(不静默)", async () => {
  await (() => {
    expect(resolveDiskWatermarkBytes('{"resources":{"diskMinGB":"abc"}}')).toBe(10e9);
    expect(resolveDiskWatermarkBytes("{not json")).toBe(10e9);
  })();
  await (() => {
    const warn = vi.fn();
    expect(resolveDiskWatermarkBytes("{not json", warn)).toBe(10e9);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("JSON");
    warn.mockClear();
    expect(resolveDiskWatermarkBytes('{"resources":{"diskMinGB":"abc"}}', warn)).toBe(10e9);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("diskMinGB");
  })();
}, 10000);
  it("正常配置 / 缺省 / 显式关闭 → 不告警 | 来源:配置 / 默认 / 关闭", async () => {
  await (() => {
    const warn = vi.fn();
    resolveDiskWatermarkBytes('{"resources":{"diskMinGB":25}}', warn);
    resolveDiskWatermarkBytes(undefined, warn);
    resolveDiskWatermarkBytes("{}", warn);
    resolveDiskWatermarkBytes('{"resources":{"diskMinGB":0}}', warn);
    expect(warn).not.toHaveBeenCalled();
  })();
  await (() => {
    expect(resolveDiskWatermark('{"resources":{"diskMinGB":25}}').source).toBe("配置");
    expect(resolveDiskWatermark(undefined).source).toBe("默认");
    expect(resolveDiskWatermark("{not json").source).toBe("默认");
    expect(resolveDiskWatermark('{"resources":{"diskMinGB":0}}')).toEqual({ bytes: 0, source: "关闭" });
  })();
}, 10000);
});
