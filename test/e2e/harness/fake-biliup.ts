/**
 * Local fake process/server behind the real biliup wrapper. appendGroup preserves its receipt
 * and errors. appendWithObservation separately models exact synthetic server membership after
 * a normal accepted invocation; it is not evidence of a production observation capability.
 */
import { basename } from "node:path";
import type { AppendPartsResult, UploadOpts } from "@drec/core";

/** 真实 biliup 包装(由调用方 `vi.importActual` 取得,避免与 `vi.mock` 自指)。 */
export interface RealBiliup {
  uploadPlain(o: { plain: UploadOpts; run?: (argv: string[]) => Promise<string>; lines?: readonly string[] }): Promise<string>;
  appendGroup(o: {
    cookies: string; bv: string; files: string[]; public?: boolean;
    run?: (argv: string[]) => Promise<string>;
    countParts?: () => Promise<number | null>;
    deferVerificationUntilCleanup?: boolean;
    proofOnly?: boolean;
    sleep?: (ms: number) => Promise<void>;
  }): Promise<void | { proof: "accepted"; bv: string }>;
}

export interface SyntheticMember { id: string; token: symbol; ordinal: number; file: string }
export interface SyntheticReadback { archive: FakeArchive; bv: string; members: SyntheticMember[] }
type SyntheticInvocation = {
  token: symbol; archive: FakeArchive | undefined;
  commits: Array<{ archive: FakeArchive; members: SyntheticMember[] }>;
};

export type FaultMode =
  /** Explicit submission rejection: the caller can persist proof that this request was not applied. */
  | "rate-limit"
  /** 网关超时:**未提交**;文案命中真实包装的「可换线重试」判定。 */
  | "gateway-timeout"
  /** 请求超时:同上(文案不同,B站侧未提交)。 */
  | "timeout"
  /** 结果不确定:**服务端已提交**,但客户端只收到可重试错误(没拿到响应)。 */
  | "ambiguous"
  /** 进程被杀(SIGKILL):`applied` 决定被杀前服务端是否已提交。非重试类错误,直接冒泡。 */
  | "killed"
  /** 挂起:run 永不返回(模拟进程在该调用中途整体死亡;配合 `Scenario.restart()` 做「崩溃续跑」)。 */
  | "hang"
  /** 返回成功但**服务端未落盘**:模拟 biliup rc=0 却少一个分 P(2026-11 事故的形态)。 */
  | "drop";

export interface Fault {
  op: "upload" | "append";
  mode: FaultMode;
  /** 命中几次 run 调用后失效(默认 1)。真实包装每次失败会换线再调 run,故「整次包装失败」需 ≥ 线路数。 */
  times?: number;
  /** 仅 `killed` 有意义:被杀前是否已在服务端提交(默认 false)。 */
  applied?: boolean;
  /** 仅命中某类文件(basename 满足);缺省全部命中。 */
  match?: (files: string[]) => boolean;
}

export interface FakeArchive {
  bv: string;
  title: string;
  /** 分 P 文件名(basename),按提交顺序。 */
  parts: string[];
  members: SyntheticMember[];
  /** 稿件元数据口径(取自 argv):关水印 / 仅自己可见。 */
  watermarkOff: boolean;
  onlySelf: boolean;
}

export interface FakeCall {
  op: "upload" | "append";
  files: string[];
  bv?: string;
  line?: string;
  /** 完整 argv(断言关水印 / 仅自己可见等硬标准用)。 */
  argv: string[];
  /** ok = 已提交且成功返回;lost = 已提交但客户端没拿到响应;rejected = 未提交;hung = 调用被挂起(进程死亡);dropped = 返回成功但服务端未落盘。 */
  outcome: "ok" | "lost" | "rejected" | "hung" | "dropped";
}

function parseFlags(argv: string[]): { op: "upload" | "append"; files: string[]; flags: Map<string, string> } {
  const i = argv.findIndex((a) => a === "upload" || a === "append");
  if (i < 0) throw new Error(`fake-biliup: 不认识的 argv: ${argv.join(" ")}`);
  const op = argv[i] as "upload" | "append";
  const rest = argv.slice(i + 1);
  const flags = new Map<string, string>();
  const files: string[] = [];
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (a.startsWith("--")) { flags.set(a, rest[k + 1] ?? ""); k++; } else files.push(a);
  }
  return { op, files, flags };
}

