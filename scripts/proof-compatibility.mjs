import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const FAMILIES = ['live-pump', 'live-ack-history', 'rolling', 'proc-queue', 'master-journal'];
const UPLOAD_KINDS = new Set(['biliup', 'upload-part', 'upload-prep', 'reconcile-part', 'cleanup-part']);
const TABLES = new Set(['sqlite_sequence', 'tasks', 'settings', 'merge_jobs', 'upload_limits', 'room_sessions',
  'sync_jobs', 'sync_candidates', 'sync_job_events', 'sync_job_steps', 'sync_node_states', 'sync_parts',
  'proc_jobs', 'proc_runner_lease', 'proc_order_cursor', 'proc_lease_reservation', 'notify_outbox']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unknown = reason => { throw new Error(reason); };

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) unknown('invalid-root');
  for (const prefix of ['/tmp', '/var']) {
    if ((path === prefix || path.startsWith(prefix + '/')) && realpathSync(prefix) === '/private' + prefix) {
      path = '/private' + path;
    }
  }
  return resolve(path);
}

function stat(path, optional = false) {
  try {
    const value = lstatSync(path);
    if (value.isSymbolicLink() || !(value.mode & 0o444)
      || (value.isDirectory() && !(value.mode & 0o111))) unknown('unreadable-root');
    return value;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    unknown('unreadable-root');
  }
}

function safePath(path, optional = false) {
  let current = '/';
  let value = stat(current);
  for (const part of absolute(path).split('/').filter(Boolean)) {
    current = join(current, part);
    value = stat(current, optional);
    if (!value) return undefined;
  }
  return value;
}

function json(path) {
  if (!safePath(path)?.isFile()) unknown('unreadable-record');
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { unknown('unreadable-record'); }
}

function candidateFamilies(candidate) {
  const capability = candidate?.proofCompatibility;
  if (!object(capability) || ![1, 2].includes(capability.schema) || !object(capability.families)
    || (capability.schema === 2 && Object.keys(capability.families).length === 0)) unknown('unknown-candidate');
  for (const [family, value] of Object.entries(capability.families)) {
    if (!FAMILIES.includes(family) || !object(value) || !Array.isArray(value.schemas)
      || value.schemas.length === 0 || value.schemas.some(schema => !Number.isSafeInteger(schema) || schema < 1)
      || value.retain !== true || value.noReplay !== true
      || !['proof-required', 'reject-protected'].includes(value.cleanup)
      || ((value.qualifier !== undefined || capability.schema === 2) && (capability.schema !== 2 || family !== 'live-pump'
        || value.qualifier !== 'account-bound-only' || value.cleanup !== 'proof-required'))) unknown('unknown-candidate');
  }
  return capability.families;
}

function accountBound(value) {
  const account = value?.submissionAccount;
  return value?.submissionProofVersion === 1 && object(account)
    && account.targetId === 'bilibili-upos' && /^[a-f0-9]{64}$/.test(account.accountHash)
    && value.parts.every(part => isDeepStrictEqual(part.submissionAccount, account))
    && (value.pending === undefined || isDeepStrictEqual(value.pending.submissionAccount, account));
}

function addRecord(context, family, schema, value) {
  context.counts[family] = (context.counts[family] ?? 0) + 1;
  const support = context.families[family];
  if (!support?.schemas.includes(schema)
    || (support.qualifier === 'account-bound-only' && !accountBound(value))) context.blocked = true;
}

function addRoot(context, path, optional = false) {
  const full = absolute(path);
  namespacePath(context, full);
  const value = safePath(full, optional);
  if (!value) return;
  if (!value.isDirectory()) unknown('unreadable-root');
  context.roots.add(full);
}

function addHubConfig(context, value) {
  if (typeof value === 'string') { namespacePath(context, value); value = json(absolute(value)); }
  if (!object(value)) unknown('unknown-hub-config');
  if (value.stageDir !== undefined) addRoot(context, value.stageDir);
  if (value.dataRoot !== undefined) addRoot(context, value.dataRoot);
  const workers = value.workers ?? value.tenants ?? [];
  if (!Array.isArray(workers)) unknown('unknown-hub-config');
  for (const worker of workers) {
    if (!object(worker)) unknown('unknown-hub-config');
    if (worker.kind === 'local') addRoot(context, worker.dataRoot);
    else if (!['ssh', 'tailscale-ssh'].includes(worker.kind)) unknown('unknown-hub-config');
  }
}

