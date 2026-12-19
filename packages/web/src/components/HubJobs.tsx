import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, FileText, Loader2, Play, Square } from "lucide-react";
import { api, type HubJobDTO, type HubPipelineConfig } from "../api/client";
import { STAGE_READY } from "@drec/hub-ledger-contract";
import { IconButton } from "./Button";
import { Dialog } from "./Dialog";
import { useT } from "../lib/i18n";
import { RunTreeView } from "./RunTree";
import { runDate } from "../lib/room-runs";
import { pipelineTree, rootStateOf } from "../lib/run-tree";

export function humanSec(sec: number | null): string {
  if (sec == null) return "-";
  if (sec < 60) return `${sec}s`;
  const hours = Math.floor(sec / 3600);
  const minutes = Math.round((sec % 3600) / 60);
  return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

export function humanSecFull(sec: number | null): string {
  if (sec == null) return "-";
  const seconds = Math.round(sec);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (remainder || parts.length === 0) parts.push(`${remainder}s`);
  return parts.join("");
}

const STEP_LABELS: Record<string, string> = {
  pending: "hub.jobs.step.pending",
  settling: "hub.jobs.step.settling",
  syncing: "hub.jobs.step.syncing",
  merging: "hub.jobs.step.merging",
  uploading: "hub.jobs.step.uploading",
  retrying: "hub.jobs.step.retrying",
  done: "hub.jobs.step.done",
  failed: "hub.jobs.step.failed",
  needs_manual: "hub.jobs.step.needsManual",
};

export const TERMINAL = new Set(["done", "failed", "needs_manual"]);

export function stateColor(state: string): string {
  if (state === "done") return "var(--success-fg)";
  if (state === "failed") return "var(--error-fg)";
  if (state === "needs_manual" || state === "retrying") return "var(--warning-fg)";
  return "var(--ink)";
}

export function RunCard({
  job,
  onOpenLog,
  workerName,
  cfg,
  expanded,
  onToggle,
  onRetry,
  onStop,
  onRunNow,
}: {
  job: HubJobDTO;
  onOpenLog: (key: string) => void;
  workerName?: (id: string) => string;
  cfg?: HubPipelineConfig;
  expanded?: boolean;
  onToggle?: (streamKey: string) => void;
  onRetry?: (streamKey: string, node: string, force?: boolean) => Promise<void> | void;
  onStop?: (streamKey: string) => Promise<void> | void;
  onRunNow?: (streamKey: string) => Promise<void> | void;
}): ReactNode {
  const t = useT();
  const labels = Object.fromEntries(Object.entries(STEP_LABELS).map(([key, value]) => [key, t(value)]));
  const dailyDraftLabels: Record<string, string> = {
    pending: t("hub.jobs.dailyPending"), submitted: t("hub.jobs.dailySubmitted"),
    empty: t("hub.jobs.dailyEmpty"), needs_manual: t("hub.jobs.dailyNeedsManual"),
  };
  const retry = onRetry ? (node: string, force: boolean): void => { void onRetry(job.streamKey, node, force); } : undefined;
  return (
    <div
      className={`px-3 py-3 ${onToggle ? "cursor-pointer transition-colors hover:bg-surface-soft" : ""}`}
      onClick={onToggle ? () => onToggle(job.streamKey) : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          {onToggle && <ChevronDown className={`w-3.5 h-3.5 text-muted-soft transition-transform ${expanded ? "" : "-rotate-90"}`} />}
          <span className="font-mono text-[13px] text-ink">{runDate(job.streamKey)}</span>
          <span className="inline-flex items-center gap-1 text-[13px] font-medium" style={{ color: stateColor(job.state) }}>
            {!TERMINAL.has(job.state) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {labels[job.state] ?? job.state}
            {job.currentStepSec != null && <span className="text-muted-soft font-normal">{t("hub.jobs.runningFor", { time: humanSec(job.currentStepSec) })}</span>}
            {!TERMINAL.has(job.state) && job.etaSec != null && <span className="text-muted-soft font-normal">{t("hub.jobs.etaRemaining", { time: humanSec(job.etaSec) })}</span>}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {!TERMINAL.has(job.state) && onStop && (
            <IconButton title={t("hub.jobs.stopTitle")} onClick={(event) => { event.stopPropagation(); void onStop(job.streamKey); }}>
              <Square className="w-3.5 h-3.5" />
            </IconButton>
          )}
          {(job.state === "failed" || job.state === "needs_manual") && onRunNow && (
            <IconButton title={t("hub.jobs.rerun")} onClick={(event) => { event.stopPropagation(); void onRunNow(job.streamKey); }}>
              <Play className="w-3.5 h-3.5" />
            </IconButton>
          )}
          {job.hasLog && (
            <IconButton title={t("hub.jobs.viewLog")} onClick={(event) => { event.stopPropagation(); onOpenLog(job.streamKey); }}>
              <FileText className="w-4 h-4" />
            </IconButton>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-2 text-[12px] text-muted">
        {job.winnerWorker && <span>{t("hub.jobs.selected", { worker: workerName ? workerName(job.winnerWorker) : job.winnerWorker })}</span>}
        {job.videoDurationSec != null && <span>{t("hub.jobs.duration", { time: humanSec(Math.round(job.videoDurationSec)) })}</span>}
        {job.fails > 0 && <span style={{ color: "var(--warning-fg)" }}>{t("hub.jobs.retries", { count: job.fails })}</span>}
        {job.bv && <a className="text-muted hover:text-ink" href={`https://www.bilibili.com/video/${job.bv}`} target="_blank" rel="noreferrer">{job.bv}</a>}
      </div>
      {job.dailyDraft && (
        <div className="mt-1 text-[12px] text-muted-soft">
          <div>{t("hub.jobs.dailyDraft", { date: job.dailyDraft.date, timeZone: job.dailyDraft.timeZone, state: dailyDraftLabels[job.dailyDraft.state] ?? job.dailyDraft.state })}</div>
          {job.dailyDraft.bv && <a className="text-muted hover:text-ink" href={`https://www.bilibili.com/video/${job.dailyDraft.bv}`} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>{t("hub.jobs.dailyDraftBv", { bv: job.dailyDraft.bv })}</a>}
          {job.dailyDraft.error && <div style={{ color: "var(--error-fg)" }}>{t("hub.jobs.dailyDraftError", { error: job.dailyDraft.error })}</div>}
        </div>
      )}
      {job.error && <div className="text-[12px] mt-1" style={{ color: job.error === STAGE_READY ? "var(--muted-soft)" : "var(--error-fg)" }}>{job.error}</div>}
      {job.state === "needs_manual" && job.ackedAt != null && <div className="text-[12px] mt-1 text-muted">{t("hub.jobs.acked", { note: job.ackNote ?? "" })}</div>}
      {expanded && (
        <div className="mt-3 pt-3 border-t border-hairline overflow-x-auto" onClick={(event) => event.stopPropagation()}>
          {job.steps.length === 0 && TERMINAL.has(job.state) && (
            <div className="text-muted-soft text-xs mb-2">{job.events.map((event) => labels[event.state] ?? event.state).join(" → ") || t("hub.jobs.noStepRecord")}</div>
          )}
          <RunTreeView
            root={{
              title: job.streamKey.split(":").slice(2).join(":") || job.streamKey,
              sub: labels[job.state] ?? job.state,
              state: rootStateOf(job),
              bv: job.bv,
              streamKey: job.streamKey,
            }}
            tree={pipelineTree(job, cfg, workerName ?? ((id) => id))}
            onRetry={retry}
          />
        </div>
      )}
    </div>
  );
}

export function JobLogDialog({ logKey, onClose }: { logKey: string | null; onClose: () => void }): ReactNode {
  const t = useT();
  const [text, setText] = useState(t("hub.common.loading"));
  useEffect(() => {
    if (logKey === null) return;
    let alive = true;
    setText(t("hub.common.loading"));
    void api.getHubJobLog(logKey)
      .then((result) => alive && setText(result.log || t("hub.jobs.logEmpty")))
      .catch(() => alive && setText(t("hub.jobs.logReadFailed")));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logKey]);
  return (
    <Dialog open={logKey !== null} onClose={onClose} widthClass="max-w-3xl" title={t("hub.jobs.logTitle", { key: logKey ?? "" })}>
      <pre className="text-[11px] font-mono whitespace-pre-wrap break-all max-h-[60vh] overflow-auto bg-surface-soft rounded p-3 text-body">{text}</pre>
    </Dialog>
  );
}
