/** 台账不可用时的队列页主体:磁盘场次日志清单 + 只读查看框。 */
import { AlertTriangle, FileText } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api, type HubSessionLogsDTO } from "../api/client";
import { useT } from "../lib/i18n";
import { fmtTimeInTz } from "../lib/tz";
import { Dialog } from "./Dialog";

function FileLogDialog({ logId, onClose }: { logId: string | null; onClose: () => void }): ReactNode {
  const t = useT();
  const [text, setText] = useState(t("hub.common.loading"));
  useEffect(() => {
    if (logId === null) return;
    let alive = true;
    setText(t("hub.common.loading"));
    void api.getHubSessionLog(logId)
      .then((result) => alive && setText(result.log || t("hub.jobs.logEmpty")))
      .catch(() => alive && setText(t("hub.jobs.logReadFailed")));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logId]);
  return (
    <Dialog open={logId !== null} onClose={onClose} widthClass="max-w-3xl" title={t("queue.degraded.fileOnly")}>
      <div className="font-mono text-[11px] text-muted break-all mb-2">{logId}</div>
      <pre className="text-[11px] font-mono whitespace-pre-wrap break-all max-h-[60vh] overflow-auto bg-surface-soft rounded p-3 text-body">{text}</pre>
    </Dialog>
  );
}

export function SessionLogFallback({ listing, tz }: { listing: HubSessionLogsDTO; tz: string }): ReactNode {
  const t = useT();
  const [logId, setLogId] = useState<string | null>(null);
  return (
    <>
      <div className="card p-3.5" role="alert">
        <div className="flex items-center gap-2 text-[14px] font-semibold" style={{ color: "var(--error-fg)" }}>
          <AlertTriangle className="w-4 h-4 shrink-0" />{t("queue.degraded.title")}
        </div>
        <p className="text-[12.5px] text-muted mt-1">{t("queue.degraded.desc", { n: listing.limit })}</p>
      </div>
      <div className="card mt-3 px-3.5">
        {listing.error && <div className="py-3 text-[12.5px]" style={{ color: "var(--error-fg)" }}>{t("queue.degraded.dirFailed", { code: listing.error })}</div>}
        {!listing.error && listing.logs.length === 0 && <div className="py-3 text-[12.5px] text-muted">{t("queue.degraded.empty")}</div>}
        {listing.logs.map((log) => (
          <div key={log.id} className="flex items-center gap-3 py-2.5 border-t border-hairline first:border-t-0">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[12px] text-ink break-all">{log.name}</div>
              <div className="text-[11px] text-muted-soft break-all">
                {fmtTimeInTz(new Date(log.mtime), tz)} · {(log.size / 1024).toFixed(1)} KB · {log.room}
              </div>
            </div>
            <button type="button" className="queue-action-btn shrink-0" title={t("hub.jobs.viewLog")} aria-label={t("hub.jobs.viewLog")} onClick={() => setLogId(log.id)}>
              <FileText className="w-3.5 h-3.5" /><span>{t("queue.flow.logs")}</span>
            </button>
          </div>
        ))}
      </div>
      <FileLogDialog logId={logId} onClose={() => setLogId(null)} />
    </>
  );
}
