/**
 * 架构分层守护(零依赖,替代 eslint no-restricted-imports —— 本项目无 eslint 工具链)。
 *
 * 扫 packages/*\/package.json 的 @drec/* 依赖图,断言依赖只能「向下」:每个包的 rank
 * 必须严格大于它依赖的任何包。新增包若未在 RANKS 登记 → 失败,强制为它显式定层(避免
 * 悄悄引入跨层耦合)。这守护的是 cli/app → manager → 插件 → 平台 core/base → core 的单向分层。
 *
 * 分层(rank 越小越底层,只能被更高层依赖):
 *   0 基础叶子:契约 core / 后处理 post-process / ffmpeg 附加
 *   1 平台共享层:通用录制器 + ffmpeg/mesio 引擎 record-engine
 *   1.5 平台 core:douyin-live / bilibili-live(实现 Platform)
 *   3 编排:manager(会话生命周期)
 *   4 有状态应用:app(db + 任务调度 + web)
 *   5 入口:cli(组装全部 + 注册插件)
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const PKG_DIR = join(import.meta.dirname, "..", "..", "packages");

/** 每个 @drec/* 包的层级。新增包必须在此登记(否则测试失败,逼你想清楚它属哪层)。 */
const RANKS: Record<string, number> = {
  // 0 基础叶子(纯契约 / 后处理 / ffmpeg 附加)
  "@drec/core": 0,
  // 0.5 可观测性:logs + notification 实现(端口在 core;被 app/cli 依赖,manager/orchestrator 不依赖)
  "@drec/observability": 0.5,
  // 0.5 上传目标通用驱动(plans/049):只依赖 core 契约与纯函数;被 orchestrator/app 注入使用,
  //      不反向依赖任何具体目标包(bilibili-upload 也在 0.5,只由 cli 注册)。
  "@drec/upload-runtime": 0.5,
  // 0.5:B 站上传目标实现(包装既有 biliup 链;依赖 core + processors 0.4;cli 注册,orchestrator/app 不 import)
  "@drec/bilibili-upload": 0.5,
  // 0.1:B 站 HTTP 助手(登录态解析 + 合集关联)。不依赖任何 workspace 包,故 0 落盘(0.35)
  //     与上传目标(0.5)都能用它,而不必把对方的层拉上来。
  "@drec/bilibili-api": 0.1,
  // 0.2:依赖 core 的会话基名(issue #50);被 processors/app/orchestrator/cli 依赖
  "@drec/post-process": 0.2,
  // 0.3:每节点持久任务表 + 租约执行循环(依赖 core + node:sqlite;被 app/cli 依赖,不依赖 observability)
  "@drec/proc-queue": 0.3,
  // 0.35:0 落盘流式直传(依赖 core + post-process 两个 L0 叶子;被 processors re-export、app/cli 直接依赖)。
  //       **不能**依赖 processors(它 re-export 本包)—— 反向会让"动 0 落盘"能碰到录制主干。
  "@drec/zero-upload": 0.35,
  // 0.4:后处理处理器实现(依赖 core + post-process;被 app/cli 依赖;proc-queue 不依赖它,只经 core 注册表找处理器)
  "@drec/processors": 0.4,
  "@drec/ffmpeg-recorder-extra": 0,
  // 1 共享层:通用录制器 + ffmpeg/mesio 引擎策略(record-engine)
  "@drec/record-engine": 1,
  // 1.5 平台 core(实现 Platform 契约 + connectDanmu)。弹幕 WS 基类是 douyin-live
  //     自己的(ListenerDanmuSource),弹幕 XML 写入已下沉至 manager。
  "@drec/douyin-live": 1.5,
  "@drec/bilibili-live": 1.5,
  "@drec/kuaishou-live": 1.5,
  // 3 编排 → 4 应用 → 5 入口
  "@drec/manager": 3,
  "@drec/app": 4,
  "@drec/orchestrator": 4.5,
  "@drec/cli": 5,
  // 4.75 hub assembly seam (plans/045 P1-3 / audit group C): web-facing state accessors
  //        and hub action proxies; depends on app(4)/orchestrator(4.5), imported by cli(5).
  //        Must never import cli (that would be an upward dependency).
  "@drec/hub-compose": 4.75,
};

interface PkgInfo {
  name: string;
  drecDeps: string[];
}

