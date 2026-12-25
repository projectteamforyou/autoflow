import { useDeferredValue, useMemo, useRef, useState } from "react";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS, columnNames, guessHeader, guessSeparator, isColumnName, parseTable, readTableFile, showTable, tableProblem, type LiveFile, type Separator, type TableColumn } from "../lib/table";
import { readWorkbook } from "../lib/xlsx";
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

/** Whether `next` is `text` with one character typed or removed. Lengths do not tell: another table can be just as long. */
function typedInto(text: string, next: string): boolean {
  let a = 0;
  while (a < text.length && a < next.length && text[a] === next[a]) a++;
  let z = 0;
  while (z < text.length - a && z < next.length - a && text[text.length - 1 - z] === next[next.length - 1 - z]) z++;
  return text.length - a - z <= 1 && next.length - a - z <= 1;
}

/**
 * Cells pasted from a spreadsheet or read from a CSV file, shown as the rows and columns they will be: what is a
 * title, which columns are used and what they are called in the steps.
 */
export function TableDialog({ initial, live: file0, canReadFiles, taken, note, confirmLabel, onDone, onClose }: {
  /** The table being changed. */
  initial?: { rows: string[][]; columns: TableColumn[] };
  /** The CSV file the loop reads at every run now. `initial` then has its columns and no rows. */
  live?: LiveFile;
  /** Whether a flow can read a file of the user's here. */
  canReadFiles?: boolean;
  /** Variable names that are in use already. */
  taken: ReadonlySet<string>;
  note: (example: string) => string;
  confirmLabel: string;
  /** `live`: read this file at every run instead of keeping the rows. `absent`: columns the new table does not have. */
  onDone: (rows: string[][], columns: TableColumn[], live: LiveFile | undefined, absent: string[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const file = useRef<HTMLInputElement>(null);
  const kept = initial?.rows.length ? initial.rows : null;
  const single = !!kept && kept[0]!.length < 2;
  const [text, setText] = useState(() => (kept ? showTable(kept) : ""));
  const [fileError, setFileError] = useState<string | null>(null);
  // What the user set by hand; undefined = as recognised.
  const [sepSet, setSep] = useState<Separator | undefined>(() => (kept ? (single ? "" : "\t") : undefined));
  const [headerSet, setHeader] = useState<boolean | undefined>(kept ? false : undefined);
  const [names, setNames] = useState<Record<number, string>>({});
  const [offSet, setOff] = useState<ReadonlySet<number> | undefined>();
  /** Columns of the present table that no step uses. */
  const [unused] = useState<ReadonlySet<number>>(() => {
    const used = new Set(initial?.columns.map((c) => c.index));
    const width = kept ? kept[0]!.length : Math.max(0, ...[...used].map((i) => i + 1));
    return new Set(Array.from({ length: initial ? width : 0 }, (_, i) => i).filter((i) => !used.has(i)));
  });

  const [live, setLive] = useState(!!file0);
  const [path, setPath] = useState(file0?.path ?? "");
  const [fileTitles, setFileTitles] = useState<boolean | undefined>(file0 && file0.skip > 0);
  const [replaced, setReplaced] = useState(false);

  const shown = useDeferredValue(text);
  const sep = useMemo(() => sepSet ?? guessSeparator(shown), [sepSet, shown]);
  const all = useMemo(() => parseTable(shown, sep), [shown, sep]);
  const old = initial?.columns ?? [];
  // Titles this flow knows are titles, also where guessHeader cannot tell (only text below them, a digit in one of them).
  const header = headerSet ?? (guessHeader(all) || (replaced && all.length > 1 && old.some((c) => all[0]!.includes(c.title ?? c.name))));
  const rows = useMemo(() => (header ? all.slice(1) : all), [all, header]);
  const width = all[0]?.length ?? 0;
  const titles = header ? all[0]! : Array.from({ length: width }, () => "");
  // Which column of the present table each one is: the one of the same title, wherever it stands now. What no title
  // settles (another caption, none, no title row) keeps its place.
  const claimed = new Map<TableColumn, number>();
  const free = (i: number) => ![...claimed.values()].includes(i);
  if (replaced && header) {
    const norm = (x: string) => x.replace(/\s+/g, " ").trim().slice(0, 120);
    const pass = (same: (c: TableColumn, x: string) => boolean) =>
      titles.forEach((title, i) => {
        const x = norm(title);
        const c = x && free(i) ? old.find((o) => !claimed.has(o) && same(o, x)) : undefined;
        if (c) claimed.set(c, i);
      });
    pass((c, x) => norm(c.title ?? c.name) === x);
    pass((c, x) => norm(c.title ?? c.name).toLowerCase() === x.toLowerCase());
    pass((c, x) => !/^col\d+/.test(c.name) && c.name === columnNames([x])[0]);
  }
  const moved: string[] = [];
  for (const c of old)
    if (!claimed.has(c) && c.index < titles.length && free(c.index)) {
      claimed.set(c, c.index);
      const before = c.title ?? (/^col\d+/.test(c.name) ? "" : c.name);
      if (replaced && before && titles[c.index]) moved.push(`${before} → ${titles[c.index]}`);
    }
  const was = titles.map((_, i) => old.find((c) => claimed.get(c) === i));
  const suggested = columnNames(titles, new Set([...taken, ...old.map((c) => c.name)]));
  const nameOf = (i: number) => names[i] ?? was[i]?.name ?? suggested[i]!;
  // A column the flow does not know may be one the form has no field for: it is typed only when the user says so.
  const off = offSet ?? (initial && replaced ? new Set(titles.map((_, i) => i).filter((i) => !was[i])) : unused);
  // Rows taken from a flow have no title row any more; its steps still know the titles.
  const titleOf = (i: number) => titles[i] || was[i]?.title || "";
  const used = titles.map((_, i) => i).filter((i) => !off.has(i));
  const absent = replaced ? old.filter((c) => !claimed.has(c)) : [];
  const extra = replaced && initial ? titles.map((_, i) => i).filter((i) => !was[i] && off.has(i)).map((i) => titleOf(i) || t("table.column", { n: i + 1 })) : [];
  const hints = [
    absent.length > 0 && t("table.gone", { names: absent.map((c) => c.title ?? c.name).join(", ") }),
    moved.length > 0 && t("table.moved", { pairs: moved.join(", ") }),
    extra.length > 0 && t("table.added", { names: extra.join(", ") }),
  ].filter((x) => x !== false);
  const problem = useMemo(() => tableProblem(rows), [rows]);

  const nameError = used.map((i) => {
    const name = nameOf(i);
    if (!isColumnName(name)) return t("editor.badVarName");
    return taken.has(name) || used.some((j) => j < i && nameOf(j) === name) ? t("editor.dupVarName", { name }) : null;
  }).find(Boolean);
  const error = fileError
    ?? (problem === "rows" ? t("table.tooManyRows", { max: TABLE_MAX_ROWS }) : problem === "columns" ? t("table.tooManyColumns", { max: TABLE_MAX_COLUMNS }) : problem === "size" ? t("table.tooBig") : null)
    ?? (rows.length ? nameError : null);
  const isWorkbookPath = /\.xls[xmb]?\s*"?$/i.test(path.trim());
  // The file's own title row: the rows kept in a flow lost theirs, but the names of the columns came from it.
  const skipsTitles = fileTitles ?? (header || (!replaced && !!initial?.columns.some((c) => c.title || !/^col\d+(_\d+)?$/.test(c.name))));
  // Only another path for the same columns: no sample of the table needed.
  const sameColumns = live && !!file0 && !text.trim();
  const ready = (!live || (!!path.trim() && !isWorkbookPath)) && shown === text && (sameColumns || (rows.length > 0 && used.length > 0 && !problem && !nameError));
  const done = () => {
    const columns = sameColumns ? old.map((c) => ({ ...c, was: c.name })) : used.map((i) => ({ name: nameOf(i), index: i, title: titleOf(i) || undefined, ...(was[i] ? { was: was[i]!.name } : {}) }));
    // Cells copied from a spreadsheet have tabs, its CSV file something else: that is recognised when the file is read.
    const guess = sameColumns || sep === "\t" ? undefined : guessSeparator(shown);
    const own = sameColumns ? file0!.sep : guess !== undefined && sep !== guess ? sep : undefined;
    onDone(rows, columns, live ? { path: path.trim().replace(/^"(.*)"$/, "$1"), skip: skipsTitles ? Math.max(1, file0?.skip ?? 1) : 0, ...(own !== undefined ? { sep: own } : {}) } : undefined, sameColumns ? [] : absent.map((c) => c.name));
  };

  /** Another table: what was set by hand for the old one does not fit it. */
  const replace = (next: string) => {
    setText(next);
    setReplaced(true);
    setFileTitles(undefined);
    setFileError(null);
    // One column with commas in it (addresses) stays one column.
    setSep(single && !next.includes("\t") ? "" : undefined);
    setHeader(undefined);
    setNames({});
    setOff(undefined);
  };
  const open = async (f: File) => {
    if (f.size > MAX_FILE_BYTES) return setFileError(t("table.tooBig"));
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const content = readTableFile(bytes, getLocale());
      if (content !== null) return content.trim() ? replace(content) : setFileError(t("table.empty"));
      const cells = await readWorkbook(bytes).catch(() => null);
      if (!cells) return setFileError(t("table.workbook"));
      if (!cells.length) return setFileError(t("table.empty"));
      replace(showTable(cells));
      setSep(cells[0]!.length > 1 ? "\t" : "");
    } catch {
      setFileError(t("table.unreadable"));
    }
  };

  return (
    <Modal wide title={t("table.title")} icon="Table" onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>{t("common.cancel")}</button>
        <button className="btn primary" disabled={!ready} onClick={done}>{confirmLabel}</button>
      </>
    }>
      <div className="stack">
        <p className="muted">{t("table.body")}</p>
        <Field label={t("table.cells")}>
          <textarea className="input mono table-paste" rows={5} value={text} placeholder={"A1\tB1\tC1\nA2\tB2\tC2"} spellCheck={false} wrap="off" onChange={(e) => {
            // A paste over everything is a new table; typing in it is not.
            if (text === "" || !typedInto(text, e.target.value)) replace(e.target.value);
            else setText(e.target.value);
          }} />
        </Field>
        <div className="row wrap">
          <button type="button" className="btn sm" onClick={() => file.current?.click()}><Icon name="Upload" size={14} /> {t("table.open")}</button>
          <input ref={file} type="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/tab-separated-values,text/plain" hidden onChange={(e) => {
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
                        <label className="row"><input type="checkbox" checked={!off.has(i)} onChange={() => setOff(() => { const next = new Set(off); if (!next.delete(i)) next.add(i); return next; })} /> <span className="truncate" title={titleOf(i) || undefined}>{titleOf(i) || t("table.column", { n: i + 1 })}</span></label>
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
            {hints.length > 0 && <div className="callout warn small" role="status"><Icon name="Info" size={16} /> <div className="stack-xs">{hints.map((x) => <div key={x}>{x}</div>)}</div></div>}
            {used.length > 0 && <div className="callout small"><Icon name="Info" size={16} /> {note(`{{${nameOf(used[0]!)}}}`)}</div>}
          </>
        )}
        {canReadFiles && (width > 0 || file0) && (
          <div className="stack-sm">
            <div className="row"><Switch checked={live} onChange={setLive} label={t("table.live")} /><span className="label">{t("table.live")}</span></div>
            {live && (
              <>
                <Field label={t("table.livePath")} hint={t("table.liveHint")} error={isWorkbookPath ? t("table.liveXlsx") : null}>
                  <input className={`input mono${isWorkbookPath ? " invalid" : ""}`} value={path} maxLength={1024} placeholder={"C:\\Users\\me\\Documents\\orders.csv"} spellCheck={false} onChange={(e) => setPath(e.target.value)} />
                </Field>
                <div className="row"><Switch checked={skipsTitles} onChange={setFileTitles} label={t("table.liveTitles")} /><span className="label">{t("table.liveTitles")}</span></div>
                {sameColumns && <p className="small muted">{t("table.liveColumns", { names: initial!.columns.map((c) => c.title ?? c.name).join(", ") })}</p>}
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
