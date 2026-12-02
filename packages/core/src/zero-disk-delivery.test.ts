import { describe, expect, it } from "vitest";
import {
  isKnownAccountKey,
  normalizeZeroDiskReceipt,
  zeroDiskReceiptLedgerEntry,
  zeroDiskStreamKey,
  normalizeZeroDiskReport,
  normalizeZeroDiskStatus,
  parseZeroDiskDelivery,
  zeroDiskAccountVerdict,
} from "./zero-disk-delivery.js";

const GOOD = {
  v: 1,
  meta: { tid: 171, tag: "a,b", private: false, desc: "d", titleTemplate: "T", submissionTitleTemplate: "S", partTitleTemplate: "P" },
  accountKey: "bilibili:42",
  credentialPath: "/data/config/biliup/cookies.json",
};

describe("parseZeroDiskDelivery — strict, no defaults", () => {
  it("accepts a complete object and keeps every field | private must be an explicit boolean (visibility is never defaulted)", async () => {
  await (() => {
    const r = parseZeroDiskDelivery(GOOD);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.meta).toEqual({ tid: 171, tag: "a,b", private: false, desc: "d", titleTemplate: "T", submissionTitleTemplate: "S", partTitleTemplate: "P" });
      expect(r.value.accountKey).toBe("bilibili:42");
      expect(r.value.credentialPath).toBe("/data/config/biliup/cookies.json");
    }
  })();
  await (() => {
    for (const bad of [undefined, null, "false", 0, 1]) {
      const r = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, private: bad } });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("private");
    }
  })();
}, 10000);
  it("rejects a missing / mistyped tid, tag, meta, version and unknown account | optional text fields may be absent", async () => {
  await (() => {
    expect(parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, tid: 0 } }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, tid: "171" } }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, tag: " " } }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, meta: undefined }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, v: 2 }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, accountKey: "bilibili:unknown" }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, accountKey: undefined }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, desc: 5 } }).ok).toBe(false);
    expect(parseZeroDiskDelivery({ ...GOOD, credentialPath: 5 }).ok).toBe(false);
    expect(parseZeroDiskDelivery(null).ok).toBe(false);
    expect(parseZeroDiskDelivery([]).ok).toBe(false);
  })();
  await (() => {
    const r = parseZeroDiskDelivery({ v: 1, meta: { tid: 21, tag: "x", private: true }, accountKey: "bilibili:1" });
    expect(r.ok).toBe(true);
  })();
}, 10000);
  it("partSizeMiB is optional; an out-of-range value is dropped instead of refusing the delivery | seasonSectionId is optional; a bad value is dropped instead of refusing the delivery", async () => {
  await (() => {
    const good = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, partSizeMiB: 2048 } });
    expect(good.ok && good.value.meta.partSizeMiB).toBe(2048);
    for (const bad of [0, 99, 4097, 1.5, "2048", null]) {
      const r = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, partSizeMiB: bad } });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.meta.partSizeMiB).toBeUndefined();
    }
  })();
  await (() => {
    const good = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, seasonSectionId: 123 } });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value.meta.seasonSectionId).toBe(123);
    for (const bad of [0, -1, 1.5, "123"]) {
      const r = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, seasonSectionId: bad } });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.meta.seasonSectionId).toBeUndefined();
    }
    const absent = parseZeroDiskDelivery({ ...GOOD, meta: { ...GOOD.meta, seasonSectionId: null } });
    expect(absent.ok).toBe(true);
    if (absent.ok) expect(absent.value.meta.seasonSectionId).toBeUndefined();
  })();
}, 10000);
});

describe("account verdict", () => {
  it("equal known keys verify | different accounts are a mismatch (and the message carries no key)", async () => {
  await (() => {
    expect(zeroDiskAccountVerdict("bilibili:1", "bilibili:1")).toBeNull();
  })();
  await (() => {
    const v = zeroDiskAccountVerdict("bilibili:1", "bilibili:2");
    expect(v?.code).toBe("account_mismatch");
    expect(v?.message).not.toContain("bilibili:");
  })();
}, 10000);
  it("an unidentifiable account on either side cannot be verified", () => {
    expect(zeroDiskAccountVerdict("bilibili:1", "bilibili:unknown")?.code).toBe("account_unknown");
    expect(zeroDiskAccountVerdict("bilibili:unknown", "bilibili:1")?.code).toBe("account_unknown");
    expect(isKnownAccountKey("")).toBe(false);
  });
});

describe("receipt / status / report normalizers", () => {
  const receipt = { v: 1, id: "douyin:1:5", platform: "douyin", roomSlug: "1", streamKey: "douyin:1:2026-10-20", bvid: "BVx", parts: 2, atMs: 5 };
  it("keeps well-formed receipts and drops malformed ones | status: unknown state / refusal code are not trusted", async () => {
  await (() => {
    expect(normalizeZeroDiskReceipt(receipt)).toEqual(receipt);
    expect(normalizeZeroDiskReceipt({ ...receipt, bvid: "" })).toBeNull();
    expect(normalizeZeroDiskReceipt({ ...receipt, parts: -1 })).toBeNull();
    expect(normalizeZeroDiskReceipt({ ...receipt, v: 2 })).toBeNull();
  })();
  await (() => {
    const st = { v: 1, platform: "douyin", roomSlug: "1", state: "refused", code: "account_mismatch", parts: 0, updatedAt: 1 };
    expect(normalizeZeroDiskStatus(st)?.code).toBe("account_mismatch");
    expect(normalizeZeroDiskStatus({ ...st, code: "credential_unreadable" })?.code).toBe("credential_unreadable");
    expect(normalizeZeroDiskStatus({ ...st, state: "weird" })).toBeNull();
    expect(normalizeZeroDiskStatus({ ...st, code: "weird" })?.code).toBeUndefined();
  })();
}, 10000);
  it("report drops bad entries instead of failing the whole poll", () => {
    const r = normalizeZeroDiskReport({ v: 1, receipts: [receipt, { nope: 1 }], status: [null] });
    expect(r?.receipts).toHaveLength(1);
    expect(r?.status).toHaveLength(0);
    expect(normalizeZeroDiskReport({ v: 2 })).toBeNull();
    expect(normalizeZeroDiskReport("x")).toBeNull();
  });
});

describe("zero-disk receipt ledger key (issue #324)", () => {
  const base = { v: 1 as const, id: "douyin:1:5", platform: "douyin", roomSlug: "1", bvid: "BV1x", parts: 2, atMs: Date.UTC(2026, 9, 19, 12, 0) };
  it("keeps the node's -zd key and start time as sent | re-keys a legacy receipt (no startMs, bare date key) into the -zd namespace", async () => {
  await (() => {
    const key = zeroDiskStreamKey("douyin", "1", 1_000_000, "UTC");
    expect(zeroDiskReceiptLedgerEntry({ ...base, streamKey: key, startMs: 1_000_000 })).toEqual({ streamKey: key, startMs: 1_000_000 });
  })();
  await (() => {
    const e = zeroDiskReceiptLedgerEntry({ ...base, streamKey: "douyin:1:2026-10-19" }, "UTC");
    expect(e.streamKey).toBe("douyin:1:2026-10-19_1200-zd");
    expect(e.startMs).toBe(base.atMs);
  })();
}, 10000);
  it("startMs survives the receipt round trip and stays optional", () => {
    const r = { ...base, streamKey: "k", startMs: 42 };
    expect(normalizeZeroDiskReceipt(r)).toEqual({ ...r });
    expect(normalizeZeroDiskReceipt({ ...base, streamKey: "k", startMs: "x" })).toEqual({ ...base, streamKey: "k" });
  });
});
