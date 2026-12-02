/**
 * issue #96 接线守护:新一场开播闸门必须接在**每一条**起录路径上。
 *  - task run(前台)→ buildSessionForTask 真实构造,检查会话持有闸门;
 * CLI record is exercised through Commander in packages/cli/src/record-command.test.ts.
 */
import { describe, expect, it } from "vitest";
import { registerEngine, type DownloadEngine } from "@drec/core";
import { TaskStore } from "../../packages/app/src/store.js";
import { buildSessionForTask } from "../../packages/app/src/cli-task.js";

// vitest 不跑 providers-register,引擎表是空的;PollingRecorder 只用 engine.id,注册个桩即可。
registerEngine({ id: "ffmpeg" } as unknown as DownloadEngine);

describe("新一场开播闸门接线", () => {
  it("task run:buildSessionForTask 返回的会话持有闸门", () => {
    const store = new TaskStore(":memory:");
    const t = store.addTask({ room: "991" });
    const { session } = buildSessionForTask(t, store);
    expect(typeof (session as unknown as { admitNewBroadcast?: unknown }).admitNewBroadcast).toBe("function");
  });
});