function readTopology(context, options, fresh) {
  const file = join(context.root, 'config', 'proof-topology.json');
  if (!safePath(file, true)) {
    if (!fresh) unknown('missing-topology');
    return;
  }
  const topology = json(file);
  if (!object(topology) || topology.schema !== 1 || topology.complete !== true
    || absolute(topology.root) !== context.root || !Array.isArray(topology.extraRoots)) unknown('unknown-topology');
  for (const path of topology.extraRoots) addRoot(context, path);
  for (const key of ['dbPath', 'outputDir', 'hubConfig']) {
    if (key === 'hubConfig' && topology[key] !== undefined && options.hubConfigJson !== undefined) {
      unknown('conflicting-topology');
    }
    if (topology[key] !== undefined && options[key] !== undefined
      && absolute(topology[key]) !== absolute(options[key])) unknown('conflicting-topology');
    if (topology[key] !== undefined) options[key] = absolute(topology[key]);
  }
}

function isFresh(root) {
  const value = safePath(root, true);
  if (!value) return true;
  if (!value.isDirectory()) unknown('unreadable-root');
  return readdirSync(root).length === 0;
}

function tableColumns(db, table) {
  return db.prepare('PRAGMA table_info("' + table + '")').all().map(column => column.name);
}

function parseColumn(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  try { return JSON.parse(raw); }
  catch { unknown('unreadable-database-record'); }
}

function discoverTaskRoots(context, db, columns, options) {
  if (!columns.includes('outDir')) unknown('unknown-control-schema');
  for (const row of db.prepare('SELECT outDir FROM tasks').iterate()) {
    if (row.outDir !== null && row.outDir !== '') addRoot(context, row.outDir);
  }
  const settings = tableColumns(db, 'settings');
  if (!settings.includes('key') || !settings.includes('value')) unknown('unknown-control-schema');
  const hub = db.prepare("SELECT value FROM settings WHERE key = 'hubConfig'").get();
  if (hub?.value && !options.hubConfig && !options.hubConfigJson) addHubConfig(context, parseColumn(hub.value));
}

function queueRow(context, row, version) {
  const params = parseColumn(row.params);
  const inputs = parseColumn(row.inputs);
  const target = parseColumn(row.targetState);
  if (!object(params) || !Array.isArray(inputs)) unknown('unreadable-database-record');
  if (UPLOAD_KINDS.has(row.kind) || target !== undefined || params.submissionProofVersion !== undefined
    || params.proof !== undefined || params.protected !== undefined) addRecord(context, 'proc-queue', version);
  for (const file of [...inputs, params.ctx?.file, params.sidecarPath]) {
    if (file !== undefined) addRoot(context, dirname(absolute(file)));
  }
}

function scanQueue(context, db) {
  const version = Number(db.prepare('PRAGMA user_version').get().user_version);
  if (!Number.isSafeInteger(version) || version < 1 || version > 6) unknown('unknown-queue-schema');
  const columns = tableColumns(db, 'proc_jobs');
  if (!['kind', 'state', 'params', 'inputs'].every(column => columns.includes(column))) unknown('unknown-queue-schema');
  const target = columns.includes('targetState') ? 'targetState' : 'NULL AS targetState';
  for (const row of db.prepare('SELECT kind, state, params, inputs, ' + target + ' FROM proc_jobs').iterate()) {
    queueRow(context, row, version);
  }
}

function scanDatabase(context, path, options) {
  namespacePath(context, path);
  if (context.databases.has(path)) return;
  if (!safePath(path)?.isFile()) unknown('unreadable-database');
  context.databases.add(path);
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; BEGIN');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') unknown('unreadable-database');
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
    if (names.some(name => !TABLES.has(name))
      || !names.some(name => ['tasks', 'sync_jobs', 'proc_jobs', 'room_sessions', 'notify_outbox'].includes(name))) unknown('unknown-database-schema');
    if (names.includes('notify_outbox') && !['id', 'at', 'task_id', 'room', 'want_webhook', 'payload', 'acked']
      .every(column => tableColumns(db, 'notify_outbox').includes(column))) unknown('unknown-database-schema');
    if (!names.includes('proc_jobs') && db.prepare('PRAGMA user_version').get().user_version !== 0) unknown('unknown-control-schema');
    if (names.includes('tasks')) discoverTaskRoots(context, db, tableColumns(db, 'tasks'), options);
    if (names.includes('proc_jobs')) scanQueue(context, db);
    if (names.includes('sync_jobs') && tableColumns(db, 'sync_jobs').includes('uploadJournal')) {
      for (const row of db.prepare('SELECT uploadJournal FROM sync_jobs WHERE uploadJournal IS NOT NULL').iterate()) {
        unknown('unsupported-master-journal');
      }
    }
  } catch (error) {
    if (error.message?.startsWith('unknown-') || error.message === 'unsupported-master-journal') throw error;
    unknown('unreadable-database');
  } finally { db?.close(); }
}

