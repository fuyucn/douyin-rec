import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const SELECTORS = { DOUYIN_REC_ROOT: 'root', DOUYIN_REC_DB: 'dbPath', DOUYIN_REC_OUTPUT: 'outputDir',
  DOUYIN_REC_HUB_CONFIG: 'hubConfig', DOUYIN_REC_HUB_CONFIG_JSON: 'hubConfigJson' };
const EMPTY = ['RootDirectory', 'RootImage', 'BindPaths', 'BindReadOnlyPaths', 'TemporaryFileSystem',
  'MountImages', 'ExtensionImages', 'PAMName', 'PassEnvironment', 'UnsetEnvironment',
  'ExecStartPre', 'ExecStartPost', 'ExecCondition', 'ExecStop', 'ExecStopPost',
  'RuntimeDirectory', 'StateDirectory', 'CacheDirectory', 'LogsDirectory', 'ConfigurationDirectory'];
const NO = ['PrivateMounts', 'PrivateTmp', 'PrivateUsers', 'DynamicUser', 'ProtectHome', 'ProtectSystem'];
const PROPERTIES = ['LoadState', 'ActiveState', 'SubState', 'MainPID', 'ControlPID', 'Job',
  'NeedDaemonReload', 'WorkingDirectory', 'ExecStart', 'Environment', 'EnvironmentFiles', ...EMPTY, ...NO];
const hold = reason => { throw new Error(reason); };
const digest = value => createHash('sha256').update(value).digest('hex');
const hashFile = path => digest(readFileSync(path));

function command(args) {
  try { return execFileSync('systemctl', args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    if (args[0] === 'show' && [1, 4].includes(error.status)
      && /^LoadState=not-found$/m.test(error.stdout ?? '')) return error.stdout;
    hold('unknown-service-command');
  }
}

function plainPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || !/^\/[A-Za-z0-9_./@+-]*$/.test(path)
    || resolve(path) !== path) hold('unknown-path');
  let current = '/';
  for (const part of path.split('/').filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) continue;
    if (lstatSync(current).isSymbolicLink()) hold('unknown-path');
  }
  return path;
}

function identity(path) {
  plainPath(path);
  let anchor = path;
  while (!existsSync(anchor)) anchor = dirname(anchor);
  const stat = lstatSync(anchor);
  if ((!stat.isDirectory() && !stat.isFile()) || realpathSync(anchor) !== anchor) hold('unknown-root-identity');
  return { path: anchor, dev: stat.dev, ino: stat.ino, directory: stat.isDirectory() };
}

