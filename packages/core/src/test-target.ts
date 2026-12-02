/**
 * test-target.ts — 测试专用:把「旧式两个函数」包成一个 `UploadTarget`。
 *
 * 阶段 1b 起 `PipelineDeps` 只有 `upload: UploadTarget`,但几十个编排层用例写的是
 * 「注入 `uploadPlain` / `appendGroup` 两个 mock,再断言它们被调了几次」。用这个壳把
 * 旧写法保留下来,断言对象仍是原来那两个 `vi.fn`,不必为了换契约把用例全重写一遍。
 *
 * 生产代码**不得**使用它:真实装配在 `cli`(注入 `createBiliupFileTarget()`)。
 * Void callbacks model synthetic observation; explicit receipts are preserved, never inferred
 * from a deferral option. Neither case certifies a real uploader or platform.
 */
import type { AppendPartsInput, AppendPartsResult, CreateArchiveInput, UploadChildHooks, UploadTarget } from "./upload-target.js";

export function fakeUploadTarget(o: {
  uploadPlain?: (plain: {
    video?: string; videos?: string[]; cookies: string; title: string; tid: number; tag: string;
    public: boolean; desc?: string; hooks?: UploadChildHooks; proofOnly?: boolean;
  }) => Promise<string>;
  appendGroup?: (o: { bv: string; files: string[]; cookies: string; public: boolean; countParts?: () => Promise<number | null>; deferVerificationUntilCleanup?: boolean; proofOnly?: boolean }) => Promise<void | AppendPartsResult>;
} = {}): UploadTarget & { uploadPlain: unknown; appendGroup: unknown } {
  const t: UploadTarget = {
    id: "fake",
    platformIds: ["bilibili"],
    resolveCredential: () => ({ targetId: "fake", locator: "" }),
    accountKey: () => "fake",
    hardPolicy: () => ({ visibility: "private", watermark: false, copyright: "self" }),
    defaults: () => ({ tid: 21, tags: [], titleMaxLength: 80, maxParts: null }),
    async create(input: CreateArchiveInput) {
      const videos = input.files.map((f) => f.path);
      // 与旧链同形:单文件走 `video`、多文件走 `videos`(既有用例就是这么断言的)。
      const payload = videos.length === 1 ? { video: videos[0] } : { videos };
      const hookArg = input.hooks ? { hooks: input.hooks } : {};
      const bv = await (o.uploadPlain ?? (async () => "BV1FAKE"))({
        ...payload,
        ...hookArg,
        ...(input.proofOnly ? { proofOnly: true } : {}),
        cookies: input.cred.locator,
        title: input.title,
        tid: input.tid ?? 21,
        tag: (input.tags ?? []).join(","),
        public: input.policy.visibility === "public",
        desc: input.desc,
      });
      return {
        proof: "created" as const,
        ref: { targetId: "fake", id: bv },
        observation: { nativePartKey: "fake-create:" + bv + ":" + (videos[0] ?? ""), filePath: videos[0] ?? "" },
      };
    },
    async append(input: AppendPartsInput) {
      const receipt = await (o.appendGroup ?? (async () => {}))({
        ...(input.hooks ? { hooks: input.hooks } : {}),
        ...(input.countParts ? { countParts: input.countParts } : {}),
        ...(input.deferVerificationUntilCleanup ? { deferVerificationUntilCleanup: true } : {}),
        ...(input.proofOnly ? { proofOnly: true } : {}),
        bv: input.ref.id,
        files: input.files.map((f) => f.path),
        cookies: input.cred.locator,
        public: input.policy.visibility === "public",
      });
      if (receipt === null) return receipt as unknown as AppendPartsResult;
      if (receipt === undefined) {
        return {
          proof: "observed" as const,
          observation: { nativePartKey: "fake-append:" + input.ref.id + ":" + (input.files[0]?.path ?? ""), filePath: input.files[0]?.path ?? "" },
        };
      }
      return receipt;
    },
    inspect: async () => null,
    findRecent: async () => "none",
    classifyError: () => ({ kind: "permanent", reason: "test" }),
    capabilities: { appendGranularity: "group", seasons: false },
  };
  // 暴露两个旧 mock 引用:既有用例仍在 `h.deps.uploadPlain` 上做断言,这里给它一条通路。
  return Object.assign(t, { uploadPlain: o.uploadPlain, appendGroup: o.appendGroup });
}
