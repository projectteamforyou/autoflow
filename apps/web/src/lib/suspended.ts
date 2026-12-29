/**
 * When hotkeys and schedules were suspended from the tray (Windows): a schedule that came due then was skipped on purpose
 * and is not reported as missed. The end is kept up to date, for the app may be closed meanwhile.
 */
const KEY = "af.suspended";
const MOST = 50;

type Span = [from: number, to: number];

export function suspendedSpans(): Span[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((s): s is Span => Array.isArray(s) && s.length === 2 && s.every((n) => Number.isFinite(n))) : [];
  } catch {
    return [];
  }
}

const save = (spans: Span[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(spans.slice(-MOST)));
  } catch {
    // full or blocked: at worst a skipped schedule is reported
  }
};

let from: number | null = null;
let timer: ReturnType<typeof setInterval> | undefined;

export function noteSuspended(on: boolean, now = Date.now()): void {
  const keep = (at: number) => from !== null && save([...suspendedSpans().filter((s) => s[0] !== from), [from, Math.max(from, at)]]);
  if (on && from === null) {
    from = now;
    timer = setInterval(() => keep(Date.now()), 60_000);
  }
  keep(now);
  if (!on) {
    clearInterval(timer);
    from = null;
  }
}

export const wasSuspended = (at: number, spans = suspendedSpans()): boolean => spans.some(([a, b]) => at >= a && at <= b);
