// ffmpeg stderr 收集:有界地保住「真实原因 + 尾部」。
// 只留尾部不够:编码器收尾统计很长,会把先出现的原因(磁盘满等)整段挤掉。

const TAIL_CHARS = 600;
const LINE_CHARS = 200;
/** 原因段总长上限:整条错误须短于下游的 2000 字尾部截断,否则开头的原因又会丢。 */
const CAUSE_CHARS = 800;
/** 无换行的输出超过这么长就强制当一行处理(缓冲不无限增长)。 */
const PENDING_CHARS = 4096;
const RECENT_ERRORS = 3;

/** 系统级根因:各记首次出现,不会被海量解码报错挤掉。 */
const ROOT_CAUSES = [
  /no space left on device/i,
  /disk quota exceeded/i,
  /read-only file system/i,
  /input\/output error/i,
  /file too large/i,
  /cannot allocate memory/i,
  /too many open files/i,
  /permission denied/i,
];
const GENERIC_ERROR = /error|failed|invalid|no such file|not found/i;

/** 超长行保头尾:原因常在长路径之后的行末。 */
function clipLine(line: string): string {
  return line.length <= LINE_CHARS ? line : `${line.slice(0, 80)}…${line.slice(-(LINE_CHARS - 81))}`;
}

export function createStderrCollector(): {
  push(chunk: string): void;
  /** 原因行(可能为空串),已限长。 */
  causes(): string;
  tail(): string;
} {
  let tail = "";
  let pending = "";
  const roots = new Map<RegExp, string>();
  let first = "";
  const recent: string[] = [];

  const scan = (raw: string): void => {
    const line = raw.trim();
    if (!line) return;
    const root = ROOT_CAUSES.find((re) => re.test(line));
    if (root) {
      if (!roots.has(root)) roots.set(root, clipLine(line));
    } else if (GENERIC_ERROR.test(line)) {
      const clipped = clipLine(line);
      if (!first) first = clipped;
      recent.push(clipped);
      if (recent.length > RECENT_ERRORS) recent.shift();
    }
  };

  return {
    push(chunk) {
      tail = (tail + chunk).slice(-TAIL_CHARS);
      const lines = (pending + chunk).split(/[\r\n]+/);
      pending = lines.pop() ?? "";
      lines.forEach(scan);
      if (pending.length > PENDING_CHARS) {
        scan(pending);
        pending = "";
      }
    },
    causes() {
      scan(pending);
      pending = "";
      const lines = new Set([...roots.values(), ...(first ? [first] : []), ...recent]);
      return [...lines].join(" | ").slice(0, CAUSE_CHARS);
    },
    tail: () => tail.trim(),
  };
}
