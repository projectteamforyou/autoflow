/**
 * "Repeat for each row": cells copied from a spreadsheet, or a CSV file, become a list variable with one text per
 * row and the cells separated by tabs. A `forEach` step goes over it and the first steps inside name the cells, so
 * the steps after them just say {{name}}. Nothing new for the engines: every version of the app runs such a flow.
 */
import { newId, walkSteps, type Flow, type Step, type VariableDef } from "@autoflow/core";

export const TABLE_MAX_ROWS = 10_000;
export const TABLE_MAX_COLUMNS = 40;
/** UTF-8 bytes of all cells: a flow has to stay below what sync accepts (2 MB). */
export const TABLE_MAX_BYTES = 800_000;
/** Longest item of a list variable (schema.ts VariableDef). */
const MAX_ROW_CHARS = 10_000;

type ForEach = Extract<Step, { type: "forEach" }>;
/** `title`: what the column is called in the table, shown on its steps (a title such as "이름" cannot be a variable name). */
export type TableColumn = { name: string; index: number; title?: string };
export type TableProblem = "rows" | "columns" | "size";

/** What is between two cells; "" when a line is one cell. */
export type Separator = "\t" | "," | ";" | "";

/** A tab as soon as the first line has one (that is what a spreadsheet copies), else what splits the first lines most often. */
export function guessSeparator(input: string): Separator {
  // A leading tab is an empty first cell, not space to skip.
  const text = input.replace(/^[\ufeff\r\n]+/, "").slice(0, 20_000);
  const outside = text.replace(/"(?:[^"]|"")*"/g, "");
  // Both ways: a line break inside the first cell ends no line, and a lone quote (5" pipe) opens no cell.
  if ([text, outside].some((x) => /^[^\r\n]*\t/.test(x))) return "\t";
  const count = (c: string) => outside.split(c).length - 1;
  return count(";") && count(";") >= count(",") ? ";" : count(",") ? "," : "";
}

/** Rows of cells. Quoted cells may hold separators, line breaks and "" for a quote. Empty lines are left out; every row gets the same number of cells. */
export function parseTable(input: string, sep: Separator = guessSeparator(input)): string[][] {
  const text = input.replace(/^\ufeff/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endCell = () => {
    row.push(cell.trim());
    cell = "";
  };
  const endRow = () => {
    endCell();
    if (row.some(Boolean)) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !cell.trim() && closes(text, i + 1, sep)) {
      cell = "";
      quoted = true;
    } else if (sep && c === sep) endCell();
    else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
    else if (text[i + 1] !== "\n") endRow();
  }
  endRow();
  const width = rows.reduce((n, r) => Math.max(n, lastUsed(r)), 0);
  return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ""));
}

/** Does the quote before `from` open a quoted cell? A cell such as `"tall` or `5" pipe` only contains one. */
function closes(text: string, from: number, sep: Separator): boolean {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== '"') continue;
    if (text[i + 1] === '"') i++;
    else {
      const next = text.slice(i + 1).match(/^ *([\s\S]?)/)![1]!;
      return next === "" || (sep && next === sep) || next === "\n" || next === "\r";
    }
  }
  return false;
}

const lastUsed = (r: string[]) => r.reduce((n, c, i) => (c ? i + 1 : n), 0);
const looksLikeData = (c: string) => /\d/.test(c) || c.includes("@");

/** True when the first row reads like column titles: every cell filled and different, and below them a column of numbers, dates or addresses. */
export function guessHeader(rows: string[][]): boolean {
  const [head, ...rest] = rows;
  if (!head || !rest.length || head.some((c) => !c || looksLikeData(c)) || new Set(head).size !== head.length) return false;
  return head.some((_, i) => rest.every((r) => !r[i] || looksLikeData(r[i]!)) && rest.some((r) => r[i]));
}

