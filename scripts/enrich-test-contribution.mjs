import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { dirname, isAbsolute, relative } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import ts from 'typescript'

const T255 = '7cb82adfc41d4a015c53672a3a86e0fcd2596616'
const hash = (text) => createHash('sha256').update(text).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })


export function validateInventory(inventory) {
  if (inventory.schema !== 't254-test-contribution-inventory/v1') throw new Error('Unsupported inventory schema')
  if (!inventory.collection || !Array.isArray(inventory.collection.errors) || !Array.isArray(inventory.files) || inventory.files.some((file) => !Array.isArray(file.errors))) throw new Error('Missing collection-error evidence')
  if (!/^[0-9a-f]{40}$/.test(inventory.auditedRevision ?? '')) throw new Error('Missing frozen revision')
  if (!inventory.cases?.length || !inventory.files?.length) throw new Error('Empty inventory')
  if (inventory.collection?.errors?.length || inventory.files.some((file) => file.errors?.length)) throw new Error('Collection errors')
  if (new Set(inventory.cases.map((item) => item.identity)).size !== inventory.cases.length) throw new Error('Duplicate case identity')
  if (inventory.counts.cases !== inventory.cases.length || inventory.counts.files !== inventory.files.length) throw new Error('Inventory counts disagree')
  if (inventory.files.some((file) => !/^[0-9a-f]{64}$/.test(file.sourceSha256 ?? ''))) throw new Error('Missing collected-source hash')
  const byFile = new Map()
  for (const item of inventory.cases) {
    if (!item.location?.line || !item.location?.column) throw new Error('Missing case location: ' + item.identity)
    byFile.set(item.file, (byFile.get(item.file) ?? 0) + 1)
  }
  if (byFile.size !== inventory.files.length || inventory.files.some((file) => byFile.get(file.file) !== file.discoveredCases)) throw new Error('Per-file inventory counts disagree')
  return true
}

export function reconcileRunnerList(inventory, raw) {
  const count = (items) => {
    const map = new Map()
    for (const item of items) map.set(item, (map.get(item) ?? 0) + 1)
    return map
  }
  const actual = raw.trim().split('\n').filter(Boolean)
  const expected = inventory.cases.filter((item) => !['skipped', 'pending'].includes(item.status))
    .map((item) => [item.file, ...item.suite, item.name].join(' > '))
  const left = count(expected); const right = count(actual)
  const missing = []; const extra = []
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const delta = (left.get(key) ?? 0) - (right.get(key) ?? 0)
    if (delta > 0) missing.push({ displayName: key, count: delta })
    if (delta < 0) extra.push({ displayName: key, count: -delta })
  }
  return { expected: expected.length, actual: actual.length, missing, extra, equal: !missing.length && !extra.length }
}

export function matchExecutionCosts(inventory, report) {
  if (report.success !== true || !Array.isArray(report.testResults)) throw new Error('Incomplete or unsuccessful execution report')
  if (new Set(inventory.cases.map((item) => item.project ?? null)).size !== 1) throw new Error('Execution report cannot disambiguate multiple projects')
  const key = (file, suite, name) => JSON.stringify([file, ...suite, name])
  const records = new Map()
  for (const file of report.testResults) {
    const filename = (isAbsolute(file.name) ? relative(process.cwd(), file.name) : file.name).replaceAll('\\', '/')
    for (const test of file.assertionResults ?? []) {
      const id = key(filename, test.ancestorTitles ?? [], test.title)
      if (!records.has(id)) records.set(id, [])
      records.get(id).push(test)
    }
  }
  const inventoryKeys = new Map()
  for (const item of inventory.cases) {
    const id = key(item.file, item.suite, item.name)
    inventoryKeys.set(id, (inventoryKeys.get(id) ?? 0) + 1)
  }
  const byIdentity = new Map()
  for (const item of inventory.cases) {
    const id = key(item.file, item.suite, item.name)
    const matches = records.get(id) ?? []
    const test = matches.length === 1 && inventoryKeys.get(id) === 1 ? matches[0] : null
    const measured = test?.status === 'passed' && typeof test.duration === 'number' && Number.isFinite(test.duration) && test.duration >= 0
    byIdentity.set(item.identity, { executionCostMs: measured ? test.duration : null,
      executionCostStatus: measured ? 'observed-current-run-wrapper-not-inner-row' : ['skipped', 'pending'].includes(item.status) ? 'not-executed-skip-or-pending' : 'UNKNOWN-missing-ambiguous-or-unmeasured-execution' })
  }
  return { byIdentity, measuredCases: [...byIdentity.values()].filter((item) => item.executionCostMs !== null).length }
}