function loadPackages(): PkgInfo[] {
  const out: PkgInfo[] = [];
  for (const p of readdirSync(PKG_DIR)) {
    const pj = join(PKG_DIR, p, "package.json");
    if (!existsSync(pj)) continue;
    const j = JSON.parse(readFileSync(pj, "utf-8")) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    if (!j.name?.startsWith("@drec/")) continue; // 跳过前端等非 @drec 包
    const drecDeps = Object.keys(j.dependencies ?? {}).filter((d) => d.startsWith("@drec/"));
    out.push({ name: j.name, drecDeps });
  }
  return out;
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkTs(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

describe("架构分层(依赖只能向下)", () => {
  const pkgs = loadPackages();

  it("每个 @drec/* 包都在 RANKS 登记了层级 | 没有向上/同层依赖(dep 的 rank 必须严格小于依赖方)", async () => {
  await (() => {
    const unranked = pkgs.map((p) => p.name).filter((n) => RANKS[n] === undefined);
    expect(unranked, `新增包未定层,请在 test/arch/layering.test.ts 的 RANKS 登记: ${unranked.join(", ")}`).toEqual([]);
  })();
  await (() => {
    const violations: string[] = [];
    for (const p of pkgs) {
      const myRank = RANKS[p.name];
      if (myRank === undefined) continue; // 上一条已断言
      for (const dep of p.drecDeps) {
        const depRank = RANKS[dep];
        if (depRank === undefined) continue;
        if (depRank >= myRank) {
          violations.push(`${p.name}(L${myRank}) → ${dep}(L${depRank}) 违反向下依赖`);
        }
      }
    }
    expect(violations, `分层违规:\n  ${violations.join("\n  ")}`).toEqual([]);
  })();
}, 10000);

  it("AGENTS.md 目录树里列的包都必须真实存在(防幽灵条目) | README 里的包数量与 packages/ 实际数量一致(数字不靠人记)", async () => {
  await (() => {
    const doc = readFileSync(join(PKG_DIR, "..", "AGENTS.md"), "utf8");
    const tree = doc.match(/```[\s\S]*?```/g)?.find((b) => b.includes("├──"));
    expect(tree, "AGENTS.md 缺少包目录树代码块").toBeDefined();
    const listed = [...tree!.matchAll(/[├└]──\s+([\w-]+)\//g)].map((m) => m[1]!);
    expect(listed.length).toBeGreaterThan(10);
    const ghosts = listed.filter((n) => !existsSync(join(PKG_DIR, n)));
    expect(ghosts, `AGENTS.md 列了不存在的包: ${ghosts.join(", ")}`).toEqual([]);
  })();
  await (() => {
    const doc = readFileSync(join(PKG_DIR, "..", "README.md"), "utf8");
    const counts = [...doc.matchAll(/packages\/?`?\s*(?:共\s*)?(\d+)\s*个子包/g)].map((m) => Number(m[1]));
    expect(counts.length, "README 里找不到 packages/ 子包数量声明").toBeGreaterThanOrEqual(2);
    // 口径 = 仓库里的子包总数（含 `web` 前端；pnpm workspace 将它排除在外）。
    const total = readdirSync(PKG_DIR).filter((d) => existsSync(join(PKG_DIR, d, "package.json"))).length;
    const wrong = counts.filter((n) => n !== total);
    expect(wrong, `README 包数量与仓库不一致(实际 ${total}): ${wrong.join(", ")}`).toEqual([]);
  })();
}, 10000);

  it("源码 import 也只能向下(不经依赖声明也能抓) | core 是纯契约层,不依赖任何 @drec 包", async () => {
  await (() => {
    const violations: string[] = [];
    for (const p of pkgs) {
      const myRank = RANKS[p.name];
      if (myRank === undefined) continue;
      const dir = join(PKG_DIR, p.name.slice("@drec/".length), "src");
      if (!existsSync(dir)) continue;
      for (const file of walkTs(dir)) {
        const text = readFileSync(file, "utf-8");
        for (const m of text.matchAll(/(?:from\s+"|import\(\s*"|import\s+")(@drec\/[\w-]+)"/g)) {
          const dep = m[1]!;
          const depRank = RANKS[dep];
          if (depRank === undefined) {
            violations.push(`${file}: 引用了未登记层级的 ${dep}`);
            continue;
          }
          if (depRank >= myRank) {
            violations.push(`${file}: ${p.name}(L${myRank}) → ${dep}(L${depRank}) 违反向下依赖`);
          }
        }
      }
    }
    expect(violations, `源码 import 分层违规:\n  ${violations.join("\n  ")}`).toEqual([]);
  })();
  await (() => {
    const core = pkgs.find((p) => p.name === "@drec/core");
    expect(core?.drecDeps ?? []).toEqual([]);
  })();
}, 10000);
});