function validateProof(value) {
  if (!object(value)) unknown('unknown-record-schema');
  if (value.submissionProofVersion !== undefined && value.submissionProofVersion !== 1) unknown('unknown-proof-schema');
  if (value.proof !== undefined && !['accepted', 'observed'].includes(value.proof)) unknown('unknown-proof-schema');
  if (value.submissionState !== undefined && !['intent', 'accepted'].includes(value.submissionState)) unknown('unknown-proof-schema');
  if (value.observation !== undefined && (!object(value.observation) || value.observation.version !== 1)) unknown('unknown-proof-schema');
  if (value.submissionAccount !== undefined && (!object(value.submissionAccount)
    || typeof value.submissionAccount.targetId !== 'string' || !value.submissionAccount.targetId
    || typeof value.submissionAccount.accountHash !== 'string' || !value.submissionAccount.accountHash)) unknown('unknown-proof-schema');
}

function scanSidecar(context, path, name) {
  if (/^live-pump-.*\.state\.json(?:\.archived-[^.]+)?\.confirmed$/.test(name)) {
    for (const line of readFileSync(path, 'utf8').split('\n').filter(value => value.trim())) {
      let entry;
      try { entry = JSON.parse(line); } catch { unknown('unreadable-record'); }
      if (!object(entry) || !Number.isSafeInteger(entry.index) || typeof entry.bv !== 'string') unknown('unknown-ack-schema');
      addRecord(context, 'live-ack-history', 1);
    }
    return;
  }
  const live = /^live-pump-.*\.state\.json(?:\.archived-[^.]+)?$/.test(name);
  if (!live && !name.endsWith('.rolling.json')) return;
  const value = json(path);
  if (!object(value)) unknown('unknown-record-schema');
  const schema = value.schemaVersion ?? (live ? undefined : 1);
  if (live ? schema !== 1 || !Array.isArray(value.parts) : ![1, 2].includes(schema)
    || !Array.isArray(value.segments) || !Array.isArray(value.confirmed)) unknown('unknown-record-schema');
  validateProof(value);
  if (live) {
    for (const part of value.parts) {
      validateProof(part);
      if (part.spoolPath !== undefined) addRoot(context, dirname(absolute(part.spoolPath)));
    }
    if (value.pending !== undefined) validateProof(value.pending);
    if (value.pending?.spoolPath !== undefined) addRoot(context, dirname(absolute(value.pending.spoolPath)));
  } else {
    for (const segment of value.segments) {
      if (!object(segment) || typeof segment.path !== 'string') unknown('unknown-record-schema');
      addRoot(context, dirname(absolute(segment.path)));
    }
  }
  addRecord(context, live ? 'live-pump' : 'rolling', schema, value);
}

function walk(context, path, options) {
  if (context.visited.has(path)) return;
  context.visited.add(path);
  if (++context.entries > 100000) unknown('inventory-limit');
  const value = safePath(path);
  if (value.isDirectory()) {
    for (const name of readdirSync(path)) walk(context, join(path, name), options);
    return;
  }
  if (!value.isFile()) unknown('unknown-root-entry');
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (/\.db(?:\.merged-[^.]+)?$/.test(name)) scanDatabase(context, path, options);
  else if (/\.db-(?:wal|shm)$/.test(name)) {
    if (!safePath(path.replace(/-(?:wal|shm)$/, ''), true)) unknown('orphan-database-journal');
  } else scanSidecar(context, path, name);
}