export async function readEvidence(path) {
  const bytes = await readFile(path)
  return JSON.parse((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8'))
}

export async function writeEvidence(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const text = JSON.stringify(value, null, path.endsWith('.gz') ? undefined : 2) + '\n'
  await writeFile(path, path.endsWith('.gz') ? gzipSync(text) : text)
}

export function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node))) node = node.expression
  return node
}

export function tokenHash(text) {
  // The parser, unlike a standalone scanner, knows when slash/template text is
  // literal content. getChildren exposes parser-rescanned tokens, not comments.
  const source = ts.createSourceFile('tokens.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const tokens = []
  function visit(node) {
    if (ts.isToken(node)) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.getWidth(source) > 0) tokens.push([node.kind, node.getText(source)])
      return
    }
    for (const child of node.getChildren(source)) visit(child)
  }
  visit(source)
  return hash(JSON.stringify(tokens))
}

function literalTitle(node) {
  node = unwrap(node)
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null
}

function registration(call) {
  if (!ts.isCallExpression(call)) return null
  let callee = unwrap(call.expression)
  let each = null
  let curried = false
  const modifiers = []
  if (ts.isCallExpression(callee)) {
    const method = unwrap(callee.expression)
    if (!ts.isPropertyAccessExpression(method) || !['each', 'skipIf', 'runIf'].includes(method.name.text)) return null
    if (method.name.text === 'each') each = callee.arguments[0]
    else modifiers.push(method.name.text)
    curried = true
    callee = unwrap(method.expression)
  }
  while (ts.isPropertyAccessExpression(callee)) {
    modifiers.push(callee.name.text)
    callee = unwrap(callee.expression)
  }
  if (!ts.isIdentifier(callee) || !['it', 'test', 'describe', 'suite'].includes(callee.text)) return null
  const callback = call.arguments.map(unwrap).find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
  if (!callback) return null
  return { kind: ['it', 'test'].includes(callee.text) ? 'case' : 'suite',
    title: literalTitle(call.arguments[0]), titleExpression: call.arguments[0], callback, each, curried, modifiers }
}

// Resolve only local lexical declarations and array literals. Never execute source,
// import fixtures, eval expressions, or pretend a dynamic table has zero rows.
function bindingContainsName(binding, name) {
  if (ts.isIdentifier(binding)) return binding.text === name
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    return binding.elements.some((element) => ts.isBindingElement(element) && bindingContainsName(element.name, name))
  }
  return false
}

// A const binding does not freeze its array. Accept only a single syntactic
// use of the binding; mutations, aliases, escapes, repeated uses, and ambiguous
// same-name references are deliberately UNKNOWN instead of guessed immutable.
// Exported arrays can be mutated by another module without a local identifier use.
function hasOtherIdentifierUses(reference, declaration) {
  let other = false
  function visit(node) {
    if (ts.isIdentifier(node) && node.text === reference.text
      && node !== reference && node !== declaration.name) other = true
    ts.forEachChild(node, visit)
  }
  visit(reference.getSourceFile())
  return other
}

function resolveIdentifier(node, seen = new Set()) {
  node = unwrap(node)
  if (!node || !ts.isIdentifier(node)) return node
  if (seen.has(node)) return null
  seen.add(node)
  const name = node.text
  let scope = node.parent
  while (scope) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((parameter) => bindingContainsName(parameter.name, name))) return null
    if (ts.isCatchClause(scope) && scope.variableDeclaration && bindingContainsName(scope.variableDeclaration.name, name)) return null
    if ((ts.isForOfStatement(scope) || ts.isForInStatement(scope) || ts.isForStatement(scope))
      && scope.initializer && ts.isVariableDeclarationList(scope.initializer)
      && scope.initializer.declarations.some((declaration) => bindingContainsName(declaration.name, name))) return null
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) ? scope.statements : null
    if (statements) {
      for (const statement of statements) {
        if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) return null
        if (!ts.isVariableStatement(statement)) continue
        for (const declaration of statement.declarationList.declarations) {
          if (!bindingContainsName(declaration.name, name)) continue
          // A later declaration still shadows outer bindings. Destructuring and
          // mutable declarations are outside this deliberately bounded resolver.
          if (declaration.pos > node.pos || !ts.isIdentifier(declaration.name)
            || !(statement.declarationList.flags & ts.NodeFlags.Const)
            || statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
            || hasOtherIdentifierUses(node, declaration)) return null
          return declaration.initializer ? resolveIdentifier(declaration.initializer, seen) : null
        }
      }
    }
    scope = scope.parent
  }
  return null
}

