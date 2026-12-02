import { describe, it, expect } from "vitest";
import { shouldUseNodeSideUpload } from "../../packages/orchestrator/src/node-side-upload";
import {
  applyChange,
  burnVersionsApply,
  keepArchiveFromStored,
  accountToggleCopy,
  cookieLock,
  cookieReadyFor,
  deriveConstraints,
  flowSummary,
  methodFromStored,
  storedFromForm,
  type FormFacts,
} from "../../packages/web/src/lib/room-form-rules";

const facts = (over: Partial<FormFacts> = {}): FormFacts => ({
  danmu: true,
  danmuAvailable: true,
  cookieReady: true,
  cookieForStream: false,
  procEnabled: true,
  uploadOn: true,
  method: "after",
  streamUpload: false,
  tsDirect: false,
  mergeSegments: true,
  burnDanmu: false,
  burnLivechat: false,
  clKeepArchive: true,
  workers: ["local"],
  hasRule: true,
  outputFormat: "original",
  ...over,
});

describe("deriveConstraints — 边录边传(复用 core resolveRollingPolicy)", () => {
  it("有规则 + 单节点 + 不烧录 → 可选", async () => {
  await (() => {
    expect(deriveConstraints(facts()).rolling).toEqual({ locked: false });
  })();
});
  it("有规则 + 未勾选节点(= 全部节点)→ 锁 | 开烧录 → 锁,原因 = 烧录互斥", async () => {
  await (() => {
    expect(deriveConstraints(facts({ workers: [] })).rolling.locked).toBe(true);
  })();
  await (() => {
    const c = deriveConstraints(facts({ burnLivechat: true }));
    expect(c.rolling).toEqual({ locked: true, reasonKey: "rooms.rollingNeedsBurn" });
  })();
}, 10000);
  it("无规则(单机任务)→ 不受节点数约束", () => {
    expect(deriveConstraints(facts({ hasRule: false, workers: [] })).rolling.locked).toBe(false);
  });
});

describe("deriveConstraints — 0 落盘是 rolling 的子选项", () => {
  it("rolling + 无烧录 + 单 local → 可用 | rolling + 无烧录 + 恰好一个远端节点 → 可用(issue #331)", async () => {
  await (() => {
    const c = deriveConstraints(facts({ method: "rolling", streamUpload: true }));
    expect(c.streamUpload).toEqual({ locked: false });
  })();
  await (() => {
    expect(deriveConstraints(facts({ method: "rolling", streamUpload: true, workers: ["vps1"] })).streamUpload).toEqual({ locked: false });
  })();
}, 10000);
  it("未勾选任何节点(= 全部节点)→ 锁定:必须恰好一个节点 | 收播后上传 / 多节点 / 烧录 → 锁定", async () => {
  await (() => {
    expect(deriveConstraints(facts({ method: "rolling", streamUpload: true, workers: [] })).streamUpload.locked).toBe(true);
  })();
  await (() => {
    expect(deriveConstraints(facts({ method: "after", streamUpload: true })).streamUpload.locked).toBe(true);
    expect(deriveConstraints(facts({ method: "rolling", streamUpload: true, workers: ["local", "vps1"] })).streamUpload.locked).toBe(true);
    expect(deriveConstraints(facts({ method: "rolling", streamUpload: true, burnLivechat: true })).streamUpload.locked).toBe(true);
  })();
}, 10000);
});

