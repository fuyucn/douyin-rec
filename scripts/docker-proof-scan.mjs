import { isDeepStrictEqual } from 'node:util';
import { command, hold, object, parsed, readContainer, scannerReport } from './docker-proof-reader.mjs';

function validateMountInfo(text, paths) {
  const found = new Set();
  for (const line of text.trim().split('\n')) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length < separator + 4) throw new Error('unknown-namespace-mounts');
    const point = fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    if (!paths.some(path => point === path || point.startsWith(path + '/'))) continue;
    if (!paths.includes(point) || found.has(point) || fields.slice(6, separator)
      .some(field => /^(shared|master|propagate_from):/.test(field))) throw new Error('unknown-namespace-mounts');
    found.add(point);
  }
  if (found.size !== paths.length) throw new Error('unknown-namespace-mounts');
}

function mountInfoSource(paths, process) {
  return '(' + validateMountInfo.toString() + ')(readFileSync(' + JSON.stringify('/proc/' + process + '/mountinfo')
    + ', "utf8"), ' + JSON.stringify(paths) + ');\n';
}

function processSource(container) {
  const expected = ['docker-entrypoint.sh', '/usr/local/bin/docker-entrypoint.sh'].includes(container.Path)
    ? container.Args : [container.Path, ...container.Args];
  const executable = expected[0] === 'node' ? '/usr/local/bin/node' : expected[0];
  const environment = container.Config.Env.filter(entry => /^(DOUYIN_REC_|NODE_|LD_|DYLD_|OPENSSL_|PATH=)/.test(entry)).sort();
  return 'const proofExpected = ' + JSON.stringify(expected) + ';\n'
    + "const proofArgv = readFileSync('/proc/1/cmdline', 'utf8').split('\\0').filter(Boolean);\n"
    + 'const proofEnvironment = ' + JSON.stringify(environment) + ';\n'
    + "const proofActualEnv = readFileSync('/proc/1/environ', 'utf8').split('\\0').filter(entry => /^(DOUYIN_REC_|NODE_|LD_|DYLD_|OPENSSL_|PATH=)/.test(entry)).sort();\n"
    + "const proofCapabilities = readFileSync('/proc/1/status', 'utf8').match(/^CapEff:\\s+([a-f0-9]+)$/mi);\n"
    + 'if (JSON.stringify(proofArgv) !== JSON.stringify(proofExpected) || JSON.stringify(proofActualEnv) !== JSON.stringify(proofEnvironment)\n'
    + ' || !proofCapabilities || (BigInt("0x" + proofCapabilities[1]) & (1n << 21n)) !== 0n\n'
    + ' || realpathSync("/proc/1/exe") !== realpathSync(' + JSON.stringify(executable) + ')\n'
    + ' || realpathSync("/proc/1/root") !== "/" || realpathSync("/proc/1/cwd") !== "/app") throw new Error("unknown-container-process");\n';
}

function identitySource(paths) {
  return 'const proofPaths = ' + JSON.stringify(paths) + ';\n'
    + 'function proofIdentities() { return proofPaths.map(path => {\n'
    + 'const stat = lstatSync(path, { bigint: true });\n'
    + "if (!stat.isDirectory() || realpathSync(path) !== path) throw new Error('unknown-namespace-object');\n"
    + 'return { path, dev: String(stat.dev), ino: String(stat.ino), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) };\n'
    + '}); }\n';
}

function identities(value, paths) {
  if (!Array.isArray(value) || value.length !== paths.length) hold('unknown-namespace-identity');
  for (let index = 0; index < paths.length; index++) {
    const entry = value[index];
    if (!object(entry) || Object.keys(entry).sort().join(',') !== 'ctime,dev,ino,mtime,path'
      || entry.path !== paths[index] || ['dev', 'ino', 'mtime', 'ctime'].some(key => !/^[0-9]+$/.test(entry[key]))) hold('unknown-namespace-identity');
  }
  return value;
}

export function probeNamespace(docker, container, mounts) {
  if (container.State.Running !== true) hold('unknown-stopped-namespace');
  const paths = mounts.map(mount => mount.destination);
  const source = "import { lstatSync, realpathSync, readFileSync } from 'node:fs';\n"
    + processSource(container) + mountInfoSource(paths, '1') + identitySource(paths)
    + 'console.log(JSON.stringify(proofIdentities()));\n';
  return identities(parsed(command(docker, ['container', 'exec', '--interactive', container.Id,
    '/usr/local/bin/node', '--input-type=module', '-'], source)), paths);
}

export function scanNamespaceInventory(docker, image, mounts, scanner, args, expected, seedDirectory, comparison = 'exact') {
  const paths = mounts.map(mount => mount.destination);
  if (seedDirectory) paths.push(seedDirectory);
  const seed = seedDirectory ? JSON.stringify(seedDirectory) : 'undefined';
  const database = JSON.stringify((seedDirectory ?? args[args.indexOf('--root') + 1] + '/db') + '/.seed-tmp');
  const source = "process.argv[1] = '/__drec_proof_embedded_scanner__';\n" + scanner + '\n'
    + mountInfoSource(mounts.map(mount => mount.destination), 'self') + identitySource(paths) + 'const identityBefore = proofIdentities();\n'
    + 'const seedDirectory = ' + seed + ';\n'
    + 'const emptySeed = seedDirectory && readdirSync(seedDirectory).length === 0;\n'
    + 'const incompleteSeed = safePath(' + database + ', true);\n'
    + 'const report = incompleteSeed ? {schema:1,code:2,status:"unknown",counts:{},reasons:["unknown-incomplete-seed"]}\n'
    + ' : emptySeed ? {schema:1,code:0,status:"compatible",counts:{},reasons:[]} : checkProofCompatibility(argumentsOf(process.argv.slice(2)));\n'
    + 'const identityAfter = proofIdentities();\n'
    + 'console.log(JSON.stringify({schema:1,identityBefore,identityAfter,report}));\nprocess.exitCode = report.code;\n';
  const result = readContainer(docker, image, mounts, source, args);
  const envelope = parsed(result.stdout);
  if (!object(envelope) || Object.keys(envelope).sort().join(',') !== 'identityAfter,identityBefore,report,schema'
    || envelope.schema !== 1) hold('unknown-scanner-envelope');
  const before = identities(envelope.identityBefore, paths);
  const after = identities(envelope.identityAfter, paths);
  const comparable = values => comparison === 'objects'
    ? values.map(({ path, dev, ino }) => ({ path, dev, ino })) : values;
  if (!['exact', 'objects'].includes(comparison) || !Array.isArray(expected)
    || ![mounts.length, paths.length].includes(expected.length) || !isDeepStrictEqual(before, after)
    || !isDeepStrictEqual(comparable(before.slice(0, expected.length)), comparable(expected))) hold('unknown-namespace-object-drift');
  return { report: scannerReport({ ...result, stdout: JSON.stringify(envelope.report) }), identities: before };
}

export function scanNamespace(...args) {
  return scanNamespaceInventory(...args).report;
}