export function staticRows(node, source, seen = new Set()) {
  node = resolveIdentifier(node)
  if (!node || !ts.isArrayLiteralExpression(node) || seen.has(node)) return null
  seen = new Set(seen).add(node)
  const rows = []
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = staticRows(element.expression, source, seen)
      if (!spread) return null
      rows.push(...spread)
    } else {
      const position = source.getLineAndCharacterOfPosition(element.getStart(source))
      rows.push({ index: rows.length, line: position.line + 1,
        inputTokenSha256: tokenHash(element.getText(source)), inputSourceSha256: hash(element.getText(source)) })
    }
  }
  return rows.map((row, index) => ({ ...row, index }))
}

function invokedBody(statement) {
  if (!ts.isExpressionStatement(statement)) return null
  let expression = unwrap(statement.expression)
  if (ts.isAwaitExpression(expression)) expression = unwrap(expression.expression)
  if (!ts.isCallExpression(expression) || expression.arguments.length) return null
  const callee = unwrap(expression.expression)
  return (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && ts.isBlock(callee.body)
    ? callee.body : null
}

function loopsIn(body, source) {
  const loops = []
  function visit(node) {
    if (ts.isForOfStatement(node)) {
      let table = unwrap(node.expression)
      const entries = ts.isCallExpression(table) && ts.isPropertyAccessExpression(table.expression)
        && table.expression.name.text === 'entries'
      if (entries) table = table.expression.expression
      const generated = /__caseIndex/.test(node.initializer.getText(source))
        && /__caseRow/.test(node.initializer.getText(source))
      const rowData = staticRows(table, source)
      const location = source.getLineAndCharacterOfPosition(node.getStart(source))
      let rowCallbackTokenSha256 = null
      if (generated) {
        function findCallback(child) {
          if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)
            && child.expression.name.text === 'apply') {
            const fn = unwrap(child.expression.expression)
            if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
              rowCallbackTokenSha256 = tokenHash(fn.body.getText(source))
            }
          }
          ts.forEachChild(child, findCallback)
        }
        findCallback(node.statement)
      }
      loops.push({ line: location.line + 1, kind: generated ? 't255-inner-table' : 'source-for-of',
        rows: rowData, rowCount: rowData?.length ?? null, rowCallbackTokenSha256,
        evidence: rowData ? 'literal-array-or-lexical-declaration' : 'dynamic-input-UNKNOWN',
        isIndependentFailureBoundary: false })
    } else if (ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      const location = source.getLineAndCharacterOfPosition(node.getStart(source))
      loops.push({ line: location.line + 1, kind: 'source-loop', rowCount: null, rows: null,
        evidence: 'not-statically-enumerated-UNKNOWN', isIndependentFailureBoundary: false })
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return loops
}

