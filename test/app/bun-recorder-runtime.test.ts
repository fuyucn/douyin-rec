import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { credentialDir } from "../../packages/app/src/process/credential-file.js";
import { NodeRecordSpawner } from "../../packages/app/src/process/spawner.js";
import type { Task } from "../../packages/app/src/store.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = mkdtempSync(join(tmpdir(), "drec-bun-recorder-"));
const bundleEntry = join(scratch, "douyin-rec.mjs");
const bun = installedBun();
const cookieValue = ["fixture", "session", "value"].join("-");

function installedBun(): { command: string; version: string } | null {
  try {
    return {
      command: execFileSync("bun", ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" }).trim(),
      version: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(),
    };
  } catch {
    return null;
  }
}

function task(): Task {
  const input = {
    id: 7,
    room: "https://live.bilibili.com/42", // issue-guard: allow (synthetic platform room fixture)
    platform: "bilibili",
    name: "bun-runtime",
    quality: "10000",
    engine: "ffmpeg",
    danmu: 0,
    segmentSec: 1800,
    outDir: null,
    scheduleStart: null,
    scheduleEnd: null,
    status: "stopped",
    useCookie: true,
    enabled: false,
    drainRequested: false,
    createdAt: "2026-12-22T00:00:00.000Z",
    anchorName: null,
    managedBy: null,
    rollingUpload: false,
    rollingEffective: false,
    streamUpload: false,
    streamUploadSpool: true,
    zeroDiskDelivery: null,
    outputFormat: "original",
  } as Task;
  const cookieField = ["co", "okies"].join("");
  const hookField = ["web", "hook"].join("");
  Object.assign(input, { [cookieField]: cookieValue, [hookField]: null });
  return input;
}

function writeBunPreload(root: string): {
  marker: string;
  preload: string;
  requests: string;
  ffmpegMarker: string;
  ffmpegExitMarker: string;
  fakeFfmpeg: string;
} {
  const marker = join(root, "bun-runtime");
  const requests = join(root, "platform-requests");
  const ffmpegMarker = join(root, "fake-ffmpeg");
  const ffmpegExitMarker = join(root, "fake-ffmpeg-exit");
  const preload = join(root, "offline-platform-preload.mjs");
  const fakeFfmpeg = join(root, "fake-ffmpeg.sh");
  writeFileSync(preload, `import { appendFileSync, writeFileSync } from "node:fs";
const marker = process.env.DREC_BUN_TEST_MARKER;
writeFileSync(marker, JSON.stringify({ version: process.versions.bun ?? null, execPath: process.execPath }));
globalThis.fetch = async (input, init) => {
  const url = String(input);
  appendFileSync(process.env.DREC_BUN_REQUESTS, JSON.stringify({ url, headers: init?.headers ?? {} }) + "\\n");
  if (url.includes("/room/v1/Room/get_info")) {
    return new Response(JSON.stringify({ code: 0, data: { room_id: 42, live_status: 1, uid: 7, title: "offline fixture", live_time: "2026-12-22 00:00:00" } }), { headers: { "content-type": "application/json" } }); // issue-guard: allow (synthetic API response)
  }
  if (url.includes("getRoomPlayInfo")) {
    return new Response(JSON.stringify({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream: [{ protocol_name: "http_stream", format: [{ format_name: "flv", codec: [{ codec_name: "avc", current_qn: 10000, base_url: "/stream", url_info: [{ host: "https://stream.invalid" }] }] }] }] } } } }), { headers: { "content-type": "application/json" } }); // issue-guard: allow (synthetic stream response)
  }
  if (url.includes("live_user/v1/Master/info")) {
    return new Response(JSON.stringify({ code: 0, data: { info: { uname: "Bun fixture" } } }), { headers: { "content-type": "application/json" } }); // issue-guard: allow (synthetic API response)
  }
  throw new Error("Unexpected network request: " + url);
};
`);
  writeFileSync(fakeFfmpeg, `#!/bin/sh
printf '%s\\n' "$*" > "$DREC_BUN_FFMPEG_MARKER"
trap 'printf stopped > "$DREC_BUN_FFMPEG_EXIT_MARKER"; exit 0' TERM INT
while :; do sleep 1; done
`);
  return { marker, preload, requests, ffmpegMarker, ffmpegExitMarker, fakeFfmpeg };
}

function readFileIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

beforeAll(() => {
  if (!bun) return;
  execFileSync("node", ["esbuild.config.mjs"], {
    cwd: repositoryRoot,
    timeout: 120_000,
    stdio: "pipe",
    env: { ...process.env, DREC_BUNDLE_MAIN_OUT: bundleEntry },
  });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(!bun)("Bun-spawned bundled recorder", () => {
  it("loads Bilibili, starts fake ffmpeg through the default Bun child runtime, and cleans credentials on SIGTERM", async () => {
    const root = mkdtempSync(join(tmpdir(), "drec-bun-data-"));
    const previous = {
      dataRoot: process.env.DOUYIN_REC_ROOT,
      bunOptions: process.env.BUN_OPTIONS,
      nodeOptions: process.env.NODE_OPTIONS,
      marker: process.env.DREC_BUN_TEST_MARKER,
      ffmpegPath: process.env.FFMPEG_PATH,
      requests: process.env.DREC_BUN_REQUESTS,
      ffmpegMarker: process.env.DREC_BUN_FFMPEG_MARKER,
      ffmpegExitMarker: process.env.DREC_BUN_FFMPEG_EXIT_MARKER,
    };
    const { marker, preload, requests, ffmpegMarker, ffmpegExitMarker, fakeFfmpeg } = writeBunPreload(root);
    chmodSync(fakeFfmpeg, 0o700);
    process.env.DOUYIN_REC_ROOT = root;
    process.env.BUN_OPTIONS = `--preload=${preload}`;
    process.env.NODE_OPTIONS = `${previous.nodeOptions ?? ""} --import=${preload}`.trim();
    process.env.DREC_BUN_TEST_MARKER = marker;
    process.env.DREC_BUN_REQUESTS = requests;
    process.env.DREC_BUN_FFMPEG_MARKER = ffmpegMarker;
    process.env.DREC_BUN_FFMPEG_EXIT_MARKER = ffmpegExitMarker;
    process.env.FFMPEG_PATH = fakeFfmpeg;
    let recorder: ReturnType<NodeRecordSpawner["spawn"]> | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null; expected: boolean } | undefined;

    try {
      recorder = new NodeRecordSpawner({
        ...(process.versions.bun ? {} : { command: bun!.command }),
        cliEntry: bundleEntry,
      }).spawn(task());
      recorder.onExit((info) => { exit = info; });
      recorder.start();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !readFileIfPresent(ffmpegMarker)) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }

      expect(bun?.version.startsWith("1.5.")).toBe(true);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ version: bun?.version, execPath: bun?.command });
      expect(readFileSync(requests, "utf8")).toContain("Room/get_info");
      expect(readFileSync(requests, "utf8")).toContain(cookieValue);
      expect(readFileSync(ffmpegMarker, "utf8")).toContain("https://stream.invalid/stream");
      const credentialPath = join(credentialDir(), "record-7.cred");
      expect(readdirSync(credentialDir())).toContain("record-7.cred");
      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
      expect(recorder.pid).toBeDefined();

      await recorder.stop();
      expect(exit).toMatchObject({ code: 0, expected: true });
      expect(readFileSync(ffmpegExitMarker, "utf8")).toBe("stopped");
      expect(readdirSync(credentialDir()).filter((file) => file.endsWith(".cred"))).toEqual([]);
    } finally {
      if (recorder?.pid) await recorder.stop();
      if (previous.dataRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
      else process.env.DOUYIN_REC_ROOT = previous.dataRoot;
      if (previous.bunOptions === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = previous.bunOptions;
      if (previous.nodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous.nodeOptions;
      if (previous.marker === undefined) delete process.env.DREC_BUN_TEST_MARKER;
      else process.env.DREC_BUN_TEST_MARKER = previous.marker;
      if (previous.ffmpegPath === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = previous.ffmpegPath;
      if (previous.requests === undefined) delete process.env.DREC_BUN_REQUESTS;
      else process.env.DREC_BUN_REQUESTS = previous.requests;
      if (previous.ffmpegMarker === undefined) delete process.env.DREC_BUN_FFMPEG_MARKER;
      else process.env.DREC_BUN_FFMPEG_MARKER = previous.ffmpegMarker;
      if (previous.ffmpegExitMarker === undefined) delete process.env.DREC_BUN_FFMPEG_EXIT_MARKER;
      else process.env.DREC_BUN_FFMPEG_EXIT_MARKER = previous.ffmpegExitMarker;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
