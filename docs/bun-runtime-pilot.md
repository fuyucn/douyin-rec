# Bun Runtime Pilot

Issue #831 covers a reversible local runtime pilot. Node remains the default runtime and all production entrypoints keep their existing commands.

## First slice

- `pnpm serve:local` continues to run the bundled CLI with Node.
- `pnpm serve:local:bun` runs the same bundled CLI with Bun and accepts `DOUYIN_REC_ROOT` and `DREC_PORT` overrides.
- Docker, worker installation, systemd, SSH transport commands, and release workflows remain Node-based.

The acceptance surface is deliberately the existing bundle rather than a second Bun build. This keeps the pilot reversible and exercises the runtime APIs that production actually uses.

## Acceptance checks

1. Build the existing bundle with `pnpm bundle`.
2. Run `node dist/douyin-rec.mjs --version` and `bun dist/douyin-rec.mjs --version`; both must return the same version.
3. Start `pnpm run serve:local:bun` with a temporary `DOUYIN_REC_ROOT` and an unused `DREC_PORT`; `GET /api/version` and `GET /api/tasks` must return HTTP 200, and `<root>/db/drec.db` must exist and be non-empty.
4. Run `bun x vitest run test/app/recorder-process.test.ts --maxWorkers=1 --minWorkers=1`; the child-process integration test must pass.
5. Run `bun x vitest run test/app/bun-recorder-runtime.test.ts --maxWorkers=1 --minWorkers=1`; the isolated Bun recorder test must report Bun 1.5.x, use offline Bilibili responses, start the fake ffmpeg process, and remove the credential file on stop. The same test also passes under Node 24 by launching Bun explicitly as the child runtime.
6. Run `pnpm exec vitest run test/app/bun-recorder-runtime.test.ts --maxWorkers=1 --minWorkers=1`; the test detects Bun in `PATH`, runs the Bun child on Node, and skips when Bun is unavailable.
7. Run `bun scripts/bun-runtime-check.mjs provider`; this performs a read-only anonymous request through the real Douyin `getRoomInfoByWeb` path, including the vendored `a_bogus` signer. It discovers a public room id from the landing page, never uses account credentials, and reports the Bun version and response shape.
8. In the existing Linux runtime image, mount the Bun 1.5.0 executable and this script, then run `MESIO_CHECK_BIN=/app/bin/mesio BILIUP_CHECK_BIN=/usr/local/bin/biliup FFMPEG_CHECK_BIN=/usr/bin/ffmpeg bun /tmp/bun-runtime-check.mjs native`; this executes the installed Linux binaries with Bun and `--network none`, without recording or uploading.
9. In a Linux/arm64 Bun 1.5.0 container after `bun install`, run `bun scripts/bun-runtime-check.mjs recorder`; this runs the recorder integration test with one worker and a temporary data root.

On the current macOS host, the existing server's default `listen(port)` resolves to the `localhost` loopback address rather than `127.0.0.1` under both Node and Bun. The smoke check therefore uses `http://localhost:<port>`, matching the server's own startup log and preserving the existing host-selection behavior.

## Compatibility findings

Verified locally with Node `v24.15.0` and Bun `1.5.0`:

- `dist/douyin-rec.mjs --version` returns the same application version under both runtimes.
- `node:sqlite` can open the service database under Bun for the tested schema initialization path.
- The bundled service starts under Bun with an isolated temporary data root; `/api/version` and `/api/tasks` respond successfully and `db/drec.db` is created.
- The existing `test/app/recorder-process.test.ts` child-process integration test passes when Vitest is launched by Bun.
- Under Bun 1.5, `NodeRecordSpawner`'s `process.execPath` default launches the bundled CLI as a Bun child; the child imports the registered Bilibili platform, executes a local fetch fixture, starts a fake ffmpeg process, and on SIGTERM stops ffmpeg and removes the 0600 credential file.
- The same recorder-flow test passes under Node 24 with an explicit Bun child, confirming that the test exercises the child runtime separately from the Vitest host.

Compatibility boundary for later slices:

- Platform registration, Bilibili stream resolution, child process startup/signals, and credential cleanup passed the isolated local flow.
- Bun 1.5.0 on macOS and Linux/arm64 completed the anonymous Douyin Web provider path. The check discovered a public room id from `https://live.douyin.com/`, executed `getRoomInfoByWeb` and its vendored `ABogus.generateAbogus` request, and received a valid HTTP/API response with `api=web`, owner, and live id fields. The check used no account cookie and did not request a stream upload.
- In the existing Linux/arm64 runtime image, Bun 1.5.0 executed mesio `0.9.2`, biliup `1.3.4`, and ffmpeg `5.1.9` version commands successfully. The commands were run with `--network none`; no recording or upload was started.
- The Bun recorder integration test passed under Linux/arm64 Bun 1.5.0 after a fresh Bun dependency install, using only offline Bilibili responses and a fake ffmpeg process.
- The Docker image, worker installer, release archives, and remote SSH command strings still select `node`; changing those would alter deployment topology and requires a separate acceptance slice.
- The root package `engines` and CI workflows remain Node-only. A future default-runtime proposal must define Bun's supported version, dependency installation, native module policy, and rollback path before changing them.

## Later slices

Remaining compatibility slices:

1. Validate Douyin websocket danmaku signing and an actual stream delivery against a supported Linux host while retaining an isolated data root.
2. Exercise mesio and biliup as children of a Bun-spawned recorder; the current native check only executes their version commands and does not record or submit.
3. Decide whether Bun is an optional operator runtime or a production runtime; only then consider installer, Docker, CI, and release changes.
