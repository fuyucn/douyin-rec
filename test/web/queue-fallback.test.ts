import { describe, expect, it, vi } from "vitest";
import { loadQueue } from "../../packages/web/src/lib/queue-fallback.js";

const degraded = { ledgerAvailable: false, logs: [], limit: 50 };

describe("loadQueue", () => {
  it("队列读成功 → 不请求文件日志,退出降级(页面行为不变)", async () => {
    const getLogs = vi.fn();
    expect(await loadQueue(async () => "queue", getLogs)).toEqual({ ok: true, data: "queue", fallback: null });
    expect(getLogs).not.toHaveBeenCalled();
  });

  it("队列失败且台账不可用 → 进入降级,原错误保留", async () => {
    const error = new Error("读 hub 队列失败");
    expect(await loadQueue(() => Promise.reject(error), async () => degraded))
      .toEqual({ ok: false, error, fallback: degraded });
  });

  it("队列失败但台账可读 → 不降级", async () => {
    const r = await loadQueue(() => Promise.reject(new Error("x")), async () => ({ ...degraded, ledgerAvailable: true }));
    expect(r).toMatchObject({ ok: false, fallback: null });
  });

  it("文件日志接口也失败 → 保持上一次的状态", async () => {
    const r = await loadQueue(() => Promise.reject(new Error("x")), () => Promise.reject(new Error("offline")));
    expect(r).toMatchObject({ ok: false, fallback: undefined });
  });
});
