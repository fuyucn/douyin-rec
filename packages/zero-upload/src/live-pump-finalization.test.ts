import { describe, expect, it } from "vitest";
import { LivePumpFinalization, type LivePumpPartContext } from "./live-pump-finalization.js";

function ctxOf(): LivePumpPartContext {
  return {
    index: 0, seg: 0, fileName: "0.live.ts", spoolPath: "/tmp/0.live.ts", openedAt: Date.now(),
    onChunk: () => {}, ac: new AbortController(), sealed: false, submitting: false,
  };
}

function fin(gracefulUpload: boolean, stop: AbortController) {
  return new LivePumpFinalization({
    stop: { signal: stop.signal, finalizeBudgetMs: 1_000 },
    finalize: async () => ({ kind: "continue" }),
    preserve: async () => {},
    log: () => {},
    gracefulUpload,
  });
}

/** Minimal sink stub: register() only uses `finished` to detach its listener. */
const sink = () => ({ finished: Promise.resolve() }) as never;

describe("LivePumpFinalization 的停止语义", () => {
  it("有本地回退时，优雅停止不中止正在写入/上传的末段", () => {
    const stop = new AbortController();
    const f = fin(true, stop);
    const ctx = ctxOf();
    f.register(sink(), ctx, f.connect());
    stop.abort();
    expect(ctx.ac.signal.aborted).toBe(false);
  });

  it("无本地回退时保持旧行为：停止立即中止该分 P", () => {
    const stop = new AbortController();
    const f = fin(false, stop);
    const ctx = ctxOf();
    f.register(sink(), ctx, f.connect());
    stop.abort();
    expect(ctx.ac.signal.aborted).toBe(true);
  });

  it("停止已先发生（注册时 signal 已 aborted）也按优雅停止放行末段上传", () => {
    const stop = new AbortController();
    stop.abort();
    const f = fin(true, stop);
    const ctx = ctxOf();
    f.register(sink(), ctx, f.connect());
    expect(ctx.ac.signal.aborted).toBe(false);
  });

  it("注册时 signal 已 aborted 且无本地回退 → 仍中止", () => {
    const stop = new AbortController();
    stop.abort();
    const f = fin(false, stop);
    const ctx = ctxOf();
    f.register(sink(), ctx, f.connect());
    expect(ctx.ac.signal.aborted).toBe(true);
  });

  it("致命连接中断仍立即中止，即使环境是优雅停止", () => {
    const stop = new AbortController();
    const f = fin(true, stop);
    const ctx = ctxOf();
    const conn = new AbortController();
    f.register(sink(), ctx, AbortSignal.any([stop.signal, conn.signal]));
    conn.abort();
    expect(ctx.ac.signal.aborted).toBe(true);
  });
});
