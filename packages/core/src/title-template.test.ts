import { afterEach, describe, it, expect } from "vitest";
import {
  applyTitleTemplate,
  DEFAULT_TITLE_TEMPLATE,
  formatBiliTitle,
  formatUploadTitle,
  formatPartTitle,
  isSafeStem,
  partTitleToFilename,
  parseSessionStamp,
  resolvePartAliasStem,
  resolveOutputStem,
  resolveSubmissionTitle,
  sanitizeStem,
  sanitizeLiveTitle,
  validateLooseTitleTemplate,
  validateTitleTemplate,
  zonedStamp,
  resolveTimeZone,
  processTimeZone,
  epochFromZonedParts,
} from "./title-template.js";

describe("parseSessionStamp", () => {
  it("完整 {name}_{date}_{HH-MM-SS}", () => {
    expect(parseSessionStamp("某某_2026-09-12_14-30-05")).toEqual({
      name: "某某", date: "2026-09-12", hh: "14", mm: "30", ss: "05", hasTime: true,
    });
  });
  it("旧格式无秒", () => {
    expect(parseSessionStamp("z_2026-06-27_07-54")?.hasTime).toBe(true);
    expect(parseSessionStamp("z_2026-06-27_07-54")?.ss).toBe("00");
  });
  it("仅日期", () => {
    expect(parseSessionStamp("主播名_2026-06-27")).toMatchObject({
      name: "主播名", date: "2026-06-27", hasTime: false,
    });
  });
  it("名字可含下划线", () => {
    expect(parseSessionStamp("一勺_小苏打_2026-06-27_07-54-33")?.name).toBe("一勺_小苏打");
  });
});

describe("zonedStamp", () => {
  const ms = Date.parse("2026-09-12T06:30:05Z");
  it("上海 = 当天 14:30:05", () => {
    expect(zonedStamp(ms, "Asia/Shanghai")).toEqual({
      date: "2026-09-12", hh: "14", mm: "30", ss: "05",
    });
  });
  it("洛杉矶 = 前一天 23:30:05", () => {
    expect(zonedStamp(ms, "America/Los_Angeles")).toEqual({
      date: "2026-09-11", hh: "23", mm: "30", ss: "05",
    });
  });
});

describe("formatUploadTitle", () => {
  const ctx = { sessionBase: "某某_2026-09-12_14-30-05" };
  it("默认 {name}_{date}", () => {
    expect(formatUploadTitle(undefined, ctx)).toBe("某某_2026-09-12");
    expect(formatUploadTitle("  ", ctx)).toBe("某某_2026-09-12");
    expect(DEFAULT_TITLE_TEMPLATE).toBe("{name}_{date}");
  });
  it("带开播时分秒", () => {
    expect(formatUploadTitle("{name}_{date}_{HHmmss}", ctx)).toBe("某某_2026-09-12_143005");
    expect(formatUploadTitle("{name}_{datetime}", ctx)).toBe("某某_2026-09-12_14-30-05");
  });
  it("可自由拼 HH-mm / 年月日零件(对齐 biliLive-tools)", () => {
    expect(formatUploadTitle("{name}_{date}_{HH}-{mm}", ctx)).toBe("某某_2026-09-12_14-30");
    expect(formatUploadTitle("{name}_{yyyy}-{MM}-{dd}_{HH}-{mm}-{ss}", ctx)).toBe("某某_2026-09-12_14-30-05");
    expect(formatUploadTitle("{user}_{year}{month}{day}_{hour}-{min}", ctx)).toBe("某某_20260912_14-30");
  });
  it("固定词 + 占位符", () => {
    expect(formatUploadTitle("【回放】_{name}_{date}_{HHmm}", ctx)).toBe("【回放】_某某_2026-09-12_1430");
  });
  it("文件名戳优先于 startMs 时区", () => {
    const ms = Date.parse("2026-09-12T06:30:05Z");
    expect(formatUploadTitle("{name}_{date}_{time}", {
      sessionBase: "某某_2026-09-12_14-30-05",
      startMs: ms,
      timeZone: "America/Los_Angeles",
    })).toBe("某某_2026-09-12_14-30-05");
  });
  it("仅日期的 sessionBase 用 startMs 补时分秒", () => {
    const ms = Date.parse("2026-09-12T06:30:05Z");
    expect(formatUploadTitle("{name}_{date}_{HHmmss}", {
      sessionBase: "某某_2026-09-12",
      startMs: ms,
      timeZone: "Asia/Shanghai",
    })).toBe("某某_2026-09-12_143005");
  });
  it("超长抛错", () => {
    const long = "{name}_" + "啊".repeat(80);
    expect(() => formatUploadTitle(long, ctx)).toThrow(/超过 80/);
  });
});

