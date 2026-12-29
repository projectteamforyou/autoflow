/**
 * "Only while this window is there" in a condition. It is stored in the condition's expression, as
 * `windowActive("Notepad") && (rest)`: an app from before 1.6 then refuses the flow instead of leaving the check out.
 */
export interface WindowCond {
  how: "active" | "open";
  not?: boolean;
  /** Program name or a part of the title. */
  match: string;
}

const FORM = /^\s*(!?)\s*window(Active|Open)\(\s*"((?:[^"\\]|\\["\\])*)"\s*\)\s*(?:&&\s*([\s\S]+))?$/;

/** Outer brackets that belong together: "(a) || (b)" has none. */
function bare(expr: string): string {
  const s = expr.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) return s;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0 && i < s.length - 1) return s;
  }
  return s.slice(1, -1).trim();
}

/** The window part of an expression and what else it asks for ("true" when nothing). Without a window part: all of it. */
export function splitWindow(expr: string): { window?: WindowCond; rest: string } {
  const m = FORM.exec(expr);
  // `… && a || b` is no longer "the window and the rest".
  if (!m || (m[4] !== undefined && !m[4].trim().startsWith("("))) return { rest: expr };
  if (m[4] !== undefined && bare(m[4]) === m[4].trim()) return { rest: expr };
  return { window: { how: m[2] === "Open" ? "open" : "active", ...(m[1] ? { not: true } : {}), match: m[3]!.replace(/\\(["\\])/g, "$1") }, rest: m[4] === undefined ? "true" : bare(m[4]) };
}

export function joinWindow(window: WindowCond | undefined, rest: string): string {
  if (!window) return rest;
  const w = `${window.not ? "!" : ""}window${window.how === "open" ? "Open" : "Active"}("${window.match.replace(/["\\]/g, "\\$&")}")`;
  return rest.trim() === "true" || !rest.trim() ? w : `${w} && (${rest})`;
}
