import type { RollingUploadHook } from "@drec/manager";
import type { PreparedRecord } from "./record-setup.js";


/** Resolve ownership before building the hook so master-owned parts are not uploaded twice. */
export async function prepareRollingUpload(ctx: PreparedRecord): Promise<(() => RollingUploadHook) | undefined> {
  if (!ctx.rollingEnabled) return undefined;
  const { makeRollingUploadHookFactory } = await import("@drec/app");
  const slug = ctx.platform.extractRoomSlug(ctx.roomUrl);
  const makeRolling = makeRollingUploadHookFactory({
    enabled: true, platform: ctx.platform.id, roomSlug: slug, recordRoot: ctx.recording.outDir,
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
    log: (m: string) => console.log(m),
    notify: (message: string) => {
      void ctx.notifier.notify({ kind: "error", stage: "节点分P上传", message }).catch(() => {});
    },
  });
  console.log(`[rec] 节点分P上传已开启:每封口一段上传后删该段源(room=${slug})`);
  return makeRolling;
}
