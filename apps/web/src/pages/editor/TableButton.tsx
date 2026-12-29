import { useState } from "react";
import { walkSteps, type Flow, type Step } from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { TableDialog } from "../../components/TableDialog";
import { columnsOf, liveFileOf, stillUsed, tableOf, withCsvFile, withPastedTable } from "../../lib/table";
import { useStore } from "../../lib/store";
import { platform } from "../../platform";
import { useT } from "../../i18n";

type ForEach = Extract<Step, { type: "forEach" }>;
type Props = { step: ForEach; flow: Flow; onFlow: (f: Flow) => void };

/** The loops of a flow that go over a table made here, or over a CSV file. */
export function tableLoops(flow: Flow): ForEach[] {
  const out: ForEach[] = [];
  walkSteps(flow.steps, (s) => void (s.type === "forEach" && (tableOf(flow.variables, s) || liveFileOf(flow.steps, s)) && out.push(s)));
  return out;
}

/** Pastes a table for a "for each" step, or changes the one it has. */
export function TableButton(p: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const table = tableOf(p.flow.variables, p.step);
  return (
    <>
      <button type="button" className="btn sm" style={{ justifySelf: "start" }} onClick={() => setOpen(true)}><Icon name="Table" size={14} /> {table ? t("editor.table.edit", { n: table.rows.length }) : liveFileOf(p.flow.steps, p.step) ? t("editor.table.live") : t("editor.table.paste")}</button>
      {open && <TableEdit {...p} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The dialog of the button, also opened from the Library: for many the table is all that changes from day to day. */
export function TableEdit({ step, flow, onFlow, onClose }: Props & { onClose: () => void }) {
  const t = useT();
  const table = tableOf(flow.variables, step);
  const live = liveFileOf(flow.steps, step);
  const columns = table || live ? columnsOf(step) : [];
  const taken = new Set(flow.variables.map((v) => v.name));
  for (const c of columns) taken.delete(c.name);
  taken.add(step.itemVar);
  return (
    <TableDialog
      initial={table || live ? { rows: table?.rows ?? [], columns } : undefined}
      live={live ?? undefined}
      canReadFiles={platform === "windows" || !!live}
      taken={taken}
      note={(example) => (columns.length ? t("table.changeNote") : t("table.use", { example }))}
      confirmLabel={t("table.insert")}
      onClose={onClose}
      onDone={(rows, cols, live, absent) => {
        onClose();
        const next = live ? withCsvFile(flow, step.id, live, rows.length, cols, absent) : withPastedTable(flow, step.id, rows, cols, absent);
        onFlow(next);
        const left = stillUsed(next, step.id, columns, cols);
        if (left.length) useStore.getState().toast("warning", t("table.stillUsed", { names: left.map((n) => `{{${n}}}`).join(", ") }));
      }}
    />
  );
}
