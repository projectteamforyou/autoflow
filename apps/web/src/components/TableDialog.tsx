import { useDeferredValue, useMemo, useRef, useState } from "react";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS, columnNames, guessHeader, guessSeparator, isColumnName, parseTable, readTableFile, showTable, tableProblem, type Separator, type TableColumn } from "../lib/table";
import { getLocale, useT } from "../i18n";
import { Field, Modal, Switch } from "./ui";
import { Icon } from "./Icon";

const PREVIEW_ROWS = 4;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SEPARATORS: { value: Separator; key: string }[] = [
  { value: "\t", key: "table.sep.tab" },
  { value: ",", key: "table.sep.comma" },
  { value: ";", key: "table.sep.semicolon" },
  { value: "", key: "table.sep.none" },
];

/**
 * Cells pasted from a spreadsheet or read from a CSV file, shown as the rows and columns they will be: what is a
 * title, which columns are used and what they are called in the steps.
 */
export function TableDialog({ initial, taken, note, confirmLabel, onDone, onClose }: {
  /** The table being changed. */
  initial?: { rows: string[][]; columns: TableColumn[] };
  /** Variable names that are in use already. */
  taken: ReadonlySet<string>;
  note: (example: string) => string;
  confirmLabel: string;
  onDone: (rows: string[][], columns: TableColumn[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const file = useRef<HTMLInputElement>(null);
  const single = (initial?.rows[0]?.length ?? 0) < 2;
  const [text, setText] = useState(() => (initial ? showTable(initial.rows) : ""));
  const [fileError, setFileError] = useState<string | null>(null);
  // What the user set by hand; undefined = as recognised.
  const [sepSet, setSep] = useState<Separator | undefined>(() => (initial ? (single ? "" : "\t") : undefined));
  const [headerSet, setHeader] = useState<boolean | undefined>(initial ? false : undefined);
  const [names, setNames] = useState<Record<number, string>>(() => Object.fromEntries((initial?.columns ?? []).map((c) => [c.index, c.name])));
  const [off, setOff] = useState<ReadonlySet<number>>(() => {
    const used = new Set(initial?.columns.map((c) => c.index));
    return new Set(initial ? (initial.rows[0] ?? []).flatMap((_, i) => (used.has(i) ? [] : [i])) : []);
  });

  const shown = useDeferredValue(text);
  const sep = useMemo(() => sepSet ?? guessSeparator(shown), [sepSet, shown]);
  const all = useMemo(() => parseTable(shown, sep), [shown, sep]);
  const header = headerSet ?? guessHeader(all);
  const rows = useMemo(() => (header ? all.slice(1) : all), [all, header]);
  const width = all[0]?.length ?? 0;
  const titles = header ? all[0]! : Array.from({ length: width }, () => "");
  const suggested = columnNames(titles, taken);
  const nameOf = (i: number) => names[i] ?? suggested[i]!;
  // Rows taken from a flow have no title row any more; its steps still know the titles.
  const titleOf = (i: number) => titles[i] || initial?.columns.find((c) => c.index === i)?.title || "";
  const used = titles.map((_, i) => i).filter((i) => !off.has(i));
  const problem = useMemo(() => tableProblem(rows), [rows]);

  const nameError = used.map((i) => {
    const name = nameOf(i);
    if (!isColumnName(name)) return t("editor.badVarName");
    return taken.has(name) || used.some((j) => j < i && nameOf(j) === name) ? t("editor.dupVarName", { name }) : null;
  }).find(Boolean);
  const error = fileError
    ?? (problem === "rows" ? t("table.tooManyRows", { max: TABLE_MAX_ROWS }) : problem === "columns" ? t("table.tooManyColumns", { max: TABLE_MAX_COLUMNS }) : problem === "size" ? t("table.tooBig") : null)
    ?? (rows.length ? nameError : null);
  const ready = shown === text && rows.length > 0 && used.length > 0 && !problem && !nameError;

  /** Another table: what was set by hand for the old one does not fit it. */
  const replace = (next: string) => {
    setText(next);
    setFileError(null);
    // One column with commas in it (addresses) stays one column.
    setSep(initial && single && !next.includes("\t") ? "" : undefined);
    setHeader(undefined);
    // The steps already use these names; the same sheet with more rows keeps them.
    if (initial) return;
    setNames({});
    setOff(new Set());
  };
  const open = async (f: File) => {
    if (f.size > MAX_FILE_BYTES) return setFileError(t("table.tooBig"));
    try {
      const content = readTableFile(new Uint8Array(await f.arrayBuffer()), getLocale());
      if (content === null) return setFileError(t("table.workbook"));
      replace(content);
    } catch {
      setFileError(t("table.unreadable"));
    }
  };

  return (
    <Modal wide title={t("table.title")} icon="Table" onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>{t("common.cancel")}</button>
        <button className="btn primary" disabled={!ready} onClick={() => onDone(rows, used.map((i) => ({ name: nameOf(i), index: i, title: titleOf(i) || undefined })))}>{confirmLabel}</button>
      </>
    }>
      <div className="stack">
        <p className="muted">{t("table.body")}</p>
        <Field label={t("table.cells")}>
          <textarea className="input mono table-paste" rows={5} value={text} placeholder={"A1\tB1\tC1\nA2\tB2\tC2"} spellCheck={false} wrap="off" onChange={(e) => {
            // A paste over everything is a new table; typing in it is not.
            if (text === "" || Math.abs(e.target.value.length - text.length) > 1) replace(e.target.value);
            else setText(e.target.value);
          }} />
        </Field>
        <div className="row wrap">
          <button type="button" className="btn sm" onClick={() => file.current?.click()}><Icon name="Upload" size={14} /> {t("table.open")}</button>
          <input ref={file} type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain" hidden onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = ""; // the same file can be picked again
            if (f) void open(f);
          }} />
        </div>
        {error && <div className="callout err small" role="alert"><Icon name="ShieldAlert" size={16} /> {error}</div>}
        {width > 0 && (
          <>
            <div className="row wrap between">
              <div className="row"><Switch checked={header} onChange={setHeader} label={t("table.header")} /><span className="label">{t("table.header")}</span></div>
              <label className="row small"><span className="muted">{t("table.sep")}</span>
                <select className="select" style={{ width: "auto" }} value={sep} onChange={(e) => setSep(e.target.value as Separator)}>
                  {SEPARATORS.map((s) => <option key={s.key} value={s.value}>{t(s.key)}</option>)}
                </select>
              </label>
            </div>
            <div className="table-preview" role="region" aria-label={t("table.preview")} tabIndex={0}>
              <table className="table">
                <thead>
                  <tr>
                    {titles.slice(0, TABLE_MAX_COLUMNS).map((_, i) => (
                      <th key={i} scope="col" className={off.has(i) ? "off" : undefined}>
                        <label className="row"><input type="checkbox" checked={!off.has(i)} onChange={() => setOff((cur) => { const next = new Set(cur); if (!next.delete(i)) next.add(i); return next; })} /> <span className="truncate" title={titleOf(i) || undefined}>{titleOf(i) || t("table.column", { n: i + 1 })}</span></label>
                        <input className={`input mono${off.has(i) || isColumnName(nameOf(i)) ? "" : " invalid"}`} value={nameOf(i)} maxLength={48} disabled={off.has(i)} spellCheck={false} autoCapitalize="off" autoComplete="off" aria-label={t("table.varName", { n: i + 1 })} onChange={(e) => setNames({ ...names, [i]: e.target.value.replace(/[\s-]/g, "_") })} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, PREVIEW_ROWS).map((r, k) => (
                    <tr key={k}>{r.slice(0, TABLE_MAX_COLUMNS).map((c, i) => <td key={i} className={off.has(i) ? "off" : undefined}><span className="truncate" title={c}>{c}</span></td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="small muted" role="status">{t("table.rows", { n: rows.length })}{rows.length > PREVIEW_ROWS && ` · ${t("table.firstRows", { n: PREVIEW_ROWS })}`}</p>
            {used.length > 0 && <div className="callout small"><Icon name="Info" size={16} /> {note(`{{${nameOf(used[0]!)}}}`)}</div>}
          </>
        )}
      </div>
    </Modal>
  );
}