export class FakeBiliup {
  /** 假「B站」:BV → 稿件。 */
  readonly archives = new Map<string, FakeArchive>();
  /** 全部 run 调用记录(含被故障吞掉的)。 */
  readonly calls: FakeCall[] = [];
  private faults: Array<Fault & { left: number }> = [];
  private seq = 0;
  private memberSequence = 0;
  /** false → `countVideoParts` 返回 null(模拟接口风控/网络不可用)。 */
  countAvailable = true;
  /**
   * 分 P 列表刷新延迟(#66):每次 append 提交后,接下来这么多次 `countVideoParts` 仍返回提交前的分 P 数。
   * 0 = 立即可见(缺省)。按读次数计、不按时间:能验证「多读几次」,不能验证退避时长。
   * 下一次 append 前的基线读也会消耗残余延迟(读到偏小的基线),与真实站点的延迟刷新一致。
   */
  countLagReads = 0;
  private stale = new Map<string, { count: number; left: number }>();

  constructor(private readonly real: RealBiliup) {}

  inject(f: Fault): this {
    this.faults.push({ ...f, left: f.times ?? 1 });
    return this;
  }
  clearFaults(): void { this.faults = []; }

  /** 取下一条匹配的故障并消耗一次。 */
  private takeFault(op: "upload" | "append", files: string[]): Fault | null {
    const f = this.faults.find((x) => x.left > 0 && x.op === op && (!x.match || x.match(files)));
    if (!f) return null;
    f.left--;
    return f;
  }

  /** 假 biliup 进程:被真实包装当作 `run` 调用。 */
  readonly run = (argv: string[]): Promise<string> => this.runInvocation(argv);

  private async runInvocation(argv: string[], invocation?: SyntheticInvocation): Promise<string> {
    const { op, files: rawFiles, flags } = parseFlags(argv);
    const files = rawFiles.map((f) => basename(f));
    const line = flags.get("--line");
    const fault = this.takeFault(op, files);
    const apply = (): FakeArchive => {
      if (op === "upload") {
        const bv = `BV1${String(++this.seq).padStart(9, "0")}`;
        const a: FakeArchive = {
          bv,
          title: flags.get("--title") ?? "",
          parts: [...files],
          members: rawFiles.map((file, ordinal) => ({ id: "member-" + ++this.memberSequence,
            token: Symbol("synthetic-create"), ordinal, file })),
          watermarkOff: /"state"\s*:\s*0/.test(flags.get("--extra-fields") ?? ""),
          onlySelf: flags.get("--is-only-self") === "1",
        };
        this.archives.set(bv, a);
        return a;
      }
      const bv = flags.get("--vid") ?? "";
      const a = this.archives.get(bv);
      if (!a) throw new Error(`biliup 失败 (rc=1): 稿件不存在 ${bv}`);
      if (this.countLagReads > 0) this.stale.set(bv, { count: a.parts.length, left: this.countLagReads });
      const members = rawFiles.map((file, offset) => ({ id: "member-" + ++this.memberSequence,
        token: invocation?.token ?? Symbol("synthetic-legacy"), ordinal: a.members.length + offset, file }));
      a.members.push(...members);
      invocation?.commits.push({ archive: a, members: members.map((member) => ({ ...member })) });
      a.parts.push(...files);
      return a;
    };
    const record = (outcome: FakeCall["outcome"], bv?: string): void => {
      this.calls.push({ op, files, bv: bv ?? flags.get("--vid"), line, argv: [...argv], outcome });
    };
    if (fault) {
      if (fault.mode === "hang") {
        record("hung");
        return new Promise<string>(() => {});
      }
      if (fault.mode === "rate-limit") {
        record("rejected");
        throw new Error("code: 601 upload rate limit");
      }
      if (fault.mode === "gateway-timeout" || fault.mode === "timeout") {
        record("rejected");
        const why = fault.mode === "gateway-timeout" ? "Gateway Time-out" : "operation timed out";
        throw new Error(`biliup 失败 (rc=1): ${why} uploader.rs:123 start=0 end=1048576`);
      }
      if (fault.mode === "ambiguous") {
        const a = apply();
        record("lost", a.bv);
        throw new Error("biliup 失败 (rc=1): Gateway Time-out uploader.rs:456 start=0 end=1048576");
      }
      if (fault.mode === "drop") {
        // rc=0 但服务端没有新增分 P:客户端只看到“成功”。
        record("dropped", flags.get("--vid") ?? undefined);
        return "appended";
      }
      // killed
      if (fault.applied) { const a = apply(); record("lost", a.bv); } else record("rejected");
      throw new Error("biliup 失败 (rc=null): 进程被 SIGKILL 终止");
    }
    const a = apply();
    record("ok", a.bv);
    return `投稿成功 ${a.bv}\n`;
  }

