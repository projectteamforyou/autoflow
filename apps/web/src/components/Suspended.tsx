import { useT } from "../i18n";
import { resume, useSuspended } from "../lib/quick";
import { Icon } from "./Icon";

/** Windows: everything that starts on its own was switched off in the tray; without a word here it would look broken. */
export function SuspendedNote() {
  const t = useT();
  if (!useSuspended()) return null;
  return (
    <div className="callout warn small row between wrap" role="status" style={{ margin: "8px 16px 0" }}>
      <span><Icon name="Pause" size={16} /> {t("suspended.body")}</span>
      <button className="btn sm" onClick={() => void resume()}>{t("suspended.resume")}</button>
    </div>
  );
}
