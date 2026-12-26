/** Asks for the sync passphrase. The first one is asked for twice: a slip of the finger would become the key of the account. */
import { useId, useState } from "react";
import { Field, Modal } from "./ui";
import { blockImeSubmit } from "../lib/ime";
import { useT } from "../i18n";

const MIN = 10;

export function SyncPassphrase({ first, remembered, onDone, onClose }: { first: boolean; remembered: boolean; onDone: (passphrase: string, remember: boolean) => void; onClose: () => void }) {
  const t = useT();
  const form = useId();
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [shown, setShown] = useState(false);
  const [remember, setRemember] = useState(remembered);
  const [error, setError] = useState<"short" | "differ" | null>(null);
  const submit = () => {
    if (pass.length < MIN) return setError("short");
    if (first && pass !== again) return setError("differ");
    onDone(pass, remember);
  };
  const type = shown ? "text" : "password";
  return (
    <Modal
      title={t("sync.passTitle")}
      icon="KeyRound"
      onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>{t("common.cancel")}</button><button className="btn primary" type="submit" form={form}>{t(first ? "sync.enable" : "sync.unlock")}</button></>}
    >
      <p className="muted" style={{ margin: 0 }}>{t("sync.passBody")}</p>
      {first && <div className="callout warn small">{t("sync.passLost")}</div>}
      <form id={form} className="stack-sm" onKeyDown={blockImeSubmit} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label={t("sync.passphrase")} error={error === "short" ? t("sync.passTooShort") : null}>
          <input className="input" type={type} autoComplete="off" value={pass} onChange={(e) => { setPass(e.target.value); setError(null); }} />
        </Field>
        {first && (
          <Field label={t("sync.passAgain")} error={error === "differ" ? t("sync.passMismatch") : null}>
            <input className="input" type={type} autoComplete="off" value={again} onChange={(e) => { setAgain(e.target.value); setError(null); }} />
          </Field>
        )}
        <label className="row small"><input type="checkbox" checked={shown} onChange={(e) => setShown(e.target.checked)} /> {t("sync.passShow")}</label>
        <label className="row small" style={{ alignItems: "flex-start" }}>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>{t("sync.remember")}<br /><span className="muted">{t("sync.rememberHint")}</span></span>
        </label>
      </form>
    </Modal>
  );
}
