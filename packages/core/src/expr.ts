/**
 * Safe expression language used by conditions, setVar, forEach and {{ }} interpolation.
 *
 * - No eval / Function, no property access on host objects, no I/O (windowActive / windowOpen ask the run's backend).
 * - Values: number, string, boolean, null, arrays.
 * - Operators: + - * / % ! && || == != < <= > >= ?: and parentheses; [index] on arrays/strings.
 * - Functions: a fixed allow-list (see FUNCTIONS).
 * - Bounded: max source length, max AST depth, max evaluation steps, max string/array size.
 *
 * The grammar is mirrored in the Rust and Kotlin executors.
 */

import { MAX_CELLS, parseTable, type Separator } from "./csv.js";
import { jsonAt, JsonError } from "./json.js";
import { compileSafeRegex, MAX_PATTERN, RegexError, type SafeRegex } from "./safe-regex.js";

export type Value = number | string | boolean | null | Value[];

export class ExprError extends Error {
  constructor(message: string, public readonly pos = -1) {
    super(message);
    this.name = "ExprError";
  }
}

type Tok =
  | { t: "num"; v: number; p: number }
  | { t: "str"; v: string; p: number }
  | { t: "id"; v: string; p: number }
  | { t: "op"; v: string; p: number }
  | { t: "eof"; p: number };

const MAX_SOURCE = 2000;
const MAX_DEPTH = 64;
const MAX_STEPS = 20_000;
const MAX_STRING = 1_000_000;
const SEPARATORS: ReadonlySet<string> = new Set([",", ";", "\t", ""]);
export const MAX_LIST = 100_000;
/**
 * Total characters held by the strings of one list (UTF-16 units). The node and string limits alone
 * still allow 100 000 × 1 MB: engines that copy values (Rust, Kotlin) would exhaust memory where the
 * JavaScript engine merely shares references, so all three refuse such a list the same way.
 */
const MAX_LIST_CHARS = 16_000_000;

const OPS = ["&&", "||", "==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "!", "<", ">", "(", ")", ",", "?", ":", "[", "]"];

function tokenize(src: string): Tok[] {
  if (src.length > MAX_SOURCE) throw new ExprError("expression too long");
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))!;
      const v = Number(m[0]);
      // A literal such as 1e400 would silently become Infinity; arithmetic results that overflow are
      // already refused by guard(), so the literal is refused the same way (all three engines agree).
      if (!Number.isFinite(v)) throw new ExprError("number out of range", i);
      out.push({ t: "num", v, p: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      let s = "";
      let j = i + 1;
      for (;;) {
        if (j >= src.length) throw new ExprError("unterminated string", i);
        const d = src[j]!;
        if (d === "\\") {
          const n = src[j + 1];
          s += n === "n" ? "\n" : n === "t" ? "\t" : (n ?? "");
          j += 2;
          continue;
        }
        if (d === q) break;
        s += d;
        j++;
      }
      out.push({ t: "str", v: s, p: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ t: "id", v: m[0], p: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    // The whole character, not half of an emoji's surrogate pair.
    if (!op) throw new ExprError(`unexpected character "${String.fromCodePoint(src.codePointAt(i)!)}"`, i);
    out.push({ t: "op", v: op, p: i });
    i += op.length;
  }
  out.push({ t: "eof", p: src.length });
  return out;
}

export type Node =
  | { k: "lit"; v: Value }
  | { k: "var"; name: string }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "cond"; c: Node; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] }
  | { k: "idx"; a: Node; i: Node }
  | { k: "list"; items: Node[] };