describe("deriveConstraints — 其余依赖", () => {
  it("抖音(Cookie 只服务弹幕):关录弹幕 → Cookie 与烧录都锁 | B站/快手(Cookie 用于取流):关录弹幕或平台无弹幕时 Cookie 仍可开", async () => {
  await (() => {
    const c = deriveConstraints(facts({ danmu: false }));
    expect(c.cookie).toEqual({ locked: true, reasonKey: "roomForm.lock.needDanmu" });
    expect(c.burn).toEqual({ locked: true, reasonKey: "roomForm.lock.needDanmu" });
  })();
  await (() => {
    expect(deriveConstraints(facts({ cookieForStream: true, danmu: false })).cookie.locked).toBe(false);
    expect(deriveConstraints(facts({ cookieForStream: true, danmuAvailable: false })).cookie.locked).toBe(false);
  })();
}, 10000);
  it("平台无弹幕 → 烧录锁 | 未登录 → Cookie 锁(原因 = 需登录,任何平台),烧录不锁", async () => {
  await (() => {
    expect(deriveConstraints(facts({ danmuAvailable: false })).burn.locked).toBe(true);
  })();
  await (() => {
    const c = deriveConstraints(facts({ cookieReady: false }));
    expect(c.cookie).toEqual({ locked: true, reasonKey: "dialog.giftNeedCookie" });
    expect(deriveConstraints(facts({ cookieReady: false, cookieForStream: true })).cookie.locked).toBe(true);
    expect(c.burn.locked).toBe(false);
  })();
}, 10000);
  it("开烧录 → 节点侧上传锁 | .ts 直传只在有效方式为节点侧上传时可用", async () => {
  await (() => {
    expect(deriveConstraints(facts({ burnDanmu: true })).nodeSide.locked).toBe(true);
  })();
  await (() => {
    expect(deriveConstraints(facts({ method: "nodeSide" })).tsDirect.locked).toBe(false);
    expect(deriveConstraints(facts({ method: "after" })).tsDirect.locked).toBe(true);
    expect(deriveConstraints(facts({ method: "nodeSide", burnDanmu: true })).tsDirect.locked).toBe(true);
    expect(deriveConstraints(facts({ method: "nodeSide", uploadOn: false })).tsDirect.locked).toBe(true);
  })();
}, 10000);
  it("不合并 → 「合并后删存档源」锁", () => {
    expect(deriveConstraints(facts({ mergeSegments: false })).clStageSourceAfterMerge.locked).toBe(true);
  });
});

describe("投稿后保留存档(存储 cleanup.stageAfterDone 取反)", () => {
  it("不投稿 → 锁定并给原因;投稿 → 可操作 | 不投稿时存储一律写 stageAfterDone=false,不管表单原值", async () => {
  await (() => {
    expect(deriveConstraints(facts({ uploadOn: false })).clKeepArchive)
      .toEqual({ locked: true, reasonKey: "roomForm.lock.needUploadForCleanArchive" });
    expect(deriveConstraints(facts()).clKeepArchive).toEqual({ locked: false });
  })();
  await (() => {
    expect(storedFromForm(facts({ uploadOn: false, clKeepArchive: false })).stageAfterDone).toBe(false);
    expect(storedFromForm(facts({ uploadOn: false, clKeepArchive: true })).stageAfterDone).toBe(false);
  })();
}, 10000);
  it("投稿时可开可关,原值往返 | 读入取反:旧规则 stageAfterDone=true → 不保留;false/缺省 → 保留", async () => {
  await (() => {
    expect(storedFromForm(facts({ clKeepArchive: true })).stageAfterDone).toBe(false);
    expect(storedFromForm(facts({ clKeepArchive: false })).stageAfterDone).toBe(true);
  })();
  await (() => {
    expect(keepArchiveFromStored(true)).toBe(false);
    expect(keepArchiveFromStored(false)).toBe(true);
    expect(keepArchiveFromStored(undefined)).toBe(true);
  })();
}, 10000);
  it("存储 → 表单 → 存储 往返一致(投稿) | 不投稿 → 再切回投稿:表单原值保留(锁只影响写回)", async () => {
  await (() => {
    for (const stored of [true, false]) {
      const back = storedFromForm(facts({ clKeepArchive: keepArchiveFromStored(stored) })).stageAfterDone;
      expect(back).toBe(stored);
    }
  })();
  await (() => {
    const off = applyChange(facts({ clKeepArchive: false }), "uploadOn", false);
    expect(off.clKeepArchive).toBe(false);
    expect(applyChange(off, "uploadOn", true).clKeepArchive).toBe(false);
  })();
}, 10000);
});

