/**
 * Hidden node commands shared by live/zero-disk paths.
 *
 * Node-side whole-order upload (`_node-pipeline`) was removed. The remaining commands are
 * capability/report probes used by zero-disk, drain and processor-enqueue checks.
 */
import path from "node:path";
import type { Command } from "commander";

/**
 * The dataRoot argument is authoritative for hidden node commands: import-time path helpers read
 * `DOUYIN_REC_ROOT`, and an ssh invocation does not carry the node's shell environment.
 */
export async function applyNodeDataRoot(dataRoot: string): Promise<void> {
  const resolveRel = (r: string): string => (r.startsWith("/") ? r : path.resolve(r));
  process.env.DOUYIN_REC_ROOT = resolveRel(dataRoot);
}

/** Register read-only node support commands (no upload execution). */
export function registerNodePipelineCommands(program: Command): void {
  program
    .command("_node-capabilities <dataRoot>", { hidden: true })
    .description("(内部) 输出节点能力 JSON(供 master 的 zero-disk / drain / 处理器探测)")
    .action(async (dataRoot: string) => {
      const { runNodeCommandCli } = await import("./node-commands.js");
      await runNodeCommandCli("node-capabilities", dataRoot, []);
    });

  program
    .command("_zero-disk-report <dataRoot>", { hidden: true })
    .description("(内部) 输出 0 落盘回执与各房间状态 JSON(只读;供 master ssh 调用)")
    .action(async (dataRoot: string) => {
      const { runNodeCommandCli } = await import("./node-commands.js");
      await runNodeCommandCli("zero-disk-report", dataRoot, []);
    });
}