const BP: Record<string, number> = { "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, "+": 5, "-": 5, "*": 6, "/": 6, "%": 6 };

export function parse(src: string): Node {
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos]!;
  const next = () => toks[pos++]!;
  const expectOp = (v: string) => {
    const t = next();
    if (t.t !== "op" || t.v !== v) throw new ExprError(`expected "${v}"`, t.p);
  };

  function primary(depth: number): Node {
    if (depth > MAX_DEPTH) throw new ExprError("expression too deep");
    const t = next();
    let node: Node;
    if (t.t === "num") node = { k: "lit", v: t.v };
    else if (t.t === "str") node = { k: "lit", v: t.v };
    else if (t.t === "id") {
      if (t.v === "true" || t.v === "false") node = { k: "lit", v: t.v === "true" };
      else if (t.v === "null") node = { k: "lit", v: null };
      else if (peek().t === "op" && (peek() as { v: string }).v === "(") {
        next();
        const args: Node[] = [];
        if (!(peek().t === "op" && (peek() as { v: string }).v === ")")) {
          for (;;) {
            args.push(expression(0, depth + 1));
            const s = peek();
            if (s.t === "op" && s.v === ",") {
              next();
              continue;
            }
            break;
          }
        }
        expectOp(")");
        if (!Object.prototype.hasOwnProperty.call(FUNCTIONS, t.v)) throw new ExprError(`unknown function "${t.v}"`, t.p);
        node = { k: "call", fn: t.v, args };
      } else node = { k: "var", name: t.v };
    } else if (t.t === "op" && t.v === "(") {
      node = expression(0, depth + 1);
      expectOp(")");
    } else if (t.t === "op" && t.v === "[") {
      const items: Node[] = [];
      if (!(peek().t === "op" && (peek() as { v: string }).v === "]")) {
        for (;;) {
          items.push(expression(0, depth + 1));
          const s = peek();
          if (s.t === "op" && s.v === ",") {
            next();
            continue;
          }
          break;
        }
      }
      expectOp("]");
      node = { k: "list", items };
    } else if (t.t === "op" && (t.v === "!" || t.v === "-")) {
      node = { k: "un", op: t.v, a: primary(depth + 1) };
      return node;
    } else throw new ExprError("unexpected token", t.p);
    // postfix index
    for (;;) {
      const s = peek();
      if (s.t === "op" && s.v === "[") {
        next();
        const i = expression(0, depth + 1);
        expectOp("]");
        node = { k: "idx", a: node, i };
      } else break;
    }
    return node;
  }

  function expression(minBp: number, depth: number): Node {
    let left = primary(depth + 1);
    for (;;) {
      const t = peek();
      if (t.t !== "op") break;
      if (t.v === "?" && minBp === 0) {
        next();
        const a = expression(0, depth + 1);
        expectOp(":");
        const b = expression(0, depth + 1);
        left = { k: "cond", c: left, a, b };
        continue;
      }
      const bp = BP[t.v];
      if (bp === undefined || bp <= minBp) break;
      next();
      const right = expression(bp, depth + 1);
      left = { k: "bin", op: t.v, a: left, b: right };
    }
    return left;
  }

  const n = expression(0, 0);
  if (peek().t !== "eof") throw new ExprError("unexpected trailing input", peek().p);
  return n;
}

export function truthy(v: Value): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return !!v;
}

export function toStr(v: Value): string {
  if (v === null) return "";
  // Nested lists could otherwise stringify into hundreds of MB before any size guard runs.
  if (Array.isArray(v)) return listToStr(v, { left: MAX_STRING });
  return String(v);
}

function listToStr(list: Value[], budget: { left: number }): string {
  const parts: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const x = list[i]!;
    const nested = Array.isArray(x);
    const s = nested ? listToStr(x, budget) : x === null ? "" : String(x);
    // A nested list already paid for its own text; charging it again would refuse strings well under the limit.
    budget.left -= (nested ? 0 : s.length) + (i > 0 ? 1 : 0);
    if (budget.left < 0) throw new ExprError("string too large");
    parts.push(s);
  }
  return parts.join(",");
}

/** `replace` without building an oversized result first: the output size is known up front. */
function replaceAll(s: string, from: string, to: string): string {
  let pieces: number;
  if (from === "") pieces = s.length;
  else {
    pieces = 1;
    for (let i = s.indexOf(from); i !== -1; i = s.indexOf(from, i + from.length)) pieces++;
  }
  const out = s.length - (from === "" ? 0 : (pieces - 1) * from.length) + Math.max(0, pieces - 1) * to.length;
  if (out > MAX_STRING) throw new ExprError("string too large");
  return (from === "" ? Array.from(s) : s.split(from)).join(to);
}

/** What a pattern sees of a text. */
const MAX_SUBJECT = 10_000;
const regexCache = new Map<string, SafeRegex>();
function safeRegex(pattern: string): SafeRegex {
  if (pattern.length > MAX_PATTERN) throw new ExprError("pattern too long");
  // Kept for parity with the Rust and Kotlin engines, which reject the same patterns.
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) throw new ExprError("pattern too complex");
  let re = regexCache.get(pattern);
  if (!re) {
    try {
      re = compileSafeRegex(pattern);
    } catch (e) {
      if (e instanceof RegexError) throw new ExprError(`invalid pattern: ${e.message}`);
      throw e;
    }
    if (regexCache.size > 64) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

export function toNum(v: Value): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === null) return 0;
  if (Array.isArray(v)) return v.length;
  const n = Number(v);
  if (Number.isNaN(n)) throw new ExprError(`"${v}" is not a number`);
  return n;
}