describe("applyChange — 当前方式失效时自动回落", () => {
  it("rolling 选中后开烧录 → 回落 after,且保留其它字段 | rolling 选中后加第二个节点 → 回落 after", async () => {
  await (() => {
    const f = { ...facts({ method: "rolling" }), extra: "keep" };
    const next = applyChange(f, "burnDanmu", true);
    expect(next.method).toBe("after");
    expect(next.burnDanmu).toBe(true);
    expect(next.extra).toBe("keep");
  })();
  await (() => {
    expect(applyChange(facts({ method: "rolling" }), "workers", ["local", "vps1"]).method).toBe("after");
  })();
}, 10000);
  it("节点侧上传选中后开烧录 → 回落 after | 未失效的改动不改变方式", async () => {
  await (() => {
    expect(applyChange(facts({ method: "nodeSide" }), "burnLivechat", true).method).toBe("after");
  })();
  await (() => {
    expect(applyChange(facts({ method: "rolling" }), "mergeSegments", false).method).toBe("rolling");
  })();
}, 10000);
});

describe("methodFromStored / storedFromForm 往返", () => {
  it("mode=case nodeSide=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["stage", false, { uploadOn: false, method: "after" }],
    ["upload", false, { uploadOn: true, method: "after" }],
    ["upload", true, { uploadOn: true, method: "nodeSide" }],
    ["rolling", false, { uploadOn: true, method: "rolling" }],
    ["rolling", true, { uploadOn: true, method: "rolling" }],
    [undefined, false, { uploadOn: false, method: "after" }],
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((mode, nodeSide, expected) => {
    expect(methodFromStored(mode, nodeSide)).toEqual(expected);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
  const noBurn = { burnDanmu: false, burnLivechat: false };
  it("三种方式与上传关写回存储 | 被锁的方式按 after 写回(绝不把失效的 rolling 存进规则)", async () => {
  await (() => {
    expect(storedFromForm(facts({ method: "after" }))).toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...noBurn });
    expect(storedFromForm(facts({ method: "nodeSide" }))).toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: true, ...noBurn });
    expect(storedFromForm(facts({ method: "rolling" }))).toEqual({ mode: "rolling", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...noBurn });
    expect(storedFromForm(facts({ uploadOn: false, method: "rolling" }))).toEqual({ mode: "stage", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...noBurn });
  })();
  await (() => {
    expect(storedFromForm(facts({ method: "rolling", workers: ["a", "b"] }))).toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...noBurn });
    expect(storedFromForm(facts({ method: "nodeSide", burnDanmu: true })))
      .toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, burnDanmu: true, burnLivechat: false });
  })();
}, 10000);
});

