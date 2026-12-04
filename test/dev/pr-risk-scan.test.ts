import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repoRoot, "scripts/pr-risk-scan.sh");

function scan(diff: string): { status: number | null; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "drec-risk-"));
  try {
    const file = join(dir, "fixture.diff");
    writeFileSync(file, diff);
    const result = spawnSync("bash", [script, "--diff-file", file], { cwd: repoRoot, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 只改词典文案：hunk 上下文里带 upload 字样，但它只是文案标签。 */
const dictionaryCopy = [
  "diff --git a/packages/web/src/lib/i18n-dict.ts b/packages/web/src/lib/i18n-dict.ts",
  "--- a/packages/web/src/lib/i18n-dict.ts",
  "+++ b/packages/web/src/lib/i18n-dict.ts",
  "@@ -10,1 +10,2 @@",
  '         mark: { upload: "合并", rolling: "边传" },',
  '+        timingAfter: "Hub 合并上传",',
].join("\n") + "\n";

/** 真改上传行为：非展示模块里新增一次上传调用。 */
const uploadBehaviour = [
  "diff --git a/packages/app/src/notify.ts b/packages/app/src/notify.ts",
  "--- a/packages/app/src/notify.ts",
  "+++ b/packages/app/src/notify.ts",
  "@@ -10,1 +10,2 @@",
  " export async function afterSeal(): Promise<void> {",
  '+  await uploadPart("x");',
].join("\n") + "\n";

describe("risk scan classification", () => {
  it("treats the dictionary module as display-only: copy-only edits pass despite upload words", () => {
    const { status, stdout } = scan(dictionaryCopy);
    expect(status, stdout).toBe(0);
    expect(stdout.split("\n")[0]).toBe("PASS");
  });

  it("still flags a real upload call in production code", () => {
    const { status, stdout } = scan(uploadBehaviour);
    expect(status, stdout).toBe(1);
    expect(stdout.split("\n")[0]).toBe("RISK");
  });
});