/** Evaluation step budget shared by the evaluator and the deep comparisons it triggers. */
interface Budget {
  steps: number;
}

function spend(budget: Budget): void {
  if (++budget.steps > MAX_STEPS) throw new ExprError("expression too expensive");
}

/**
 * Deep equality. Every element comparison is charged to the evaluator's step budget: lists can share
 * sub-lists (`setVar v = [v, v]` doubles the logical size each time), so the walk is exponential in
 * nesting depth and must be bounded like everything else.
 */
function eq(a: Value, b: Value, budget: Budget): boolean {
  spend(budget);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => eq(x, b[i]!, budget));
  if (typeof a === "number" || typeof b === "number") {
    if (a === null || b === null) return a === b;
    const x = Number(a);
    const y = Number(b);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x === y;
  }
  return a === b;
}

/** Deepest list nesting a value may have; deeper values are rejected like oversized ones. */
export const MAX_LIST_DEPTH = 64;

/**
 * Charges every nested element to one shared budget, so a self-nesting list (`v = [v, v]` repeated)
 * cannot hide 2^n leaves behind a small top-level length. Shared sub-lists are counted each time
 * they are reached: that is the work every later deep operation (toStr, eq, JSON) would do.
 */
function listNodes(list: Value[], depth: number, left: { n: number; chars: number }): void {
  if (depth > MAX_LIST_DEPTH) throw new ExprError("list too large");
  for (const x of list) {
    if (--left.n < 0) throw new ExprError("list too large");
    if (Array.isArray(x)) listNodes(x, depth + 1, left);
    else if (typeof x === "string" && (left.chars -= x.length) < 0) throw new ExprError("list too large");
  }
}

function guard(v: Value): Value {
  if (typeof v === "string" && v.length > MAX_STRING) throw new ExprError("string too large");
  if (Array.isArray(v)) {
    if (v.length > MAX_LIST) throw new ExprError("list too large");
    listNodes(v, 0, { n: MAX_LIST, chars: MAX_LIST_CHARS });
  }
  if (typeof v === "number" && !Number.isFinite(v)) throw new ExprError("number out of range");
  return v;
}

export interface ExprEnv {
  vars: Record<string, Value>;
  /** Deterministic clock and RNG so tests and replays are reproducible. */
  now?: () => number;
  random?: () => number;
  /** Is a window of this program or title in front (`active`), or open at all? Only there while a flow runs. */
  window?: (q: string, active: boolean) => boolean;
  /**
   * For a calculated place: nothing (null, a blank text) is no number there. `found[0] + 40` would otherwise click at 40
   * when the picture was not found.
   */
  strict?: boolean;
}

type Fn = (args: Value[], env: ExprEnv, budget: Budget) => Value;
const arity = (name: string, args: Value[], min: number, max = min) => {
  if (args.length < min || args.length > max) throw new ExprError(`${name}() expects ${min === max ? min : `${min}-${max}`} argument(s)`);
};

function windowIs(name: string, a: Value[], env: ExprEnv, active: boolean): boolean {
  arity(name, a, 1);
  const q = toStr(a[0]!).trim();
  if (!q) throw new ExprError(`${name}() needs the name of a program or a part of a window title`);
  if (!env.window) throw new ExprError(`${name}() only works while a flow runs`);
  return env.window(q, active);
}

/** Halves of a surrogate pair become U+FFFD, as in the Rust engine, whose texts cannot hold them. */
export const wellFormed = (s: string): string => s.replace(/\p{Surrogate}/gu, "\uFFFD");