describe("实际烧录:不录弹幕 = 不烧(锁定显示、判定同口径;存储一律写回实际值)", () => {
  const off = facts({ danmu: false, burnDanmu: true, burnLivechat: true });
  const burnOn = { burnDanmu: true, burnLivechat: true };
  const burnOff = { burnDanmu: false, burnLivechat: false };
  it("方式 after:存储写回实际值 false(无弹幕文件,存原值后端会烧录失败) | 不录弹幕 + 原值开 + after:存储烧录 false,且流程摘要不含烧录步骤(二者一致)", async () => {
  await (() => {
    expect(storedFromForm({ ...off, method: "after" })).toMatchObject(burnOff);
  })();
  await (() => {
    const f = { ...off, method: "after" as const };
    const s = storedFromForm(f);
    expect(s).toMatchObject(burnOff);
    const keys = flowSummary(f, true).map((x) => x.key);
    expect(keys).not.toContain("roomForm.flow.burnDanmu");
    expect(keys).not.toContain("roomForm.flow.burnLivechat");
    expect(flowSummary({ ...f, ...s }, true)).toEqual(flowSummary(f, true));
  })();
}, 10000);
  it("方式 nodeSide + 不录弹幕 + 原值开:存储烧录 = false,nodeSideUpload = true | nodeSide 存储结果交给后端判定 → 节点侧上传适用(表单与实际一致)", async () => {
  await (() => {
    expect(storedFromForm({ ...off, method: "nodeSide" }))
      .toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: true, burnDanmu: false, burnLivechat: false });
  })();
  await (() => {
    const s = storedFromForm({ ...off, method: "nodeSide" });
    expect(shouldUseNodeSideUpload(
      { uploadMode: s.mode as "upload", steps: { nodeSideUpload: s.nodeSideUpload } } as never,
      { burnDanmu: s.burnDanmu, burnLivechat: s.burnLivechat },
    )).toEqual({ ok: true });
  })();
}, 10000);
  it("只合成:存储写回实际值 false | 方式 rolling:存储写回关,避免后端据残留烧录开关判定边录边传「需烧录」", async () => {
  await (() => {
    expect(storedFromForm({ ...off, uploadOn: false })).toEqual({ mode: "stage", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...burnOff });
  })();
  await (() => {
    expect(storedFromForm({ ...off, method: "rolling" })).toEqual({ mode: "rolling", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, burnDanmu: false, burnLivechat: false });
  })();
}, 10000);
  it("录弹幕 + 开烧录:rolling 被锁并回落 after,存储烧录 = 原值 true | 边录边传 / 节点侧不因残留烧录开关被锁", async () => {
  await (() => {
    const on = facts({ method: "rolling", burnDanmu: true, burnLivechat: true });
    expect(deriveConstraints(on).rolling.locked).toBe(true);
    expect(storedFromForm(on)).toEqual({ mode: "upload", stageAfterDone: false, outputFormat: "original", nodeSideUpload: false, ...burnOn });
  })();
  await (() => {
    const c = deriveConstraints(off);
    expect(c.rolling.locked).toBe(false);
    expect(c.nodeSide.locked).toBe(false);
  })();
}, 10000);
  it("流程摘要不出现烧录步骤 | 平台无弹幕同理", async () => {
  await (() => {
    expect(flowSummary(off, true).map((x) => x.key)).toEqual(["roomForm.flow.record", "roomForm.flow.merge", "roomForm.flow.upload"]);
  })();
  await (() => {
    expect(storedFromForm(facts({ danmuAvailable: false, burnDanmu: true }))).toMatchObject(burnOff);
  })();
}, 10000);
});

describe("flowSummary", () => {
  const keys = (f: FormFacts, rec = true) => flowSummary(f, rec).map((s) => s.key.replace("roomForm.flow.", ""));
  it("合并 + 烧两版 + 投稿 | 边录边传:录制后直接投稿,无处理步骤", async () => {
  await (() => {
    expect(keys(facts({ burnDanmu: true, burnLivechat: true }))).toEqual(["record", "merge", "burnDanmu", "burnLivechat", "upload"]);
  })();
  await (() => {
    expect(keys(facts({ method: "rolling" }))).toEqual(["record", "rolling"]);
  })();
}, 10000);
  it("失效的边录边传按收播后上传描述 | 按分段 + 节点侧;只合成;处理关闭", async () => {
  await (() => {
    expect(keys(facts({ method: "rolling", workers: [] }))).toEqual(["record", "merge", "upload"]);
  })();
  await (() => {
    expect(keys(facts({ mergeSegments: false, method: "nodeSide" }))).toEqual(["record", "split", "nodeSide"]);
    expect(keys(facts({ uploadOn: false }))).toEqual(["record", "merge", "stageOnly"]);
    expect(flowSummary(facts({ procEnabled: false }), false)).toEqual([
      { key: "roomForm.flow.record", on: false },
      { key: "roomForm.flow.noProcess", on: false },
    ]);
  })();
}, 10000);
  it("规则停用 = 暂停整个房间:即便任务启用,录制也显示为停(各节点停录) | 无规则(单机任务)处理关闭时录制照常", async () => {
  await (() => {
    expect(flowSummary(facts({ procEnabled: false }), true)[0]).toEqual({ key: "roomForm.flow.record", on: false });
  })();
  await (() => {
    expect(flowSummary(facts({ procEnabled: false, hasRule: false }), true)[0]).toEqual({ key: "roomForm.flow.record", on: true });
  })();
}, 10000);
});