export function parseCases(text, filename = 'fixture.test.ts') {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const cases = []
  function visit(node, suites) {
    const registered = registration(node)
    if (registered) {
      const { callback, title, each } = registered
      if (registered.kind === 'suite') {
        visit(callback.body, [...suites, title ?? '<dynamic-suite>'])
      } else {
        const location = source.getLineAndCharacterOfPosition(node.getStart(source))
        const body = callback.body
        const statements = ts.isBlock(body) ? body.statements : []
        const pairBodies = statements.map(invokedBody)
        const paired = statements.length === 2 && pairBodies.every(Boolean)
        const names = title?.split(' | ') ?? []
        const segments = paired ? pairBodies.map((segment, index) => ({
          index, title: names.length === 2 ? names[index] : null,
          bodyTokenSha256: tokenHash(segment.getText(source)),
          loops: loopsIn(segment, source),
        })) : [{ index: 0, title, bodyTokenSha256: tokenHash(body.getText(source)), loops: loopsIn(body, source) }]
        cases.push({ line: location.line + 1, column: location.character + 1,
          runnerLocation: registered.curried ? (() => { const loc = source.getLineAndCharacterOfPosition(node.expression.end); return { line: loc.line + 1, column: loc.character + (each ? 1 : 0) } })() : { line: location.line + 1, column: location.character + 1 },
          endLine: source.getLineAndCharacterOfPosition(node.end).line + 1,
          suite: suites, title, titleSourceSha256: hash(registered.titleExpression?.getText(source) ?? ''),
          bodyTokenSha256: tokenHash(body.getText(source)), paired, segments,
          each: each ? { rows: staticRows(each, source), inputSourceSha256: hash(each.getText(source)) } : null,
          modifiers: registered.modifiers })
      }
      return
    }
    ts.forEachChild(node, (child) => visit(child, suites))
  }
  visit(source, [])
  return cases
}

function tableInputComparison(current, segment, old) {
  if (!old.each) return null
  const tables = []
  if (current.each && old.bodyTokenSha256 === segment.bodyTokenSha256) tables.push(current.each.rows)
  for (const loop of segment.loops) {
    if (loop.kind === 't255-inner-table' && loop.rowCallbackTokenSha256 === old.bodyTokenSha256) tables.push(loop.rows)
  }
  if (!tables.length || old.each.rows === null || tables.some((rows) => rows === null)) return null
  const oldTokens = JSON.stringify(old.each.rows.map((row) => row.inputTokenSha256))
  const comparisons = tables.map((rows) => JSON.stringify(rows.map((row) => row.inputTokenSha256)) === oldTokens)
  return comparisons.every((value) => value === comparisons[0]) ? comparisons[0] : null
}

export function matchPredecessors(current, predecessors) {
  return current.segments.map((segment) => {
    const sameSuite = predecessors.filter((old) => JSON.stringify(old.suite) === JSON.stringify(current.suite))
    const exactTitle = sameSuite.filter((old) => old.title === segment.title)
    const candidates = exactTitle.length ? exactTitle : sameSuite
    const matches = candidates.filter((old) => old.bodyTokenSha256 === segment.bodyTokenSha256
      || segment.loops.some((loop) => loop.kind === 't255-inner-table' && loop.rowCallbackTokenSha256 === old.bodyTokenSha256))
    return { segment: segment.index, matches: matches.map((old) => ({ suite: old.suite, titleTemplate: old.title,
      line: old.line, endLine: old.endLine, callbackTokensIdentical: true,
      tableRows: old.each?.rows ?? null, inputSourceSha256: old.each?.inputSourceSha256 ?? null,
      tableInputTokensIdentical: tableInputComparison(current, segment, old) })),
      status: matches.length === 1 ? 'source-lineage-confirmed' : matches.length ? 'ambiguous-UNKNOWN' : 'unresolved-UNKNOWN' }
  })
}

function blameLines(revision, file) {
  const raw = git('blame', '--line-porcelain', '-w', revision, '--', file)
  const result = new Map()
  let commit = null; let line = null; let date = null
  for (const record of raw.split('\n')) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(record)
    if (header) { commit = header[1]; line = Number(header[2]); date = null }
    if (record.startsWith('author-time ')) date = new Date(Number(record.slice(12)) * 1000).toISOString()
    if (record.startsWith('	') && line !== null) result.set(line, { commit, authorDate: date })
  }
  return result
}

