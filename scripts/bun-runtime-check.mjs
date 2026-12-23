#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "..");
const mode = process.argv[2] ?? "provider";
const bunVersion = process.versions.bun;

if (!bunVersion?.startsWith("1.5.")) {
  throw new Error(`Bun 1.5.x is required for this check; found ${bunVersion ?? "non-Bun runtime"}`);
}

function requireSuccessful(result, label) {
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit=${result.status}): ${(result.stderr || result.stdout || "").trim()}`);
  }
}

async function providerCheck() {
  const landing = await fetch("https://live.douyin.com/", {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!landing.ok) throw new Error(`Douyin landing page returned HTTP ${landing.status}`);
  const html = await landing.text();
  const roomMatch = html.match(/(?:webRid|roomIdStr|room_id)[^0-9]{0,120}(\d{6,})/);
  if (!roomMatch) throw new Error(`Douyin landing page had no public room id (bytes=${html.length})`);

  const { getInfo } = await import(join(repositoryRoot, "packages/douyin-live/src/stream/stream.js"));
  const info = await getInfo(roomMatch[1], { api: "web" });
  return {
    runtime: "bun",
    bun: bunVersion,
    roomDigits: roomMatch[1].length,
    provider: "douyin",
    endpoint: "webcast/room/web/enter",
    signingPath: "packages/douyin-live/src/stream/douyin_api.js:getRoomInfoByWeb",
    living: info.living,
    api: info.api,
    hasLiveId: Boolean(info.liveId),
    hasOwner: Boolean(info.owner),
  };
}

function nativeBoundaryCheck() {
  const commands = [
    [process.env.MESIO_CHECK_BIN ?? "mesio", ["--version"]],
    [process.env.BILIUP_CHECK_BIN ?? "biliup", ["--version"]],
    [process.env.FFMPEG_CHECK_BIN ?? "ffmpeg", ["-version"]],
  ];
  const versions = Object.fromEntries(commands.map(([command, args]) => {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
    requireSuccessful(result, command);
    return [command, (result.stdout || result.stderr).split("\n")[0].trim()];
  }));
  return { runtime: "bun", bun: bunVersion, versions };
}

function recorderCheck() {
  const result = spawnSync("bun", [
    "x",
    "vitest",
    "run",
    "test/app/bun-recorder-runtime.test.ts",
    "--maxWorkers=1",
    "--minWorkers=1",
    "--reporter=dot",
  ], {
    cwd: repositoryRoot,
    env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=1024" },
    encoding: "utf8",
    timeout: 120_000,
  });
  requireSuccessful(result, "Bun recorder integration test");
  const output = `${result.stdout}\n${result.stderr}`;
  return {
    runtime: "bun",
    bun: bunVersion,
    test: "test/app/bun-recorder-runtime.test.ts",
    summary: output.split("\n").filter((line) => /Test Files|Tests|Duration/.test(line)).slice(-3),
  };
}

const result = mode === "provider"
  ? await providerCheck()
  : mode === "native"
    ? nativeBoundaryCheck()
    : mode === "recorder"
      ? recorderCheck()
      : null;
if (!result) throw new Error(`Unknown mode ${mode}; use provider, native, or recorder`);
process.stdout.write(`${JSON.stringify(result)}\n`);
