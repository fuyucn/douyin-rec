import { lstatSync } from "node:fs";
import { isLivePumpPartObserved, matchesLivePumpSource, type LivePumpState } from "./live-pump-state.js";
import type { PartSubmitInput } from "./live-pump-session-options.js";

export function sameObservedSource(part: LivePumpState["parts"][number], expected: LivePumpState["parts"][number]): boolean {
  const actualFp = part.sourceFp;
  const expectedFp = expected.sourceFp;
  return isLivePumpPartObserved(part) && isLivePumpPartObserved(expected)
    && part.index === expected.index && part.stem === expected.stem
    && part.nativeKey === expected.nativeKey && part.spoolPath === expected.spoolPath
    && part.bytes === expected.bytes && part.observedAt === expected.observedAt
    && ((actualFp === undefined && expectedFp === undefined) || (!!actualFp && !!expectedFp
      && actualFp.size === expectedFp.size && actualFp.mtimeMs === expectedFp.mtimeMs
      && actualFp.dev === expectedFp.dev && actualFp.ino === expectedFp.ino));
}

export function matchesObservedInput(part: LivePumpState["parts"][number], input: PartSubmitInput): boolean {
  if (part.nativeKey !== input.stem || part.spoolPath !== input.spoolPath || part.bytes !== input.bytes)
    return false;
  if (!part.sourceFp)
    return true;
  try {
    lstatSync(input.spoolPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return matchesLivePumpSource(input.spoolPath, part.sourceFp);
}
