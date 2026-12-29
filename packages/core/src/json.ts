/**
 * `json()` of the expression language: one value out of a JSON text.
 *
 * JSON.parse would do for this engine, but not for all three: an object is no value of the language and is given back as
 * the exact piece of text it stands in, which a parsed object no longer knows. So the text is checked once from
 * front to back, noting where each value ends, and then the path is followed. Nothing here calls itself on nested input,
 * except for lists in lists, which the language limits anyway.
 *
 * As JSON.parse: of two members with one name the later one counts, `1e400` is infinite (and refused only when it is
 * the value asked for). A byte order mark in front is skipped, and half a surrogate pair becomes U+FFFD.
 */
import { MAX_LIST, MAX_LIST_DEPTH, wellFormed, type Value } from "./expr.js";

export class JsonError extends Error {}

/** Deepest nesting of the text. */
const MAX_JSON_DEPTH = 512;

const NOT_JSON = "json() was given a text that is not valid JSON";
const NOT_PATH = "json() path is not valid";

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const WORDS = ["true", "false", "null"];

const QUOTE = 34;
const COMMA = 44;
const COLON = 58;
const OPEN_LIST = 91;
const BACKSLASH = 92;
const CLOSE_LIST = 93;
const OPEN_OBJECT = 123;
const CLOSE_OBJECT = 125;

function skipSpace(s: string, i: number): number {
  for (; ; i++) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 10 && c !== 13 && c !== 9) return i;
  }
}

const isHex = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

/** Just past the string that starts at `i`. */
function stringEnd(s: string, i: number): number {
  if (s.charCodeAt(i) !== QUOTE) throw new JsonError(NOT_JSON);
  for (i++; ; i++) {
    const c = s.charCodeAt(i);
    if (c === QUOTE) return i + 1;
    // Also the end of the text, where `c` is NaN.
    if (!(c >= 32)) throw new JsonError(NOT_JSON);
    if (c !== BACKSLASH) continue;
    const e = s[++i];
    if (e === "u") {
      for (let k = 1; k <= 4; k++) if (!isHex(s.charCodeAt(i + k))) throw new JsonError(NOT_JSON);
      i += 4;
    } else if (!e || !'"\\/bfnrt'.includes(e)) throw new JsonError(NOT_JSON);
  }
}

/** Checks the whole text. `ends[i]` is just past the value or name that starts at `i`; `root` is where the value starts. */
function scan(s: string): { root: number; ends: Int32Array } {
  const ends = new Int32Array(s.length);
  /** Lists and objects that are not closed yet, by where they start. */
  const open: number[] = [];
  /** A name and its colon; returns where the value starts. */
  const name = (i: number): number => {
    const end = stringEnd(s, i);
    ends[i] = end;
    i = skipSpace(s, end);
    if (s.charCodeAt(i) !== COLON) throw new JsonError(NOT_JSON);
    return skipSpace(s, i + 1);
  };
  const root = skipSpace(s, s.charCodeAt(0) === 0xfeff ? 1 : 0);
  let i = root;
  for (;;) {
    const start = i;
    const c = s.charCodeAt(i);
    if (c === OPEN_OBJECT || c === OPEN_LIST) {
      if (open.length >= MAX_JSON_DEPTH) throw new JsonError("json() text is nested too deeply");
      i = skipSpace(s, i + 1);
      if (s.charCodeAt(i) !== c + 2) {
        open.push(start);
        if (c === OPEN_OBJECT) i = name(i);
        continue;
      }
      i++;
    } else if (c === QUOTE) i = stringEnd(s, i);
    else {
      NUMBER.lastIndex = i;
      const len = NUMBER.exec(s)?.[0].length ?? WORDS.find((w) => s.startsWith(w, i))?.length;
      if (!len) throw new JsonError(NOT_JSON);
      i += len;
    }
    ends[start] = i;
    // After a value: the next one, or the end of what it is in.
    for (;;) {
      i = skipSpace(s, i);
      if (!open.length) {
        if (i < s.length) throw new JsonError(NOT_JSON);
        return { root, ends };
      }
      const of = open[open.length - 1]!;
      const isObject = s.charCodeAt(of) === OPEN_OBJECT;
      const d = s.charCodeAt(i);
      if (d === COMMA) {
        i = skipSpace(s, i + 1);
        if (isObject) i = name(i);
        break;
      }
      if (d !== (isObject ? CLOSE_OBJECT : CLOSE_LIST)) throw new JsonError(NOT_JSON);
      ends[of] = ++i;
      open.pop();
    }
  }
}

