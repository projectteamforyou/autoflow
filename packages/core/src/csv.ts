/**
 * Cells copied from a spreadsheet or read from a CSV file, as rows of cells: the `csv()` function of expressions and
 * the table dialog. Mirrored by csv.rs and Csv.kt; the shared cases are in scripts/emit-expressions.mjs.
 */

/** What is between two cells; "" when a line is one cell. */
export type Separator = "\t" | "," | ";" | "";

/** Cells of the largest table. One long line above many short ones would be filled up to millions of empty cells. */
export const MAX_CELLS = 2_000_000;

/** Lines looked at to tell a comma from a semicolon. */
const GUESS_LINES = 50;

const skipStart = (text: string) => {
  let i = 0;
  while (text[i] === "\ufeff" || text[i] === "\r" || text[i] === "\n") i++;
  return i;
};

/**
 * A tab as soon as the first line has one (that is what a spreadsheet copies), else what splits the first lines most
 * often. A line break inside a quoted first cell ends no line, and a lone quote (5" pipe) quotes nothing.
 */
export function guessSeparator(text: string): Separator {
  const start = skipStart(text);
  for (let i = start; i < text.length && text[i] !== "\n" && text[i] !== "\r"; i++) if (text[i] === "\t") return "\t";
  let left = 0;
  for (let i = start; i < text.length; i++) if (text[i] === '"') left++;
  if (left % 2) left--; // the last one has no partner
  let quoted = false;
  let lines = 0;
  let commas = 0;
  let semicolons = 0;
  for (let i = start; i < text.length && lines < GUESS_LINES; i++) {
    const c = text[i]!;
    if (c === '"' && left > 0) {
      quoted = !quoted;
      left--;
    } else if (quoted) continue;
    else if (c === "\n" || c === "\r") lines++;
    else if (c === "\t" && lines === 0) return "\t";
    else if (c === ",") commas++;
    else if (c === ";") semicolons++;
  }
  return semicolons && semicolons >= commas ? ";" : commas ? "," : "";
}

/** Does the quote before `from` open a quoted cell? A cell such as `"tall` or `5" pipe` only contains one. */
function closes(text: string, from: number, sep: Separator): boolean {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== '"') continue;
    if (text[i + 1] === '"') {
      i++;
      continue;
    }
    let j = i + 1;
    while (text[j] === " ") j++;
    const next = text[j];
    return next === undefined || next === "\n" || next === "\r" || (sep !== "" && next === sep);
  }
  return false;
}

/**
 * Rows of cells. Quoted cells may hold separators, line breaks and "" for a quote; space around a cell is dropped.
 * Empty lines are left out, and every row gets the same number of cells (not in a table above {@link MAX_CELLS}).
 */
export function parseTable(text: string, sep: Separator = guessSeparator(text)): string[][] {
  const rows: string[][] = [];
  let width = 0;
  let row: string[] = [];
  let cell = "";
  // Only space in the cell so far. Asked at every quote: looking through a long cell each time took seconds.
  let blank = true;
  let quoted = false;
  const endCell = () => {
    row.push(cell.trim());
    cell = "";
    blank = true;
  };
  const endRow = () => {
    endCell();
    while (row.length && row[row.length - 1] === "") row.pop();
    if (row.length) rows.push(row);
    width = Math.max(width, row.length);
    row = [];
  };
  for (let i = skipStart(text); i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') {
        cell += c;
        if (blank && c.trim()) blank = false;
      } else if (text[i + 1] === '"') {
        cell += '"';
        blank = false;
        i++;
      } else quoted = false;
    } else if (c === '"' && blank && closes(text, i + 1, sep)) {
      cell = "";
      quoted = true;
    } else if (sep && c === sep) endCell();
    else if (c === "\n" || c === "\r") {
      endRow();
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else {
      cell += c;
      if (blank && c.trim()) blank = false;
    }
  }
  endRow();
  if (rows.length * width > MAX_CELLS) return rows;
  for (const r of rows) while (r.length < width) r.push("");
  return rows;
}
