/**
 * "Open app" arguments as one editable line. Arguments that hold spaces or quotes are shown quoted, so
 * editing the line does not split "C:/My Docs/a.txt" into two arguments.
 */
const MAX_ARGS = 16;
const MAX_ARG_CHARS = 260;

function quote(arg: string): string {
  if (arg !== "" && !/[\s"']/.test(arg)) return arg;
  if (!arg.includes('"')) return `"${arg}"`;
  if (!arg.includes("'")) return `'${arg}'`;
  // Both kinds inside: quoted pieces next to each other are one argument, as in a shell.
  return arg.split('"').map((p) => (p ? `"${p}"` : "")).join(`'"'`);
}

export function showArgs(args: readonly string[]): string {
  return args.map(quote).join(" ");
}

/** Backslashes are literal (Windows paths); an unclosed quote runs to the end of the line. */
export function parseArgs(text: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  let open: string | null = null;
  let closed = false;
  for (const ch of text) {
    if (open) {
      if (ch === open) {
        open = null;
        closed = true;
      } else cur += ch;
      continue;
    }
    // An apostrophe inside a word (it's) is a letter; a quote mark opens at the start or right after another quoted piece.
    if (ch === '"' || (ch === "'" && (cur === null || closed))) {
      open = ch;
      cur ??= "";
    } else if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + ch;
    closed = false;
  }
  if (cur !== null) out.push(cur);
  return out.slice(0, MAX_ARGS).map((a) => a.slice(0, MAX_ARG_CHARS));
}