export const FUNCTIONS: Record<string, Fn> = {
  len: (a) => (arity("len", a, 1), Array.isArray(a[0]) ? a[0].length : toStr(a[0]!).length),
  upper: (a) => (arity("upper", a, 1), toStr(a[0]!).toUpperCase()),
  lower: (a) => (arity("lower", a, 1), toStr(a[0]!).toLowerCase()),
  trim: (a) => (arity("trim", a, 1), toStr(a[0]!).trim()),
  contains: (a, _env, budget) => {
    arity("contains", a, 2);
    return Array.isArray(a[0]) ? a[0].some((x) => eq(x, a[1]!, budget)) : toStr(a[0]!).includes(toStr(a[1]!));
  },
  startsWith: (a) => (arity("startsWith", a, 2), toStr(a[0]!).startsWith(toStr(a[1]!))),
  endsWith: (a) => (arity("endsWith", a, 2), toStr(a[0]!).endsWith(toStr(a[1]!))),
  replace: (a) => (arity("replace", a, 3), replaceAll(toStr(a[0]!), toStr(a[1]!), toStr(a[2]!))),
  substr: (a) => {
    arity("substr", a, 2, 3);
    const s = toStr(a[0]!);
    const start = toNum(a[1]!);
    return a.length === 3 ? s.substr(start, toNum(a[2]!)) : s.substr(start);
  },
  // Split into characters with "": whole ones, not the halves an emoji is stored as.
  split: (a) => (arity("split", a, 2), (toStr(a[1]!) === "" ? Array.from(toStr(a[0]!)) : toStr(a[0]!).split(toStr(a[1]!))).slice(0, MAX_LIST)),
  /**
   * Rows of a CSV file or of copied cells, each one text with tabs between its cells, like the rows of a pasted table:
   * `split(row, "\t")[0]`. `skip`: rows to leave out at the top (titles). `separator`: recognised when left out.
   */
  csv: (a) => {
    arity("csv", a, 1, 3);
    const skip = a.length > 1 ? Math.max(0, Math.trunc(toNum(a[1]!))) : 0;
    const sep = a.length > 2 ? toStr(a[2]!) : undefined;
    if (sep !== undefined && !SEPARATORS.has(sep)) throw new ExprError("csv() separator must be a comma, a semicolon, a tab or empty");
    const rows = parseTable(toStr(a[0]!), sep as Separator | undefined);
    if (rows.reduce((n, r) => Math.max(n, r.length), 0) * rows.length > MAX_CELLS) throw new ExprError("list too large");
    return rows.slice(skip).map((r) => r.map((c) => c.replace(/\t/g, " ")).join("\t"));
  },
  join: (a) => {
    arity("join", a, 2);
    const items = Array.isArray(a[0]) ? a[0] : [a[0]!];
    const sep = toStr(a[1]!);
    let total = Math.max(0, items.length - 1) * sep.length;
    const parts = items.map((x) => {
      const p = toStr(x);
      total += p.length;
      if (total > MAX_STRING) throw new ExprError("string too large");
      return p;
    });
    return parts.join(sep);
  },
  num: (a) => (arity("num", a, 1), toNum(a[0]!)),
  str: (a) => (arity("str", a, 1), toStr(a[0]!)),
  round: (a) => {
    arity("round", a, 1, 2);
    // Whole digits only: 10 ** 1.5 is no rounding step, and its last bits differ between the engines.
    const d = a.length === 2 ? Math.trunc(Math.max(0, Math.min(10, toNum(a[1]!)))) : 0;
    const f = 10 ** d;
    return Math.round(toNum(a[0]!) * f) / f;
  },
  floor: (a) => (arity("floor", a, 1), Math.floor(toNum(a[0]!))),
  ceil: (a) => (arity("ceil", a, 1), Math.ceil(toNum(a[0]!))),
  abs: (a) => (arity("abs", a, 1), Math.abs(toNum(a[0]!))),
  min: (a) => {
    if (!a.length) throw new ExprError("min() needs arguments");
    return Math.min(...a.map(toNum));
  },
  max: (a) => {
    if (!a.length) throw new ExprError("max() needs arguments");
    return Math.max(...a.map(toNum));
  },
  /** Integer in [lo, hi] inclusive. */
  random: (a, env) => {
    arity("random", a, 2);
    const lo = Math.ceil(toNum(a[0]!));
    const hi = Math.floor(toNum(a[1]!));
    return lo + Math.floor((env.random ?? Math.random)() * (hi - lo + 1));
  },
  /** Epoch milliseconds. */
  now: (a, env) => (arity("now", a, 0), (env.now ?? Date.now)()),
  hour: (a, env) => (arity("hour", a, 0), new Date((env.now ?? Date.now)()).getHours()),
  minute: (a, env) => (arity("minute", a, 0), new Date((env.now ?? Date.now)()).getMinutes()),
  weekday: (a, env) => (arity("weekday", a, 0), new Date((env.now ?? Date.now)()).getDay()),
  date: (a, env) => {
    arity("date", a, 0, 1);
    const d = new Date(a.length ? toNum(a[0]!) : (env.now ?? Date.now)());
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  },
  time: (a, env) => {
    arity("time", a, 0, 1);
    const d = new Date(a.length ? toNum(a[0]!) : (env.now ?? Date.now)());
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  },
  defined: (a, env) => {
    arity("defined", a, 1);
    return Object.prototype.hasOwnProperty.call(env.vars, toStr(a[0]!));
  },
  push: (a) => {
    arity("push", a, 2);
    const l = Array.isArray(a[0]) ? a[0] : [];
    return [...l, a[1]!];
  },
  range: (a) => {
    arity("range", a, 1, 2);
    const [lo, hi] = a.length === 1 ? [0, toNum(a[0]!)] : [toNum(a[0]!), toNum(a[1]!)];
    // Beyond 2^53 `i++` stops changing `i` (1e17 + 1 === 1e17), so an `i < hi` loop would never end.
    // Bounds must be finite and within the safe-integer range; the loop runs on a counter regardless.
    const safe = (x: number) => Math.abs(x) <= Number.MAX_SAFE_INTEGER; // false for NaN / ±Infinity
    if (!safe(lo) || !safe(hi)) throw new ExprError("range() bounds out of range");
    if (hi - lo > MAX_LIST) throw new ExprError("range too large");
    const out: number[] = [];
    for (let k = 0; k < MAX_LIST && lo + k < hi; k++) out.push(lo + k);
    return out;
  },
  /**
   * Regular-expression test. Patterns are untrusted (shared flows), so they run on a linear-time
   * engine (safe-regex.ts) instead of the backtracking RegExp engine.
   */
  matches: (a) => {
    arity("matches", a, 2);
    return safeRegex(toStr(a[1]!)).test(toStr(a[0]!).slice(0, MAX_SUBJECT));
  },
  /** The first match of a pattern (see `matches`), or its first ( ) group when it has one; null when there is none. */
  extract: (a) => {
    arity("extract", a, 2);
    const re = safeRegex(toStr(a[1]!));
    const s = toStr(a[0]!).slice(0, MAX_SUBJECT);
    try {
      const m = re.find(s);
      const at = m && (re.hasGroup ? m.group : [m.start, m.end]);
      return at ? wellFormed(s.slice(at[0], at[1])) : null;
    } catch (e) {
      if (e instanceof RegexError) throw new ExprError(`invalid pattern: ${e.message}`);
      throw e;
    }
  },
  /**
   * One thing out of a JSON text (an answer from the web, a file): `json(res, "data.items[0].name")`, the whole of it
   * without a path. Null when it is not there. An object is given back as the text it is written as.
   */
  json: (a, _env, budget) => {
    arity("json", a, 1, 2);
    const text = toStr(a[0]!);
    const path = a.length > 1 ? toStr(a[1]!) : "";
    if (text.length > MAX_STRING) throw new ExprError("string too large");
    // Reading 1 MB again and again is what costs time here, not the number of calls.
    budget.steps += Math.floor(text.length / 1000);
    if (budget.steps > MAX_STEPS) throw new ExprError("expression too expensive");
    try {
      return jsonAt(text, path);
    } catch (e) {
      if (e instanceof JsonError) throw new ExprError(e.message);
      throw e;
    }
  },
  /** Whether the window in front is of this program (`notepad` or `notepad.exe`) or has this in its title. */
  windowActive: (a, env) => windowIs("windowActive", a, env, true),
  /** The same for any window on the screen, also behind others or minimized. */
  windowOpen: (a, env) => windowIs("windowOpen", a, env, false),
};

