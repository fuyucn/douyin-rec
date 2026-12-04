import type { ArchiveRef, StreamedArchivePrefix } from "./upload-target.js";

export function snapshotStreamedArchivePrefix(
  input: StreamedArchivePrefix,
  ref: ArchiveRef,
  nextNativeKey: string,
): StreamedArchivePrefix {
  if (!input?.ref || input.ref.targetId !== ref.targetId || input.ref.id !== ref.id
    || !ref.targetId || !ref.id || !Array.isArray(input.parts) || input.parts.length === 0)
    throw new Error("accepted archive prefix identity is missing or changed");
  const keys = new Set<string>();
  const parts = input.parts.map(part => {
    if (!part || typeof part.nativeKey !== "string" || !part.nativeKey.trim()
      || part.nativeKey !== part.nativeKey.trim() || part.nativeKey === nextNativeKey || keys.has(part.nativeKey)
      || typeof part.title !== "string" || !part.title.trim()
      || (part.desc !== undefined && typeof part.desc !== "string")
      || (part.proof !== "accepted" && part.proof !== "observed"))
      throw new Error("accepted archive prefix metadata is incomplete or conflicting");
    keys.add(part.nativeKey);
    return { nativeKey: part.nativeKey, title: part.title, proof: part.proof,
      ...(part.desc !== undefined ? { desc: part.desc } : {}) };
  });
  return { ref: { targetId: ref.targetId, id: ref.id }, parts };
}
