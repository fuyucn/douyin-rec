import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { dockerProofImageFiles, dockerProofInventory, trustedProofScanner } from './deploy-precheck-proof.mjs';
import { command, dockerCommand, hold, imageIdentity, inspect, object, parsed, safeEnvironmentKey } from './docker-proof-reader.mjs';
import { probeNamespace, scanNamespaceInventory } from './docker-proof-scan.mjs';

const transactions = new WeakMap();
const SEED_SHA256 = '66uPG7Ow2MgxUIkVa2++LD9OobFSWryPP91XeTtPB7g=';
const result = (code, reason) => ({ schema: 1, code, status: ['compatible', 'blocked', 'unknown'][code], counts: {}, reasons: reason ? [reason] : [] });
const objectIds = values => values.map(({ path, dev, ino }) => ({ path, dev, ino }));
const dormant = container => container.State.Running === false && container.State.Pid === 0
  && ['created', 'exited'].includes(container.State.Status);

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

function requireCompatible(report) {
  if (report.code === 1) throw new Error('incompatible-protected-records');
  if (report.code !== 0) hold('unknown-proof-inventory');
}

function failure(error) {
  if (error?.message === 'incompatible-protected-records') return result(1, error.message);
  return result(2, /^unknown-[a-z-]+$/.test(error?.message) ? error.message : 'unknown-deployment-transaction');
}

function selectedOptions(options) {
  if (!object(options)) hold('unknown-deployment-options');
  const selected = Object.fromEntries(['container', 'seedContainer', 'candidateContainer', 'candidateImage', 'readerImage', 'seedImage']
    .map(key => [key, options[key]]));
  if ([selected.container, selected.seedContainer].some(value => typeof value !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value))
    || !/^[a-f0-9]{64}$/.test(selected.candidateContainer ?? '')) hold('unknown-deployment-selector');
  return Object.freeze(selected);
}

function sameContainer(expected, actual) {
  const keys = ['Id', 'Name', 'Created', 'Image', 'Path', 'Args', 'Config', 'HostConfig', 'Mounts',
    'RestartCount', 'Platform', 'Driver', 'AppArmorProfile', 'ProcessLabel', 'MountLabel'];
  const fixed = container => Object.fromEntries(keys.map(key => [key, container[key]]));
  return isDeepStrictEqual(fixed(expected), fixed(actual));
}