export const FUNCTION_NAMES = Object.keys(FUNCTIONS);

/** Functions that take null for 0. */
const NUMERIC: ReadonlySet<string> = new Set(["num", "round", "floor", "ceil", "abs", "min", "max", "random"]);
const isNothing = (v: Value): boolean => v === null || (typeof v === "string" && v.trim() === "");
const NOTHING = "there is no value to calculate with";

export function evaluate(node: Node, env: ExprEnv): Value {
  const budget: Budget = { steps: 0 };
  const some = (...vs: Value[]): void => {
    if (env.strict && vs.some(isNothing)) throw new ExprError(NOTHING);
  };
  const ev = (n: Node): Value => {
    spend(budget);
    switch (n.k) {
      case "lit":
        return n.v;
      case "var":
        if (!Object.prototype.hasOwnProperty.call(env.vars, n.name)) throw new ExprError(`unknown variable "${n.name}"`);
        return env.vars[n.name]!;
      case "list":
        return guard(n.items.map(ev));
      case "un": {
        const v = ev(n.a);
        if (n.op === "-") some(v);
        return n.op === "!" ? !truthy(v) : guard(-toNum(v));
      }
      case "cond":
        return truthy(ev(n.c)) ? ev(n.a) : ev(n.b);
      case "idx": {
        const a = ev(n.a);
        const i = Math.trunc(toNum(ev(n.i)));
        if (Array.isArray(a)) return a[i < 0 ? a.length + i : i] ?? null;
        const s = toStr(a);
        return s[i < 0 ? s.length + i : i] ?? null;
      }
      case "call": {
        const args = n.args.map(ev);
        if (NUMERIC.has(n.fn)) some(...args);
        return guard(FUNCTIONS[n.fn]!(args, env, budget));
      }
      case "bin": {
        if (n.op === "&&") {
          const a = ev(n.a);
          return truthy(a) ? ev(n.b) : a;
        }
        if (n.op === "||") {
          const a = ev(n.a);
          return truthy(a) ? a : ev(n.b);
        }
        const a = ev(n.a);
        const b = ev(n.b);
        if (n.op === "-" || n.op === "*" || n.op === "/" || n.op === "%" || (n.op === "+" && typeof a !== "string" && typeof b !== "string")) some(a, b);
        switch (n.op) {
          case "+":
            if (typeof a === "string" || typeof b === "string") return guard(toStr(a) + toStr(b));
            if (Array.isArray(a) && Array.isArray(b)) return guard([...a, ...b]);
            return guard(toNum(a) + toNum(b));
          case "-":
            return guard(toNum(a) - toNum(b));
          case "*":
            return guard(toNum(a) * toNum(b));
          case "/": {
            const d = toNum(b);
            if (d === 0) throw new ExprError("division by zero");
            // Guarded like + - *: 1e308 / 0.1 or 1e400 / 1e400 must not leak Infinity / NaN into variables.
            return guard(toNum(a) / d);
          }
          case "%": {
            const d = toNum(b);
            if (d === 0) throw new ExprError("division by zero");
            return guard(toNum(a) % d);
          }
          case "==":
            return eq(a, b, budget);
          case "!=":
            return !eq(a, b, budget);
          case "<":
          case "<=":
          case ">":
          case ">=": {
            const both = typeof a === "string" && typeof b === "string";
            const x = both ? a : toNum(a);
            const y = both ? b : toNum(b);
            return n.op === "<" ? x < y : n.op === "<=" ? x <= y : n.op === ">" ? x > y : x >= y;
          }
        }
        throw new ExprError(`unknown operator ${n.op}`);
      }
    }
  };
  return ev(node);
}

