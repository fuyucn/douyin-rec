import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "build-worker-release.sh");
const VERSION = "0.0.445";
const MESIO_VERSION = "mesio-v0.4.1";
const roots: string[] = [];
const payload = [
  "#!/bin/sh",
  "printf '%s\t%s\n' \"$0\" \"$*\" >>\"$FIXTURE_EXEC_LOG\"",
  "printf 'mesio fixture\n'",
  "exit \"$FIXTURE_MESIO_EXIT\"",
  "",
].join("\n");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(os = "Linux", machine = "x86_64", mesioExit = 0, downloadExit = 0) {
  const root = mkdtempSync(join(tmpdir(), "drec-release-"));
  roots.push(root);
  const bin = join(root, "bin");
  const web = join(root, "web");
  const output = join(root, "releases");
  const temporary = join(root, "tmp");
  for (const directory of [bin, join(web, "assets"), temporary]) mkdirSync(directory, { recursive: true });
  const bundle = join(root, "douyin-rec.mjs");
  const hub = join(root, "hub.json");
  const mesio = join(root, "download-payload");
  const executions = join(root, "executions.log");
  const downloads = join(root, "downloads.log");
  writeFileSync(bundle, "export const release = 'fixture';\n");
  writeFileSync(join(web, "index.html"), "<html>worker fixture</html>\n");
  writeFileSync(join(web, "assets", "app.js"), "console.log('fixture');\n");
  writeFileSync(hub, '{"workers":[]}\n');
  writeFileSync(mesio, payload, { mode: 0o600 });
  writeFileSync(executions, "");
  writeFileSync(downloads, "");
  writeFileSync(join(bin, "uname"), [
    "#!/bin/sh",
    "case \"$1\" in",
    "  -s) printf '%s\n' \"$FIXTURE_OS\" ;;",
    "  -m) printf '%s\n' \"$FIXTURE_MACHINE\" ;;",
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  writeFileSync(join(bin, "curl"), [
    "#!/bin/sh",
    "set -eu",
    "url=''",
    "destination=''",
    "while [ \"$#\" -gt 0 ]; do",
    "  case \"$1\" in",
    "    -o) destination=\"$2\"; shift 2 ;;",
    "    --retry|--connect-timeout) shift 2 ;;",
    "    -*) shift ;;",
    "    *) url=\"$1\"; shift ;;",
    "  esac",
    "done",
    "printf '%s\t%s\n' \"$url\" \"$destination\" >>\"$FIXTURE_DOWNLOAD_LOG\"",
    "[ \"$FIXTURE_DOWNLOAD_EXIT\" -eq 0 ] || exit \"$FIXTURE_DOWNLOAD_EXIT\"",
    "[ -n \"$url\" ] && [ -n \"$destination\" ]",
    "cp \"$FIXTURE_PAYLOAD\" \"$destination\"",
    "chmod 0600 \"$destination\"",
    "",
  ].join("\n"));
  for (const tool of ["uname", "curl"]) chmodSync(join(bin, tool), 0o755);
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    TMPDIR: temporary,
    DREC_BUNDLE: bundle,
    DREC_WEB_DIST: web,
    DREC_HUB_CONFIG: hub,
    DREC_RELEASE_DIR: output,
    MESIO_VERSION,
    FIXTURE_OS: os,
    FIXTURE_MACHINE: machine,
    FIXTURE_MESIO_EXIT: String(mesioExit),
    FIXTURE_DOWNLOAD_EXIT: String(downloadExit),
    FIXTURE_PAYLOAD: mesio,
    FIXTURE_EXEC_LOG: executions,
    FIXTURE_DOWNLOAD_LOG: downloads,
  };
  return {
    root, output, bundle, hub, web, executions, downloads,
    run: (arch: string, version = VERSION) => spawnSync("bash", [SCRIPT, "--version", version, "--arch", arch], {
      env, encoding: "utf8", timeout: 15_000,
    }),
  };
}

type Fixture = ReturnType<typeof fixture>;

function archivePath(current: Fixture, arch: string) {
  return join(current.output, "douyin-rec-worker-linux-" + arch + ".tar.gz");
}

function verifyArchive(current: Fixture, arch: string) {
  const archive = archivePath(current, arch);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  expect(readFileSync(archive + ".sha256", "utf8")).toBe(digest + "  " + basename(archive) + "\n");
  const inventory = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  expect(inventory.status, inventory.stderr).toBe(0);
  expect(inventory.stdout.trim().split("\n").map((entry) => entry.replace(/^\.\//, "")).filter((entry) => entry && !entry.endsWith("/")).sort()).toEqual([
    "VERSION",
    "manifest.json",
    "packages/base/bin/mesio",
    "packages/base/dist/douyin-rec.mjs",
    "packages/hub/config/hub.config.example.json",
    "packages/web/dist/assets/app.js",
    "packages/web/dist/index.html",
  ]);
  const extracted = join(current.root, "extracted-" + arch);
  mkdirSync(extracted);
  const extraction = spawnSync("tar", ["-xzf", archive, "-C", extracted], { encoding: "utf8" });
  expect(extraction.status, extraction.stderr).toBe(0);
  expect(readFileSync(join(extracted, "VERSION"), "utf8")).toBe(VERSION + "\n");
  expect(JSON.parse(readFileSync(join(extracted, "manifest.json"), "utf8"))).toEqual({
    version: VERSION,
    packages: { base: { required: true }, web: { requires: ["base"] }, hub: { requires: ["base", "web"] } },
  });
  for (const [member, source] of [
    ["packages/base/dist/douyin-rec.mjs", current.bundle],
    ["packages/web/dist/index.html", join(current.web, "index.html")],
    ["packages/web/dist/assets/app.js", join(current.web, "assets", "app.js")],
    ["packages/hub/config/hub.config.example.json", current.hub],
  ]) expect(readFileSync(join(extracted, member))).toEqual(readFileSync(source));
  const mesio = join(extracted, "packages/base/bin/mesio");
  expect(statSync(mesio).mode & 0o777).toBe(0o755);
  expect(readFileSync(mesio, "utf8")).toBe(payload);
}

describe("build-worker-release", () => {
  it("executes the installed executable on matching Linux case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["x86_64", "amd64"],
    ["amd64", "amd64"],
    ["aarch64", "arm64"],
    ["arm64", "arm64"],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((machine, arch) => {
    const current = fixture("Linux", machine);
    const result = current.run(arch);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("mesio self-check passed for Linux/" + arch);
    expect(readFileSync(current.executions, "utf8")).toMatch(/\/packages\/base\/bin\/mesio\t--version\n$/);
    expect(readFileSync(current.executions, "utf8").trim().split("\n")).toHaveLength(1);
    verifyArchive(current, arch);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("fails closed when the matching Linux case self-check fails (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["x86_64", "amd64"],
    ["aarch64", "arm64"],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((machine, arch) => {
    const current = fixture("Linux", machine, 19);
    const result = current.run(arch);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("mesio self-check failed for Linux/" + arch);
    expect(readFileSync(current.executions, "utf8")).toMatch(/\/packages\/base\/bin\/mesio\t--version\n$/);
    expect(existsSync(archivePath(current, arch))).toBe(false);
    expect(existsSync(archivePath(current, arch) + ".sha256")).toBe(false);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not execute Linux target code on case/case for case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["Darwin", "arm64", "arm64"],
    ["Darwin", "arm64", "amd64"],
    ["Linux", "aarch64", "amd64"],
    ["Linux", "x86_64", "arm64"],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((os, machine, arch) => {
    const current = fixture(os, machine, 19);
    const result = current.run(arch);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("skipping host execution; verify mesio on target Linux");
    expect(readFileSync(current.executions, "utf8")).toBe("");
    verifyArchive(current, arch);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("builds both installer-compatible archives with the selected musl release", () => {
    const current = fixture("Darwin", "arm64", 19);
    const result = current.run("all");
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(current.executions, "utf8")).toBe("");
    const urls = readFileSync(current.downloads, "utf8").trim().split("\n").map((line) => line.split("\t")[0]);
    expect(urls).toEqual(["x86_64", "aarch64"].map((arch) =>
      "https://github.com/hua0512/rust-srec/releases/download/" + MESIO_VERSION + "/mesio-" + arch + "-unknown-linux-musl"));
    for (const arch of ["amd64", "arm64"]) verifyArchive(current, arch);
  });

  it("does not publish an archive after a download failure", () => {
    const current = fixture("Linux", "x86_64", 0, 22);
    const result = current.run("amd64");
    expect(result.status).toBe(22);
    expect(readFileSync(current.executions, "utf8")).toBe("");
    expect(existsSync(archivePath(current, "amd64"))).toBe(false);
    expect(existsSync(archivePath(current, "amd64") + ".sha256")).toBe(false);
  });

  it("rejects unsupported target/version case/case before downloading (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([["riscv64", VERSION], ["amd64", "latest"]]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((arch, version) => {
    const current = fixture();
    expect(current.run(arch, version).status).toBe(1);
    expect(readFileSync(current.downloads, "utf8")).toBe("");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});