export function tableProblem(rows: string[][]): TableProblem | null {
  if (rows.length > TABLE_MAX_ROWS) return "rows";
  if ((rows[0]?.length ?? 0) > TABLE_MAX_COLUMNS) return "columns";
  const items = tableItems(rows);
  return items.some((x) => x.length > MAX_ROW_CHARS) || new TextEncoder().encode(items.join("\n")).length > TABLE_MAX_BYTES ? "size" : null;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
/** Words an expression reads as something else than a variable. */
const RESERVED = new Set(["true", "false", "null"]);
export const isColumnName = (s: string) => NAME.test(s) && !RESERVED.has(s);

/** Variable names for the columns: the title where it can be one ("Unit price" → Unit_price), else col1, col2… */
export function columnNames(titles: string[], taken: ReadonlySet<string> = new Set()): string[] {
  const used = new Set(taken);
  return titles.map((title, i) => {
    const slug = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    // Letters of another script cannot be a name: "이름" leaves nothing, "가격 (USD)" would leave only half of it.
    const whole = !/[^\u0000-\u024f]/.test(title.normalize("NFC"));
    const base = whole && isColumnName(slug) ? slug : `col${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
    used.add(name);
    return name;
  });
}

/** The list variable's items. A tab inside a cell would start a new one, so it becomes a space. */
export const tableItems = (rows: string[][]): string[] => rows.map((r) => r.map((c) => c.replace(/\t/g, " ")).join("\t"));

/** A list whose items the "a, b, c" field of the variables cannot show: editing it there would cut them up. */
export function needsLines(v: VariableDef): boolean {
  return v.type === "list" && Array.isArray(v.initial) && v.initial.some((x) => typeof x === "string" && /[\t\n,，]/.test(x));
}

/** The table a "for each" step goes over, if it was made here. */
export function tableOf(variables: readonly VariableDef[], step: ForEach): { variable: VariableDef; rows: string[][] } | null {
  const variable = variables.find((v) => v.name === step.list.trim());
  if (variable?.type !== "list" || !Array.isArray(variable.initial) || !columnsOf(step).length) return null;
  return { variable, rows: variable.initial.map((x) => String(x).split("\t")) };
}

const cellExpr = (item: string, index: number) => `split(${item}, "\\t")[${index}]`;
/** The column a step made here names, or null for any other step. */
function namedCell(s: Step, item: string): number | null {
  if (s.type !== "setVar") return null;
  const m = /^split\((\w+), "\\t"\)\[(\d+)\]$/.exec(s.value);
  return m && m[1] === item ? Number(m[2]) : null;
}

/** The variables that hold tables made here, with how many rows each has. */
export function tablesIn(flow: Pick<Flow, "variables" | "steps">): { name: string; rows: number }[] {
  const found = new Map<string, number>();
  walkSteps(flow.steps, (s) => {
    const table = s.type === "forEach" ? tableOf(flow.variables, s) : null;
    if (table?.rows.length) found.set(table.variable.name, table.rows.length);
  });
  return [...found].map(([name, rows]) => ({ name, rows }));
}

/** The flow without the rows of its tables; whoever gets it puts in their own. */
export function withoutTableRows(flow: Flow): Flow {
  const tables = new Set(tablesIn(flow).map((x) => x.name));
  return { ...flow, variables: flow.variables.map((v) => (tables.has(v.name) ? { ...v, initial: [] } : v)) };
}

/** Items of a plain list one per line, for lists the "a, b, c" field would cut up. */
export const showLines = (v: VariableDef["initial"]): string => (Array.isArray(v) ? v.map((x) => String(x).replace(/\\/g, "\\\\").replace(/\n/g, "\\n")).join("\n") : "");
export const parseLines = (text: string): string[] =>
  text.split("\n").filter((x) => x.trim()).map((x) => x.replace(/\\(\\|n)/g, (_, c: string) => (c === "n" ? "\n" : "\\"))).slice(0, 10_000);

/** Columns a "for each" step names now. */
export function columnsOf(step: ForEach): TableColumn[] {
  return step.body.flatMap((s) => {
    const index = namedCell(s, step.itemVar);
    return index === null || s.type !== "setVar" ? [] : [{ name: s.name, index, ...(s.label ? { title: s.label } : {}) }];
  });
}

/** The step's name, where the variable's says less. */
const titled = (c: TableColumn) => (c.title && c.title !== c.name ? { label: c.title.replace(/\s+/g, " ").slice(0, 120) } : {});

const freeName = (base: string, used: ReadonlySet<string>) => {
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}${n}`;
  return name;
};

/**
 * Puts the table into the flow's variables and makes `step` go over it. A step that already has a table keeps its
 * variable and its other steps; only the rows and the names of the cells are replaced.
 */
export function withTable(variables: VariableDef[], step: ForEach, rows: string[][], columns: TableColumn[]): { variables: VariableDef[]; step: ForEach } {
  const own = tableOf(variables, step)?.variable;
  const names = new Set([...variables.map((v) => v.name), ...columns.map((c) => c.name)]);
  // Steps that are inside already use the item by its name.
  const item = own || step.body.length || !names.has(step.itemVar) ? step.itemVar : freeName("row", names);
  const name = own?.name ?? freeName("rows", new Set([...names, item]));
  const table: VariableDef = { ...(own ?? { name }), type: "list", initial: tableItems(rows) };
  const cells: Step[] = columns.map((c) => ({ id: newId(), type: "setVar", ...titled(c), name: c.name, value: cellExpr(item, c.index) }));
  const rest = step.body.filter((s) => namedCell(s, step.itemVar) === null);
  return {
    variables: own ? variables.map((v) => (v === own ? table : v)) : [...variables, table],
    step: { ...step, list: name, itemVar: item, body: [...cells, ...rest] },
  };
}

/** Time one cell takes to type and leave, and one row to send, when the run limit is worked out. */
const CELL_MS = 1500;
const ROW_MS = 2000;

/** The run limit, raised so that every row gets its turn (10 minutes are over after some 150 rows). Never lowered. */
export function tableLimits(limits: Flow["limits"], rows: number, columns: number): Flow["limits"] {
  const needed = Math.ceil((rows * (columns * CELL_MS + ROW_MS)) / 60_000 + 1) * 60_000;
  // Typing and leaving a cell are two actions; some room for the user's own steps.
  const actions = rows * (columns * 2 + 10);
  return {
    ...limits,
    maxDurationMs: Math.min(7 * 86_400_000, Math.max(limits.maxDurationMs, needed)),
    maxActions: Math.max(limits.maxActions, actions),
    ...(limits.maxSteps !== undefined ? { maxSteps: Math.max(limits.maxSteps, actions * 2) } : {}),
  };
}

/** A flow that fills in a form from the table: each cell, Tab to the next field, Enter after the last. */
export function formFillFlow(base: Flow, rows: string[][], columns: TableColumn[]): Flow {
  const body: Step[] = columns.flatMap((c, i): Step[] => [
    { id: newId(), type: "type", ...titled(c), text: `{{${c.name}}}`, perCharDelayMs: 0 },
    { id: newId(), type: "key", key: i === columns.length - 1 ? "Enter" : "Tab", modifiers: [], action: "press", repeat: 1 },
  ]);
  body.push({ id: newId(), type: "wait", ms: 1000, jitterMs: 0 });
  const loop: ForEach = { id: newId(), type: "forEach", list: "[]", itemVar: "row", body };
  const { variables, step } = withTable(base.variables, loop, rows, columns);
  return { ...base, mode: "pro", variables, steps: [step], limits: tableLimits(base.limits, rows.length, columns.length) };
}

/** Code pages Excel saves CSV files in when it is not told UTF-8, by the language of the app. */
const LEGACY: Record<string, string> = { ko: "euc-kr", ja: "shift_jis", "zh-CN": "gb18030", "zh-TW": "big5", ru: "windows-1251", vi: "windows-1258" };

/** Text of a CSV file; null for an Excel workbook (.xlsx, .xls), which is not text. */
export function readTableFile(bytes: Uint8Array, locale: string): string | null {
  const starts = (...b: number[]) => b.every((x, i) => bytes[i] === x);
  if (starts(0x50, 0x4b, 3, 4) || starts(0xd0, 0xcf, 0x11, 0xe0)) return null;
  if (starts(0xff, 0xfe)) return new TextDecoder("utf-16le").decode(bytes);
  if (starts(0xfe, 0xff)) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder(LEGACY[locale] ?? "windows-1252").decode(bytes);
  }
}

/** Cells as text that {@link parseTable} reads back. */
export const showTable = (rows: string[][]): string => rows.map((r) => r.map((c) => (/["\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join("\t")).join("\n");
