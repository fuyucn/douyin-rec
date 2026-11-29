import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const hold = reason => { throw new Error(reason); };
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function safeEnvironmentKey(key) {
  return !((key.startsWith('NODE_') && !['NODE_VERSION', 'NODE_ENV'].includes(key))
    || key.startsWith('LD_') || key.startsWith('DYLD_') || key.startsWith('OPENSSL_'));
}

export function dockerCommand(args, input) {
  return spawnSync('docker', args, { input, encoding: 'utf8', timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function command(docker, args, input) {
  const result = docker(args, input);
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string') hold('unknown-docker-command');
  return result.stdout;
}

export function parsed(text) {
  try { return JSON.parse(text); }
  catch { hold('unknown-docker-report'); }
}

export function inspect(docker, kind, id) {
  const values = parsed(command(docker, [kind, 'inspect', '--', id]));
  if (!Array.isArray(values) || values.length !== 1 || !object(values[0])) hold('unknown-docker-inventory');
  return values[0];
}

export function imageIdentity(docker, id) {
  if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) hold('unknown-image-pin');
  const image = inspect(docker, 'image', id);
  if (image.Id !== id || !object(image.Config) || !Array.isArray(image.Config.Env)
    || (image.Config.Volumes != null && (!object(image.Config.Volumes) || Object.keys(image.Config.Volumes).length))) hold('unknown-image-configuration');
  for (const entry of image.Config.Env) {
    if (typeof entry !== 'string' || !entry.includes('=')) hold('unknown-image-environment');
    const key = entry.slice(0, entry.indexOf('='));
    if (!safeEnvironmentKey(key)) hold('unknown-image-environment');
  }
  return image;
}

function cleanup(docker, name, token, id) {
  if (!id) {
    const output = command(docker, ['container', 'ls', '--all', '--filter', 'label=drec-proof-run=' + token, '--format', '{{.ID}}']);
    const ids = output.trim().split('\n').filter(Boolean);
    if (!ids.length) return;
    if (ids.length !== 1 || !/^[a-f0-9]{12,64}$/.test(ids[0])) hold('unknown-reader-cleanup');
    const value = inspect(docker, 'container', ids[0]);
    if (value.Name !== '/' + name || value.Config?.Labels?.['drec-proof-run'] !== token) hold('unknown-reader-cleanup');
    id = value.Id;
  }
  command(docker, ['container', 'rm', '--force', '--', id]);
  const remaining = command(docker, ['container', 'ls', '--all', '--filter', 'label=drec-proof-run=' + token, '--format', '{{.ID}}']);
  if (remaining.trim()) hold('unknown-reader-cleanup');
}

export function readContainer(docker, image, mounts, source, args = []) {
  const token = randomUUID();
  const name = 'drec-proof-' + token;
  let id;
  try {
    const flags = ['container', 'create', '--name', name, '--label', 'drec-proof-run=' + token,
      '--pull=never', '--network=none', '--no-healthcheck', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--interactive', '--entrypoint=/usr/local/bin/node', '--workdir=/'];
    for (const entry of image.Config.Env) {
      const key = entry.slice(0, entry.indexOf('='));
      if (key.startsWith('DOUYIN_REC_')) flags.push('--env', key + '=');
    }
    for (const mount of mounts) flags.push('--mount', 'type=bind,src=' + mount.source + ',dst=' + mount.destination + ',readonly,bind-recursive=readonly');
    const output = command(docker, [...flags, image.Id, '--input-type=module', '-', ...args]);
    const created = output.trim();
    if (!/^[a-f0-9]{64}$/.test(created)) hold('unknown-reader-identity');
    const owned = inspect(docker, 'container', created);
    if (owned.Id !== created || owned.Name !== '/' + name || owned.Image !== image.Id
      || owned.Config?.Labels?.['drec-proof-run'] !== token) hold('unknown-reader-identity');
    id = created;
    const expected = mounts.map(mount => ({ Source: mount.source, Destination: mount.destination }));
    if (!Array.isArray(owned.Mounts) || owned.Mounts.length !== expected.length
      || owned.Mounts.some(mount => mount.Type !== 'bind' || mount.RW !== false
        || !expected.some(value => value.Source === mount.Source && value.Destination === mount.Destination))) hold('unknown-reader-mounts');
    const result = docker(['container', 'start', '--attach', '--interactive', id], source);
    if (result.error || result.signal || ![0, 1, 2].includes(result.status) || typeof result.stdout !== 'string') hold('unknown-reader-execution');
    return result;
  } finally {
    cleanup(docker, name, token, id);
  }
}

export function scannerReport(result) {
  const report = parsed(result.stdout);
  if (!object(report) || Object.keys(report).sort().join(',') !== 'code,counts,reasons,schema,status'
    || report.schema !== 1 || ![0, 1, 2].includes(report.code) || report.code !== result.status
    || report.status !== ['compatible', 'blocked', 'unknown'][report.code]
    || !object(report.counts) || Object.values(report.counts).some(value => !Number.isSafeInteger(value) || value < 0)
    || !Array.isArray(report.reasons) || report.reasons.some(reason => typeof reason !== 'string')
    || (report.code === 0 ? report.reasons.length !== 0 : report.reasons.length === 0)) hold('unknown-scanner-report');
  return report;
}
