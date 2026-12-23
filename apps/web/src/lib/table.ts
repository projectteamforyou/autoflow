/**
 * "Repeat for each row": cells copied from a spreadsheet, or a CSV file, become a list variable with one text per
 * row and the cells separated by tabs. A `forEach` step goes over it and the first steps inside name the cells, so
 * the steps after them just say {{name}}. Nothing new for the engines: every version of the app runs such a flow.
 */
import { insertStep, locate, removeStep, siblingsAt, updateStep } from "./steps";
import { newId, walkSteps, type Flow, type Separator, type Step, type VariableDef } from "@autoflow/core";

export { guessSeparator, parseTable, type Separator } from "@autoflow/core";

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

const looksLikeData = (c: string) => /\d/.test(c) || c.includes("@");

/** True when the first row reads like column titles: every cell filled and different, and below them a column of numbers, dates or addresses. */
export function guessHeader(rows: string[][]): boolean {
  const [head, ...rest] = rows;
  if (!head || !rest.length || head.some((c) => !c || looksLikeData(c)) || new Set(head).size !== head.length) return false;
  return head.some((_, i) => rest.every((r) => !r[i] || looksLikeData(r[i]!)) && rest.some((r) => r[i]));
}

export function tableProblem(rows: string[][]): TableProblem | null {
  if (rows.length > TABLE_MAX_ROWS) return "rows";
  // The widest row: a table far too large is not filled up to one width.
  if (rows.reduce((n, r) => Math.max(n, r.length), 0) > TABLE_MAX_COLUMNS) return "columns";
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
function namedCell(s: Step, loop: ForEach): number | null {
  if (s.type !== "setVar") return null;
  const m = /^split\((\w+), "\\t"\)\[(\d+)\]$/.exec(s.value);
  return m && m[1] === loop.itemVar ? Number(m[2]) : null;
}

/** The variables that hold tables made here, with how many rows each has. */
export function tablesIn(flow: Pick<Flow, "variables" | "steps">): { name: string; rows: number }[] {
  const found = new Map<string, number>();
  walkSteps(flow.steps, (s) => {
    const table = s.type === "forEach" ? tableOf(flow.variables, s) : null;
    if (table?.rows.length) found.set(table.variable.name, table.rows.length);
  });
  // A table no loop goes over any more is still a table.
  for (const v of flow.variables) if (v.type === "list" && Array.isArray(v.initial) && v.initial.some((x) => typeof x === "string" && x.includes("\t"))) found.set(v.name, v.initial.length);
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
    const index = namedCell(s, step);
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
  const rest = step.body.filter((s) => namedCell(s, step) === null);
  return {
    variables: own ? variables.map((v) => (v === own ? table : v)) : [...variables, table],
    step: { ...step, list: name, itemVar: item, body: [...cells, ...rest] },
  };
}

/** A CSV file that is read again at every run. `skip`: title rows at its top; `sep`: only when it is not to be recognised. */
export type LiveFile = { path: string; skip: number; sep?: Separator };

/** A "for each" step over such a file: the variable with the file's text, and how it is read. */
function liveList(step: ForEach): (Omit<LiveFile, "path"> & { text: string }) | null {
  const m = /^csv\((\w+)(?:, (\d+)(?:, "(,|;|\\t|)")?)?\)$/.exec(step.list.trim());
  return m && { text: m[1]!, skip: Number(m[2] ?? 0), ...(m[3] !== undefined ? { sep: (m[3] === "\\t" ? "\t" : m[3]) as Separator } : {}) };
}
const csvList = (text: string, f: LiveFile) => (f.sep !== undefined ? `csv(${text}, ${f.skip}, "${f.sep === "\t" ? "\\t" : f.sep}")` : f.skip ? `csv(${text}, ${f.skip})` : `csv(${text})`);

type FileStep = Extract<Step, { type: "file" }>;
const reads = (s: Step, name: string): s is FileStep => s.type === "file" && s.op === "read" && s.resultVar === name;

/** The step that reads the file for `loop`: the last one before it (a copied part of a flow reads into the same name). */
function readerOf(steps: Step[], loop: ForEach): FileStep | null {
  const name = liveList(loop)?.text;
  let found: FileStep | null = null;
  let past = false;
  if (name) walkSteps(steps, (s) => {
    if (s.id === loop.id) past = true;
    else if (!past && reads(s, name)) found = s;
  });
  return found;
}

/** The CSV file a loop made by {@link withCsvFile} reads. */
export function liveFileOf(steps: Step[], step: ForEach): LiveFile | null {
  const list = liveList(step);
  const reader = readerOf(steps, step);
  return list && reader && { path: reader.path, skip: list.skip, ...(list.sep !== undefined ? { sep: list.sep } : {}) };
}

const mentions = (x: unknown, name: string) => new RegExp(`\\b${name}\\b`).test(JSON.stringify(x));

/** How many rows a file that grows from day to day is given time for. */
const LIVE_ROWS = 2000;

function forEachAt(flow: Flow, stepId: string) {
  const loc = locate(flow.steps, stepId);
  const step = loc && siblingsAt(flow.steps, loc)[loc.index];
  return loc && step?.type === "forEach" ? { loc, step } : null;
}

/** Makes `stepId` go over the rows of a CSV file that is read again at every run. Rows it had before leave the flow. */
export function withCsvFile(flow: Flow, stepId: string, file: LiveFile, rows: number, columns: TableColumn[]): Flow {
  const at = forEachAt(flow, stepId);
  if (!at) return flow;
  const { loc, step } = at;
  const old = tableOf(flow.variables, step)?.variable;
  const names = new Set([...flow.variables.map((v) => v.name), ...columns.map((c) => c.name)]);
  const reader = readerOf(flow.steps, step);
  const readInto = liveList(step)?.text;
  // Another loop goes over the same text (this one is a copy of it): a new file for this one must not become its file too.
  const shared = !!reader && !!readInto && reader.path !== file.path && mentions(updateStep(removeStep(flow.steps, reader.id).steps, stepId, () => ({ ...step, list: "[]" })), readInto);
  const known = reader && !shared ? readInto! : null;
  const item = old || step.body.length || !names.has(step.itemVar) ? step.itemVar : freeName("row", names);
  let text = known ?? freeName("csvText", new Set([...names, item]));
  // Also not one that a step fills in: the text another loop's file is read into is no variable of the flow's list.
  for (let n = 2; !known && (names.has(text) || mentions(flow.steps, text)); n++) text = `csvText${n}`;
  const cells: Step[] = columns.map((c) => ({ id: newId(), type: "setVar", ...titled(c), name: c.name, value: cellExpr(item, c.index) }));
  const next: ForEach = { ...step, list: csvList(text, file), itemVar: item, body: [...cells, ...step.body.filter((s) => namedCell(s, step) === null)] };
  let steps = updateStep(flow.steps, stepId, () => next);
  if (known) steps = updateStep(steps, reader!.id, (s) => ({ ...s, path: file.path }) as Step);
  else steps = insertStep(steps, loc, { id: newId(), type: "file", op: "read", path: file.path, resultVar: text });
  const variables = old && !mentions(steps, old.name) ? flow.variables.filter((v) => v !== old) : flow.variables;
  return { ...flow, variables, steps, limits: tableLimits(flow.limits, Math.max(rows, LIVE_ROWS), columns.length) };
}

/** Makes `stepId` go over these rows, kept in the flow. A file it read before is not read any more. */
export function withPastedTable(flow: Flow, stepId: string, rows: string[][], columns: TableColumn[]): Flow {
  const at = forEachAt(flow, stepId);
  if (!at) return flow;
  const reader = readerOf(flow.steps, at.step);
  const readInto = liveList(at.step)?.text;
  const next = withTable(flow.variables, at.step, rows, columns);
  let steps = updateStep(flow.steps, stepId, () => next.step);
  if (reader && readInto) {
    const without = removeStep(steps, reader.id).steps;
    if (!mentions(without, readInto)) steps = without;
  }
  return { ...flow, variables: next.variables, steps, limits: tableLimits(flow.limits, rows.length, columns.length) };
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