function validateSeed(context) {
  const seed = context.original.seed, host = seed.HostConfig;
  if (seed.Image !== context.options.seedImage || !object(host) || host.Privileged !== false
    || (host.PidMode ?? '') !== ''
    || (host.VolumesFrom != null && (!Array.isArray(host.VolumesFrom) || host.VolumesFrom.length))
    || (host.Tmpfs != null && (!object(host.Tmpfs) || Object.keys(host.Tmpfs).length))
    || (host.CapAdd != null && (!Array.isArray(host.CapAdd) || host.CapAdd.length))
    || !Array.isArray(seed.Config.Env) || seed.Config.Env.some(entry => typeof entry !== 'string'
      || !entry.includes('=') || !safeEnvironmentKey(entry.slice(0, entry.indexOf('='))))
    || seed.Mounts.some(mount => mount.Type === 'bind' ? mount.Propagation !== 'rprivate'
      : mount.Propagation !== '' || mount.RW !== true)) hold('unknown-seed-execution');
  context.seedImage = imageIdentity(context.docker, context.options.seedImage);
  const environment = context.seedImage.Config.Env;
  if (seed.Path !== 'sh' || !Array.isArray(seed.Args) || seed.Args.length !== 2 || seed.Args[0] !== '-c'
    || typeof seed.Args[1] !== 'string' || createHash('sha256').update(seed.Args[1]).digest('base64') !== SEED_SHA256
    || !isDeepStrictEqual(seed.Config.Entrypoint, ['sh', ...seed.Args])
    || (seed.Config.Cmd != null && (!Array.isArray(seed.Config.Cmd) || seed.Config.Cmd.length))
    || !['', '/'].includes(seed.Config.WorkingDir) || !isDeepStrictEqual(seed.Config.Env, environment)
    || environment.some(entry => !/^(PATH|NODE_VERSION|YARN_VERSION)=/.test(entry))
    || environment.filter(entry => entry === 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').length !== 1
    || command(context.docker, ['container', 'diff', seed.Id]).trim()) hold('unknown-seed-program');
}

function validateCandidate(context) {
  const original = context.original, candidate = context.candidate;
  const labels = original.container.Config.Labels;
  if (original.container.State.Running !== true || original.container.Id === candidate.container.Id
    || !Number.isFinite(Date.parse(original.container.State.StartedAt))
    || Date.parse(original.container.State.StartedAt) <= 0
    || !Number.isSafeInteger(original.container.RestartCount) || original.container.RestartCount < 0
    || original.seed.Id === candidate.container.Id || candidate.container.Image !== context.options.candidateImage
    || candidate.container.State.Status !== 'created' || !dormant(candidate.container)
    || candidate.container.RestartCount !== 0
    || !/^0001-01-01T00:00:00(?:.0+)?Z$/.test(candidate.container.State.StartedAt ?? '')
    || labels?.['com.docker.compose.service'] !== 'douyin-rec'
    || candidate.container.Config.Labels?.['com.docker.compose.project'] !== labels['com.docker.compose.project']
    || candidate.container.Config.Labels?.['com.docker.compose.service'] !== 'douyin-rec'
    || !isDeepStrictEqual(original.selected, candidate.selected)
    || !isDeepStrictEqual(original.container.Mounts, candidate.container.Mounts)) hold('unknown-deployment-candidate');
}

function snapshot(context) {
  return { original: dockerProofInventory(context.docker, context.options),
    candidate: dockerProofInventory(context.docker, { ...context.options, container: context.options.candidateContainer }),
    seedImage: imageIdentity(context.docker, context.options.seedImage),
    seedDiff: command(context.docker, ['container', 'diff', context.original.seed.Id]) };
}

function verifySnapshot(context, current) {
  const old = current.original.container, candidate = current.candidate.container;
  const oldPinned = context.original.container;
  const expectedRunning = context.phase === 'live-qualified';
  if (!sameContainer(oldPinned, old) || old.State.Running !== expectedRunning
    || (!expectedRunning && !dormant(old))
    || old.State.StartedAt !== oldPinned.State.StartedAt
    || old.RestartCount !== oldPinned.RestartCount
    || !sameContainer(context.candidate.container, candidate)
    || (context.phase === 'started' ? candidate.State.Running !== true || candidate.State.Status !== 'running'
      || !Number.isSafeInteger(candidate.State.Pid) || candidate.State.Pid <= 0
      || !Number.isFinite(Date.parse(candidate.State.StartedAt))
      || Date.parse(candidate.State.StartedAt) <= 0 : !isDeepStrictEqual(context.candidate.container.State, candidate.State))
    || !sameContainer(context.original.seed, current.original.seed)
    || !isDeepStrictEqual(context.seedImage, current.seedImage) || current.seedDiff.trim()) hold('unknown-deployment-drift');
  for (const key of ['engine', 'selected', 'mounts', 'volumes', 'images', 'diff']) {
    if (!isDeepStrictEqual(context.original[key], current.original[key])
      || !isDeepStrictEqual(context.candidate[key], current.candidate[key])) hold('unknown-deployment-drift');
  }
  if (trustedProofScanner() !== context.scanner) hold('unknown-scanner-drift');
}

function assertUsable(context) {
  if (context.invalid || context.cancelled || context.released) hold('unknown-deployment-isolation');
}

function verifyLease(context, phase = context.phase) {
  assertUsable(context);
  const valid = context.verify(context.scope, phase);
  assertUsable(context);
  if (valid !== true) hold('unknown-deployment-isolation');
}

function scan(context, comparison) {
  const original = context.original;
  const args = [...original.selected.args, '--candidate-json', JSON.stringify(context.capability)];
  for (const mount of original.mounts) args.push('--namespace-root', mount.destination);
  const actual = scanNamespaceInventory(context.docker, context.readerImage, original.mounts,
    context.scanner, args, context.namespace, undefined, comparison);
  requireCompatible(actual.report);
  const mounts = original.mounts.filter(mount => mount !== original.database);
  const expected = context.seedNamespace ?? context.namespace.filter(entry => entry.path !== original.database.destination);
  const seed = scanNamespaceInventory(context.docker, context.readerImage, mounts, context.scanner, args,
    expected, original.selected.root + '/db', comparison);
  requireCompatible(seed.report);
  context.seedNamespace ??= seed.identities;
}

function checkpoint(context, comparison = 'objects') {
  verifyLease(context);
  const before = snapshot(context);
  verifySnapshot(context, before);
  scan(context, comparison);
  const after = snapshot(context);
  verifySnapshot(context, after);
  if (!isDeepStrictEqual(before, after)) hold('unknown-deployment-drift');
  verifyLease(context);
}

function release(context) {
  if (context.released) return;
  if (context.releaseFailed) hold('unknown-isolation-release');
  try { context.release(); context.released = true; }
  catch (error) { context.releaseFailed = true; throw error; }
}

function acquire(context, isolation) {
  if (!object(isolation) || typeof isolation.acquire !== 'function') hold('unknown-deployment-isolation');
  const original = context.original;
  context.scope = immutable(structuredClone({ engine: original.engine, original: original.container,
    candidate: context.candidate.container, seed: original.seed, seedImage: context.seedImage,
    images: original.images, mounts: original.mounts, volumes: original.volumes, namespace: context.namespace,
    seedDirectory: original.selected.root + '/db', selectors: original.selected }));
  const lease = isolation.acquire(context.scope);
  if (!object(lease) || typeof lease.release !== 'function') hold('unknown-deployment-isolation');
  context.release = lease.release.bind(lease);
  if (typeof lease.verify !== 'function') hold('unknown-deployment-isolation');
  context.verify = lease.verify.bind(lease);
  verifyLease(context);
}

export function prepareDockerProofDeployment(options, isolation, docker = dockerCommand) {
  const context = { phase: 'live-qualified', docker, attempted: new Set() };
  try {
    context.options = selectedOptions(options);
    context.scanner = trustedProofScanner();
    context.original = dockerProofInventory(docker, context.options);
    context.candidate = dockerProofInventory(docker, { ...context.options, container: context.options.candidateContainer });
    validateCandidate(context);
    validateSeed(context);
    context.namespace = probeNamespace(docker, context.original.container, context.original.mounts);
    context.readerImage = context.original.images.find(image => image.Id === context.options.readerImage);
    const candidateImage = context.original.images.find(image => image.Id === context.options.candidateImage);
    context.capability = dockerProofImageFiles(docker, candidateImage, true);
    dockerProofImageFiles(docker, context.original.images.find(image => image.Id === context.original.container.Image));
    acquire(context, isolation);
    checkpoint(context, 'exact');
    const transaction = Object.freeze({});
    transactions.set(transaction, context);
    return { report: result(0), transaction };
  } catch (error) {
    try { if (context.release) release(context); } catch { return { report: result(2, 'unknown-isolation-release') }; }
    return { report: failure(error) };
  }
}

function stop(context) {
  checkpoint(context, 'exact');
  assertUsable(context);
  command(context.docker, ['container', 'stop', '--', context.original.container.Id]);
  assertUsable(context);
  context.phase = 'stopped-qualified';
  checkpoint(context);
}

function seed(context) {
  checkpoint(context);
  const before = inspect(context.docker, 'container', context.original.seed.Id);
  assertUsable(context);
  context.attempted.add(before.Id);
  command(context.docker, ['container', 'start', '--attach', '--', context.original.seed.Id]);
  assertUsable(context);
  const after = inspect(context.docker, 'container', context.original.seed.Id);
  const began = Date.parse(after.State?.StartedAt), ended = Date.parse(after.State?.FinishedAt);
  if (!sameContainer(before, after) || !dormant(after) || after.State.Status !== 'exited'
    || after.State.ExitCode !== 0 || !Number.isFinite(began) || !Number.isFinite(ended)
    || ended < began || after.State.StartedAt === before.State.StartedAt) hold('unknown-seed-completion');
  context.phase = 'seed-completed';
  checkpoint(context);
}

function start(context) {
  checkpoint(context);
  verifyLease(context, 'candidate-qualified');
  verifySnapshot(context, snapshot(context));
  assertUsable(context);
  context.attempted.add(context.candidate.container.Id);
  command(context.docker, ['container', 'start', '--', context.candidate.container.Id]);
  assertUsable(context);
  const candidate = inspect(context.docker, 'container', context.candidate.container.Id);
  if (!sameContainer(context.candidate.container, candidate) || candidate.State.Running !== true) hold('unknown-candidate-start');
  const namespace = probeNamespace(context.docker, candidate, context.original.mounts);
  if (!isDeepStrictEqual(objectIds(namespace), objectIds(context.namespace))) hold('unknown-candidate-namespace');
  context.phase = 'started';
  verifyLease(context);
  verifySnapshot(context, snapshot(context));
  release(context);
}

function stopOwned(context) {
  for (const pinned of [context.original.seed, context.candidate.container]) {
    if (!context.attempted.has(pinned.Id)) continue;
    const current = inspect(context.docker, 'container', pinned.Id);
    const engine = parsed(command(context.docker, ['info', '--format', '{{json .ID}}']));
    if (engine !== context.original.engine || !sameContainer(pinned, current)) hold('unknown-deployment-cleanup');
    if (current.State.Running === true) {
      command(context.docker, ['container', 'stop', '--', pinned.Id]);
      if (!dormant(inspect(context.docker, 'container', pinned.Id))) hold('unknown-deployment-cleanup');
    } else if (!dormant(current)) hold('unknown-deployment-cleanup');
  }
}

export function advanceDockerProofDeployment(transaction, action) {
  const context = transactions.get(transaction);
  if (!context) return result(2, 'unknown-deployment-transaction');
  if (context.busy) { context.cancelled = true; return result(2, 'unknown-deployment-reentry'); }
  if (context.invalid && action !== 'cancel') return result(2, 'unknown-deployment-isolation-held');
  context.busy = true;
  const required = { stop: 'live-qualified', seed: 'stopped-qualified', start: 'seed-completed' };
  try {
    if (action === 'cancel') hold('unknown-deployment-cancelled');
    if (!(action in required) || context.phase !== required[action]) hold('unknown-deployment-phase');
    ({ stop, seed, start })[action](context);
    if (action === 'start') transactions.delete(transaction);
    return result(0);
  } catch (error) {
    context.invalid = true;
    try { stopOwned(context); } catch { return result(2, 'unknown-deployment-cleanup-isolation-held'); }
    transactions.delete(transaction);
    try { release(context); } catch { error = new Error('unknown-isolation-release'); }
    return failure(error);
  } finally { context.busy = false; }
}
