import type { ReactNode } from "react";
import { Switch } from "../Switch";
import { useT } from "../../lib/i18n";

interface Props {
  checked: boolean;
  available: boolean;
  onChange: (checked: boolean) => void;
}

export function SingleDayDraftField({ checked, available, onChange }: Props): ReactNode {
  const t = useT();
  return (
    <div className="space-y-1">
      <label className="switch-row">
        <span className="text-sm font-medium text-ink">{t("roomForm.singleDayDraft.label")}</span>
        <Switch name="singleDayDraft" checked={checked} disabled={!available && !checked} onCheckedChange={onChange} />
      </label>
      <p className="text-xs text-muted">{t("roomForm.singleDayDraft.hint")}</p>
      {!available && <p className="text-xs text-muted">{t("roomForm.singleDayDraft.unavailable")}</p>}
    </div>
  );
}
