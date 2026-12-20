import { describe, expect, it } from "vitest";
import {
  RETRYABLE_NODES,
  RETRY_CONFIRM_NODES,
  isRetryableNode,
  needsRetryConfirm,
  planRetry,
  retryRequest,
} from "../../packages/web/src/lib/hub-job-retry.js";

describe("retry plan behavior", () => {
  it("keeps only the six supported nodes retryable and requires confirmation for upload nodes", () => {
    expect(RETRYABLE_NODES).toHaveLength(6);
    expect(RETRYABLE_NODES).toEqual(expect.arrayContaining(["merge", "burn_danmu", "burn_livechat", "upload_plain", "append_danmu", "append_livechat"]));
    expect(RETRY_CONFIRM_NODES).toEqual(["upload_plain", "append_danmu", "append_livechat"]);
    for (const node of ["clean_verify", "clean_source", "clean_stage_src", "clean_stage", "select", "pull", "node_upload"]) {
      expect(isRetryableNode(node)).toBe(false);
      expect(planRetry(node)).toEqual({ kind: "none" });
    }
  });

  it("disables retry for segmented jobs", () => {
    expect(isRetryableNode("merge", { mergeSegments: false })).toBe(false);
    expect(planRetry("merge")).toEqual({ kind: "send", force: false });
  });
});

describe("retryRequest 的行为", () => {
  it("不可重试节点不发请求(点击被忽略) | 普通节点点击直接发一次请求(不带 force)", async () => {
  await (() => {
    const calls: unknown[][] = [];
    const out = retryRequest("clean_source", "douyin:1:2026-07-04", (k, n, f) => { calls.push([k, n, f]); });
    expect(out).toBe("ignored");
    expect(calls).toHaveLength(0);
  })();
  await (() => {
    const calls: unknown[][] = [];
    const out = retryRequest("merge", "douyin:1:2026-07-04", (k, n, f) => { calls.push([k, n, f]); });
    expect(out).toBe("sent");
    expect(calls).toEqual([["douyin:1:2026-07-04", "merge", false]]);
  })();
}, 10000);

  it("上传节点未确认时只弹确认、不发请求 | 上传节点确认后只发一次带 force 的请求", async () => {
  await (() => {
    for (const n of RETRY_CONFIRM_NODES) {
      const calls: unknown[][] = [];
      const out = retryRequest(n, "douyin:1:2026-07-04", (k, node, f) => { calls.push([k, node, f]); });
      expect(out).toBe("needs-confirm");
      expect(calls).toHaveLength(0);
    }
  })();
  await (() => {
    for (const n of RETRY_CONFIRM_NODES) {
      const calls: unknown[][] = [];
      const out = retryRequest(n, "douyin:1:2026-07-04", (k, node, f) => { calls.push([k, node, f]); }, { confirmed: true });
      expect(out).toBe("sent");
      expect(calls).toEqual([["douyin:1:2026-07-04", n, true]]);
    }
  })();
}, 10000);

  it("确认判定与 planRetry 一致(上传类 confirm,其余 send)", () => {
    for (const n of RETRYABLE_NODES) {
      const confirm = needsRetryConfirm(n);
      expect(confirm).toBe(RETRY_CONFIRM_NODES.includes(n));
      expect(planRetry(n).kind).toBe(confirm ? "confirm" : "send");
    }
  });
});
