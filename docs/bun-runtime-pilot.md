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

- Platform registration, Bilibili stream resolution, child process startup/signals, and credential cleanup passed the isolated local flow; no real provider traffic, a_bogus signing, websocket, mesio native binary, or upload request was used.
- The Docker image, worker installer, release archives, and remote SSH command strings still select `node`; changing those would alter deployment topology and requires a separate acceptance slice.
- The root package `engines` and CI workflows remain Node-only. A future default-runtime proposal must define Bun's supported version, dependency installation, native module policy, and rollback path before changing them.

## Later slices

1. Validate Bun platform request signing, websocket danmaku, and stream delivery against a supported Linux host while retaining an isolated data root.
2. Test the actual mesio executable and external upload binaries from a Bun-spawned recorder; no production account or submission is needed for the initial checks.
3. Decide whether Bun is an optional operator runtime or a production runtime; only then consider installer, Docker, CI, and release changes.
