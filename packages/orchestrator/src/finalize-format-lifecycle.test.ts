import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobIdOf, type NotifyEvent, type ProcStatusResult } from "@drec/core";
import {
  _resetFinalizeFormatState, MAX_ENQUEUE_RETRIES, parseFollowups, pollFollowups, POLL_FAILURE_GRACE_MS,
  type FollowupItem,
} from "./finalize-format.js";
import { SyncLedger } from "./ledger.js";
import { ProcUnsupported, type Transport } from "./transport.js";

const START = 1_000_000;
const GRACE = POLL_FAILURE_GRACE_MS;
const TARGET = "constructor";
const healthy = (ids: string[]): ProcStatusResult => ({
  receipts: ids.map((jobId) => ({ jobId, state: "pending", leaseAlive: true })), queuePresent: true,
});
const item = (key: string, target = TARGET): FollowupItem => ({
  target, file: "segment.ts", jobId: jobIdOf("remux", key + ":" + target, 1), generation: 1, state: "pending",
});

describe("polling incident retirement", () => {
  let ledger: SyncLedger;
  beforeEach(() => {
    _resetFinalizeFormatState();
    ledger = new SyncLedger(join(mkdtempSync(join(tmpdir(), "ff-retirement-")), "drec.db"));
  });
  afterEach(() => { ledger.close(); _resetFinalizeFormatState(); });

  function add(key: string, items = [item(key)]): void {
    ledger.upsertPending(key);
    ledger.markDone(key, "test-upload");
    expect(ledger.claimFollowups(key, JSON.stringify({ v: 1, open: true, items, notes: [] }))).toBe(true);
  }
  function setup(status: Transport["procStatus"], extra: Transport[] = []) {
    const transport = { id: TARGET, procStatus: status } as Transport;
    const transports = new Map([transport, ...extra].map((entry) => [entry.id, entry]));
    const notify = vi.fn<(event: NotifyEvent) => void>();
    const poll = (at: number) => pollFollowups({ ledger, transports, notify, now: () => at });
    const alerts = () => notify.mock.calls.filter(([event]) => event.kind === "error" && event.message.includes("回执查询持续失败"));
    return { poll, alerts, transports };
  }

  it.each([false, true])("retired queries cannot affect a fresh incident: priorAlerted=%s", async (priorAlerted) => {
    let mode = "failed";
    const status = vi.fn(async (ids: string[]) => {
      if (mode === "unsupported") throw new ProcUnsupported();
      if (mode === "failed") throw new Error("offline");
      return healthy(ids);
    });
    add("retired");
    const { poll, alerts } = setup(status);
    await poll(START);
    if (priorAlerted) await poll(START + GRACE);
    const previousAlerts = Number(priorAlerted);
    expect(alerts()).toHaveLength(previousAlerts);
    mode = "unsupported";
    await poll(START + 2 * GRACE);
    expect(parseFollowups(ledger.getFollowups("retired"))!.items[0].state).toBe("rolled-back");
    expect(ledger.listOpenFollowups()).toHaveLength(0);
    const calls = status.mock.calls.length;
    await poll(START + 2 * GRACE + 1);
    expect(status).toHaveBeenCalledTimes(calls);
    expect(alerts()).toHaveLength(previousAlerts);
    add("fresh");
    expect(item("fresh").jobId).not.toBe(item("retired").jobId);
    mode = "healthy";
    await poll(START + 3 * GRACE);
    mode = "failed";
    const newFailure = START + 4 * GRACE;
    await poll(newFailure);
    expect(alerts()).toHaveLength(previousAlerts);
    await poll(newFailure + GRACE - 1);
    expect(alerts()).toHaveLength(previousAlerts);
    await poll(newFailure + GRACE);
    expect(alerts()).toHaveLength(previousAlerts + 1);
    expect(alerts().at(-1)![0]).toMatchObject({ message: expect.stringContaining("fresh") });
    await poll(newFailure + 2 * GRACE);
    expect(alerts()).toHaveLength(previousAlerts + 1);
  });

  it.each([
    { retiredFirst: true, priorAlerted: false }, { retiredFirst: false, priorAlerted: false },
    { retiredFirst: true, priorAlerted: true }, { retiredFirst: false, priorAlerted: true },
  ])("retirement preserves another active query's time and dedup: %j", async ({ retiredFirst, priorAlerted }) => {
    let retired = false;
    let recovered = false;
    const status = vi.fn(async (ids: string[]) => {
      if (ids.includes(item("retired").jobId) && retired) throw new ProcUnsupported();
      if (recovered) return healthy(ids);
      throw new Error("offline");
    });
    for (const key of retiredFirst ? ["retired", "active"] : ["active", "retired"]) add(key);
    const { poll, alerts } = setup(status);
    await poll(START);
    if (priorAlerted) await poll(START + GRACE);
    retired = true;
    await poll(START + (priorAlerted ? GRACE + 1 : GRACE / 2));
    expect(ledger.listOpenFollowups().map((row) => row.streamKey)).toEqual(["active"]);
    if (!priorAlerted) {
      await poll(START + GRACE - 1);
      expect(alerts()).toHaveLength(0);
      await poll(START + GRACE);
    }
    expect(alerts()).toHaveLength(1);
    await poll(START + 2 * GRACE);
    expect(alerts()).toHaveLength(1);
    await poll(START + 3 * GRACE);
    expect(alerts()).toHaveLength(1);
    expect(status.mock.calls.filter(([ids]) => ids.includes(item("retired").jobId))).toHaveLength(priorAlerted ? 3 : 2);
    recovered = true;
    await poll(START + 4 * GRACE);
    recovered = false;
    await poll(START + 5 * GRACE);
    expect(alerts()).toHaveLength(1);
    await poll(START + 6 * GRACE);
    expect(alerts()).toHaveLength(2);
  });

  it("retiring one target does not retire another target in the same open broadcast", async () => {
    let retired = false;
    const status = vi.fn(async () => {
      if (retired) throw new ProcUnsupported();
      throw new Error("offline");
    });
    const otherStatus = vi.fn(async () => { throw new Error("offline"); });
    add("shared", [item("shared"), item("shared", "other")]);
    const { poll, alerts } = setup(status, [{ id: "other", procStatus: otherStatus } as unknown as Transport]);
    await poll(START);
    retired = true;
    await poll(START + GRACE / 2);
    const saved = parseFollowups(ledger.getFollowups("shared"))!;
    expect(saved.items.map((entry) => entry.state)).toEqual(["rolled-back", "pending"]);
    expect(saved.open).toBe(true);
    await poll(START + GRACE);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0][0]).toMatchObject({ message: expect.stringContaining("other") });
    await poll(START + 2 * GRACE);
    expect(alerts()).toHaveLength(1);
  });

  it("uncommitted retirement cannot clear a still-persisted failed query", async () => {
    let retire = false;
    const status = vi.fn(async () => {
      if (retire) throw new ProcUnsupported();
      throw new Error("offline");
    });
    add("active");
    const { poll, alerts } = setup(status);
    await poll(START);
    retire = true;
    const write = vi.spyOn(ledger, "setFollowups").mockImplementationOnce(() => { throw new Error("write failed"); });
    await poll(START + GRACE / 2);
    write.mockRestore();
    expect(parseFollowups(ledger.getFollowups("active"))!.items[0].state).toBe("pending");
    retire = false;
    await poll(START + GRACE);
    expect(alerts()).toHaveLength(1);
  });

  it("a target with a deferred enqueue item stays active until that item's retry is exhausted", async () => {
    let retire = false;
    let recovered = false;
    const status = vi.fn(async (ids: string[]) => {
      if (retire && ids.includes(item("mixed").jobId)) throw new ProcUnsupported();
      if (recovered) return healthy(ids);
      throw new Error("offline");
    });
    const deferred = item("deferred");
    deferred.state = "enqueue-failed";
    deferred.attempts = MAX_ENQUEUE_RETRIES;
    deferred.nextAt = START + 2 * GRACE;
    deferred.job = {
      jobId: deferred.jobId, kind: "remux", logicalKey: "deferred:" + TARGET, generation: 1,
      inputs: ["/fixture/segment.ts"], params: { format: "mkv" }, replaceInputs: false,
      owner: { streamKey: "mixed" }, createdAt: START,
    };
    add("mixed", [item("mixed"), deferred]);
    const { poll, alerts, transports } = setup(status);
    const enqueue = vi.fn(async () => { throw new Error("enqueue offline"); });
    transports.get(TARGET)!.enqueue = enqueue;
    await poll(START);
    retire = true;
    await poll(START + GRACE / 2);
    expect(parseFollowups(ledger.getFollowups("mixed"))!.items.map((entry) => entry.state)).toEqual(["rolled-back", "enqueue-failed"]);
    add("active");
    await poll(START + GRACE);
    expect(alerts()).toHaveLength(1);
    await poll(START + 2 * GRACE);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(parseFollowups(ledger.getFollowups("mixed"))!.open).toBe(false);
    expect(alerts()).toHaveLength(1);
    recovered = true;
    await poll(START + 3 * GRACE);
    recovered = false;
    await poll(START + 4 * GRACE);
    expect(alerts()).toHaveLength(1);
    await poll(START + 5 * GRACE);
    expect(alerts()).toHaveLength(2);
  });
});
