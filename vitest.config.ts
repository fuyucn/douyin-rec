import { defineConfig } from "vitest/config";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

// Keep issue #756 / the repo budget bounded: one worker on low-core hosts, at most two
// elsewhere. Each fork also gets an explicit V8 heap budget instead of the 1 GiB default.
const VITEST_MAX_OLD_SPACE_MB = 512;
export function vitestWorkerLimit(cpuCount: number): number {
  return Math.min(2, Math.max(cpuCount - 1, 1));
}

// node:sqlite is a Node 24 builtin. module.builtinModules / isBuiltin only
// recognise it WITH the "node:" prefix ("sqlite" alone is not a builtin). Vite
// 5.4 strips the prefix before its builtin check, misses, and then tries to
// resolve a real "sqlite" package → "Failed to load url sqlite". We intercept
// the import in a load hook and hand back a thin ESM shim that re-exports the
// builtin via createRequire, so the transform pipeline never tries to resolve
// the bare "sqlite" id.
const SHIM_ID = "\0node-sqlite-shim";

function nodeSqliteShim() {
  return {
    name: "node-sqlite-shim",
    enforce: "pre" as const,
    resolveId(id: string) {
      if (id === "node:sqlite" || id === "sqlite") return SHIM_ID;
      return null;
    },
    load(id: string) {
      if (id === SHIM_ID) {
        return [
          "import { createRequire } from 'node:module';",
          "const require = createRequire(import.meta.url);",
          "const m = require('node:sqlite');",
          "export const DatabaseSync = m.DatabaseSync;",
          "export const StatementSync = m.StatementSync;",
          "export const constants = m.constants;",
          "export default m;",
        ].join("\n");
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [nodeSqliteShim()],
  // 测试就近(co-located,纯包):packages/**/*.test.ts 挨着源码;集成/元测试(假平台 setup、
  // arch 分层、app/session 等)仍在 test/。排除 web(自带 vite)与产物目录。
  test: {
    include: ["test/**/*.test.ts", "packages/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "packages/web/**"],
    setupFiles: ["./test/setup.ts"],
    pool: "forks",
    minWorkers: 1,
    maxWorkers: vitestWorkerLimit(availableParallelism()),
    isolate: true,
    poolOptions: {
      forks: {
        execArgv: [
          `--max-old-space-size=${VITEST_MAX_OLD_SPACE_MB}`,
          "--max-semi-space-size=16",
        ],
      },
    },
  },
  // workspace 包别名(随 packages/ 增长在此登记,让 vitest 解析 @drec/*)。
  resolve: {
    alias: {
      "@drec/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@drec/observability": fileURLToPath(new URL("./packages/observability/src/index.ts", import.meta.url)),
      "@drec/notify-context": fileURLToPath(new URL("./packages/core/src/notify-context.ts", import.meta.url)),
      "@drec/manager": fileURLToPath(new URL("./packages/manager/src/index.ts", import.meta.url)),
      "@drec/proc-queue": fileURLToPath(new URL("./packages/proc-queue/src/index.ts", import.meta.url)),
      "@drec/processors": fileURLToPath(new URL("./packages/processors/src/index.ts", import.meta.url)),
      // 0 落盘直传(独立包,见 packages/zero-upload)。必须早于 processors 解析:
      // processors 的入口 re-export 它,别名顺序不影响结果但指明了归属。
      "@drec/zero-upload": fileURLToPath(new URL("./packages/zero-upload/src/index.ts", import.meta.url)),
      "@drec/post-process": fileURLToPath(new URL("./packages/post-process/src/index.ts", import.meta.url)),
      // 上传目标通用驱动(plans/049):阶段 0 只有接口,没有任何生产路径 import 它。
      "@drec/upload-runtime": fileURLToPath(new URL("./packages/upload-runtime/src/index.ts", import.meta.url)),
      "@drec/bilibili-upload": fileURLToPath(new URL("./packages/bilibili-upload/src/index.ts", import.meta.url)),
      "@drec/bilibili-api": fileURLToPath(new URL("./packages/bilibili-api/src/index.ts", import.meta.url)),
      "@drec/douyin-live": fileURLToPath(new URL("./packages/douyin-live/src/index.ts", import.meta.url)),
      "@drec/record-engine": fileURLToPath(new URL("./packages/record-engine/src/index.ts", import.meta.url)),
      "@drec/ffmpeg-recorder-extra": fileURLToPath(new URL("./packages/ffmpeg-recorder-extra/src/index.ts", import.meta.url)),
      "@drec/orchestrator": fileURLToPath(new URL("./packages/orchestrator/src/index.ts", import.meta.url)),
      // web 表单规则经此 alias 复用 core 纯判定(与 packages/web/vite.config.ts 同名同目标)。
      "@drec/rolling-policy": fileURLToPath(new URL("./packages/core/src/rolling-policy.ts", import.meta.url)),
      "@drec/zero-disk-policy": fileURLToPath(new URL("./packages/core/src/zero-disk-policy.ts", import.meta.url)),
      "@drec/hub-ledger-contract": fileURLToPath(new URL("./packages/core/src/hub-ledger-contract.ts", import.meta.url)),
      "@drec/output-format": fileURLToPath(new URL("./packages/core/src/output-format.ts", import.meta.url)),
    },
  },
});
