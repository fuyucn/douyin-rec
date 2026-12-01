/**
 * 跨场景共用断言(E2E 脚手架):每个「收口为 done」的场景都必须满足的不变量。
 * 场景特有的期望(分 P 数、BV 来源等)由调用方传入。
 */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { expect } from "vitest";
import { ALLOWED_TRANSITIONS, type JobState } from "../../../packages/orchestrator/src/ledger.js";
import { ANCHOR, type Scenario } from "./scenario.js";
import { UPLOAD_FINALIZATION_HOLD } from "../../../packages/orchestrator/src/upload-finalization.js";

/** 状态流转序列里每一步都必须是台账允许的转换(不依赖 console.warn 是否被吞)。 */
export function expectLegalTrail(s: Scenario, key: string): void {
  const trail = s.stateTrail(key) as JobState[];
  for (let i = 1; i < trail.length; i++) {
    const from = trail[i - 1]!, to = trail[i]!;
    expect(ALLOWED_TRANSITIONS[from], `非法转换 ${from} → ${to}(完整轨迹 ${trail.join("→")})`).toContain(to);
  }
}

/** 节点源里的弹幕 xml 与 session.json 必须保留(不可再生,AGENTS.md 硬约束)。 */
export function expectSourceSidecarsKept(s: Scenario): void {
  for (const sess of s.sessions) {
    expect(existsSync(sess.xmlPath), `源 xml 被删: ${sess.xmlPath}`).toBe(true);
    expect(existsSync(sess.sessionJson), `session.json 被删: ${sess.sessionJson}`).toBe(true);
  }
}

export interface DoneExpect {
  /** 稿件应有的分 P 文件名(顺序敏感)。给数字则只校验个数。 */
  parts: string[] | number;
  /** 默认 true:清理后 stage 无残留(job.log 除外)。 */
  stageClean?: boolean;
}

/** 通用「健康收口」断言:台账、无拒绝、不重复建稿、分 P 对得上、元数据口径、文件保留。 */
export function expectHealthyDone(s: Scenario, key: string, e: DoneExpect): void {
  const job = s.ledger.get(key);
  expect(job?.state, `终态应为 done,实际 ${job?.state} error=${job?.error}`).toBe("done");
  expect(s.stateTrail(key)[0]).toBe("pending");
  expect(s.stateTrail(key).at(-1)).toBe("done");
  expectLegalTrail(s, key);
  expect(s.ledgerRejections(), "出现意外的 [ledger] 拒绝").toEqual([]);
  // 不重复建稿 + 分 P 数/名与预期一致。
  expect(s.fake.draftCount, "稿件数").toBe(1);
  const a = s.fake.onlyArchive;
  expect(job?.bv).toBe(a.bv);
  if (typeof e.parts === "number") expect(a.parts.length, `分P ${a.parts.join(",")}`).toBe(e.parts);
  else expect(a.parts).toEqual(e.parts);
  // 硬标准:关水印 + 默认仅自己可见(append 同口径不会翻回去:稿件级标志取 P1 建稿 argv)。
  expect(a.watermarkOff).toBe(true);
  expect(a.onlySelf).toBe(true);
  // 追加调用的 argv 同样必须带关水印 + 仅自己可见(append 会重提交元数据,漏带会把整稿翻回带水印/公开)。
  for (const c of s.fake.calls.filter((x) => x.op === "append")) {
    expect(c.argv, `append 缺关水印: ${c.argv.join(" ")}`).toContain('{"watermark":{"state":0}}');
    const i = c.argv.indexOf("--is-only-self");
    expect(i >= 0 && c.argv[i + 1] === "1", `append 缺仅自己可见: ${c.argv.join(" ")}`).toBe(true);
  }
  expectSourceSidecarsKept(s);
  if (e.stageClean !== false) expect(s.stageResidue(), "stage 残留").toEqual([]);
}

export function expectSubmittedHeld(s: Scenario, key: string, e: Pick<DoneExpect, "parts">): void {
  expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD,
    failureClass: null, nextAttemptAt: null, retryDeferredAt: null });
  expect(s.stateTrail(key)[0]).toBe("pending");
  expect(s.stateTrail(key).at(-1)).toBe("needs_manual");
  expectLegalTrail(s, key);
  expect(s.ledgerRejections()).toEqual([]);
  expect(s.fake.draftCount).toBe(1);
  const archive = s.fake.onlyArchive;
  expect(s.ledger.get(key)?.bv).toBe(archive.bv);
  if (typeof e.parts === "number") expect(archive.parts).toHaveLength(e.parts);
  else expect(archive.parts).toEqual(e.parts);
  expect(archive.watermarkOff).toBe(true);
  expect(archive.onlySelf).toBe(true);
  for (const call of s.fake.calls.filter((item) => item.op === "append")) {
    expect(call.argv).toContain('{"watermark":{"state":0}}');
    const visibility = call.argv.indexOf("--is-only-self");
    expect(visibility).toBeGreaterThanOrEqual(0);
    expect(call.argv[visibility + 1]).toBe("1");
  }
  expectSourceSidecarsKept(s);
  for (const session of s.sessions) for (const source of session.tsFiles) expect(existsSync(source), source).toBe(true);
  const retained = s.stageResidue();
  for (const part of archive.parts) expect(retained.map((file) => basename(file))).toContain(part);
  for (const call of s.fake.calls) for (const file of (call.argv ?? []).filter((arg): arg is string => typeof arg === "string" && arg.endsWith(".mp4"))) {
    expect(existsSync(file), file).toBe(true);
  }
  expect(retained.some((file) => existsSync(join(s.stageDir, file)))).toBe(true);
  expect(s.notifications.filter((event) => event.kind === "uploadDone")).toEqual([]);
  expect(s.notifications.filter((event) => event.kind === "error" && event.stage === "finalization" && event.ctx?.streamKey === key))
    .toHaveLength(1);
}

export { ANCHOR };
