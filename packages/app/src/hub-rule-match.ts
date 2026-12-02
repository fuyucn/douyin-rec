/**
 * plan 046 PR7: the single rule-match + upload-owner facade for the node side.
 *
 * Rule lookup was previously private to node-remux (outputFormat). Both that decision and the new
 * uploadOwner decision must see exactly the same enabled-rule binding, so the lookup lives here once.
 */
import { hubKey, listHubRules, type HubRule } from "./hub-store.js";
import { platformForRoom, resolveUploadOwner, type UploadOwner } from "@drec/core";

export type UploadOwnerTask = {
  id: number;
  room: string;
  managedBy?: string | null;
  /** Legacy task switch (only used when the derived field has not been written yet). */
  rollingUpload?: boolean;
  /** Authoritative value derived by the master from upload.mode + policy; true = node part upload. */
  rollingEffective?: boolean | null;
};

/** Enabled rule bound to this task, preferring recording.sourceTaskId over a room-key-only match. */
export function enabledHubRuleForTask(task: UploadOwnerTask, hubDir: string): HubRule | undefined {
  const platform = platformForRoom(task.room);
  const key = hubKey(platform.id, platform.extractRoomSlug(task.room));
  const enabled = listHubRules(hubDir).filter((rule) => rule.enabled);
  return enabled.find((rule) => rule.recording?.sourceTaskId === task.id) ?? enabled.find((rule) => rule.key === key);
}

/**
 * The only function consumers call: master means the master owns uploads for this room and the node
 * must write a skipped(hub-owned) placeholder instead of uploading. enabled=false is unbound.
 */
/**
 * Whether the `record` child may make an upload-owner decision at all (rework addendum 7).
 *
 * A hub-managed task is always decided: the master exists by definition (it delivered the task). Any
 * other task is decided only on a hub master (`task serve --hub`): a machine that merely has enabled
 * rule files but runs no orchestrator has nobody to upload the skipped parts, so deciding "master"
 * there would silently stop the node's only upload path. `hubMaster` comes from the serve-level flag.
 */
export function shouldDecideUploadOwner(task: { managedBy?: string | null }, hubMaster: boolean): boolean {
  return task.managedBy === "hub" || hubMaster;
}

/** Master owns the upload, but this hub master has no enabled rule/job for the room: nothing will upload. */
export function masterOwnedWithoutRule(owner: UploadOwner, hasEnabledRule: boolean, hubMaster: boolean): boolean {
  return owner === "master" && hubMaster && !hasEnabledRule;
}

export function uploadOwnerForTask(task: UploadOwnerTask, hubDir: string): UploadOwner {
  // Upload location is decided by the effective upload mode, not by managedBy. A rolling task
  // uploads on the recording node even when its task/rule metadata came from the Hub; otherwise
  // there is no node uploader and the master path owns the upload (managed tasks have no local rule file).
  const rollingEffective = task.rollingEffective === true
    || (task.rollingEffective == null && task.rollingUpload === true);
  // A managed task has no local rule file, so without rolling there is no node uploader to own.
  if (task.managedBy === "hub" && !rollingEffective) return "master";
  const platform = platformForRoom(task.room);
  const key = hubKey(platform.id, platform.extractRoomSlug(task.room));
  const rule = enabledHubRuleForTask(task, hubDir);
  return resolveUploadOwner({
    ruleEnabled: rule !== undefined,
    boundBySourceTask: rule?.recording?.sourceTaskId === task.id,
    boundByRoomKey: rule?.key === key,
    rollingEffective,
  });
}

