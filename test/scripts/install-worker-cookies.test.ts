import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..", "..");
const install = readFileSync(join(repoRoot, "scripts", "install-worker.sh"), "utf8");
const docs = readFileSync(join(repoRoot, "docs", "worker-install.md"), "utf8");

/** 从安装脚本里原样抠出权限修正块，避免复制粘贴出第二份真理。 */
function cookiesBlock(): string {
  const start = install.indexOf('COOKIES_FILE="$ROOT/config/biliup/cookies.json"');
  if (start < 0) throw new Error("install-worker.sh 里找不到 cookies 权限修正块");
  const end = install.indexOf("\nfi\n", start);
  if (end < 0) throw new Error("cookies 权限修正块没有 if…fi 收尾");
  return install.slice(start, end + 4);
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function sandbox(withCookies: boolean): { root: string; cookies: string } {
  const root = mkdtempSync(join(tmpdir(), "drec-cookie-perms-"));
  dirs.push(root);
  mkdirSync(join(root, "config", "biliup"), { recursive: true });
  const cookies = join(root, "config", "biliup", "cookies.json");
  if (withCookies) {
    writeFileSync(cookies, "sensitive-login-state");
    chmodSync(cookies, 0o600);
  }
  return { root, cookies };
}

function runBlock(root: string): ReturnType<typeof spawnSync> {
  return spawnSync("sh", ["-c", `ROOT="$1"; SERVICE_GROUP=$(id -gn)\n${cookiesBlock()}`, "sh", root], {
    encoding: "utf8",
  });
}

// 守护「0 落盘预检要求服务用户能读到上传登录态」这条部署前提：安装/升级必须把
// cookies 文件收到 0640 且属主是 root:<服务组>，否则升级一次就会把直播直传重新挡死，
// 而且只在节点日志里留一行 credential_unreadable。
describe("install-worker.sh 的上传登录态权限", () => {
  it("文件存在时真的把权限收到 0640，内容不变", () => {
    const { root, cookies } = sandbox(true);
    const out = runBlock(root);
    // 非 root 下 chown 会失败，chmod 仍要生效；安装器以 root 运行，两条都会成功。
    expect(statSync(cookies).mode & 0o777).toBe(0o640);
    expect(readFileSync(cookies, "utf8")).toBe("sensitive-login-state");
    expect(out.stderr).not.toContain("chmod");
  });

  it("文件不存在时不会凭空创建登录态", () => {
    const { root, cookies } = sandbox(false);
    runBlock(root);
    expect(existsSync(cookies)).toBe(false);
  });

  it("块位于安装收尾、服务启动之前，且不把文件放给其他用户", () => {
    const block = cookiesBlock();
    expect(block).toContain('chown "root:$SERVICE_GROUP" "$COOKIES_FILE"');
    expect(block).toContain('chmod 0640 "$COOKIES_FILE"');
    const blockAt = install.indexOf(block);
    expect(blockAt).toBeGreaterThan(install.indexOf('chmod 0755 "$ROOT/dist/douyin-rec.mjs"'));
    expect(blockAt).toBeLessThan(install.indexOf("systemctl enable"));
    expect(install).not.toMatch(/chmod (0644|0666|0777) "\$COOKIES_FILE"/);
  });

  it("文档写明手工部署与换节点后的自检命令", () => {
    expect(docs).toContain("sudo -u <service 用户> test -r <root>/config/biliup/cookies.json");
    expect(docs).toContain("credential_unreadable");
  });
});