/** `data.items[0].name`; a name with dots or brackets in it goes in quotes: `["my.name"]`. */
function parsePath(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] === "[") {
      const q = path[i + 1];
      if (q === '"' || q === "'") {
        const end = path.indexOf(`${q}]`, i + 2);
        if (end < 0) throw new JsonError(NOT_PATH);
        out.push(path.slice(i + 2, end));
        i = end + 2;
        continue;
      }
      const end = path.indexOf("]", i);
      const digits = path.slice(i + 1, Math.max(i, end));
      if (!/^-?[0-9]+$/.test(digits)) throw new JsonError(NOT_PATH);
      out.push(Number(digits));
      i = end + 1;
      continue;
    }
    // A dot between two names, none in front of the first.
    if ((i > 0) !== (path[i] === ".")) throw new JsonError(NOT_PATH);
    if (i > 0) i++;
    let end = i;
    while (end < path.length && !".[]".includes(path[end]!)) end++;
    if (end === i || path[end] === "]") throw new JsonError(NOT_PATH);
    out.push(path.slice(i, end));
    i = end;
  }
  return out;
}

export function jsonAt(s: string, path: string): Value {
  const steps = parsePath(path);
  const { root, ends } = scan(s);
  const text = (i: number): string => {
    const raw = s.slice(i, ends[i]);
    return wellFormed(raw.includes("\\") ? (JSON.parse(raw) as string) : raw.slice(1, -1));
  };
  /** Where the values of a list or an object start. */
  const each = (of: number, visit: (value: number, name: number) => void): void => {
    const isObject = s.charCodeAt(of) === OPEN_OBJECT;
    const end = ends[of]! - 1;
    for (let i = skipSpace(s, of + 1); i < end; ) {
      const value = isObject ? skipSpace(s, skipSpace(s, ends[i]!) + 1) : i;
      visit(value, i);
      i = skipSpace(s, ends[value]!); // at the comma, or at the end
      if (i < end) i = skipSpace(s, i + 1);
    }
  };
  let nodes = 0;
  const value = (i: number, depth: number): Value => {
    const c = s.charCodeAt(i);
    if (c === QUOTE) return text(i);
    if (c === OPEN_OBJECT) return s.slice(i, ends[i]);
    if (c === OPEN_LIST) {
      if (depth > MAX_LIST_DEPTH) throw new JsonError("list too large");
      const out: Value[] = [];
      each(i, (v) => {
        if (++nodes > MAX_LIST) throw new JsonError("list too large");
        out.push(value(v, depth + 1));
      });
      return out;
    }
    if (c === 116 || c === 102) return c === 116;
    if (c === 110) return null;
    const n = Number(s.slice(i, ends[i]));
    if (!Number.isFinite(n)) throw new JsonError("number out of range");
    return n;
  };

  let at = root;
  for (const step of steps) {
    const c = s.charCodeAt(at);
    if (c !== (typeof step === "string" ? OPEN_OBJECT : OPEN_LIST)) return null;
    let found = -1;
    if (typeof step === "string") {
      each(at, (v, name) => {
        if (text(name) === step) found = v;
      });
    } else {
      const items: number[] = [];
      each(at, (v) => items.push(v));
      found = items[step < 0 ? items.length + step : step] ?? -1;
    }
    if (found < 0) return null;
    at = found;
  }
  return value(at, 0);
}
