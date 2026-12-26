import { useRef, useState } from "react";
import { importFlow, type Flow } from "@autoflow/core";
import { Icon } from "./Icon";
import { Modal, SafetyBadge } from "./ui";
import { importFileTooLarge, saveImportedFlows } from "../lib/actions";
import { looksLikeBackup } from "../lib/backup";
import { importProblemText } from "../lib/importProblems";
import { errorText } from "../lib/errorText";
import { useStore } from "../lib/store";
import { t as say, useT } from "../i18n";

export type ImportFile = { file: string; flow?: Flow; problem?: string };

/** Reads several files at once; a backup among them asks questions of its own and is left out with a word about it. */
export async function readImportFiles(files: readonly File[]): Promise<ImportFile[]> {
  const out: ImportFile[] = [];
  for (const f of files) {
    try {
      if (looksLikeBackup(await f.slice(0, 4096).text())) out.push({ file: f.name, problem: say("import.many.backup") });
      else if (await importFileTooLarge(f)) out.push({ file: f.name, problem: say("import.tooLarge") });
      else {
        const r = await importFlow(await f.text());
        out.push(r.ok && r.flow ? { file: f.name, flow: r.flow } : { file: f.name, problem: importProblemText(r.issues) });
      }
    } catch (e) {
      out.push({ file: f.name, problem: errorText(e) });
    }
  }
  return out;
}

/** Several files opened or dropped together: what each one is, and one button for all that can be read. */
export function ImportMany({ files, onClose }: { files: ImportFile[]; onClose: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const flows = files.flatMap((x) => (x.flow ? [x.flow] : []));
  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      if (await saveImportedFlows(flows)) return onClose();
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    }
    saving.current = false;
    setBusy(false);
  };
  return (
    <Modal title={t("import.many.title", { n: files.length })} icon="Upload" onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>{t("common.cancel")}</button>
        <button className="btn primary" disabled={!flows.length || busy} onClick={() => void save()}><Icon name="Save" size={15} /> {t("import.many.save", { n: flows.length })}</button>
      </>
    }>
      <p className="small muted">{t("import.many.body")}</p>
      <ul className="stack-xs" style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: "50vh", overflowY: "auto" }}>
        {files.map((x, i) => (
          <li key={i} className="row">
            <div className="grow" style={{ minWidth: 0 }}>
              <b className="truncate" style={{ display: "block" }}>{x.flow ? x.flow.name.trim() || t("flows.new") : x.file}</b>
              <span className={`small ${x.flow ? "muted truncate" : "err-text"}`} style={{ display: "block" }}>{x.flow ? x.file : x.problem}</span>
            </div>
            {x.flow && <SafetyBadge flow={x.flow} />}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