  /** 与真实 `countVideoParts` 同签名(第二参 cookies 忽略)。 */
  readonly countVideoParts = async (bv: string, _cookies?: string): Promise<number | null> => {
    if (!this.countAvailable) return null;
    const lag = this.stale.get(bv);
    if (lag && lag.left > 0) {
      lag.left--;
      return lag.count;
    }
    const a = this.archives.get(bv);
    return a ? a.parts.length : null;
  };

  /** 与真实 `uploadPlain` 同签名(`{ plain }` → 由调用方包成 `(plain) => ...` 注入)。 */
  readonly uploadPlain = (plain: UploadOpts): Promise<string> => this.real.uploadPlain({ plain, run: this.run });

  readonly appendGroup = (options: Parameters<RealBiliup["appendGroup"]>[0]) =>
    this.real.appendGroup({ ...options, run: options.run ?? this.run, sleep: async () => {} });

  readonly readMembers = async (bv: string, token: symbol): Promise<SyntheticReadback | null> => {
    const archive = this.archives.get(bv);
    return archive ? { archive, bv: archive.bv,
      members: archive.members.filter((member) => member.token === token).map((member) => ({ ...member })) } : null;
  };

  async appendWithObservation(options: Parameters<RealBiliup["appendGroup"]>[0]): Promise<AppendPartsResult> {
    const archiveId = options.bv;
    const files = [...options.files];
    const invocation: SyntheticInvocation = { token: Symbol("synthetic-append"),
      archive: this.archives.get(archiveId), commits: [] };
    const receipt = await this.appendGroup({ ...options, bv: archiveId, files: [...files], run: (argv) => this.runInvocation(argv, invocation) });
    if (!receipt || receipt.proof !== "accepted" || typeof receipt.bv !== "string" || !receipt.bv) {
      return { proof: "unknown" };
    }
    const accepted: AppendPartsResult = { proof: "accepted", ref: { targetId: "fake", id: receipt.bv } };
    const committed = invocation.commits[0];
    if (receipt.bv !== archiveId || invocation.commits.length !== 1 || !committed
      || !invocation.archive || committed.archive !== invocation.archive
      || committed.members.length !== files.length) return accepted;
    let readback: SyntheticReadback | null;
    try { readback = await this.readMembers(archiveId, invocation.token); } catch { return accepted; }
    if (!readback || readback.archive !== invocation.archive || readback.bv !== archiveId
      || this.archives.get(archiveId) !== invocation.archive || readback.members.length !== committed.members.length
      || new Set(readback.members.map((member) => member.id)).size !== committed.members.length) return accepted;
    const observed = readback;
    const exact = committed.members.every((member, index) => {
      const actual = observed.members[index];
      return actual?.id === member.id && actual.token === invocation.token && actual.ordinal === member.ordinal
        && actual.file === member.file && member.file === files[index];
    });
    return exact ? { proof: "observed", ref: accepted.ref } : accepted;
  }

  // ── 断言用视图 ──
  /** 建稿次数(= upload 且已提交的稿件数)。 */
  get draftCount(): number { return this.archives.size; }
  get onlyArchive(): FakeArchive {
    const all = [...this.archives.values()];
    if (all.length !== 1) throw new Error(`期望恰好 1 份稿件,实际 ${all.length}`);
    return all[0]!;
  }
}
