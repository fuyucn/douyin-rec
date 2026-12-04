import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TITLE_TEMPLATES, blankForm, factsOf, formFromRoom, isValidPartSizeInput, isValidSeasonSectionIdInput, partSizePayload, payloadFromForm, ruleFactsOf, seasonSectionIdPatch, seasonSectionIdPayload, submitPayload, webhookPatch, type RoomContext } from "../../packages/web/src/lib/room-editor-form.js";
import { deriveConstraints, settledMethod, supportsSingleDayDraft } from "../../packages/web/src/lib/room-form-rules.js";
import type { RoomDTO } from "../../packages/web/src/api/client.js";

const ctx: RoomContext = { hasRecording: true, hasRule: true, writesRule: true, deliveryTouched: false, danmuAvailable: true, cookieReady: true, cookieForStream: false };

describe("factsOf carries the room's rule presence (#284)", () => {
  it("task-only room (no processing half) → hasRule false, so VERSIONS stays hidden | room with a rule → hasRule true", async () => {
  await (() => {
    const f = formFromRoom({ room: "1", platform: "douyin", processing: null } as never);
    expect(factsOf(f, { ...ctx, hasRule: false }).hasRule).toBe(false);
  })();
  await (() => {
    const f = formFromRoom({ room: "1", platform: "douyin", processing: { enabled: true, pipeline: {} } } as never);
    expect(factsOf(f, ctx).hasRule).toBe(true);
  })();
}, 10000);
});

describe("worker 直传开关的锁按「打开后」假设计算(T-160/#547)", () => {
  const f = () => ({ ...formFromRoom({ room: "1", platform: "douyin", processing: null } as never), uploadOn: true, method: "rolling" as const });
  it("无效规则(多节点)即便当前是关,开启也被锁 | 有效规则(单节点)可开启", async () => {
  await (() => {
    const bad = { ...f(), workers: ["a", "b"], streamUpload: false };
    expect(deriveConstraints(ruleFactsOf({ ...bad, streamUpload: true }, ctx)).streamUpload.locked).toBe(true);
  })();
  await (() => {
    const ok = { ...f(), workers: ["a"], streamUpload: false };
    expect(deriveConstraints(ruleFactsOf({ ...ok, streamUpload: true }, ctx)).streamUpload.locked).toBe(false);
  })();
}, 10000);
});

