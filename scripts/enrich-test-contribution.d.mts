export interface TableRow {
  index: number;
  line: number;
  inputTokenSha256: string;
  inputSourceSha256: string;
}
export interface SourceLoop {
  line: number;
  kind: string;
  rows: TableRow[] | null;
  rowCount: number | null;
  rowCallbackTokenSha256?: string | null;
  evidence: string;
  isIndependentFailureBoundary: false;
}
export interface Registration {
  line: number;
  column: number;
  runnerLocation: { line: number; column: number };
  endLine: number;
  suite: string[];
  title: string | null;
  titleSourceSha256: string;
  bodyTokenSha256: string;
  paired: boolean;
  segments: { index: number; title: string | null; bodyTokenSha256: string; loops: SourceLoop[] }[];
  each: { rows: TableRow[] | null; inputSourceSha256: string } | null;
  modifiers: string[];
}
export interface Inventory {
  schema: "t254-test-contribution-inventory/v1";
  auditedRevision: string;
  collection: { errors: unknown[] };
  counts: { cases: number; files: number };
  files: { file: string; sourceSha256: string; errors: unknown[]; discoveredCases: number }[];
  cases: { identity: string; file: string; suite: string[]; name: string; project?: string | null; status: string; location: { line: number; column: number } }[];
}
export function tokenHash(text: string): string;
export function parseCases(text: string, filename?: string): Registration[];
export function validateInventory(inventory: Inventory): true;
export function reconcileRunnerList(inventory: Inventory, raw: string): {
  expected: number; actual: number;
  missing: { displayName: string; count: number }[];
  extra: { displayName: string; count: number }[];
  equal: boolean;
};
export function matchPredecessors(current: Registration, predecessors: Registration[]): {
  segment: number;
  status: string;
  matches: { suite: string[]; titleTemplate: string | null; line: number; endLine: number;
    callbackTokensIdentical: true; tableRows: TableRow[] | null;
    inputSourceSha256: string | null; tableInputTokensIdentical: boolean | null }[];
}[];
export function readEvidence(path: string): Promise<unknown>;
export function writeEvidence(path: string, value: unknown): Promise<void>;

export function matchExecutionCosts(inventory: Inventory, report: {
  success: boolean; testResults: { name: string; assertionResults: {
    ancestorTitles: string[]; title: string; status: string; duration?: number | null;
  }[] }[];
}): { byIdentity: Map<string, { executionCostMs: number | null; executionCostStatus: string }>; measuredCases: number };

export function summaryPathFor(output: string): string;
