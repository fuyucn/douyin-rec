import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { command, dockerCommand, hold, imageIdentity, inspect, object, parsed, readContainer, safeEnvironmentKey } from './docker-proof-reader.mjs';
import { probeNamespace, scanNamespace } from './docker-proof-scan.mjs';

const SELECTORS = { DOUYIN_REC_ROOT: '--root', DOUYIN_REC_DB: '--db', DOUYIN_REC_OUTPUT: '--output',
  DOUYIN_REC_HUB_CONFIG: '--hub-config', DOUYIN_REC_HUB_CONFIG_JSON: '--hub-config-json' };
const SCANNER = new URL('./proof-compatibility.mjs', import.meta.url);
const SCANNER_SHA256 = 'SCqlknCRRs2IfbIUaVKNhr+GxA/AlRqrVq1ZvBCUOCQ=';
const within = (path, root) => path === root || path.startsWith(root + '/');
const report = (code, reason) => ({ schema: 1, code, status: ['compatible', 'blocked', 'unknown'][code], counts: {}, reasons: reason ? [reason] : [] });

function plainPath(value) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_./@+-]+$/.test(value)
    || posix.normalize(value) !== value || value === '/') hold('unknown-mount-path');
  return value;
}

function environment(config) {
  const values = {};
  if (!Array.isArray(config.Env)) hold('unknown-container-environment');
  for (const entry of config.Env) {
    if (typeof entry !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(entry)) hold('unknown-container-environment');
    const split = entry.indexOf('=');
    const key = entry.slice(0, split), value = entry.slice(split + 1);
    if (key in values || !safeEnvironmentKey(key)
      || (key.startsWith('DOUYIN_REC_') && !(key in SELECTORS) && key !== 'DOUYIN_REC_STATIC')) hold('unknown-container-environment');
    values[key] = value;
  }
  if (values.PATH !== '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin') hold('unknown-container-execution-path');
  if (!values.DOUYIN_REC_ROOT) hold('unknown-container-root');
  const args = [];
  for (const [key, flag] of Object.entries(SELECTORS)) if (key in values) {
    if (!values[key]) hold('unknown-container-selector');
    if (key === 'DOUYIN_REC_HUB_CONFIG_JSON') {
      if (!object(parsed(values[key]))) hold('unknown-container-selector');
    } else plainPath(values[key]);
    args.push(flag, values[key]);
  }
  return { root: values.DOUYIN_REC_ROOT, args };
}

function directCommand(container) {
  let executable = container.Path;
  let args = container.Args;
  if (!Array.isArray(args)) hold('unknown-container-command');
  if (['docker-entrypoint.sh', '/usr/local/bin/docker-entrypoint.sh'].includes(executable)) {
    if (!isDeepStrictEqual(container.Config.Entrypoint, [executable])
      || !isDeepStrictEqual(container.Config.Cmd, args)) hold('unknown-container-command');
    [executable, ...args] = args;
  }
  if (container.Config?.WorkingDir !== '/app' || !['node', '/usr/local/bin/node', '/usr/bin/node'].includes(executable)
    || !['dist/douyin-rec.mjs', '/app/dist/douyin-rec.mjs'].includes(args[0])
    || args[1] !== 'task' || args[2] !== 'serve') hold('unknown-container-command');
  const seen = new Set();
  for (let index = 3; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) hold('unknown-container-command');
    seen.add(flag);
    if (flag === '--hub') continue;
    if (!['--port', '--host'].includes(flag) || !/^[A-Za-z0-9_.:-]+$/.test(args[++index] ?? '')) hold('unknown-container-command');
  }
}