function discover(context, options, fresh) {
  const dbPath = options.dbPath ?? join(context.root, 'db', 'drec-control.db');
  namespacePath(context, dbPath);
  const control = safePath(dbPath, true);
  if (control) scanDatabase(context, dbPath, options);
  else if (!fresh || options.dbPath !== undefined) unknown('missing-control-database');
  if (options.outputDir) addRoot(context, options.outputDir);
  if (options.hubConfig) addHubConfig(context, options.hubConfig);
  if (options.hubConfigJson) addHubConfig(context, options.hubConfigJson);
  if (!options.hubConfig && !options.hubConfigJson) for (const name of ['hub.config.json', 'hub-config.json']) {
    const file = join(context.root, 'config', name);
    if (safePath(file, true)) addHubConfig(context, json(file));
  }
  for (const path of options.spoolRoots ?? []) addRoot(context, path);
  if (safePath(context.root, true)) addRoot(context, context.root);
  for (const path of context.roots) walk(context, path, options);
}

function namespacePath(context, path) {
  if (context.namespaceRoots && !context.namespaceRoots.some(root => absolute(path) === root || absolute(path).startsWith(root + '/'))) unknown('unknown-unmounted-root');
}

export function checkProofCompatibility(input) {
  const context = { counts: {}, roots: new Set(), databases: new Set(), visited: new Set(), entries: 0, blocked: false };
  try {
    const options = { ...input };
    context.families = candidateFamilies(options.candidate);
    if (options.namespaceRoots !== undefined) {
      if (!Array.isArray(options.namespaceRoots) || !options.namespaceRoots.length) unknown('unknown-mount-namespace');
      context.namespaceRoots = options.namespaceRoots.map(absolute);
    }
    context.root = absolute(options.root);
    namespacePath(context, context.root);
    const fresh = isFresh(context.root);
    readTopology(context, options, fresh);
    discover(context, options, fresh);
    const code = context.blocked ? 1 : 0;
    return { schema: 1, code, status: code ? 'blocked' : 'compatible', counts: context.counts,
      reasons: code ? ['incompatible-protected-records'] : [] };
  } catch (error) {
    const reason = /^(?:unknown-|unreadable-|missing-|conflicting-|unsupported-|invalid-|orphan-|inventory-)[a-z-]+$/.test(error.message)
      ? error.message : 'unreadable-inventory';
    return { schema: 1, code: 2, status: 'unknown', counts: context.counts, reasons: [reason] };
  }
}

function argumentsOf(args) {
  const options = { spoolRoots: [], namespaceRoots: undefined };
  const names = { '--root': 'root', '--db': 'dbPath', '--output': 'outputDir', '--hub-config': 'hubConfig' };
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    if (!value) unknown('invalid-arguments');
    if (flag === '--candidate') options.candidate = json(resolve(value));
    else if (flag === '--candidate-json') options.candidate = JSON.parse(value);
    else if (flag === '--hub-config-json') options.hubConfigJson = JSON.parse(value);
    else if (flag === '--spool-root') options.spoolRoots.push(value);
    else if (flag === '--namespace-root') (options.namespaceRoots ??= []).push(value);
    else if (names[flag]) options[names[flag]] = value;
    else unknown('invalid-arguments');
  }
  for (const [key, name] of [['dbPath', 'DOUYIN_REC_DB'], ['outputDir', 'DOUYIN_REC_OUTPUT']]) {
    const value = process.env[name];
    if (value && options[key] && absolute(value) !== absolute(options[key])) unknown('conflicting-topology');
    if (value) options[key] ??= value;
  }
  const hubPath = process.env.DOUYIN_REC_HUB_CONFIG?.trim();
  if (hubPath && options.hubConfig && absolute(hubPath) !== absolute(options.hubConfig)) unknown('conflicting-topology');
  options.hubConfig ??= hubPath || undefined;
  const hubJson = process.env.DOUYIN_REC_HUB_CONFIG_JSON;
  if (hubJson?.trim()) {
    const value = JSON.parse(hubJson);
    if (options.hubConfigJson && JSON.stringify(options.hubConfigJson) !== JSON.stringify(value)) unknown('conflicting-topology');
    options.hubConfigJson ??= value;
  }
  return options;
}

function isMain() {
  if (!process.argv[1]) return false;
  if (process.argv[1] === '-' || import.meta.url === pathToFileURL(resolve(process.argv[1])).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}

if (isMain()) {
  let result;
  try { result = checkProofCompatibility(argumentsOf(process.argv.slice(2))); }
  catch { result = { schema: 1, code: 2, status: 'unknown', counts: {}, reasons: ['invalid-arguments'] }; }
  console.log(JSON.stringify(result));
  process.exitCode = result.code;
}
