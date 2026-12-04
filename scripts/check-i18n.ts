/**
 * check-i18n.ts — 前端文案完整性检查(web 没有 vitest,这是它的替代守门人)。
 *
 * 为什么需要:`t("settings.saving")` 这种**引用不存在的 key** 不会报错、不会崩,
 * 而是把 key 名原样渲染给用户 —— 属于最难靠肉眼发现的静默缺陷(T15 就漏过一次)。
 * 本脚本做两件事:
 *   1. 代码里所有字面量 t("...") 的 key 必须存在于词典(中英各查一遍);
 *   2. 中英键集必须对称(否则切语言会出现 key 名)。
 * 用法:pnpm exec tsx scripts/check-i18n.ts   (在仓库根跑;退出码非 0 = 有问题)
 *
 * 词典直接从 packages/web/src/lib/i18n-dict.ts import(纯数据、不 import React),
 * 不再对源码文本做 eval/Function 求值。
 *
 * 局限:动态拼接的 key(如 t(`x.${y}`))与复数 _one/_other 已按规则兼容,
 * 但「定义但未被引用」那栏会因动态拼接误报 —— 只作参考,不作失败判据。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, join as pjoin } from "node:path";
import { fileURLToPath } from "node:url";
import { DICT } from "../packages/web/src/lib/i18n-dict.js";

const WEB = pjoin(dirname(fileURLToPath(import.meta.url)), "..", "packages", "web", "src");
// 带路径的扁平化(保留完整嵌套路径)
function flat(o: Record<string, unknown>, p = ""): Set<string> { const out = new Set<string>();
  for (const [k, v] of Object.entries(o)) { const key = p ? p + "." + k : k;
    if (v && typeof v === "object") { for (const x of flat(v as Record<string, unknown>, key)) out.add(x); } else out.add(key); }
  return out; }
const zh = flat(DICT.zh), en = flat(DICT.en);
const base = (k: string): string => k.replace(/_(one|other|zero|few|many|two)$/, "");
const known = new Set([...zh, ...en].flatMap(k => [k, base(k)]));
const files: string[] = [];
(function walk(d: string) { for (const f of readdirSync(d)) { const p = join(d, f);
  if (statSync(p).isDirectory()) walk(p);
  else if (/\.tsx?$/.test(p) && !p.endsWith("i18n.tsx") && !p.endsWith("i18n-dict.ts")) files.push(p); } })(WEB);
const missing = new Map<string, string[]>();
// 实验性功能注册表(core/src/experimental.ts)里的 *Key 字面量也是 i18n key(徽标组件动态 t(f.nameKey)),单独核对。
const expSrc = readFileSync(pjoin(WEB, "..", "..", "core", "src", "experimental.ts"), "utf-8");
for (const mm of expSrc.matchAll(/\b\w+Key:\s*"([^"]+)"/g))
  if (!known.has(mm[1]!)) { if (!missing.has(mm[1]!)) missing.set(mm[1]!, []); missing.get(mm[1]!)!.push("core/src/experimental.ts"); }
// Phase labels are stored in an object literal, not as queueText calls; keep them guarded explicitly.
const PHASE_LABEL_KEYS = ["queue.nodeUpload.partChain"];
for (const key of PHASE_LABEL_KEYS) if (!known.has(key)) missing.set(key, ["packages/web/src/lib/queue-chain.ts"]);
const KEY_CALL_RES = [
  /\bt\(\s*"([^"]+)"\s*[,)]/g,
  // queueText(t, "key", fallback) is the fallback-aware wrapper introduced for queue display.
  /\bqueueText\(\s*t\s*,\s*"([^"]+)"\s*[,)]/g,
];
for (const f of files) {
  const text = readFileSync(f, "utf-8");
  for (const re of KEY_CALL_RES) for (const mm of text.matchAll(re)) {
    const key = mm[1]!;
    if (!known.has(key)) { if (!missing.has(key)) missing.set(key, []); missing.get(key)!.push(f); }
  }
}
for (const k of ["experimental.badge","experimental.riskPrefix","experimental.defaultPrefix","experimental.defaultOff","experimental.defaultOn","experimental.truthNote","experimental.graduationPrefix","experimental.trackingPrefix"]) if (!known.has(k)) missing.set(k, ["ExperimentalBadge.tsx"]);
console.log("检查文件数:", files.length, "| key 总数:", zh.size);
const onlyZh2 = [...zh].filter(k => !en.has(k) && !en.has(base(k)));
const onlyEn2 = [...en].filter(k => !zh.has(k) && !zh.has(base(k)));
if (!missing.size) console.log("✅ 代码引用的 key 全部存在");
else for (const [k, fs] of missing) console.log("❌ 缺失:", k, "←", [...new Set(fs)].join(", "));
// 顺带列出 i18n 里定义但**从未被引用**的 key(死文案),供清理参考。
// 先算完再判退出码:原实现在 process.exit 之后才统计,那段永远不执行。
const used = new Set<string>();
for (const f of files) {
  const text = readFileSync(f, "utf-8");
  for (const re of KEY_CALL_RES) for (const mm of text.matchAll(re)) used.add(mm[1]!);
}
const dead = [...zh].filter(k => !used.has(k) && !used.has(base(k)) && !k.endsWith("_one") && !k.endsWith("_other"));
console.log("定义但未被 t(\"...\") 直接引用:", dead.length, "(含动态拼接的会误报)");
if (onlyZh2.length || onlyEn2.length) {
  console.log("❌ 中英不对称:", { onlyZh: onlyZh2, onlyEn: onlyEn2 });
  process.exit(1);
}
process.exit(missing.size ? 1 : 0);
