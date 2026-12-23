import { describe, it, expect } from "vitest";
import { alertHref, alertOccurredAt, alertTimeText } from "../../packages/web/src/lib/room-alert.js";
import { roomStatus, type LatestRun } from "../../packages/web/src/lib/room-status.js";
import type { RoomDTO, Task } from "../../packages/web/src/api/client.js";

const room = { recording: null, processing: { enabled: true } as RoomDTO["processing"] };
const task = (p: Partial<Task> = {}): Task =>
  ({ id: 1, enabled: true, status: "stopped", running: false, recording: false, recordingWorkers: [], ...p }) as Task;
const failed = (stateSince?: number | null): LatestRun =>
  ({ state: "failed", bv: null, updatedAt: 999, ...(stateSince === undefined ? {} : { stateSince }) });
const at = (t: Task, run: LatestRun | null) => alertOccurredAt(t, roomStatus(room, t, run));
type Disk = NonNullable<Task["zeroDisk"]>[number];
const disk = (p: Partial<Disk>): Disk => ({ workerId: "n1", workerName: "n1", state: "ok", checkedAt: 888, ...p });

describe("alertOccurredAt", () => {
  it("uses the time the run entered its fault state, never the last-write time", () => {
    expect(at(task(), failed(123))).toBe(123);
    expect(at(task(), { ...failed(456), state: "needs_manual" })).toBe(456);
  });

  it("is null when the run carries no occurrence time (old master / ledger without events)", () => {
    expect(at(task(), failed())).toBeNull();
    expect(at(task(), failed(null))).toBeNull();
  });

  it("is null for recording faults: neither a probe time nor an older run's time belongs to them", () => {
    expect(at(task({ status: "error" }), failed(123))).toBeNull();
    const offline = task({ recordingWorkers: [{ workerId: "n1", workerName: "n1", state: "unavailable", checkedAt: 777 }] });
    expect(at(offline, failed(123))).toBeNull();
  });

  it("zero-disk alerts use the node's occurrence time, not the poll time or a benign run", () => {
    const done: LatestRun = { state: "done", bv: null, updatedAt: 999, stateSince: 5 };
    const t = task({ zeroDisk: [disk({ run: "failed", occurredAt: 100 }), disk({ run: "refused", occurredAt: 200 }), disk({ run: "running", occurredAt: 300 })] });
    expect(at(t, done)).toBe(200);
    expect(at(t, null)).toBe(200);
    expect(at(task({ zeroDisk: [disk({ state: "offline" })] }), done)).toBeNull();
  });

  it("is null for rooms that are not alerts", () => {
    expect(at(task(), { state: "merging", bv: null, updatedAt: 1, stateSince: 1 })).toBeNull();
  });
});

describe("alert row output", () => {
  it("formats the time in the server timezone and hides it when there is none", () => {
    expect(alertTimeText(Date.UTC(2026, 11, 20, 0, 30, 0), "Asia/Shanghai")).toBe("2026-12-20 08:30:00");
    expect(alertTimeText(null, "Asia/Shanghai")).toBeNull();
  });

  it("links to the alerting room's page", () => {
    expect(alertHref({ key: "douyin.123" })).toBe("/rooms/douyin.123");
    expect(alertHref({ key: "douyin.a/b?c" })).toBe("/rooms/douyin.a%2Fb%3Fc");
  });
});