describe("task-only room save judges rolling as if the rule exists (#284)", () => {
  const taskOnly = () => formFromRoom({
    room: "1", platform: "douyin", processing: null,
    recording: { danmu: 1, quality: "origin", engine: "ffmpeg", segmentSec: 1800, useCookie: true },
  } as never);
  it("rolling + burn on falls back to upload even when ctx.hasRule is false | the editor's settled method agrees with what save stores (no ROLLING offered then rewritten)", async () => {
  await (() => {
    const f = { ...taskOnly(), uploadOn: true, method: "rolling" as const, burnDanmu: true, workers: ["local"] };
    const r = payloadFromForm(f, { ...ctx, hasRule: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.processing?.pipeline?.upload?.mode).toBe("upload");
    expect(r.payload.processing?.pipeline?.steps?.burnDanmu).toBe(true);
  })();
  await (() => {
    const f = { ...taskOnly(), uploadOn: true, method: "rolling" as const, burnDanmu: true, workers: ["local"] };
    const noRule = { ...ctx, hasRule: false };
    expect(settledMethod(ruleFactsOf(f, noRule))).toBe("after");
    expect(deriveConstraints(ruleFactsOf(f, noRule)).rolling.locked).toBe(true);
    // Only the VERSIONS visibility keeps the real (display) rule presence.
    expect(factsOf(f, noRule).hasRule).toBe(false);
  })();
}, 10000);
});

function mkRoom(over: { recording?: Partial<NonNullable<RoomDTO["recording"]>> | null; processing?: Partial<NonNullable<RoomDTO["processing"]>> | null } = {}): RoomDTO {
  const recording = over.recording === null ? null : {
    taskId: 7, room: "https://live.douyin.com/1", name: "n", anchorName: null, quality: "origin", engine: "ffmpeg",
    danmu: 1, segmentSec: 1800, scheduleStart: "20:00", scheduleEnd: "02:00", enabled: true, useCookie: true,
    cookies: null, hasCookies: false, outDir: null, webhook: null, hasWebhook: false, rollingUpload: false, rollingEffective: false, outputFormat: "original",
    streamUpload: false, streamUploadSpool: true,
    ...over.recording,
  } as NonNullable<RoomDTO["recording"]>;
  const processing = over.processing === null ? null : ({
    enabled: true, workers: ["vps1"], requires: [],
    pipeline: {
      steps: { mergeSegments: true, burnDanmu: true, burnLivechat: false },
      upload: { mode: "upload", private: true, tid: 171, tag: "a,b", titleTemplate: "{name}_{date}" },
      cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
    },
    ...over.processing,
  } as NonNullable<RoomDTO["processing"]>);
  return { key: "douyin.1", platform: "douyin", roomSlug: "1", room: "https://live.douyin.com/1", recording, processing };
}

const ok = (r: ReturnType<typeof payloadFromForm>) => {
  if (!r.ok) throw new Error("expected ok");
  return r.payload;
};

describe("single-day draft form configuration (#774)", () => {
  it("defaults new and legacy rooms to off", () => {
    expect(blankForm().singleDayDraft).toBe(false);
    const form = formFromRoom(mkRoom());
    expect(form.singleDayDraft).toBe(false);
    expect(ok(payloadFromForm(form, ctx)).processing?.pipeline?.singleDayDraft).toBe(false);
  });

  it("round-trips an enabled flag and saves an explicit opt-out", () => {
    const room = mkRoom();
    room.processing!.pipeline.singleDayDraft = true;
    const form = formFromRoom(room);
    expect(form.singleDayDraft).toBe(true);
    expect(supportsSingleDayDraft(form)).toBe(true);
    const payload = ok(payloadFromForm(form, ctx));
    expect(payload.processing?.pipeline?.singleDayDraft).toBe(true);
    expect(payload.processing?.pipeline?.upload?.mode).toBe("upload");
    expect(ok(payloadFromForm({ ...form, singleDayDraft: false }, ctx)).processing?.pipeline?.singleDayDraft).toBe(false);
  });

  it("supports every upload path and blocks only archive without silently dropping the enabled flag", () => {
    const form = { ...formFromRoom(mkRoom()), singleDayDraft: true, burnDanmu: false, burnLivechat: false };
    for (const patch of [{ method: "rolling" as const, streamUpload: true }]) {
      const compatible = { ...form, ...patch };
      expect(supportsSingleDayDraft(compatible)).toBe(true);
      expect(payloadFromForm(compatible, ctx).ok).toBe(true);
    }
    const rollingOnly = { ...form, method: "rolling" as const, streamUpload: false };
    expect(supportsSingleDayDraft(rollingOnly)).toBe(false);
    expect(payloadFromForm(rollingOnly, ctx)).toEqual({ ok: false, error: "singleDayDraft" });
    const archive = { ...form, uploadOn: false };
    expect(supportsSingleDayDraft(archive)).toBe(false);
    expect(payloadFromForm(archive, ctx)).toEqual({ ok: false, error: "singleDayDraft" });
    expect(payloadFromForm({ ...archive, singleDayDraft: false }, ctx).ok).toBe(true);
  });

  it("includes the flag on create and edit but never writes processing from a worker", () => {
    const form = { ...formFromRoom(mkRoom()), singleDayDraft: true };
    const create = submitPayload(form, ctx, { mode: "create", withProcessing: true });
    const edit = submitPayload(form, ctx, { mode: "edit", withProcessing: true });
    expect(create.ok && create.payload.processing?.pipeline?.singleDayDraft).toBe(true);
    expect(edit.ok && edit.payload.processing?.pipeline?.singleDayDraft).toBe(true);
    const worker = submitPayload({ ...form, streamUpload: true }, { ...ctx, writesRule: false }, { mode: "edit", withProcessing: false });
    expect(worker.ok && worker.payload.processing).toBeUndefined();
  });
});

describe("room editor form ↔ payload", () => {
  it("sends workers: null (explicit all nodes) for an empty selection, never [] | seasonSectionId: empty inherits when never stored, clears when already stored, number when typed", async () => {
  await (() => {
    const f = { ...formFromRoom(mkRoom()), workers: [] as string[] };
    expect(ok(payloadFromForm(f, ctx)).processing?.workers).toBeNull();
    const g = { ...formFromRoom(mkRoom()), workers: ["vps1", "local"] };
    expect(ok(payloadFromForm(g, ctx)).processing?.workers).toEqual(["vps1", "local"]);
  })();
  await (() => {
    const fresh = mkRoom();
    const f1 = formFromRoom(fresh);
    expect(f1.seasonSectionIdStored).toBe(false);
    expect(ok(payloadFromForm(f1, ctx)).processing?.pipeline?.upload?.seasonSectionId).toBeUndefined();

    const cleared = mkRoom();
    (cleared.processing!.pipeline!.upload as { seasonSectionId?: number | null }).seasonSectionId = null;
    const f2 = formFromRoom(cleared);
    expect(f2.seasonSectionIdStored).toBe(true);
    expect(ok(payloadFromForm(f2, ctx)).processing?.pipeline?.upload?.seasonSectionId).toBeNull();

    const f3 = { ...formFromRoom(mkRoom()), seasonSectionId: "456" };
    expect(ok(payloadFromForm(f3, ctx)).processing?.pipeline?.upload?.seasonSectionId).toBe(456);
  })();
}, 10000);
  it("seasonSectionId: invalid values are rejected only while upload is on | part size: empty inherits/clears, range enforced, invalid blocks save only when upload is on", async () => {
  await (() => {
    for (const value of ["-3", "0", "1.5", "1e3", "abc", String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(isValidSeasonSectionIdInput(value)).toBe(false);
    }
    expect(isValidSeasonSectionIdInput(" 456 ")).toBe(true);
    expect(seasonSectionIdPatch("", false)).toBeUndefined();
    expect(seasonSectionIdPatch("", true)).toBeNull();
    expect(seasonSectionIdPatch("456", false)).toBe(456);
    expect(seasonSectionIdPayload("-3", true)).toBeUndefined();
    expect(seasonSectionIdPayload("456", true)).toBe(456);
    const on = { ...formFromRoom(mkRoom()), uploadOn: true, seasonSectionId: "-3" };
    expect(payloadFromForm(on, ctx)).toEqual({ ok: false, error: "seasonSectionId" });
    const off = { ...formFromRoom(mkRoom()), uploadOn: false, seasonSectionId: "-3" };
    const r = payloadFromForm(off, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.processing?.pipeline?.upload?.seasonSectionId).toBeUndefined();
  })();
  await (() => {
    expect(isValidPartSizeInput("")).toBe(true);
    for (const bad of ["99", "4097", "1.5", "-1", "abc"]) expect(isValidPartSizeInput(bad)).toBe(false);
    expect(partSizePayload("", false)).toBeUndefined();
    expect(partSizePayload("", true)).toBeNull();
    expect(partSizePayload("2048", false)).toBe(2048);
    expect(partSizePayload("99", true)).toBeUndefined();
    const on = { ...formFromRoom(mkRoom()), uploadOn: true, partSizeMiB: "99" };
    expect(payloadFromForm(on, ctx)).toEqual({ ok: false, error: "partSizeMiB" });
    const ok = payloadFromForm({ ...on, partSizeMiB: "2048" }, ctx);
    expect(ok.ok && ok.payload.processing?.pipeline?.upload?.partSizeMiB).toBe(2048);
  })();
}, 10000);
  it("round-trips stored fields without silently changing them | never sends recording.enabled (the switch owns it; a stale editor must not overwrite it)", async () => {
  await (() => {
    const p = ok(payloadFromForm(formFromRoom(mkRoom()), ctx));
    expect(p.recording).toMatchObject({ name: "n", quality: "origin", engine: "ffmpeg", segmentSec: 1800, danmu: 1, useCookie: true, scheduleStart: "20:00", scheduleEnd: "02:00", outputFormat: "original" });
    // Untouched webhook field is omitted (= keep stored secret), not sent as null.
    expect(p.recording).not.toHaveProperty("webhook");
    expect(p.processing?.workers).toEqual(["vps1"]);
    expect(p.processing?.pipeline?.steps).toMatchObject({ mergeSegments: true, burnDanmu: true, burnLivechat: false });
    expect(p.processing?.pipeline?.upload).toMatchObject({ mode: "upload", private: true, tid: 171, tag: "a,b", titleTemplate: "{name}_{date}" });
    expect(p.processing?.pipeline?.cleanup).toEqual({ stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true });
  })();
  await (() => {
    const p = ok(payloadFromForm(formFromRoom(mkRoom({ recording: { enabled: false } })), ctx));
    expect(p.recording).toBeDefined();
    expect("enabled" in (p.recording ?? {})).toBe(false);
  })();
}, 10000);

  it("missing burn flags read as ON (backend default), not silently saved off | rule-only room: no recording half in the payload", async () => {
  await (() => {
    const room = mkRoom({ processing: { pipeline: { upload: { mode: "stage" } } } as never });
    const p = ok(payloadFromForm(formFromRoom(room), ctx));
    expect(p.processing?.pipeline?.steps).toMatchObject({ burnDanmu: true, burnLivechat: true });
  })();
  await (() => {
    const p = ok(payloadFromForm(formFromRoom(mkRoom({ recording: null })), { ...ctx, hasRecording: false }));
    expect(p.recording).toBeUndefined();
    expect(p.processing).toBeDefined();
  })();
}, 10000);

  it("archive mode keeps the chosen format; upload mode locks to mp4 (original stays original) | backend lock is read back and its outputFormat is omitted from the payload (#542)", async () => {
  await (() => {
    const f = { ...formFromRoom(mkRoom()), uploadOn: false, outputFormat: "mkv" as const };
    expect(ok(payloadFromForm(f, ctx)).recording?.outputFormat).toBe("mkv");
    expect(ok(payloadFromForm({ ...f, uploadOn: true }, ctx)).recording?.outputFormat).toBe("mp4");
  })();
  await (() => {
    const locked = formFromRoom(mkRoom({ recording: { outputFormatLock: "hub-rule" } }));
    expect(locked.outputFormatLock).toBe("hub-rule");
    const p = ok(payloadFromForm(locked, ctx));
    expect(p.recording).toBeDefined();
    expect(p.recording).not.toHaveProperty("outputFormat");
  })();
}, 10000);

  it("no backend lock (or legacy backend) → outputFormat is still written | rolling with burn on falls back to after-broadcast upload (rules decide, not the editor)", async () => {
  await (() => {
    const f = formFromRoom(mkRoom());
    expect(f.outputFormatLock).toBeNull();
    expect(ok(payloadFromForm(f, ctx)).recording?.outputFormat).toBe("original");
  })();
  await (() => {
    const f = { ...formFromRoom(mkRoom()), method: "rolling" as const };
    expect(ok(payloadFromForm(f, ctx)).processing?.pipeline?.upload?.mode).toBe("upload");
    const noBurn = { ...f, burnDanmu: false, burnLivechat: false };
    expect(ok(payloadFromForm(noBurn, ctx)).processing?.pipeline?.upload?.mode).toBe("rolling");
  })();
}, 10000);

  it("zero-disk is saved only under rolling; leaving rolling clears it | master can create rolling + zero-disk in one save, even without an existing rule", async () => {
  await (() => {
    const f = { ...formFromRoom(mkRoom({ recording: { streamUpload: true, streamUploadSpool: false } })), method: "rolling" as const, burnDanmu: false, burnLivechat: false };
    const p = ok(payloadFromForm(f, ctx));
    expect(p.processing?.pipeline?.upload?.mode).toBe("rolling");
    expect(p.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    const q = ok(payloadFromForm({ ...f, method: "after" }, ctx));
    expect(q.recording).toMatchObject({ streamUpload: false });
  })();
  await (() => {
    const room = mkRoom({ recording: { streamUpload: true, streamUploadSpool: false }, processing: null });
    const form = {
      ...formFromRoom(room),
      uploadOn: true,
      method: "rolling" as const,
      burnDanmu: false,
      burnLivechat: false,
      workers: ["vps1"],
    };
    const payload = ok(payloadFromForm(form, { ...ctx, hasRule: false }));
    expect(payload.processing?.pipeline?.upload?.mode).toBe("rolling");
    expect(payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
  })();
}, 10000);

  it("empty schedule clears the window; malformed schedule is rejected", () => {
    const f = formFromRoom(mkRoom());
    expect(ok(payloadFromForm({ ...f, schedule: "" }, ctx)).recording).toMatchObject({ scheduleStart: null, scheduleEnd: null });
    expect(payloadFromForm({ ...f, schedule: "20:00" }, ctx)).toEqual({ ok: false, error: "schedule" });
  });
});

describe("webhookPatch (secret PATCH semantics, issue #47)", () => {
  it("untouched = omitted (keep), typed = replace, clear box = null", () => {
    expect(webhookPatch("", false)).toEqual({});
    expect(webhookPatch("   ", false)).toEqual({});
    expect(webhookPatch(" https://x/y ", false)).toEqual({ webhook: "https://x/y" });
    expect(webhookPatch("", true)).toEqual({ webhook: null });
    // typing a new value wins over a stale clear flag
    expect(webhookPatch("https://x/y", true)).toEqual({ webhook: "https://x/y" });
  });
});

describe("title templates are prefilled but clearing them keeps the old fallback", () => {
  const room = (upload: object) => ({
    room: "1", platform: "douyin",
    processing: { enabled: true, pipeline: { upload } },
    recording: { danmu: 1, quality: "origin", engine: "ffmpeg", segmentSec: 1800, useCookie: true },
  }) as never;
  it("empty stored templates show the shared defaults | a stored template wins over the default", async () => {
  await (() => {
    const f = formFromRoom(room({}));
    expect(f.titleTemplate).toBe(DEFAULT_TITLE_TEMPLATES.titleTemplate);
    expect(f.submissionTitleTemplate).toBe(DEFAULT_TITLE_TEMPLATES.submissionTitleTemplate);
    expect(f.partTitleTemplate).toBe(DEFAULT_TITLE_TEMPLATES.partTitleTemplate);
  })();
  await (() => {
    expect(formFromRoom(room({ titleTemplate: "{name}_{date}" })).titleTemplate).toBe("{name}_{date}");
  })();
}, 10000);
  it("user-cleared fields are sent as unset so the backend fallback applies", () => {
    const f = { ...formFromRoom(room({})), uploadOn: true, titleTemplate: "", submissionTitleTemplate: "", partTitleTemplate: "" };
    const r = payloadFromForm(f, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const u = r.payload.processing?.pipeline?.upload;
    expect(u?.titleTemplate).toBeUndefined();
    expect(u?.submissionTitleTemplate).toBeUndefined();
    expect(u?.partTitleTemplate).toBeUndefined();
  });
});

describe("新增 = 编辑同一弹窗:create 与 edit 共用一条提交路径", () => {
  const plat = { defaultQuality: "origin", defaultEngine: "ffmpeg" };
  const emptyRoom = () => formFromRoom({ key: "", platform: "douyin", roomSlug: "", room: "", recording: null, processing: null });

  it("blankForm 与「编辑一个空房间」完全一致,只有 room 空着、弹幕默认开 | create 必填直播间地址;其余校验与 edit 同一套(schedule 报同一错)", async () => {
  await (() => {
    const b = blankForm(plat);
    expect(b).toEqual({ ...emptyRoom(), room: "", danmu: true, quality: "origin", engine: "ffmpeg" });
    expect(b).toMatchObject({ segmentSec: "1800", useCookie: true, tid: "21", uploadOn: false, procEnabled: true });
    expect(b.titleTemplate).toBe(DEFAULT_TITLE_TEMPLATES.titleTemplate);
    // 平台未识别时 quality/engine 留空,待识别后补默认
    expect(blankForm()).toMatchObject({ quality: "", engine: "" });
  })();
  await (() => {
    expect(submitPayload(blankForm(plat), ctx, { mode: "create", withProcessing: true })).toEqual({ ok: false, error: "room" });
    expect(submitPayload({ ...blankForm(plat), room: "   " }, ctx, { mode: "create", withProcessing: true })).toEqual({ ok: false, error: "room" });
    expect(submitPayload({ ...blankForm(plat), room: "100001", schedule: "20:00" }, ctx, { mode: "create", withProcessing: true }))
      .toEqual({ ok: false, error: "schedule" });
  })();
}, 10000);

  it("create 一次写两半:recording.room 去空白,master 带 processing | worker(无 editPipeline)create/edit 都不发 processing,直传写任务字段", async () => {
  await (() => {
    const r = submitPayload({ ...blankForm(plat), room: " https://live.douyin.com/100001 " }, ctx, { mode: "create", withProcessing: true });
    if (!r.ok) throw new Error("expected ok");
    expect(r.mode).toBe("create");
    expect(r.payload.recording.room).toBe("https://live.douyin.com/100001");
    expect(r.payload.recording).toMatchObject({ segmentSec: 1800, danmu: 1, useCookie: true, outputFormat: "original" });
    expect(r.payload.processing).toBeDefined();
  })();
  await (() => {
    const workerCtx: RoomContext = { ...ctx, writesRule: false };
    const c = submitPayload({ ...blankForm(plat), room: "100001" }, workerCtx, { mode: "create", withProcessing: false });
    if (!c.ok) throw new Error("expected ok");
    expect("processing" in c.payload).toBe(false);
    expect(c.payload.recording).toMatchObject({ streamUpload: false, streamUploadSpool: true });

    const e = submitPayload(formFromRoom(mkRoom({ recording: { streamUpload: true } })), workerCtx, { mode: "edit", withProcessing: false });
    if (!e.ok) throw new Error("expected ok");
    expect("processing" in e.payload).toBe(false);
    expect(e.payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    // worker 仍能写录制半边
    expect(e.payload.recording).toMatchObject({ quality: "origin", engine: "ffmpeg" });
  })();
}, 10000);

  it("worker create with streamUpload enabled writes the task field | worker edit turning streamUpload off writes false", async () => {
  await (() => {
    const workerCtx: RoomContext = { ...ctx, hasRule: false, writesRule: false };
    const form = { ...blankForm(plat), room: "100001", streamUpload: true };
    const result = submitPayload(form, workerCtx, { mode: "create", withProcessing: false });
    if (!result.ok) throw new Error("expected ok");
    expect(result.payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    expect("processing" in result.payload).toBe(false);
  })();
  await (() => {
    const workerCtx: RoomContext = { ...ctx, hasRule: false, writesRule: false };
    const room = mkRoom({ recording: { streamUpload: true }, processing: null });
    const form = { ...formFromRoom(room), streamUpload: false };
    const result = submitPayload(form, workerCtx, { mode: "edit", withProcessing: false });
    if (!result.ok) throw new Error("expected ok");
    expect(result.payload.recording).toMatchObject({ streamUpload: false });
    expect("processing" in result.payload).toBe(false);
  })();
}, 10000);

  it("worker 编辑直播直传房间回写任务字段;master 仍按规则语义写回 | master 编辑无规则但直传开启的任务,不写回规则拥有的字段", async () => {
  await (() => {
    const processing: NonNullable<RoomDTO["processing"]> = {
      enabled: true, workers: ["vps1"], requires: [],
      pipeline: {
        steps: { mergeSegments: true, burnDanmu: false, burnLivechat: false },
        upload: { mode: "rolling", private: true, tid: 171, tag: "a,b", titleTemplate: "{name}_{date}" },
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
      },
    };
    const room = mkRoom({
      recording: { streamUpload: true, streamUploadSpool: false },
      processing,
    });
    const workerRoom = { ...room, processing: null };
    const workerCtx: RoomContext = { ...ctx, hasRule: false, writesRule: false, deliveryTouched: true };
    const workerForm = formFromRoom(workerRoom);
    const worker = submitPayload(workerForm, workerCtx, { mode: "edit", withProcessing: false });
    if (!worker.ok) throw new Error("expected worker ok");
    expect(worker.payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    expect(worker.payload.recording).toMatchObject({ quality: "origin", engine: "ffmpeg" });
    expect("processing" in worker.payload).toBe(false);

    const master = submitPayload(formFromRoom(room), ctx, { mode: "edit", withProcessing: true });
    if (!master.ok) throw new Error("expected master ok");
    expect(master.payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    expect(master.payload.processing?.pipeline?.upload?.mode).toBe("rolling");
  })();
  await (() => {
    const room = mkRoom({ recording: { streamUpload: true, streamUploadSpool: false }, processing: null });
    const noRuleCtx: RoomContext = { ...ctx, hasRule: false, writesRule: true, deliveryTouched: false };
    const master = submitPayload(formFromRoom(room), noRuleCtx, { mode: "edit", withProcessing: true });
    if (!master.ok) throw new Error("expected master ok");
    expect(master.payload.recording).not.toHaveProperty("streamUpload");
    expect(master.payload.recording).not.toHaveProperty("streamUploadSpool");
    expect(master.payload.recording).toMatchObject({ quality: "origin", engine: "ffmpeg" });
    expect(master.payload.processing).toBeDefined();
  })();
}, 10000);

  it("master 无规则保存且主动关掉旧直传 → 写回 false,不再卡在新规则校验 | master 无规则保存且未改交付 → 两键省略,保持存量 true", async () => {
  await (() => {
    const room = mkRoom({ recording: { streamUpload: true, streamUploadSpool: false }, processing: null });
    const form = formFromRoom(room);
    const turnedOff = { ...form, uploadOn: true, method: "after" as const, streamUpload: false };
    const payload = ok(payloadFromForm(turnedOff, { ...ctx, hasRule: false, deliveryTouched: true }));
    expect(payload.processing?.pipeline?.upload?.mode).toBe("upload");
    expect(payload.recording).toMatchObject({ streamUpload: false });
  })();
  await (() => {
    const room = mkRoom({ recording: { streamUpload: true, streamUploadSpool: false }, processing: null });
    const payload = ok(payloadFromForm(formFromRoom(room), { ...ctx, hasRule: false }));
    expect(payload.recording).not.toHaveProperty("streamUpload");
    expect(payload.recording).not.toHaveProperty("streamUploadSpool");
  })();
}, 10000);

  it("worker 即使有陈旧本地规则也按任务字段写回直播直传两键 | edit 的 payload 不带 room(存量地址不回写,避免房间校验副作用)", async () => {
  await (() => {
    const processing: NonNullable<RoomDTO["processing"]> = {
      enabled: true, workers: ["vps1"], requires: [],
      pipeline: {
        steps: { mergeSegments: true, burnDanmu: false, burnLivechat: false },
        upload: { mode: "rolling", private: true, tid: 171, tag: "a,b", titleTemplate: "{name}_{date}" },
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
      },
    };
    const room = mkRoom({ recording: { streamUpload: true, streamUploadSpool: false }, processing });
    const workerCtx: RoomContext = { ...ctx, hasRule: true, writesRule: false, deliveryTouched: true };
    const worker = submitPayload(formFromRoom(room), workerCtx, { mode: "edit", withProcessing: false });
    if (!worker.ok) throw new Error("expected worker ok");
    expect(worker.payload.recording).toMatchObject({ streamUpload: true, streamUploadSpool: true });
    expect("processing" in worker.payload).toBe(false);
  })();
  await (() => {
    const f = formFromRoom(mkRoom()); // 存量 room = https://live.douyin.com/1
    const r = submitPayload(f, ctx, { mode: "edit", withProcessing: true });
    if (!r.ok) throw new Error("expected ok");
    expect(r.mode).toBe("edit");
    expect(r.payload).not.toHaveProperty("room");
    expect(r.payload.recording && "room" in r.payload.recording).toBe(false);
    expect(r.payload.processing).toBeDefined();
  })();
}, 10000);
});

describe("新增房间的接线(T-157:建房间不自动开播)", () => {
  const src = readFileSync(join(__dirname, "..", "..", "packages", "web", "src", "modals", "RoomEditor.tsx"), "utf-8");

  it("走 POST /api/rooms 一次写两半,并提示「已创建(默认暂停)」 | 从不调用 startTask(开录是显式动作)", async () => {
  await (() => {
    expect(src).toContain("api.createRoom(r.payload)");
    expect(src).toContain('toast(t("room.addedPaused"), "success")');
    expect(src).toContain("findExistingRoom(");
  })();
  await (() => {
    expect(src).not.toContain("api.startTask(");
  })();
}, 10000);

  it("创建成功的文案中英都有", () => {
    const dict = readFileSync(join(__dirname, "..", "..", "packages", "web", "src", "lib", "i18n-dict.ts"), "utf-8");
    expect(dict.match(/\baddedPaused\s*:/g) ?? []).toHaveLength(2);
  });
});