function assignments(text, target, lines = false) {
  const values = lines ? text.split('\n') : text.trim().split(/ +/);
  for (const raw of values) {
    const value = raw.trim();
    if (!value || value.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s"'\\%]*)$/.exec(value);
    if (!match) hold('unknown-environment');
    const [, key, content] = match;
    if ((key.startsWith('DOUYIN_REC_') && !(key in SELECTORS))
      || key === 'NODE_OPTIONS' || key.startsWith('LD_')) hold('unknown-environment');
    target[key] = content;
  }
}

function environmentFiles(raw, env) {
  let rest = raw;
  const files = [];
  while (rest) {
    const match = /^(\/[^\s()]+) \(ignore_errors=(?:yes|no)\)(?: |$)/.exec(rest);
    if (!match) hold('unknown-environment-files');
    const file = plainPath(match[1]);
    assignments(readFileSync(file, 'utf8'), env, true);
    files.push({ path: file, sha256: hashFile(file) });
    rest = rest.slice(match[0].length);
  }
  return files;
}

function effectiveProperties(service) {
  const text = command(['show', service, '--all', '--no-pager', '--property=' + PROPERTIES.join(',')]);
  const values = {};
  for (const line of text.trimEnd().split('\n')) {
    const split = line.indexOf('=');
    const key = line.slice(0, split);
    if (split < 1 || !(PROPERTIES.includes(key)) || key in values) hold('unknown-service-properties');
    values[key] = line.slice(split + 1);
  }
  if (PROPERTIES.some(key => !(key in values))) hold('unknown-service-properties');
  if (values.NeedDaemonReload !== 'no' || values.ActiveState !== 'inactive' || values.SubState !== 'dead'
    || values.MainPID !== '0' || values.ControlPID !== '0' || !['', '0'].includes(values.Job)) hold('unknown-service-not-stopped');
  return values;
}

function directArguments(text) {
  const match = /^\{ path=(\/[^ ;]+) ; argv\[\]=(.*?) ; ignore_errors=no ;[^{}]* \}$/.exec(text);
  if (!match || /["'\\%$\n]/.test(match[2])) hold('unknown-service-command');
  const args = match[2].split(' ');
  if (args[0] !== match[1] || !['node', 'nodejs'].includes(basename(args[0])) || !isAbsolute(args[0]) || !isAbsolute(args[1] ?? '')
    || args[2] !== 'task' || args[3] !== 'serve') hold('unknown-service-command');
  let index = 4;
  while (index < args.length) {
    if (args[index] === '--hub' && index === args.length - 1) { index++; continue; }
    if (!['--port', '--host'].includes(args[index]) || !/^[A-Za-z0-9_.:-]+$/.test(args[index + 1] ?? '')) hold('unknown-service-command');
    index += 2;
  }
  return args;
}

function selectedEnvironment(properties) {
  const env = {};
  for (const line of command(['show-environment']).split('\n')) {
    const key = line.slice(0, line.indexOf('='));
    if (key in SELECTORS || key.startsWith('DOUYIN_REC_') || key === 'NODE_OPTIONS' || key.startsWith('LD_')) hold('unknown-manager-environment');
  }
  assignments(properties.Environment, env);
  const files = environmentFiles(properties.EnvironmentFiles, env);
  const options = {};
  if (Object.keys(SELECTORS).some(name => name in env && !env[name])) hold('unknown-environment');
  for (const [name, key] of Object.entries(SELECTORS)) if (env[name]) options[key] = key === 'hubConfigJson' ? JSON.parse(env[name]) : plainPath(env[name]);
  if (!options.root) hold('unknown-service-root');
  return { files, options };
}

function inventory(service) {
  const properties = effectiveProperties(service);
  if (!['loaded', 'not-found'].includes(properties.LoadState)) hold('unknown-service-load-state');
  if (EMPTY.some(key => properties[key] !== '') || NO.some(key => properties[key] !== 'no')) hold('unknown-service-namespace');
  if (properties.LoadState === 'not-found') {
    if (['ExecStart', 'Environment', 'EnvironmentFiles', 'WorkingDirectory'].some(key => properties[key])) hold('unknown-service-properties');
    return { properties };
  }
  const cwd = plainPath(properties.WorkingDirectory);
  if (existsSync(join(cwd, '.env'))) hold('unknown-dotenv');
  const args = directArguments(properties.ExecStart);
  if (plainPath(args[1]) !== join(cwd, 'dist/douyin-rec.mjs')) hold('unknown-service-command');
  return { properties, ...selectedEnvironment(properties), cwd, args };
}

function tree(root) {
  const entries = new Map();
  if (!existsSync(root)) return {};
  function visit(path) {
    const stat = lstatSync(path);
    const key = relative(root, path);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) hold('unknown-install-assets');
    if (key) entries.set(key, stat.isDirectory() ? null : hashFile(path));
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  }
  visit(root);
  return Object.fromEntries(entries);
}

function assetTree(source, target, files) {
  const entries = tree(source);
  if (!existsSync(source) || !lstatSync(source).isDirectory()) hold('unknown-install-assets');
  files[target] = null;
  for (const [key, hash] of Object.entries(entries)) {
    if (hash !== null && !runtimeAsset(target + '/' + key)) hold('unknown-install-assets');
    files[target + '/' + key] = hash;
  }
}

function assets(options) {
  const files = {};
  for (const name of ['dist', 'bin']) assetTree(join(options.candidateDir, 'packages/base', name), name, files);
  if (options.packages.split(',').includes('web')) { files.web = null; assetTree(join(options.candidateDir, 'packages/web/dist'), 'web/dist', files); }
  if (options.role === 'master') {
    const target = join(options.root, 'config/hub.config.example.json');
    files['config/hub.config.example.json'] = hashFile(existsSync(target) ? target : join(options.candidateDir, 'packages/hub/config/hub.config.example.json'));
  }
  files['manifest.json'] = hashFile(join(options.candidateDir, 'manifest.json'));
  files.VERSION = hashFile(join(options.candidateDir, 'VERSION'));
  for (const name of ['config', 'db', 'recordings', 'stage']) files[name] = null;
  return files;
}

function stableIdentity(value) {
  const stat = lstatSync(value.path);
  if (stat.isDirectory() !== value.directory || stat.dev !== value.dev || stat.ino !== value.ino
    || realpathSync(value.path) !== value.path) hold('unknown-root-drift');
}

function validateReport(result) {
  if (!result || Object.keys(result).sort().join(',') !== 'code,counts,reasons,schema,status'
    || result.schema !== 1 || ![0, 1, 2].includes(result.code)
    || result.status !== ['compatible', 'blocked', 'unknown'][result.code]
    || !result.counts || typeof result.counts !== 'object' || Array.isArray(result.counts)
    || Object.values(result.counts).some(value => !Number.isSafeInteger(value) || value < 0)
    || !Array.isArray(result.reasons) || (result.code === 0 ? result.reasons.length !== 0 : result.reasons.length === 0)
    || result.reasons.some(reason => typeof reason !== 'string')) hold('unknown-scanner-report');
  if (result.code !== 0) hold(result.code === 1 ? 'incompatible-protected-records' : 'unknown-proof-inventory');
}

function scanAll(scan, candidate, inventories, bootstrapRoot) {
  for (const options of inventories) {
    if (bootstrapRoot === options.root) continue;
    validateReport(scan({ ...options, candidate }));
  }
}

function runtimeAsset(file) {
  if (file.startsWith('dist/')) return file === 'dist/douyin-rec.mjs';
  if (file.startsWith('bin/')) return ['bin/mesio', 'bin/biliup'].includes(file);
  return file.startsWith('web/dist/') && /\.(?:html|js|css|map|svg|png|ico|woff2?)$/.test(file);
}

function replacementAssets(root) {
  for (const name of ['dist', 'bin', 'web/dist']) {
    const entries = tree(join(root, name));
    for (const [file, hash] of Object.entries(entries)) {
      if (hash === null) continue;
      if (!runtimeAsset(name + '/' + file)) hold('unknown-replacement-assets');
    }
  }
}

function stagedConfig(options) {
  return { env: hashFile(join(options.candidateDir, 'proposed.env')),
    unit: hashFile(join(options.candidateDir, 'proposed.service')),
    scanner: hashFile(options.scanner), manifest: hashFile(join(options.candidateDir, 'manifest.json')),
    archive: hashFile(join(options.candidateDir, 'worker.tar.gz')), helper: hashFile(new URL(import.meta.url)) };
}

function postConfig(options, current) {
  const staged = readFileSync(join(options.candidateDir, 'proposed.service'), 'utf8');
  const exec = /^ExecStart=(.*)$/m.exec(staged)?.[1]?.split(' ');
  if (current.cwd !== options.root || !isDeepStrictEqual(current.options, { root: options.root })
    || current.files?.length !== 1 || current.files[0].path !== options.envFile
    || hashFile(options.envFile) !== hashFile(join(options.candidateDir, 'proposed.env'))
    || hashFile(options.unitFile) !== hashFile(join(options.candidateDir, 'proposed.service'))
    || !isDeepStrictEqual(current.args, exec)) hold('unknown-installed-configuration');
}

function receiptOf(options, inputs, selected) {
  const receipt = JSON.parse(readFileSync(options.receipt, 'utf8'));
  if (receipt.schema !== 1 || receipt.root !== options.root || receipt.service !== options.service
    || !isDeepStrictEqual(receipt.inputs, inputs) || !isDeepStrictEqual(receipt.selected, selected)) hold('unknown-install-receipt');
  for (const root of receipt.roots) stableIdentity(root);
  return receipt;
}

function before(options, context) {
  const { scan, candidate, current, selected, inputs } = context;
  if (existsSync(join(options.root, '.env'))) hold('unknown-dotenv');
  const inventories = [current.options, { root: options.root }].filter(Boolean);
  scanAll(scan, candidate, inventories);
  replacementAssets(options.root);
  const fresh = !existsSync(options.root) || readdirSync(options.root).length === 0;
  if (fresh && inventories.some(value => value.root === options.root && Object.keys(value).length !== 1)) hold('unknown-bootstrap-external-inventory');
  const roots = inventories.flatMap(value => ['root', 'dbPath', 'outputDir', 'hubConfig']
    .filter(key => value[key] !== undefined).map(key => identity(value[key])));
  if (!isDeepStrictEqual(current, inventory(options.service))) hold('unknown-service-drift');
  writeFileSync(options.receipt, JSON.stringify({ schema: 1, root: options.root, service: options.service,
    inputs, selected, inventories, roots, fresh, serviceState: current }), { mode: 0o600, flag: 'wx' });
}

function created(options, context) {
  const receipt = receiptOf(options, context.inputs, context.selected);
  const initial = { config: null, db: null, recordings: null, stage: null };
  if (!isDeepStrictEqual(receipt.serviceState, context.current)) hold('unknown-service-drift');
  if (receipt.fresh && !isDeepStrictEqual(tree(options.root), initial)) hold('unknown-bootstrap-inventory');
  receipt.installedRoot = identity(options.root);
  writeFileSync(options.receipt, JSON.stringify(receipt), { mode: 0o600 });
}

function installedAssets(root, selected) {
  for (const [file, hash] of Object.entries(selected)) {
    const path = join(root, file);
    plainPath(path);
    if (!existsSync(path) || (hash === null ? !lstatSync(path).isDirectory()
      : !lstatSync(path).isFile() || hashFile(path) !== hash)) hold('unknown-installed-assets');
  }
}

function after(options, context) {
  const { scan, candidate, current, selected, inputs } = context;
  const receipt = receiptOf(options, inputs, selected);
  if (!receipt.installedRoot || receipt.installedRoot.path !== options.root) hold('unknown-install-receipt');
  stableIdentity(receipt.installedRoot);
  postConfig(options, current);
  installedAssets(options.root, selected);
  if (receipt.fresh && !isDeepStrictEqual(tree(options.root), selected)) hold('unknown-bootstrap-inventory');
  scanAll(scan, candidate, [...receipt.inventories, current.options], receipt.fresh ? options.root : undefined);
  if (!isDeepStrictEqual(current, inventory(options.service))) hold('unknown-service-drift');
}

export async function guard(options) {
  plainPath(options.root);
  plainPath(options.envFile);
  plainPath(options.unitFile);
  const candidate = JSON.parse(readFileSync(join(options.candidateDir, 'manifest.json'), 'utf8'));
  const scan = (await import(pathToFileURL(options.scanner).href)).checkProofCompatibility;
  if (typeof scan !== 'function') hold('unknown-scanner-report');
  const phase = new Map([['before', before], ['created', created], ['after', after]]).get(options.phase);
  if (!phase) hold('unknown-install-phase');
  phase(options, { scan, candidate, current: inventory(options.service), selected: assets(options), inputs: stagedConfig(options) });
  return { schema: 1, code: 0, status: 'compatible', phase: options.phase, reasons: [] };
}

function isMain() {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}

if (isMain()) {
  let result;
  try {
    const [phase, root, service, candidateDir, scanner, receipt, packages, role, envFile, unitFile] = process.argv.slice(2);
    if (process.argv.length !== 12) hold('unknown-install-arguments');
    result = await guard({ phase, root, service, candidateDir, scanner, receipt, packages, role, envFile, unitFile });
  } catch (error) {
    const reason = /^(?:unknown-|incompatible-)[a-z-]+$/.test(error.message) ? error.message : 'unknown-install-inventory';
    const code = reason.startsWith('incompatible-') ? 1 : 2;
    result = { schema: 1, code, status: code === 1 ? 'blocked' : 'unknown', reasons: [reason] };
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.code;
}