function mountedInventory(docker, container, root) {
  if (!Array.isArray(container.Mounts) || !container.Mounts.length) hold('unknown-container-mounts');
  const volumes = [];
  const mounts = [];
  for (const value of container.Mounts) {
    if (!object(value) || !['bind', 'volume'].includes(value.Type) || typeof value.RW !== 'boolean') hold('unknown-container-mounts');
    const source = plainPath(value.Source), destination = plainPath(value.Destination);
    if ((value.Type === 'bind' && value.Propagation !== 'rprivate')
      || (value.Type === 'volume' && value.Propagation !== '')) hold('unknown-mount-propagation');
    if (destination === '/root/.ssh/vps.key' && value.Type === 'bind' && value.RW === false) continue;
    if (['/app', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/dev', '/proc', '/sys', '/etc', '/root', '/tmp', '/var'].some(path => within(destination, path) || within(path, destination))) hold('unknown-container-mounts');
    if (value.Type === 'volume') {
      if (typeof value.Name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value.Name)) hold('unknown-volume');
      const volume = inspect(docker, 'volume', value.Name);
      if (volume.Name !== value.Name || volume.Driver !== 'local' || volume.Scope !== 'local'
        || volume.Mountpoint !== source || (volume.Options != null && (!object(volume.Options) || Object.keys(volume.Options).length))) hold('unknown-volume');
      volumes.push(volume);
    }
    if (mounts.some(mount => mount.destination === destination)) hold('unknown-container-mounts');
    mounts.push({ source, destination, type: value.Type });
  }
  const base = mounts.find(mount => mount.destination === root);
  const database = mounts.find(mount => mount.destination === root + '/db');
  if (!base || base.type !== 'bind' || !database || database.type !== 'volume') hold('unknown-container-mounts');
  for (const mount of mounts) for (const parent of mounts) {
    if (mount !== parent && within(mount.destination, parent.destination)
      && !(mount === database && parent === base)) hold('unknown-nested-mount');
  }
  if (mounts.some((mount, index) => mounts.some((other, offset) => offset !== index
    && (within(mount.source, other.source) || within(other.source, mount.source))))) hold('unknown-mount-alias');
  return { mounts, volumes, base, database };
}

export function dockerProofInventory(docker, options) {
  const engine = parsed(command(docker, ['info', '--format', '{{json .ID}}']));
  if (typeof engine !== 'string' || !engine) hold('unknown-docker-engine');
  const container = inspect(docker, 'container', options.container);
  containerState(container);
  if (!/^[a-f0-9]{64}$/.test(container.Id ?? '') || !object(container.Config) || !object(container.State)
    || !object(container.HostConfig) || container.State.Paused || container.State.Restarting
    || container.State.Dead || container.HostConfig.VolumesFrom?.length
    || (container.HostConfig.VolumesFrom != null && !Array.isArray(container.HostConfig.VolumesFrom))
    || (container.HostConfig.Tmpfs != null && !object(container.HostConfig.Tmpfs))
    || Object.keys(container.HostConfig.Tmpfs ?? {}).length) hold('unknown-container-identity');
  const host = container.HostConfig;
  if (host.Privileged !== false || (host.PidMode ?? '') !== ''
    || (host.CapAdd != null && (!Array.isArray(host.CapAdd)
      || host.CapAdd.some(value => typeof value !== 'string' || ['SYS_ADMIN', 'ALL', 'CAP_SYS_ADMIN'].includes(value.toUpperCase()))))) hold('unknown-container-privileges');
  directCommand(container);
  const selected = environment(container.Config);
  const mounted = mountedInventory(docker, container, selected.root);
  const seed = seedInventory(docker, options, container, mounted);
  const images = [...new Set([container.Image, options.candidateImage, options.readerImage])].map(id => imageIdentity(docker, id));
  const diff = command(docker, ['container', 'diff', container.Id]);
  const changes = diff.trim().split('\n').filter(Boolean);
  const dockerGeneratedHosts = changes.filter(line => line === 'C /etc').length === 1
    && changes.filter(line => line === 'A /etc/hosts').length === 1;
  for (const line of changes) {
    if (dockerGeneratedHosts && (line === 'C /etc' || line === 'A /etc/hosts')) continue;
    if (!/^[ACD] \/[^\n]+$/.test(line) || ['/app', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']
      .some(path => within(line.slice(2), path))) hold('unknown-container-layer');
  }
  return { engine, container, seed, selected, ...mounted, images, diff };
}

function seedInventory(docker, options, container, mounted) {
  const seed = inspect(docker, 'container', options.seedContainer);
  containerState(seed);
  const project = container.Config.Labels?.['com.docker.compose.project'];
  if (!/^[a-f0-9]{64}$/.test(seed.Id ?? '') || seed.Id === container.Id || !project
    || seed.Config?.Labels?.['com.docker.compose.project'] !== project
    || seed.Config?.Labels?.['com.docker.compose.service'] !== 'db-seed'
    || !object(seed.State) || seed.State.Running !== false || seed.State.Paused || seed.State.Restarting
    || seed.State.Dead || !Array.isArray(seed.Mounts) || seed.Mounts.length !== 2) hold('unknown-seed-container');
  const from = seed.Mounts.find(value => value.Destination === '/src');
  const database = seed.Mounts.find(value => value.Destination === '/db');
  const expected = container.Mounts.find(value => value.Destination === mounted.database.destination);
  if (from?.Type !== 'bind' || from.Source !== mounted.base.source + '/db' || from.RW !== false
    || database?.Type !== 'volume' || database.Source !== mounted.database.source
    || database.Name !== expected.Name) hold('unknown-seed-mounts');
  return seed;
}

function containerState(container) {
  const state = container.State;
  if (!object(state) || ['Running', 'Paused', 'Restarting', 'Dead'].some(key => typeof state[key] !== 'boolean')
    || !Number.isSafeInteger(state.Pid) || state.Pid < 0
    || (state.Running ? state.Status !== 'running' || state.Pid === 0
      : !['exited', 'created'].includes(state.Status) || state.Pid !== 0)) hold('unknown-container-state');
}

export function dockerProofImageFiles(docker, image, capability = false) {
  const source = "import { existsSync, readFileSync } from 'node:fs';\nconst result = { dotenv: existsSync('/app/.env') };\n"
    + (capability ? "result.candidate = JSON.parse(readFileSync('/app/proof-reader-capabilities.json', 'utf8'));\n" : '')
    + 'console.log(JSON.stringify(result));\n';
  const result = readContainer(docker, image, [], source);
  const value = parsed(result.stdout);
  if (result.status !== 0 || !object(value) || value.dotenv !== false
    || Object.keys(value).sort().join(',') !== (capability ? 'candidate,dotenv' : 'dotenv')
    || (capability && !object(value.candidate))) hold('unknown-image-inventory');
  return value.candidate;
}

export function trustedProofScanner() {
  const scanner = readFileSync(SCANNER, 'utf8');
  if (createHash('sha256').update(scanner).digest('base64') !== SCANNER_SHA256) hold('unknown-scanner-digest');
  return scanner;
}

export function checkDockerProofCompatibility(options, docker = dockerCommand) {
  try {
    if (!object(options) || [options.container, options.seedContainer].some(value => typeof value !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value))) hold('unknown-container-selector');
    const scanner = trustedProofScanner();
    const before = dockerProofInventory(docker, options);
    const namespace = probeNamespace(docker, before.container, before.mounts);
    const candidateImage = before.images.find(image => image.Id === options.candidateImage);
    const readerImage = before.images.find(image => image.Id === options.readerImage);
    const candidate = dockerProofImageFiles(docker, candidateImage, true);
    const runningImage = before.images.find(image => image.Id === before.container.Image);
    dockerProofImageFiles(docker, runningImage);
    const args = [...before.selected.args, '--candidate-json', JSON.stringify(candidate)];
    for (const mount of before.mounts) args.push('--namespace-root', mount.destination);
    const actual = scanNamespace(docker, readerImage, before.mounts, scanner, args, namespace);
    const seedMounts = before.mounts.filter(mount => mount !== before.database);
    const seedIdentity = namespace.filter(entry => entry.path !== before.database.destination);
    const seed = scanNamespace(docker, readerImage, seedMounts, scanner, args, seedIdentity, before.selected.root + '/db');
    const finalNamespace = probeNamespace(docker, before.container, before.mounts);
    const after = dockerProofInventory(docker, options);
    if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(namespace, finalNamespace)
      || readFileSync(SCANNER, 'utf8') !== scanner) hold('unknown-docker-inventory-drift');
    if ([actual, seed].some(value => value.code === 2)) return report(2, 'unknown-proof-inventory');
    if ([actual, seed].some(value => value.code === 1)) return report(1, 'incompatible-protected-records');
    return report(0);
  } catch (error) {
    return report(2, /^unknown-[a-z-]+$/.test(error.message) ? error.message : 'unknown-docker-inventory');
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href; }
  catch { return false; }
}

if (isMain()) {
  const options = {};
  const names = { '--container': 'container', '--seed-container': 'seedContainer', '--candidate-image': 'candidateImage', '--reader-image': 'readerImage' };
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = names[process.argv[index]];
    if (!key || key in options || !process.argv[index + 1]) { options.invalid = true; break; }
    options[key] = process.argv[index + 1];
  }
  const result = options.invalid ? report(2, 'unknown-arguments') : checkDockerProofCompatibility(options);
  console.log(JSON.stringify(result));
  process.exitCode = result.code;
}
