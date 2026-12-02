# 062 — 跨层去重与同行为测试合并（issue #762）

## Goal

在不删除真实行为回归、不新增 skip、不修改发现规则、不缩短 timeout 的前提下，减少默认测试套件的报告用例数。目标区间是用户选定的 22–29%（约 1,500–2,000 个），覆盖率和关键安全回归不能下降。

## Why

6,951 个报告用例里，跨层重复的实际比例远低于预期。逐文件比对上传、编排、app、web/core 四组后，能引用“同输入/同结果”保留权威的只有 11 个；其中 8 个不属于安全回归，已删除。其余数量来自同一行为在多个输入/断言组里的拆分，单靠删重复达不到目标。因此采用两种保留断言的合并方式：

1. `it.each` 表驱动用例合并为一个循环，所有行和断言仍执行；
2. 无 `beforeEach`/`afterEach` 的文件里，相邻且各自独立的两个 `it` 合并为一个 `it`，两个函数体都保留。

合并只影响失败定位粒度：一个用例失败后，同组后续行/测试不再执行；绿色运行的覆盖不变。

## Changes

### 1. 真正重复（8 个）

| 文件 | 删除 | 保留权威 |
|---|---|---|
| `test/upload/biliup.test.ts` | `buildUploadArgs：显式线路加 --line` | `packages/bilibili-upload/src/biliup-target.test.ts` 的同参数 argv golden |
| `test/upload/biliup-append.test.ts` | `buildAppendArgs 显式线路加 --line` | 同上，append golden |
| `test/app/h974-task-rolling-roundtrip.test.ts` | 4 个 `stored rollingQueueMode typo/blank` 行 | `test/app/rolling-queue-mode.test.ts` strict parse |
| `test/app/timezone-from-db.test.ts` | `库不存在 + 继承了有效 TZ → 保留` | `packages/app/src/timezone.test.ts` 同行为 |
| `test/web/room-form-rules.test.ts` | `有规则 + 2 个节点 → 锁` | `packages/core/src/rolling-policy.test.ts` 多节点矩阵 |

上传层的关水印、仅自己可见、`--submit`、限流/未知/不重试、凭证行为全部保留；`.xml`/`.ass` 保源、恢复/租约/持久证据/防重复上传回归全部保留。

### 2. 表驱动合并（341 个 `it.each`，103 个文件）

每个 `it.each(cases)(title, fn)` 变成单个 `it` 内的 `for` 循环：

- 每行仍用原来的参数调用原回调；
- 每行断言不变；
- 失败信息带 `[case N]` 与原始行号；
- 回调参数用 `apply` 传递，避免丢上下文类型。

第一轮全量出现 65 个失败（28 个文件），根因是合并后 `beforeEach`/临时目录/模块级假对象只初始化一次，行与行之间共享状态。这 28 个文件已整体回退；只保留通过且行为独立的 75 个文件。跳过 `describe.skipIf` 的真实 ffmpeg 文件，避免把 42 个既有 skip 合并掉。

### 3. 相邻独立测试合并（940 对，194 个文件）

只处理没有 `beforeEach`/`afterEach` 的文件，且要求两个 `it` 直接相邻、中间没有声明语句、回调无参数/`this`/`onTestFinished`/`arguments`。合并后两个函数体按原顺序执行。为不缩短原有预算，合并用例显式设置合计 timeout：pair 10s、表驱动 60s；原有显式 timeout 按 pair ×2、table ×4 放大。

第一轮同样有共享状态导致的失败文件，已回退；最终 194 个文件全绿。

## Result

| 指标 | main (`0b3d0a44`) | 本分支 | 变化 |
|---|---|---|---|
| 报告用例 | 6,951 | 5,203 | −1,748（−25.1%） |
| 通过 / 跳过 | 6,909 / 42 | 5,161 / 42 | 跳过数不变 |
| 测试文件 | 410 | 410 | 不变 |
| 覆盖率 lines | 86.80% (39,707/45,743) | 86.77% (39,707/45,759) | 覆盖行数完全相同 |
| 覆盖率 branches | 85.88% (21,633/25,187) | 85.88% (21,630/25,185) | 覆盖数 −3 |
| 覆盖率 functions | 89.99% (3,274/3,638) | 89.97% (3,277/3,642) | 覆盖数 +3 |
| 4-worker 全量 | 76.40s | 74.77s（首次）；98–161s（高负载复跑） | 不作为稳定基准 |

覆盖率口径：`--coverage.all=true`，只纳入 `packages/**/src/**/*.ts` 并排除测试文件，与 main 基线同口径。覆盖率总数差 16 行来自测试合并后 V8 统计的源码映射差异，覆盖行数一致。

`pnpm typecheck`、`pnpm arch:check` 通过。

## Residual risks

- 合并后一个失败会阻断同组后续用例；绿色套件覆盖不变，但失败时的诊断信息变粗。
- 53 个带 `beforeEach`/`afterEach` 的文件仍保留表驱动合并；这些文件当前全绿，但若未来新增依赖逐行重置的用例，需要拆回 `it.each`。
- 940 对合并没有改变执行顺序；但两个测试之间不再有独立的失败边界。
- 合并用例设置了合计 timeout（pair 10s、table 60s），原有显式 timeout 按 ×2/×4 放大；没有缩短 timeout，但 timeout 数值本身已变化。主机负载高时全量 98–161s，不能当作稳定提速证据。
- 跨层去重只有 8 个，不是 30–50%。剩余数量是不同输入/不同层的真实行为，继续削减必须删行为或改测试粒度。

## Not changed

生产代码、依赖、`vitest.config.ts`、CI、发现规则、skip、测试超时上限、上传/清理/保源策略。纯测试与文档改动，无需版本 bump 或 bundle。