const cache = new Map<string, Node>();
export function evalExpr(src: string, env: ExprEnv): Value {
  let n = cache.get(src);
  if (!n) {
    n = parse(src);
    if (cache.size > 500) cache.clear();
    cache.set(src, n);
  }
  return evaluate(n, env);
}

/** Returns null when valid, or a human-readable error. Used by the editor for live validation. */
export function checkExpr(src: string): string | null {
  try {
    parse(src);
    return null;
  } catch (e) {
    const msg = (e as Error).message;
    const hint = exprHint(src);
    return hint ? `${msg} (${hint})` : msg;
  }
}

/**
 * What to change for the mistakes people make most when they write their first condition. Editor-only:
 * the run-time error messages stay exactly as they are (all three engines share them).
 */
function exprHint(src: string): string | null {
  const outside = src.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  if (/[\u201C\u201D\u2018\u2019\u201E\u00AB\u00BB]/.test(outside)) return 'use straight quotes " or \' around text';
  if (/===|!==/.test(outside)) return "use == or != to compare";
  if (/=>|=</.test(outside)) return "use >= or <= to compare";
  if (/(^|[^=!<>])=($|[^=])/.test(outside)) return "use == to compare; = does not assign here";
  if (/<>/.test(outside)) return "use != for “not equal”";
  if (/(^|[^&])&($|[^&])/.test(outside)) return "use && for “and”";
  if (/(^|[^|])\|($|[^|])/.test(outside)) return "use || for “or”";
  if (/(^|[^A-Za-z0-9_])(and|or|not|AND|OR|NOT)($|[^A-Za-z0-9_(])/.test(outside)) return "use && for and, || for or, ! for not";
  if (/;\s*$/.test(outside)) return "remove the ; at the end";
  return null;
}

/**
 * A coordinate of a calculated place. Only a number, or a text that is one, will do: `toNum` would make 0 of nothing at
 * all and the length of a list.
 */
export function evalCoord(src: string, axis: "x" | "y", env: ExprEnv): number {
  const v = evalExpr(src, { ...env, strict: true });
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new ExprError(`the calculated ${axis} is not a number`);
  // As far as a place in a flow may be (`coord` in schema.ts).
  if (Math.abs(n) > 1_000_000) throw new ExprError(`the calculated ${axis} is too large`);
  return n;
}

/** Whether an expression calls a function by this name, without evaluating it. */
export function callsFunction(src: string, fn: string): boolean {
  if (!src.includes(fn)) return false;
  let found = false;
  try {
    walkNodes(parse(src), (n) => (found ||= n.k === "call" && n.fn === fn));
  } catch {
    /* invalid expressions are reported elsewhere */
  }
  return found;
}

function walkNodes(n: Node, visit: (n: Node) => void): void {
  visit(n);
  const next: Node[] = n.k === "un" ? [n.a] : n.k === "bin" ? [n.a, n.b] : n.k === "cond" ? [n.c, n.a, n.b] : n.k === "call" ? n.args : n.k === "idx" ? [n.a, n.i] : n.k === "list" ? n.items : [];
  for (const c of next) walkNodes(c, visit);
}

/** Variables referenced by an expression (for lint "unknown variable" warnings). */
export function referencedVars(src: string): string[] {
  const out = new Set<string>();
  try {
    walkNodes(parse(src), (n) => void (n.k === "var" && out.add(n.name)));
  } catch {
    /* invalid expressions are reported elsewhere */
  }
  return [...out];
}

export interface Placeholder {
  /** Index of the opening "{{". */
  start: number;
  /** Index just past the closing "}}". */
  end: number;
  /** Trimmed content between the braces. */
  inner: string;
}

/**
 * Finds `{{ … }}` placeholders in one linear pass. Same matches as the regular expression
 * /\{\{\s*([^}]+?)\s*\}\}/g, which backtracks quadratically on long runs of "{" or spaces.
 */
export function scanPlaceholders(text: string): Placeholder[] {
  const out: Placeholder[] = [];
  let nextClose = -1;
  let i = text.indexOf("{{");
  while (i !== -1) {
    if (nextClose < i + 2) nextClose = text.indexOf("}", i + 2);
    if (nextClose === -1) break;
    // The content may not contain "}", so only the first "}" after "{{" can close it.
    if (text[nextClose + 1] === "}" && nextClose > i + 2) {
      const raw = text.slice(i + 2, nextClose);
      const inner = raw.trim();
      out.push({ start: i, end: nextClose + 2, inner: inner || raw.slice(-1) });
      i = text.indexOf("{{", nextClose + 2);
    } else i = text.indexOf("{{", i + 1);
  }
  return out;
}

/** Shown instead of a secret's value wherever text is logged or displayed. */
export const SECRET_MASK = "••••";

/**
 * Replaces {{ expr }} in text. {{secret:name}} is resolved through `secret` and never logged;
 * with `maskSecrets` the secret must exist but is rendered as SECRET_MASK (log messages).
 */
export function interpolate(text: string, env: ExprEnv, secret?: (name: string) => string | undefined, opts: { maskSecrets?: boolean } = {}): string {
  const found = scanPlaceholders(text);
  if (!found.length) return text;
  let out = "";
  let last = 0;
  for (const p of found) {
    out += text.slice(last, p.start);
    if (p.inner.startsWith("secret:")) {
      const name = p.inner.slice(7).trim();
      const v = secret?.(name);
      if (v === undefined) throw new ExprError(`secret "${name}" is not available on this device`);
      out += opts.maskSecrets ? SECRET_MASK : v;
    } else out += toStr(evalExpr(p.inner, env));
    if (out.length > MAX_STRING) throw new ExprError("string too large");
    last = p.end;
  }
  out += text.slice(last);
  if (out.length > MAX_STRING) throw new ExprError("string too large");
  return out;
}
