import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/build-worker-release.sh", import.meta.url));
const CAPABILITIES = fileURLToPath(new URL("../../scripts/proof-reader-capabilities.json", import.meta.url));
const SCANNER = fileURLToPath(new URL("../../scripts/proof-compatibility.mjs", import.meta.url));
const INSTALL_GUARD = fileURLToPath(new URL("../../scripts/install-worker-proof.mjs", import.meta.url));
const QUALIFIED_FAMILIES = {
  "live-pump": { schemas: [1], retain: true, noReplay: true,
    cleanup: "proof-required", qualifier: "account-bound-only" },
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function snapshot(paths: string[]): unknown {
  return paths.map(path => {
    const info = statSync(path);
    return { path, bytes: readFileSync(path), ino: info.ino, dev: info.dev, mode: info.mode, mtimeMs: info.mtimeMs };
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "proof-release-"));
  roots.push(root);
  const inputs = join(root, "inputs");
  const web = join(inputs, "web");
  const bin = join(inputs, "bin");
  const output = join(root, "releases");
  const temporary = join(root, "tmp");
  for (const dir of [web, bin, temporary]) mkdirSync(dir, { recursive: true });
  const bundle = join(inputs, "bundle.mjs");
  const config = join(inputs, "hub.json");
  const mesio = join(inputs, "mesio");
  const log = join(root, "curl.log");
  writeFileSync(bundle, "export const releaseFixture = true;\n");
  writeFileSync(join(web, "index.html"), "<main>Offline release fixture</main>\n");
  writeFileSync(join(web, "asset.js"), "export const assetFixture = true;\n");
  writeFileSync(config, JSON.stringify({ workers: [], uploadDefaults: { tag: "fixture" } }));
  writeFileSync(mesio, '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ]\n', { mode: 0o755 });
  const curl = join(bin, "curl");
  writeFileSync(curl, [
    "#!/bin/sh", "set -eu", 'printf "%s\\n" "$*" >> "$DREC_FAKE_CURL_LOG"',
    'destination=""', 'while [ "$#" -gt 0 ]; do', '  case "$1" in',
    '    -o) destination="$2"; shift 2 ;;', '    *) shift ;;', "  esac", "done",
    '[ -n "$destination" ]', 'cp "$DREC_FAKE_MESIO" "$destination"', 'chmod 0755 "$destination"', "",
  ].join("\n"), { mode: 0o755 });
  const wget = join(bin, "wget");
  writeFileSync(wget, "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  const files = [bundle, config, mesio, curl, wget, join(web, "index.html"), join(web, "asset.js")];
  const env = { ...process.env, PATH: bin + ":" + (process.env.PATH ?? "/usr/bin:/bin"), TMPDIR: temporary,
    DREC_BUNDLE: bundle, DREC_WEB_DIST: web, DREC_HUB_CONFIG: config, DREC_RELEASE_DIR: output,
    DREC_FAKE_CURL_LOG: log, DREC_FAKE_MESIO: mesio, MESIO_VERSION: "offline-fixture" };
  return { root, inputs, web, bundle, config, mesio, log, files, output, temporary, env };
}

type Fixture = ReturnType<typeof fixture>;
function build(f: Fixture, script: string, arch: string, version: string) {
  const originals = snapshot([SCRIPT, CAPABILITIES, SCANNER, INSTALL_GUARD]);
  const inputs = snapshot(f.files);
  const result = spawnSync("/bin/bash", [script, "--version", version, "--arch", arch], {
    cwd: f.root, env: f.env, encoding: "utf8", timeout: 20_000,
  });
  expect(snapshot([SCRIPT, CAPABILITIES, SCANNER, INSTALL_GUARD])).toEqual(originals);
  expect(snapshot(f.files)).toEqual(inputs);
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return result;
}

function entry(archive: string, name: string): Buffer {
  const result = spawnSync("tar", ["-xOf", archive, "./" + name]);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  return result.stdout;
}

describe("worker release proof-reader manifest", () => {
  it.each([
    ["amd64", "0.0.1"], ["arm64", "999.999.999"],
  ])("embeds checked-in capabilities verbatim for %s version %s without inferring support", (arch, version) => {
    const f = fixture();
    const expected = JSON.parse(readFileSync(CAPABILITIES, "utf8")).proofCompatibility;
    const scanner = readFileSync(SCANNER);
    const scannerDigest = createHash("sha256").update(scanner).digest("hex");
    expect(expected).toEqual({ schema: 2, families: QUALIFIED_FAMILIES });
    const result = build(f, SCRIPT, arch, version);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const archive = join(f.output, "douyin-rec-worker-linux-" + arch + ".tar.gz");
    const manifest = JSON.parse(entry(archive, "manifest.json").toString("utf8"));
    expect(manifest.version).toBe(version);
    expect(manifest.proofCompatibility).toEqual(expected);
    expect(manifest.proofCompatibility.schema).toBe(2);
    expect(manifest.proofCompatibility.families).toEqual(QUALIFIED_FAMILIES);
    expect(manifest.proofScanner).toEqual({
      schema: 1, path: "packages/base/scripts/proof-compatibility.mjs", sha256: scannerDigest,
    });
    const packagedScanner = entry(archive, "packages/base/scripts/proof-compatibility.mjs");
    expect(packagedScanner).toEqual(scanner);
    expect(createHash("sha256").update(packagedScanner).digest("hex")).toBe(manifest.proofScanner.sha256);
    expect(entry(archive, "packages/base/scripts/install-worker-proof.mjs")).toEqual(readFileSync(INSTALL_GUARD));
    expect(manifest.packages).toEqual({ base: { required: true }, web: { requires: ["base"] }, hub: { requires: ["base", "web"] } });
    expect(entry(archive, "VERSION").toString("utf8").trim()).toBe(version);
    expect(entry(archive, "packages/base/dist/douyin-rec.mjs")).toEqual(readFileSync(f.bundle));
    expect(entry(archive, "packages/base/bin/mesio")).toEqual(readFileSync(f.mesio));
    expect(entry(archive, "packages/web/dist/index.html")).toEqual(readFileSync(join(f.web, "index.html")));
    expect(entry(archive, "packages/web/dist/asset.js")).toEqual(readFileSync(join(f.web, "asset.js")));
    expect(entry(archive, "packages/hub/config/hub.config.example.json")).toEqual(readFileSync(f.config));
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    expect(readFileSync(archive + ".sha256", "utf8")).toBe(digest + "  " + basename(archive) + "\n");
    expect(readdirSync(f.output).sort()).toEqual([basename(archive), basename(archive) + ".sha256"].sort());
    const calls = readFileSync(f.log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(arch === "amd64" ? "mesio-x86_64-unknown-linux-musl" : "mesio-aarch64-unknown-linux-musl");
  });

  it.each(["missing", "malformed"])("refuses a release when source capabilities are %s", (kind) => {
    const f = fixture();
    const isolated = join(f.root, "isolated-source", "scripts");
    mkdirSync(isolated, { recursive: true });
    const script = join(isolated, "build-worker-release.sh");
    copyFileSync(SCRIPT, script);
    const scanner = join(isolated, "proof-compatibility.mjs");
    copyFileSync(SCANNER, scanner);
    expect(readFileSync(script)).toEqual(readFileSync(SCRIPT));
    if (kind === "malformed") writeFileSync(join(isolated, "proof-reader-capabilities.json"), "{");
    const isolatedFiles = kind === "malformed" ? [script, scanner, join(isolated, "proof-reader-capabilities.json")] : [script, scanner];
    const before = snapshot(isolatedFiles);
    const result = build(f, script, "amd64", "999.999.999");
    expect(snapshot(isolatedFiles)).toEqual(before);
    expect(result.status).not.toBe(0);
    expect(existsSync(join(f.output, "douyin-rec-worker-linux-amd64.tar.gz"))).toBe(false);
    expect(existsSync(join(f.output, "douyin-rec-worker-linux-amd64.tar.gz.sha256"))).toBe(false);
  });

  it.each(["missing", "invalid"])("refuses before staging or downloads when the source scanner is %s", (kind) => {
    const f = fixture();
    const isolated = join(f.root, "isolated-source", "scripts");
    mkdirSync(isolated, { recursive: true });
    const script = join(isolated, "build-worker-release.sh");
    const capabilities = join(isolated, "proof-reader-capabilities.json");
    copyFileSync(SCRIPT, script);
    copyFileSync(CAPABILITIES, capabilities);
    expect(readFileSync(script)).toEqual(readFileSync(SCRIPT));
    expect(readFileSync(capabilities)).toEqual(readFileSync(CAPABILITIES));
    const scanner = join(isolated, "proof-compatibility.mjs");
    if (kind === "invalid") writeFileSync(scanner, "export const scanner = ;\n");
    const isolatedFiles = kind === "invalid" ? [script, capabilities, scanner] : [script, capabilities];
    const before = snapshot(isolatedFiles);
    const result = build(f, script, "amd64", "999.999.999");
    expect(snapshot(isolatedFiles)).toEqual(before);
    expect(result.status).not.toBe(0);
    expect(existsSync(f.log)).toBe(false);
    expect(readdirSync(f.temporary)).toEqual([]);
    expect(existsSync(f.output)).toBe(false);
    expect(existsSync(join(f.output, "douyin-rec-worker-linux-amd64.tar.gz"))).toBe(false);
    expect(existsSync(join(f.output, "douyin-rec-worker-linux-amd64.tar.gz.sha256"))).toBe(false);
  });
});
