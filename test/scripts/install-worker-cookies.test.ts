import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..", "..");
const install = readFileSync(join(repoRoot, "scripts", "install-worker.sh"), "utf8");
const docs = readFileSync(join(repoRoot, "docs", "worker-install.md"), "utf8");

// 守护「0 落盘预检要求服务用户能读到上传登录态」这条部署前提：安装/升级必须把
// cookies 文件收到 root:<服务组> 0640，否则升级一次就会把直播直传重新挡死，
// 而且只在节点日志里留一行 credential_unreadable。
describe("install-worker.sh 的上传登录态权限", () => {
  it("安装收尾会把 cookies.json 交给 root:<服务组> 0640", () => {
    expect(install).toContain('COOKIES_FILE="$ROOT/config/biliup/cookies.json"');
    expect(install).toContain('chown "root:$SERVICE_GROUP" "$COOKIES_FILE"');
    expect(install).toContain('chmod 0640 "$COOKIES_FILE"');
  });

  it("只在文件存在时修正，不凭空创建", () => {
    const block = install.slice(install.indexOf('COOKIES_FILE="$ROOT/config/biliup/cookies.json"'));
    expect(block.slice(0, 80)).toContain("if [ -f \"$COOKIES_FILE\" ]");
  });

  it("不把登录态放宽到 world-readable", () => {
    expect(install).not.toMatch(/chmod 0644 "\$COOKIES_FILE"/);
    expect(install).not.toMatch(/chmod 0666 "\$COOKIES_FILE"/);
  });

  it("文档写明手工部署与换节点后的自检命令", () => {
    expect(docs).toContain("sudo -u <service 用户> test -r <root>/config/biliup/cookies.json");
    expect(docs).toContain("credential_unreadable");
  });
});
