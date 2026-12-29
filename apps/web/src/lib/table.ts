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
/** `was`: the name this column had before the table was changed; steps that use it follow. */
export type TableColumn = { name: string; index: number; title?: string; was?: string };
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

/** What a step made here stands for: the columns a loop goes over, or the place of the one a step names. */
export function tableStep(s: Step): { columns: string[] } | { column: number } | null {
  if (s.type === "forEach") {
    const columns = columnsOf(s).map((c) => c.title ?? c.name);
    return columns.length ? { columns } : null;
  }
  const m = s.type === "setVar" ? /^split\(\w+, "\\t"\)\[(\d+)\]$/.exec(s.value) : null;
  return m && { column: Number(m[1]) + 1 };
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
 * variable and its other steps; only the rows and the names of the cells are replaced. `shared`: another step uses that
 * variable, too, so this one gets its own.
 */
export function withTable(variables: VariableDef[], step: ForEach, rows: string[][], columns: TableColumn[], shared = false): { variables: VariableDef[]; step: ForEach } {
  const own = shared ? undefined : tableOf(variables, step)?.variable;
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

/** Fields of a step that hold the name of a variable it fills in (`name` only of "Set variable"). */
const TARGETS = new Set(["resultVar", "similarityVar", "indexVar", "itemVar", "errorVar"]);
type TextKind = "code" | "text" | "target";
/** `f` over every text of the steps: an expression, a text that may have {{…}} in it, or the name of a variable that is filled in. */
function mapTexts<T>(x: T, f: (s: string, kind: TextKind) => string, key = "", type = ""): T {
  if (typeof x === "string") return f(x, TARGETS.has(key) || (key === "name" && type === "setVar") || (key === "var" && type === "clipboard") ? "target" : key === "expr" || key === "list" || key === "x" || key === "y" /* a calculated place; others have numbers there */ || (key === "value" && type === "setVar") ? "code" : "text") as T;
  if (Array.isArray(x)) return x.map((v) => mapTexts(v, f, key, type) as unknown) as T;
  if (!x || typeof x !== "object") return x;
  const kind = String((x as { type?: unknown }).type ?? type);
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "id" || k === "type" || k === "label" ? v : mapTexts(v, f, k, kind)])) as T;
}
/** Texts in quotes, or the name of a variable: no property, no function, no secret. */
const NAMES = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(?<![\w.]|secret:)([A-Za-z_]\w*)\b(?!\s*\()/g;
const inBraces = /\{\{([^{}]*)\}\}/g;
/** The steps with variables renamed where they are used, not in plain text. `targets`: also where they are filled in. */
function rename(steps: Step[], to: ReadonlyMap<string, string>, targets: boolean): Step[] {
  if (!to.size) return steps;
  const code = (s: string) => s.replace(NAMES, (all, _text: string | undefined, name: string | undefined) => (name && to.get(name)) || all);
  return mapTexts(steps, (s, kind) => (kind === "target" ? (targets && to.get(s)) || s : kind === "code" ? code(s) : s.replace(inBraces, (_, inner: string) => `{{${code(inner)}}}`)));
}
function usesName(steps: Step[], name: string): boolean {
  let used = false;
  const code = (s: string) => void s.replace(NAMES, (all, _t: string | undefined, n: string | undefined) => ((used ||= n === name), all));
  mapTexts(steps, (s, kind) => {
    if (kind === "code") code(s);
    else if (kind === "text") for (const m of s.matchAll(inBraces)) code(m[1]!);
    return s;
  });
  return used;
}
function fillsIn(steps: Step[], name: string): boolean {
  let found = false;
  mapTexts(steps, (s, kind) => ((found ||= kind === "target" && s === name), s));
  return found;
}
/** A variable of the flow got another name: everything that reads or fills it follows. */
export const renameVariable = (steps: Step[], from: string, to: string): Step[] => rename(steps, new Map([[from, to]]), true);
/** The flow's steps without those inside `loopId`. */
const outside = (steps: Step[], loopId: string): Step[] => updateStep(steps, loopId, (s) => ({ ...s, list: "[]", itemVar: "_", body: [] }) as Step);

const typesCell = (s: Step | undefined, name: string) => s?.type === "type" && s.text.replace(/\s/g, "") === `{{${name}}}`;
const isTab = (s: Step | undefined) => s?.type === "key" && s.key === "Tab" && !s.modifiers.length && s.repeat === 1;
const tab = (): Step => ({ id: newId(), type: "key", key: "Tab", modifiers: [], action: "press", repeat: 1 });

/**
 * The table of `loop` got other columns: the steps of the loop follow. Where it fills in a form as {@link formFillFlow}
 * made it, every column keeps its field, wherever it stands in the new table; it used to go by position, and the amount
 * was typed into the name field. A column that is not in the new table (`absent`) leaves its field empty, for the form
 * still has it. One the user took out, or put in, is taken out or put in with the Tab that belongs to it.
 */
function refit(steps: Step[], loop: ForEach, before: readonly TableColumn[], columns: readonly TableColumn[], absent: ReadonlySet<string>, variables: readonly VariableDef[]): Step[] {
  const now = new Map(columns.filter((c) => c.was).map((c) => [c.was!, c]));
  const names = new Map([...now].filter(([was, c]) => was !== c.name).map(([was, c]) => [was, c.name]));
  // Elsewhere in the flow only where the name can mean nothing but this column: another loop may call one of its own the same.
  const others = outside(steps, loop.id);
  const mine = new Map([...names].filter(([was]) => !fillsIn(others, was) && !variables.some((v) => v.name === was)));
  return updateStep(rename(steps, mine, false), loop.id, () => {
    const cells = loop.body.filter((s) => namedCell(s, loop) !== null);
    const body = rename(loop.body.filter((s) => namedCell(s, loop) === null), names, true);
    const at = (name: string) => body.findIndex((x) => typesCell(x, name));
    const typed = before.map((c) => at(now.get(c.name)?.name ?? c.name));
    const done = (): Step => ({ ...loop, body: [...cells, ...body] });
    if (!before.length || typed.includes(-1) || (before.length === 1 && body[typed[0]! + 1]?.type !== "key")) return done();
    const field = (c: TableColumn): Step => ({ id: newId(), type: "type", ...titled(c), text: `{{${c.name}}}`, perCharDelayMs: 0 });
    const fresh = columns.filter((c) => !c.was).sort((a, b) => a.index - b.index);
    let left = before.length;
    for (const c of before) {
      const next = now.get(c.name);
      const i = at(next?.name ?? c.name);
      if (next) {
        // The caption goes with the column.
        const { label, ...rest } = body[i]!;
        if (!label || label === c.title) body[i] = { ...rest, ...titled(next) } as Step;
      } else if (left === 1 && fresh.length) body[i] = field(fresh.shift()!);
      else {
        left--;
        if (absent.has(c.name)) body.splice(i, 1);
        // With the Tab that leaves its field, or the one that led to it when it was the last.
        else if (isTab(body[i + 1])) body.splice(i, 2);
        else if (isTab(body[i - 1])) body.splice(i - 1, 2);
        else body.splice(i, 1);
      }
    }
    for (const c of fresh) {
      const there = columns.filter((x) => x !== c && at(x.name) >= 0);
      const prior = there.filter((x) => x.index < c.index).sort((a, b) => b.index - a.index)[0];
      if (prior) {
        const i = at(prior.name);
        // A field that was left empty takes it; otherwise it gets one of its own.
        if (isTab(body[i + 1]) && body[i + 2]?.type !== "type") body.splice(i + 2, 0, field(c));
        else body.splice(i + 1, 0, tab(), field(c));
      } else if (there.length) {
        const i = Math.min(...there.map((x) => at(x.name)));
        if (isTab(body[i - 1]) && body[i - 2]?.type !== "type") body.splice(i - 1, 0, field(c));
        else body.splice(i, 0, field(c), tab());
      }
    }
    return done();
  });
}

/** Columns that are no longer used from the table while a step made by hand still asks for them. */
export function stillUsed(flow: Pick<Flow, "steps">, stepId: string, before: readonly TableColumn[], columns: readonly TableColumn[]): string[] {
  const names = new Set(columns.map((c) => c.name));
  const loc = locate(flow.steps, stepId);
  const loop = loc && siblingsAt(flow.steps, loc)[loc.index];
  if (loop?.type !== "forEach") return [];
  const others = outside(flow.steps, stepId);
  return before
    .map((c) => c.name)
    .filter((n) => !names.has(n) && !columns.some((x) => x.was === n) && ((usesName(loop.body, n) && !fillsIn(loop.body, n)) || (usesName(others, n) && !fillsIn(others, n))));
}

/** Makes `stepId` go over the rows of a CSV file that is read again at every run. Rows it had before leave the flow. */
export function withCsvFile(flow: Flow, stepId: string, file: LiveFile, rows: number, columns: TableColumn[], absent: readonly string[] = []): Flow {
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
  let steps = refit(updateStep(flow.steps, stepId, () => next), next, columnsOf(step), columns, new Set(absent), flow.variables);
  if (known) steps = updateStep(steps, reader!.id, (s) => ({ ...s, path: file.path }) as Step);
  else steps = insertStep(steps, loc, { id: newId(), type: "file", op: "read", path: file.path, resultVar: text });
  const variables = old && !mentions(steps, old.name) ? flow.variables.filter((v) => v !== old) : flow.variables;
  return { ...flow, variables, steps, limits: tableLimits(flow.limits, Math.max(rows, LIVE_ROWS), columns.length) };
}

/** Makes `stepId` go over these rows, kept in the flow. A file it read before is not read any more. */
export function withPastedTable(flow: Flow, stepId: string, rows: string[][], columns: TableColumn[], absent: readonly string[] = []): Flow {
  const at = forEachAt(flow, stepId);
  if (!at) return flow;
  const reader = readerOf(flow.steps, at.step);
  const readInto = liveList(at.step)?.text;
  // A copy of the loop goes over the same table: that one keeps its rows and columns.
  const own = tableOf(flow.variables, at.step)?.variable.name;
  const shared = !!own && usesName(outside(flow.steps, stepId), own);
  const next = withTable(flow.variables, at.step, rows, columns, shared);
  let steps = refit(updateStep(flow.steps, stepId, () => next.step), next.step, columnsOf(at.step), columns, new Set(absent), flow.variables);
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
