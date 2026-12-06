# 063 — Fresh database, no migrations (issue #767)

## Goal

The next release starts from a fresh local database. Runtime code creates the current schema directly and never migrates an old one. Any operator with existing data moves selected rows with an agent-driven, explicit procedure before starting the new version.

## Design

- `drec.db` is the only database path. Remove the four-file legacy merge and `migrateNodeDatabase`.
- A shared `fresh-schema` helper in `@drec/core` owns:
  - `FRESH_DB_VERSION = 1`;
  - `assertFreshDbVersion(db, path)`: `user_version` must be 0 or 1; anything else fails closed before writes;
  - `markFreshDbVersion(db)`: writes 1 after the current schema exists;
  - `assertTableColumns(db, table, required)`: reports every missing column.
- Control schema (`tasks/settings/merge_jobs`) is a single current `CREATE TABLE`. Required columns are checked before creating on an existing table; no `ALTER`, no backfill, no `DROP COLUMN`.
- Proc queue schema is `SCHEMA_VERSION = 1`. The DDL contains every current column; an existing `proc_jobs` with a missing column fails. No v1→v8 steps.
- Hub ledger creates current `sync_*` tables; old `winnerTenant`/`tenantId`/missing-column shapes fail. No `ALTER`/`RENAME`.
- Room stats creates the current `sessionBase` PK; old `startMs` PK fails instead of rebuilding.
- Upload limits creates the keyed table; the old single-row shape fails instead of renaming.
- Remove legacy paths/config fallback, `db-seed` compose service, and the old worker-id migration script. The agent performs any file/data move.
- Add fresh-schema tests: fresh DB at version 1; every module opens the same file; old `user_version` and old column shapes fail closed; no automatic file deletion.

## Operational migration (agent, not code)

1. Confirm master and workers have no recording or upload.
2. Stop the service; copy `db/` to a timestamped backup.
3. Export the rows that must survive (tasks/settings/selected ledger/queue/room-session/upload-limit rows) to SQL or JSON with the old binary.
4. Start the new version against an empty `drec.db`; it creates version 1.
5. Insert exported rows with an explicit mapping; verify counts, foreign keys, and `PRAGMA integrity_check`.
6. **必跑任务表逐列比对**（issue [#804](https://github.com/fuyucn/douyin-rec/issues/804)）：
   `node scripts/compare-db-tasks.mjs --old <备份库> --new <新库>`，退出码 1 即视为迁移失败并回滚。
   默认比对的列是上传模式与行为开关——`streamUpload`、`streamUploadSpool`、`rollingUpload`、
   `zeroDiskDelivery`、`outputFormat`、`danmu`、`useCookie`、`enabled`、`segmentSec`、`scheduleStart`、
   `scheduleEnd`。这些列漏导入不会报错，只会让行为静默改变（`streamUpload` 清零 = 直播直传全关）。
   需要更多列用 `--columns a,b`，核对具体值用 `--show-values`；脚本只读，输出只有任务 id 与列名。
7. Do not delete the backup until a recording and an upload have succeeded.

## Checklist

- [ ] Add `packages/core/src/fresh-schema.ts` and tests.
- [ ] Rewrite `packages/app/src/db.ts`; delete the db merge module and its tests.
- [ ] Rewrite proc queue `schema.ts`; update store.
- [ ] Rewrite ledger `initSchema`; delete ALTER/RENAME compatibility.
- [ ] Rewrite room stats and upload limits; remove node-database migration calls.
- [ ] Remove `migrateNodeDatabase`, `legacyDbPaths`, old config fallback, `db-seed`, worker-id migration script.
- [ ] Update/remove migration-matrix tests; add fresh/refusal tests.
- [ ] Update docs and release note; bump version and bundle.
- [ ] Full suite, typecheck, tooling typecheck, arch, CI.

## Non-goals

- No automatic data conversion, no best-effort import, no silent table rebuild.
- Recordings, stage, logs and file-based hub rules are not deleted.
