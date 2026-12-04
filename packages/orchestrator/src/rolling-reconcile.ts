import { basename } from "node:path";
import type { NotifyEvent } from "@drec/core";
import type { Broadcast } from "./identity.js";
import type { JobState, SyncLedger } from "./ledger.js";
import type { Transport } from "./transport.js";
import { observedProjection, readRollingProjection, validRollingStatus, type RollingProjection } from "./rolling-proof.js";

export async function reconcileRolling(o: {
  streamKey: string; members: Broadcast["members"]; ledger: SyncLedger; transports: Map<string, Transport>;
  notify: (event: NotifyEvent) => void; jlog: (message: string) => void;
}): Promise<{ state: JobState; bv?: string; nodeRolling: true } | null> {
  const row = o.ledger.get(o.streamKey);
  const previous = readRollingProjection(row?.uploadJournal);
  const owners = o.members.filter(member => member.rec.rolling?.queueProtocolVersion === 1);
  const legacy = o.members.some(member => member.rec.rolling !== undefined
    && (member.rec.rolling.queueProtocolVersion !== 1 || member.rec.rolling.untrusted || member.rec.rolling.legacyDelivery));
  const malformed = !previous && !!row?.uploadJournal?.includes('"rolling"');
  if (!previous && owners.length === 0 && !legacy && !malformed) return null;
  let snapshot = o.ledger.captureFinalizationSnapshot(o.streamKey);
  const currentResult = (): { state: JobState; bv?: string; nodeRolling: true } => {
    const current = o.ledger.get(o.streamKey);
    return { state: current?.state ?? "pending", bv: current?.bv, nodeRolling: true };
  };
  const hold = (reason: string): { state: JobState; bv?: string; nodeRolling: true } => {
    o.jlog("[rolling] " + reason + "; preserve node sources, no Hub upload fallback");
    const held = o.ledger.holdUnqualifiedFinalization(snapshot, reason);
    if (held === "held") o.notify({ kind: "error", stage: "节点分P上传", message: reason });
    return currentResult();
  };
  if (row?.state === "needs_manual") return { state: "needs_manual", bv: row.bv, nodeRolling: true };
  if (malformed) return hold("Rolling projection is malformed; preserve node execution ownership");
  if (legacy) return hold("Legacy rolling evidence requires manual review; BV and file absence are not completion proof");
  const keys = new Set(owners.map(member => member.workerId + "\0" + (member.rec.rolling?.queueOrderKey ?? "")));
  if (keys.size > 1) return hold("Rolling broadcast has more than one node/order writer");
  const owner = owners[0];
  const workerId = owner?.workerId ?? previous?.workerId;
  const orderKey = owner?.rec.rolling?.queueOrderKey ?? previous?.orderKey;
  if (!workerId || !orderKey) {
    o.jlog("[rolling] Waiting for the node's first qualified admission; no whole-order upload");
    return { state: "pending", nodeRolling: true };
  }
  if (!previous || previous.workerId !== workerId || previous.orderKey !== orderKey) {
    try {
      o.ledger.saveRollingProjection(snapshot, { v: 1, kind: "rolling", workerId, orderKey, status: null });
      snapshot = o.ledger.captureFinalizationSnapshot(o.streamKey);
    } catch (error) { return hold("Cannot pin rolling execution ownership: " + String((error as Error).message)); }
  }
  const transport = o.transports.get(workerId);
  if (!transport?.rollingStatus) return hold("Node does not expose qualified rolling receipts");
  let status;
  try { status = await transport.rollingStatus(orderKey); }
  catch (error) {
    o.jlog("[rolling] Node receipt query unavailable; keep queue ownership: " + String((error as Error).message));
    return currentResult();
  }
  if (!status) return previous?.status ? hold("Pinned rolling order is missing on its execution node") : currentResult();
  if (!validRollingStatus(status)) return hold("Rolling order contains unqualified or malformed receipts");
  if (status.manifest.orderKey !== orderKey) return hold("Rolling order receipt belongs to another order");
  const projection: RollingProjection = { v: 1, kind: "rolling", workerId, orderKey, status };
  const proof = observedProjection(projection);
  if (proof) {
    const local = o.members.filter(member => member.workerId === workerId);
    if (local.some(member => !status.manifest.sources.some(source => basename(source.session) === member.rec.sessionBase + ".rolling.json")
      || member.rec.tsFiles.some(file => !status.manifest.sources.some(source => source.file === file)))) {
      return hold("Closed rolling manifest does not cover every source session on its node");
    }
  }
  try {
    const state = o.ledger.saveRollingProjection(snapshot, projection);
    if (state === "done") {
      o.jlog("[rolling] Closed node order is independently observed in full; completion committed atomically");
      if (row?.state !== "done") o.notify({ kind: "uploadDone", bv: proof!.bv, url: "https://www.bilibili.com/video/" + proof!.bv, streamKey: o.streamKey });
      return { state, bv: proof!.bv, nodeRolling: true };
    }
    const terminal = status.parts.some(part => ["failed", "uncertain", "cancelled", "missing"].includes(part.state)
      || part.receipt?.stage === "submitted" && part.receipt.submission.state === "unknown");
    if (terminal) {
      const fresh = o.ledger.captureFinalizationSnapshot(o.streamKey);
      o.ledger.holdUnqualifiedFinalization(fresh, "Rolling part needs manual review; no automatic replay");
      return currentResult();
    }
    o.jlog("[rolling] Node order remains open or has unobserved members; wait without blocking later accepted parts");
    return { state: "pending", nodeRolling: true };
  } catch (error) { return hold("Rolling receipt projection was not committed: " + String((error as Error).message)); }
}