describe("validateTitleTemplate", () => {
  it("空 / 默认合法", () => {
    expect(validateTitleTemplate("")).toBeNull();
    expect(validateTitleTemplate("{name}_{date}")).toBeNull();
    expect(validateTitleTemplate("{name}_{date}_{HHmmss}")).toBeNull();
    expect(validateTitleTemplate("{name}_{date}_{HH}-{mm}")).toBeNull();
    expect(validateTitleTemplate("【回放】_{name}")).toBeNull();
  });
  it("拒绝冒号空格未知占位符", () => {
    expect(validateTitleTemplate("{name}_{date}_{hh}:{mm}")).toMatch(/非法字符/);
    expect(validateTitleTemplate("{name} {date}")).toMatch(/非法字符/);
    expect(validateTitleTemplate("{name}_{foo}")).toMatch(/未知占位符/);
  });
});

describe("resolveOutputStem", () => {
  it("已有 stem 不再渲染", () => {
    expect(resolveOutputStem({
      template: "{name}_{date}_{HHmmss}",
      sessionBase: "某某_2026-09-12_14-30-05",
      existingStem: "旧_2026-09-12",
    })).toBe("旧_2026-09-12");
  });

  // #171: anchor names with emoji / full-width symbols / dots must not fail the job.
  it("非法字符清洗成合法 stem(case) (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["emoji", "某某🌟喵_2026-09-12_14-30-05", "某某喵_2026-09-12"],
    ["emoji with variation selector", "某某❤️喵_2026-09-12_14-30-05", "某某喵_2026-09-12"],
    ["emoji with skin tone", "某某👍🏽喵_2026-09-12_14-30-05", "某某喵_2026-09-12"],
    ["full-width punctuation", "某某「小号」！_2026-09-12_14-30-05", "某某-小号_2026-09-12"],
    ["dots", "a.b.c_2026-09-12_14-30-05", "a-b-c_2026-09-12"],
    ["leading symbol", "🌟某某_2026-09-12_14-30-05", "某某_2026-09-12"],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((_label, sessionBase, want) => {
    const stem = resolveOutputStem({ sessionBase, timeZone: "Asia/Shanghai" });
    expect(stem).toBe(want);
    expect(isSafeStem(stem)).toBe(true);
    // Rerun-stable.
    expect(resolveOutputStem({ sessionBase, timeZone: "Asia/Shanghai" })).toBe(stem);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});

describe("sanitizeStem", () => {
  it("合法 stem 原样返回(含 -- 也不折叠,保证老 stem 不变)", () => {
    expect(sanitizeStem("某某_2026-09-12")).toBe("某某_2026-09-12");
    expect(sanitizeStem("a--b_2026")).toBe("a--b_2026");
  });
  it("全是非法字符 → 空串", () => {
    expect(sanitizeStem("🌟🌟")).toBe("");
  });
  it("emoji 被忽略,不留下分隔符", () => {
    expect(sanitizeStem("某某🌟喵")).toBe("某某喵");
    expect(sanitizeStem("某某❤️喵")).toBe("某某喵");
    expect(sanitizeStem("👨‍👩‍👧某某")).toBe("某某");
    expect(sanitizeStem("🇨🇳某某")).toBe("某某");
  });
  it("肤色修饰与 keycap 仍被删除(emoji 正则拆成 alternation 后不能丢这两段)", () => {
    expect(sanitizeStem("👍🏽")).toBe("");
    // keycap = "1" + VS16 + U+20E3:只删组合符,数字本身是合法 stem 字符。
    expect(sanitizeStem("1️⃣")).toBe("1");
  });
  it("名字全是非法字符:不留前导下划线", () => {
    expect(resolveOutputStem({ sessionBase: "🌟🌟_2026-09-12_14-30-05", timeZone: "Asia/Shanghai" })).toBe("2026-09-12");
  });
  it("已合法的名字不做 NFC 改写", () => {
    expect(sanitizeStem("\uF900_2026-09-12")).toBe("\uF900_2026-09-12");
  });
  it("长 emoji 名字:按清洗后长度判断,不误报超长", () => {
    const name = "啊".repeat(30) + "🌟".repeat(20);
    const stem = resolveOutputStem({ sessionBase: `${name}_2026-09-12_14-30-05`, timeZone: "Asia/Shanghai" });
    expect(stem).toBe(`${"啊".repeat(30)}_2026-09-12`);
  });
});

describe("resolveSubmissionTitle", () => {
  const ctx = { sessionBase: "某某🌟.喵_2026-09-12_14-30-05", timeZone: "Asia/Shanghai" };
  it("未配稿件模板:标题保留原始字符,stem 是清洗后的", () => {
    const stem = resolveOutputStem({ ...ctx });
    expect(stem).toBe("某某-喵_2026-09-12");
    expect(resolveSubmissionTitle({ stem, ctx })).toBe("某某🌟.喵_2026-09-12");
  });
  it("稿件模板优先", () => {
    expect(resolveSubmissionTitle({ submissionTemplate: "{name} 回放", stem: "x", ctx })).toBe("某某🌟.喵 回放");
  });
  it("锁定 stem 后改了模板 → 仍用锁定 stem(续跑稳定)", () => {
    expect(resolveSubmissionTitle({ template: "{name}_{date}_{HHmmss}", stem: "某某-喵_2026-09-12", ctx }))
      .toBe("某某-喵_2026-09-12");
  });
  it("合法名字:标题 === stem(行为不变)", () => {
    const c = { sessionBase: "某某_2026-09-12_14-30-05", timeZone: "Asia/Shanghai" };
    const stem = resolveOutputStem({ ...c, template: "{name}_{date}_{HHmmss}" });
    expect(resolveSubmissionTitle({ template: "{name}_{date}_{HHmmss}", stem, ctx: c })).toBe(stem);
  });
});

describe("applyTitleTemplate", () => {
  it("未知 token 原样保留(预览可见)", () => {
    const parts = { name: "a", date: "2026-01-01", hh: "01", mm: "02", ss: "03" };
    expect(applyTitleTemplate("{name}_{foo}", parts)).toBe("a_{foo}");
  });
});

describe("{title} 直播标题", () => {
  const ctx = {
    sessionBase: "某某_2026-09-12_14-30-05",
    liveTitle: "今晚打打王者!!!",
  };

  it("sanitizeLiveTitle: 标点/表情/空白 → '-',折叠去重,限长", () => {
    expect(sanitizeLiveTitle("今晚打打王者!!!")).toBe("今晚打打王者");
    expect(sanitizeLiveTitle("  a   b  ")).toBe("a-b");
    expect(sanitizeLiveTitle("主播😀好帅")).toBe("主播-好帅");
    expect(sanitizeLiveTitle("")).toBe("");
    expect(sanitizeLiveTitle(null)).toBe("");
    expect(sanitizeLiveTitle("x".repeat(60)).length).toBe(40);
  });

  it("文件名侧(stage stem)用清洗后的标题,保持严格字符集", () => {
    // 直播标题含 '!' → 清洗为空,stem 里不出现非法字符,也不产生空片段
    expect(formatUploadTitle("{name}_{title}_{date}", { ...ctx, liveTitle: "!!!" })).toBe("某某__2026-09-12");
    expect(formatUploadTitle("{name}_{title}_{date}", ctx)).toBe("某某_今晚打打王者_2026-09-12");
  });

  it("B 站标题侧更宽松: 允许空格/标点,只截断到 80 字", () => {
    const long = "标点 与 空格 都在 " + "a".repeat(90);
    const out = formatBiliTitle("{name}_{title}_{date}", { ...ctx, liveTitle: long });
    expect(out.startsWith("某某_标点-与-空格-都在")).toBe(true); // 仍走清洗(替换非法字符)
    expect(out.length).toBeLessThanOrEqual(80);
  });

  it("模板不含 {title} 时,两侧渲染一致(不引入行为分叉)", () => {
    const a = formatUploadTitle("{name}_{date}", ctx);
    const b = formatBiliTitle("{name}_{date}", ctx);
    expect(a).toBe(b);
  });

  it("无直播标题时 {title} 渲染为空,不报错", () => {
    const t = formatBiliTitle("{name}_{title}_{date}", { sessionBase: "某某_2026-09-12_14-30-05" });
    expect(t).toBe("某某__2026-09-12");
  });

  it("{title} 是合法占位符(不被判为未知)", () => {
    expect(validateTitleTemplate("{name}_{title}_{date}")).toBeNull();
  });
});

describe("分 P 标题(与稿件名分开)", () => {
  const ctx = { sessionBase: "某某_2026-09-12_14-30-05", liveTitle: "今晚直播" };

  it("formatPartTitle: 未配置模板 → null(不改名,行为不变)", () => {
    expect(formatPartTitle("", ctx)).toBeNull();
    expect(formatPartTitle(undefined, ctx)).toBeNull();
    expect(formatPartTitle("   ", ctx)).toBeNull();
  });

  it("formatPartTitle: {part}/{parts} 渲染", () => {
    expect(formatPartTitle("{name}_P{part}", { ...ctx, partIndex: 2, partTotal: 3 }))
      .toBe("某某_P2");
    expect(formatPartTitle("{name}_{part}of{parts}", { ...ctx, partIndex: 3, partTotal: 3 }))
      .toBe("某某_3of3");
  });

  it("formatPartTitle: 类型后缀自动追加(plain 无 / _danmu / _livechat)", () => {
    expect(formatPartTitle("{name}_{date}", { ...ctx, partIndex: 1, partTotal: 3 }, "plain"))
      .toBe("某某_2026-09-12");
    expect(formatPartTitle("{name}_{date}", { ...ctx, partIndex: 2, partTotal: 3 }, "danmu"))
      .toBe("某某_2026-09-12_danmu");
    expect(formatPartTitle("{name}_{date}", { ...ctx, partIndex: 3, partTotal: 3 }, "livechat"))
      .toBe("某某_2026-09-12_livechat");
    // 与「不配模板」时 stage 默认命名完全一致
    expect(formatPartTitle("{name}_{date}", ctx)).toBe("某某_2026-09-12");
  });

  it("formatPartTitle: 截断时为类型后缀留位,不会切掉 _livechat", () => {
    const longName = "字".repeat(90);
    const out = formatPartTitle("{name}", { sessionBase: `${longName}_2026-09-12_14-30-05`, liveTitle: null }, "livechat")!;
    expect(out.endsWith("_livechat")).toBe(true);
    expect(out.length).toBe(80);
  });

  it("formatPartTitle: 模板已带后缀时不重复追加(幂等)", () => {
    expect(formatPartTitle("{name}_danmu", ctx, "danmu")).toBe("某某_danmu");
    expect(formatPartTitle("{name}_livechat", ctx, "livechat")).toBe("某某_livechat");
  });

  it("partTitleToFilename: 截断时保留类型后缀", () => {
    const out = partTitleToFilename("a".repeat(80) + "_livechat")!;
    expect(out.length).toBe(60);
    expect(out.endsWith("_livechat")).toBe(true);
  });

  it("formatPartTitle: 无分P上下文时 {part}/{parts} 渲染成空", () => {
    expect(formatPartTitle("[{part}/{parts}]{name}", ctx)).toBe("[/]某某");
  });

  it("partTitleToFilename: 清洗成合法文件名,空了返回 null", () => {
    expect(partTitleToFilename("某某 P2")).toBe("某某-P2");
    expect(partTitleToFilename("a/b:c")).toBe("a-b-c");
    expect(partTitleToFilename("!!!")).toBeNull();
    expect(partTitleToFilename("")).toBeNull();
    expect(partTitleToFilename(null)).toBeNull();
  });

  it("resolvePartAliasStem: dedupes after sanitization, not on the raw title", () => {
    const used = new Set<string>();
    expect(resolvePartAliasStem("a/b", 1, used)).toEqual({ stem: "a-b", base: "a-b", renamed: false });
    // Different raw titles that sanitize to the same stem must still get distinct files.
    expect(resolvePartAliasStem("a:b", 2, used)).toEqual({ stem: "a-b-P2", base: "a-b", renamed: true });
    expect(resolvePartAliasStem("a b", 3, used)).toEqual({ stem: "a-b-P3", base: "a-b", renamed: true });
    // A sanitized collision that survives the first fallback keeps advancing, never reuses.
    expect(resolvePartAliasStem("a/b-P2", 2, used)).toEqual({ stem: "a-b-P2-P2", base: "a-b-P2", renamed: true });
  });

  it("resolvePartAliasStem: empty or unsanitizable titles keep the original filename", () => {
    const used = new Set<string>();
    expect(resolvePartAliasStem(null, 1, used)).toBeNull();
    expect(resolvePartAliasStem("", 1, used)).toBeNull();
    expect(resolvePartAliasStem("!!!", 1, used)).toBeNull();
    expect(used.size).toBe(0);
  });

  it("resolvePartAliasStem: collision suffix stays inside the 60-char budget", () => {
    const used = new Set<string>();
    const first = resolvePartAliasStem("a".repeat(70) + "/x", 1, used)!;
    const second = resolvePartAliasStem("a".repeat(70) + ":x", 2, used)!;
    expect(first.stem).toHaveLength(60);
    expect(second.stem.endsWith("-P2")).toBe(true);
    // A later sanitize pass must not trim the collision suffix away.
    expect(partTitleToFilename(second.stem)).toBe(second.stem);
    expect(second.stem.length).toBeLessThanOrEqual(60);
  });

  it("partTitleToFilename: 超长截断且不留尾部分隔符", () => {
    const out = partTitleToFilename("a".repeat(80))!;
    expect(out.length).toBe(60);
  });

  it("{part}/{parts} 是合法占位符;{kind} 已移除", () => {
    expect(validateTitleTemplate("{name}_P{part}")).toBeNull();
    expect(validateTitleTemplate("{name}_{parts}")).toBeNull();
    expect(validateTitleTemplate("{name}_{kind}")).toContain("未知占位符");
  });

  it("validateLooseTitleTemplate: 宽松模板也拒绝已移除的 {kind}", () => {
    expect(validateLooseTitleTemplate("{name}_{date} 直播回放")).toBeNull();
    expect(validateLooseTitleTemplate("{name}_P{part}")).toBeNull();
    expect(validateLooseTitleTemplate("{name}_{kind}")).toContain("未知占位符");
    expect(validateLooseTitleTemplate("{name")).toContain("未闭合");
  });

  it("三者独立:文件名严格、稿件名宽松可含空格标点", () => {
    const ctx = { sessionBase: "某某_2026-09-12_14-30-05" };
    // 文件名规则(stage stem 侧):严格字符集
    expect(formatUploadTitle("{name}_{date}_{HH}-{mm}-{ss}", ctx)).toBe("某某_2026-09-12_14-30-05");
    // 稿件名:可含空格(文件名侧会清洗,这里必须保留)
    expect(formatBiliTitle("{name}_{date} 直播回放", ctx)).toBe("某某_2026-09-12 直播回放");
    expect(formatUploadTitle("{name}_{date} 直播回放", ctx)).toBe("某某_2026-09-12-直播回放");
    // 分P名:可含空格,渲染成宽松标题;类型后缀自动加
    expect(formatPartTitle("P{part} 弹幕版", { ...ctx, partIndex: 2, partTotal: 3 }, "danmu"))
      .toBe("P2 弹幕版_danmu");
  });
});

describe("设置时区口径(issue #155)", () => {
  const prevTZ = process.env.TZ;
  afterEach(() => {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
  });
  // 北京 2026-09-13 01:30:05 = UTC 09-12 17:30:05 = 洛杉矶 09-12 10:30:05
  const ms = Date.parse("2026-09-12T17:30:05Z");

  it("resolveTimeZone: 空/非法 → 北京时间;合法原样", () => {
    expect(resolveTimeZone(undefined)).toBe("Asia/Shanghai");
    expect(resolveTimeZone("  ")).toBe("Asia/Shanghai");
    expect(resolveTimeZone("Not/AZone")).toBe("Asia/Shanghai");
    expect(resolveTimeZone(" America/Los_Angeles ")).toBe("America/Los_Angeles");
  });

  it("processTimeZone: 只看 process.env.TZ,未设 → 北京(不回落宿主机本地时区)", () => {
    delete process.env.TZ;
    expect(processTimeZone()).toBe("Asia/Shanghai");
    process.env.TZ = "America/Los_Angeles";
    expect(processTimeZone()).toBe("America/Los_Angeles");
  });

  it("进程时区为美西、未显式传 timeZone:标题日期仍是北京日期(次日凌晨场次)", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(formatUploadTitle("{name}_{date}", { sessionBase: "某某", startMs: ms })).toBe("某某_2026-09-13");
    expect(formatBiliTitle("{name}_{date}_{HHmm}", { sessionBase: "某某", startMs: ms })).toBe("某某_2026-09-13_0130");
  });

  it("北京晚间场次(美西同日白天):北京日期", () => {
    process.env.TZ = "America/Los_Angeles";
    const evening = Date.parse("2026-09-12T14:00:00Z"); // 北京 22:00 / 洛杉矶 07:00
    expect(formatUploadTitle("{name}_{date}", { sessionBase: "某某", startMs: evening })).toBe("某某_2026-09-12");
  });

  it("已锁定 outputStem 不受时区影响(向后兼容)", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(resolveOutputStem({ sessionBase: "某某", startMs: ms, existingStem: "某某_2026-09-12" })).toBe("某某_2026-09-12");
  });
});

describe("epochFromZonedParts(zonedStamp 的逆)", () => {
  it("北京墙钟 → epoch;与宿主机本地时区无关", () => {
    expect(epochFromZonedParts(2026, 9, 13, 1, 30, 5, "Asia/Shanghai")).toBe(Date.parse("2026-09-12T17:30:05Z"));
    expect(epochFromZonedParts(2026, 9, 12, 10, 30, 5, "America/Los_Angeles")).toBe(Date.parse("2026-09-12T17:30:05Z"));
  });
  it("与 zonedStamp 互逆(含跨日 / 夏令时一侧)", () => {
    for (const tz of ["Asia/Shanghai", "America/Los_Angeles", "Europe/London"]) {
      for (const iso of ["2026-01-15T03:04:05Z", "2026-07-01T23:59:59Z", "2026-03-08T10:00:00Z"]) {
        const ms = Date.parse(iso);
        const z = zonedStamp(ms, tz);
        const [y, mo, d] = z.date.split("-").map(Number);
        expect(epochFromZonedParts(y!, mo!, d!, Number(z.hh), Number(z.mm), Number(z.ss), tz)).toBe(ms);
      }
    }
  });
});