describe("cookieLock — 任务弹窗单独使用,与 deriveConstraints 同口径", () => {
  const base = { danmu: true, danmuAvailable: true, cookieReady: true, cookieForStream: false };
  it("已登录 + 录弹幕 → 可开 | 未登录 → 锁(任何平台)", async () => {
  await (() => {
    expect(cookieLock(base)).toEqual({ locked: false });
  })();
  await (() => {
    expect(cookieLock({ ...base, cookieReady: false })).toEqual({ locked: true, reasonKey: "dialog.giftNeedCookie" });
    expect(cookieLock({ ...base, cookieReady: false, cookieForStream: true }).locked).toBe(true);
  })();
}, 10000);
  it("抖音不录弹幕 → 锁;取流平台不录弹幕 → 可开 | 与 deriveConstraints().cookie 一致", async () => {
  await (() => {
    expect(cookieLock({ ...base, danmu: false })).toEqual({ locked: true, reasonKey: "roomForm.lock.needDanmu" });
    expect(cookieLock({ ...base, danmu: false, cookieForStream: true }).locked).toBe(false);
  })();
  await (() => {
    const f = facts({ danmu: false });
    expect(cookieLock(f)).toEqual(deriveConstraints(f).cookie);
  })();
}, 10000);
});

describe("cookieReadyFor — account readiness of the room's own platform (#85)", () => {
  const st = [
    { platform: "douyin", hasSession: false },
    { platform: "bilibili", hasSession: true },
    { platform: "kuaishou", hasSession: false },
  ];
  it("uses the room's platform, not the douyin login | statuses not loaded: douyin / unknown room fall back to the global douyin status, others are not blocked", async () => {
  await (() => {
    expect(cookieReadyFor("bilibili", st, false)).toBe(true);
    expect(cookieReadyFor("kuaishou", st, true)).toBe(false);
    expect(cookieReadyFor("douyin", st, true)).toBe(false); // loaded status wins over the global atom
  })();
  await (() => {
    expect(cookieReadyFor("douyin", null, false)).toBe(false);
    expect(cookieReadyFor(undefined, null, true)).toBe(true);
    expect(cookieReadyFor("bilibili", null, false)).toBe(true);
  })();
}, 10000);
  it("platform missing from the list behaves like not loaded", () => {
    expect(cookieReadyFor("bilibili", [{ platform: "douyin", hasSession: false }], false)).toBe(true);
  });
});

describe("accountToggleCopy — toggle copy by what the account does (#85)", () => {
  it("douyin: gifts / entries | stream + danmu (bilibili)", async () => {
  await (() => {
    expect(accountToggleCopy({ cookieForStream: false, danmuAvailable: true }))
      .toEqual({ labelKey: "rooms.useCookie", hintKey: "rooms.useCookieHintDouyin" });
  })();
  await (() => {
    expect(accountToggleCopy({ cookieForStream: true, danmuAvailable: true }))
      .toEqual({ labelKey: "roomForm.useCookieStream", hintKey: "rooms.useCookieHintOther" });
  })();
}, 10000);
  it("stream only, no danmu (kuaishou)", () => {
    expect(accountToggleCopy({ cookieForStream: true, danmuAvailable: false }))
      .toEqual({ labelKey: "roomForm.useCookieStreamOnly", hintKey: "rooms.useCookieHintStreamOnly" });
  });
});

describe("burnVersionsApply — VERSIONS chips only where they can take effect (#284)", () => {
  it("no processing rule → hidden (rule is the only thing that can burn) | rule disabled → hidden (nothing runs while the rule is paused)", async () => {
  await (() => {
    expect(burnVersionsApply(facts({ hasRule: false }))).toBe(false);
  })();
  await (() => {
    expect(burnVersionsApply(facts({ procEnabled: false }))).toBe(false);
  })();
}, 10000);
  it("enabled rule → shown, for archive and upload alike (stage burns too) | danmu off → hidden, matching the detail page (no file to burn from)", async () => {
  await (() => {
    expect(burnVersionsApply(facts({ uploadOn: true }))).toBe(true);
    expect(burnVersionsApply(facts({ uploadOn: false }))).toBe(true);
  })();
  await (() => {
    expect(burnVersionsApply(facts({ danmu: false }))).toBe(false);
  })();
}, 10000);
  it("platform without danmu → hidden", () => {
    expect(burnVersionsApply(facts({ danmuAvailable: false }))).toBe(false);
  });
});