async function main() {
  const input = process.argv.find((arg) => arg.startsWith('--input='))?.slice(8)
    ?? 'plans/evidence/t254-case-audit/inventory.json.gz'
  const output = process.argv.find((arg) => arg.startsWith('--output='))?.slice(9)
    ?? 'plans/evidence/t254-case-audit/contribution.json.gz'
  const inventory = await readEvidence(input)
  validateInventory(inventory)
  const runnerListPath = process.argv.find((arg) => arg.startsWith('--runner-list='))?.slice(14)
  const reconciliation = runnerListPath ? reconcileRunnerList(inventory, await readFile(runnerListPath, 'utf8')) : null
  if (reconciliation && !reconciliation.equal) throw new Error('Runner list multiset does not match inventory')
  const executionReportPath = process.argv.find((arg) => arg.startsWith('--execution-report='))?.slice(19)
  const executionReport = executionReportPath ? await readEvidence(executionReportPath) : null
  const measurements = executionReport ? matchExecutionCosts(inventory, executionReport) : null
  const revision = inventory.auditedRevision
  const gitFirst = git('rev-list', '--max-parents=0', revision).trim().split('\n')[0]
  const preRevision = git('rev-parse', T255 + '^').trim()
  const oldFiles = new Set(git('ls-tree', '-r', '--name-only', preRevision).trim().split('\n'))
  const diffRecords = git('diff', '--name-status', '--find-renames=50%', preRevision, revision, '--', '*.test.ts').trim().split('\n').filter(Boolean)
  const renames = diffRecords.filter((line) => line.startsWith('R')).map((line) => { const [similarity, from, to] = line.split('\t'); return { similarity, from, to } })
  const files = new Map()
  for (const item of inventory.files) {
    const text = git('show', revision + ':' + item.file)
    if (hash(text) !== item.sourceSha256) throw new Error('Collected/frozen source mismatch: ' + item.file)
    const before = oldFiles.has(item.file) ? parseCases(git('show', preRevision + ':' + item.file), item.file) : []
    const current = parseCases(text, item.file)
    const changed = git('diff', '--name-only', preRevision, T255, '--', item.file).trim() !== ''
    const blame = blameLines(revision, item.file)
    const creation = git('log', '--follow', '--diff-filter=A', '--format=%H %aI', revision, '--', item.file).trim().split('\n').filter(Boolean)
    files.set(item.file, { text, current, before, changed, blame, sourceSha256: hash(text), creationReferences: creation })
  }
  const registrationGroups = new Map()
  for (const item of inventory.cases) {
    const key = JSON.stringify([item.project, item.file, item.location])
    if (!registrationGroups.has(key)) registrationGroups.set(key, [])
    registrationGroups.get(key).push(item.identity)
  }
  const cases = inventory.cases.map((item) => {
    const file = files.get(item.file)
    const candidates = file.current.filter((node) => node.runnerLocation.line === item.location?.line && node.runnerLocation.column === item.location?.column)
    const node = candidates.length === 1 ? candidates[0] : null
    const origin = node ? file.blame.get(node.line) ?? null : null
    const lineage = node ? matchPredecessors(node, file.before) : []
    const group = registrationGroups.get(JSON.stringify([item.project, item.file, item.location]))
    const rowIndex = node?.each && node.each.rows?.length === group.length ? group.indexOf(item.identity) : null
    const rowAttribution = node?.each ? { index: rowIndex, row: rowIndex !== null ? node.each.rows[rowIndex] : null,
      confidence: rowIndex !== null ? 'runner-order-and-static-cardinality-only-not-executed-input-proof' : 'UNKNOWN-dynamic-or-cardinality-mismatch' } : null
    return { ...item,
      ...(measurements?.byIdentity.get(item.identity) ?? {}),
      classificationConfidence: 'path-heuristic-not-manually-verified',
      parameterized: node ? Boolean(node.each) : null,
      parameterizedEvidence: node ? 'AST-registration-at-runner-location' : 'unresolved-UNKNOWN',
      behaviorProtected: { description: [...item.suite, item.name].join(' > '),
        confidence: 'source-label-only-not-independently-proven-contract' },
      source: { revision, sha256: file.sourceSha256,
        astMatchStatus: node ? 'unique-location' : 'unresolved-UNKNOWN',
        ast: node, parameterRow: rowAttribution, registrationAttribution: origin,
        introductionDate: null, introductionDateStatus: 'UNKNOWN-registration-blame-is-not-behavior-introduction' },
      historyMapping: { referenceRevision: preRevision, consolidationRevision: T255,
        fileChangedInT255: file.changed, predecessors: lineage,
        limits: 'Exact callback tokens establish source lineage only, not fixture equivalence, pre-existing catches or complete rename history.' },
      historicalEvidence: { ...item.historicalEvidence,
        contributionRate: null, contributionRateStatus: 'N/A-no-observable-exposure-denominator',
        observedWindow: { fromRevision: gitFirst, toRevision: revision },
        confidence: 'UNKNOWN-no-case-linked-historical-failure-and-fix-artifact',
        minimumDocumentedCatches: 0,
        lowerBoundMeaning: 'No verified catch documented in this bounded audit; actual catch count remains UNKNOWN, not zero.' },
      presentDayFaultDetection: { status: 'not-run', verifiedFaults: [], countsAsHistoricalCatch: false },
      failureBoundaries: { consolidatedBodies: node?.paired ?? null,
        innerTables: node?.segments.flatMap((segment) => segment.loops.filter((loop) => loop.kind === 't255-inner-table')).length ?? null,
        laterBodyOrRowsBlockedByEarlierFailure: node ? node.paired || node.segments.some((segment) => segment.loops.length > 0) : null,
        basis: 'source control-flow; loops may be setup, not independent scenarios' },
      recommendation: 'retain-history-or-equivalence-not-established',
      recommendationConfidence: 'conservative-no-deletion-proof',
    }
  })
  const summary = { cases: cases.length,
    astMatched: cases.filter((item) => item.source.astMatchStatus === 'unique-location').length,
    measuredExecutionCosts: measurements?.measuredCases ?? 0,
    unknownHistory: cases.filter((item) => item.historicalEvidence.status === 'UNKNOWN').length,
    pairedCases: cases.filter((item) => item.source.ast?.paired).length,
    casesWithInnerTables: cases.filter((item) => item.failureBoundaries.innerTables > 0).length,
    preT255FullyMappedCases: cases.filter((item) => item.historyMapping.predecessors.length > 0
      && item.historyMapping.predecessors.every((pre) => pre.status === 'source-lineage-confirmed')).length,
    preT255UnresolvedCases: cases.filter((item) => !item.historyMapping.predecessors.length
      || item.historyMapping.predecessors.some((pre) => pre.status !== 'source-lineage-confirmed')).length,
    safeDeletionCandidates: 0 }
  const result = { schema: 't254-test-contribution-audit/v1', auditedRevision: revision,
    generatedAt: new Date().toISOString(), inventoryCounts: inventory.counts, summary, reconciliation,
    methodology: { enrichmentDoesNotExecuteSource: true, collectionImportsTestModules: true, dynamicRowsAreUnknown: true, completeHistoricalCatchCountAvailable: false,
      exactTokenMatchIsBehaviorEquivalenceProof: false,
      executionObservation: executionReport ? { sourceSha256: hash(JSON.stringify(executionReport)),
        meaning: 'One present-day same-budget passing run. Wrapper duration includes all executed inner bodies; no row-level cost or historical catch credit. Duplicate display identities stay UNKNOWN.',
        measuredCases: measurements.measuredCases } : null,
      parameterRowAttribution: 'Within a registration, runner order plus static row cardinality; dynamic rows remain UNKNOWN. No values are evaluated.',
      fileRenames: { detection: 'git diff --find-renames=50% between reference and frozen revisions; not a complete move/split proof', detected: renames, unresolvedGaps: 'UNKNOWN' },
      historyWindow: { firstRevision: gitFirst, lastRevision: revision,
        commitsReachable: Number(git('rev-list', '--count', revision)), shallow: git('rev-parse', '--is-shallow-repository').trim() === 'true' } },
    files: [...files].map(([file, data]) => ({ file, sourceSha256: data.sourceSha256,
      staticRegistrations: data.current.length, preT255StaticRegistrations: data.before.length,
      creationReferences: data.creationReferences, creationMeaning: 'file creation attribution, not behavior introduction',
      predecessorStatus: oldFiles.has(file) ? 'present-at-reference-same-path' : 'not-present-at-reference-same-path-UNKNOWN' })),
    cases }
  await writeEvidence(output, result)
  await writeEvidence(summaryPathFor(output), { schema: result.schema, auditedRevision: revision, generatedAt: result.generatedAt, inventoryCounts: result.inventoryCounts, summary, reconciliation, methodology: result.methodology })
  console.log(JSON.stringify({ output, summary }, null, 2))
}

export function summaryPathFor(output) {
  return /\.json(?:\.gz)?$/.test(output)
    ? output.replace(/\.json(?:\.gz)?$/, '.summary.json') : output + '.summary.json'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
