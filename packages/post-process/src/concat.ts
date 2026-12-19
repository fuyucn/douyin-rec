// ts/src/core/post/concat.ts
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { isAtomicTempName, isLivePumpPartName, segmentIndexOf, sessionBaseOf, stampedSessionBaseOf } from "@drec/core";
import { runFfmpeg } from "./ffmpeg.js";
import { runFfmpegAtomic } from "./artifact.js";

/**
 * 从视频分段文件名取会话基名(剥分段后缀 + 容器后缀);规则见 core `sessionBaseOf`。
 * 容器 .ts(ffmpeg/DLR/biliLive)与 .flv(mesio)均认。
 */
export function sessionBase(tsName: string): string {
  return sessionBaseOf(tsName);
}

/** 取 .xml 文件名的会话基名(剥分段后缀 + .xml),与 sessionBase 同规则。 */
export function xmlSessionBase(xmlName: string): string {
  return sessionBaseOf(xmlName);
}

/** 按段号数字排序（非字典序）；无段号的文件（单 {base}.ts）排最前。 */
export function sortSegments(files: string[]): string[] {
  return [...files].sort((a, b) => segmentIndexOf(a) - segmentIndexOf(b));
}

export interface SessionGroup {
  /** 分段 .ts，已按段号排序。 */
  ts: string[];
  /** 单一会话级 {base}.xml（biliLive / 合并产物），无则 null。 */
  xml: string | null;
  /** DLR/VPS per-segment xml（{base}_NNN.xml），已按段号排序与 ts 对齐；无则空数组。 */
  segmentXmls: string[];
}

export function groupSessionsInDir(dir: string, files: string[] = readdirSync(dir)): Record<string, SessionGroup> {
  const legacyFormats = new Map<string, string>();
  for (const file of files) {
    const name = basename(file);
    if (!name.endsWith(".session.json")) continue;
    try {
      const metadata = JSON.parse(readFileSync(join(dir, name), "utf8")) as { nodeFormat?: unknown };
      if (metadata.nodeFormat === "mp4" || metadata.nodeFormat === "mkv") {
        legacyFormats.set(name.slice(0, -".session.json".length), metadata.nodeFormat);
      }
    } catch {
      continue;
    }
  }
  return groupSessions(files, legacyFormats);
}

/** 切分产物判定不用正则(session-name-guard 禁止在 core 之外写分段序号正则):stem 末尾 `_part` + 纯数字。 */
export function isSplitPartName(f: string): boolean {
  const stem = f.slice(0, f.lastIndexOf("."));
  const i = stem.lastIndexOf("_part");
  const tail = stem.slice(i + 5);
  return i >= 0 && tail.length > 0 && [...tail].every((c) => c >= "0" && c <= "9");
}

/**
 * 文件名列表 → { base: SessionGroup }，ts/segmentXmls 已按段号排序。
 *
 * 同时填充两种弹幕来源（向后兼容）：
 *   - `xml`: 会话级单文件 {base}.xml（biliLive 或合并产物）
 *   - `segmentXmls`: DLR/VPS per-segment {base}_NNN.xml，与 ts[i] 一一对齐
 * 两者按各自规律就地填充；调用方按需选用（多段烧录优先 segmentXmls）。
 */
export function groupSessions(files: string[], legacyFormats: ReadonlyMap<string, string> = new Map()): Record<string, SessionGroup> {
  const out: Record<string, SessionGroup> = {};
  const ensure = (b: string): SessionGroup => (out[b] ??= { ts: [], xml: null, segmentXmls: [] });

  // Processed artifacts must never become recording sources during replay or cleanup.
  const NATIVE = /\.(ts|flv)$/i;
  for (const f of files) {
    // 原子落盘临时名(`.x.part.ts` 等,崩溃残留)不是分段:原生容器也不例外。
    if (isAtomicTempName(f)) continue;
    // Live-pump temporary parts (`*.live.ts`) are owned by the pump, never hub sources.
    if (isLivePumpPartName(f)) continue;
    if (NATIVE.test(f)) {
      ensure(sessionBase(f)).ts.push(f);
      continue;
    }
    const base = sessionBase(f);
    const format = legacyFormats.get(base);
    if (format && !isSplitPartName(f) && f.toLowerCase().endsWith(`.${format}`) && stampedSessionBaseOf(basename(f)) === base) {
      ensure(base).ts.push(f);
    }
  }

  // Second pass: associate .xml files
  //   - {base}.xml （无段号后缀）→ 会话级 xml
  //   - {base}_NNN.xml / -PARTNNN.xml → per-segment segmentXmls
  for (const f of files) {
    if (!/\.xml$/i.test(f)) continue;
    const seg = segmentIndexOf(f);
    if (seg < 0) {
      // 会话级：basename 去掉 .xml 即为 base
      const b = basename(f).replace(/\.xml$/i, "");
      if (out[b]) out[b].xml = f;
    } else {
      const b = xmlSessionBase(f);
      if (out[b]) out[b].segmentXmls.push(f);
    }
  }

  // Sort each session's ts + segmentXmls array by segment index
  for (const b of Object.keys(out)) {
    out[b].ts = sortSegments(out[b].ts);
    out[b].segmentXmls.sort((a, c) => segmentIndexOf(a) - segmentIndexOf(c));
  }

  return out;
}

/**
 * 合并一组分段 .ts 文件 → outMp4（同会话 -c copy 无损）。
 * 写 concat 列表到临时目录，完成后清理。
 */
export async function mergeSession(
  tsFilesAbs: string[],
  outMp4: string,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "concat_"));
  const list = join(dir, "list.txt");
  try {
    // 先把每段规范化为「单视频(v:0)+单音频(a:0?)」、统一流顺序,再 concat。
    // 抖音 .ts 有时含双 program、且段间流顺序不一致(段A 视频在前、段B 音频在前)→
    // 直接 concat -c copy 会在段边界报「Invalid data found when processing input」。
    // 规范化是 -c copy(无损,只丢弃冗余的第二路流),统一布局后同参数(h264/aac)可安全拷贝拼接。
    // a:0? 的 `?` = 该段无音频时跳过而非报错。
    const normalized: string[] = [];
    for (let i = 0; i < tsFilesAbs.length; i++) {
      const seg = join(dir, `seg${i}.ts`);
      await runFfmpeg([
        "-y",
        "-i", resolve(tsFilesAbs[i]),
        "-map", "0:v:0",
        "-map", "0:a:0?",
        "-c", "copy",
        "-f", "mpegts",
        seg,
      ]);
      normalized.push(seg);
    }
    writeFileSync(
      list,
      normalized.map((p) => `file '${p}'`).join("\n") + "\n",
      "utf-8",
    );
    // 拼好的成品走原子收尾(`.part` → rename):被强杀时不会留下「最终名存在但没写完」的成品,
    // 否则下游会把它当已完成产物复用/上传(见 artifact.ts 注释)。
    await runFfmpegAtomic([
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", list,
      "-c", "copy",
      "-movflags", "+faststart",
      outMp4,
    ], outMp4);   // faststart 收尾静默由 runFfmpeg 的 CPU 探针兜住
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
