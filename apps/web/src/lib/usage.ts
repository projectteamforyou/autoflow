/**
 * Admin usage dashboard: folds the API's daily anonymous counters (GET /v1/admin/stats) into per-surface totals,
 * a funnel (first open → intro → first flow → first run → return) and session length shares.
 */
export type Surface = "windows" | "android" | "app" | "site";
export const SURFACES: Surface[] = ["windows", "android", "app", "site"];
export const FUNNEL = ["first_open", "intro_done", "first_flow", "first_run", "return_d1", "return_d7"] as const;
export const BUCKETS = ["s10", "m1", "m5", "m30", "long"] as const;

export interface DailyRow {
  day: string;
  key: string;
  value: number;
}

export interface SurfaceUsage {
  surface: Surface;
  visits: number;
  downloads: number;
  events: Record<string, number>;
  /**
   * Funnel steps as a share of first opens (0..1), null when there were no first opens. Never for "came back": whoever
   * comes back in a week mostly began before it, and the share went past 100 %.
   */
  funnel: { step: (typeof FUNNEL)[number]; count: number; rate: number | null }[];
  sessions: { bucket: (typeof BUCKETS)[number]; count: number; share: number | null }[];
  sessionsTotal: number;
  /** Share of runs that failed (0..1), null without runs. */
  failRate: number | null;
}

/** The `n` days up to the last one, those without any visit too: a gap in the chart is a day, not nothing. */
export function everyDay<T extends { day: string }>(days: readonly T[], n: number, last: string, empty: Omit<T, "day">): T[] {
  const have = new Map(days.map((d) => [d.day, d]));
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => {
    const day = new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    return have.get(day) ?? ({ ...empty, day } as T);
  });
}

export function summarize(rows: readonly DailyRow[]): { surfaces: SurfaceUsage[]; days: { day: string; visits: number; downloads: number }[] } {
  const total = new Map<string, number>();
  const byDay = new Map<string, { visits: number; downloads: number }>();
  for (const r of rows) {
    total.set(r.key, (total.get(r.key) ?? 0) + r.value);
    const d = byDay.get(r.day) ?? { visits: 0, downloads: 0 };
    if (r.key === "visits_total") d.visits += r.value;
    if (r.key === "downloads_windows" || r.key === "downloads_android") d.downloads += r.value;
    byDay.set(r.day, d);
  }
  const get = (k: string) => total.get(k) ?? 0;
  const surfaces = SURFACES.map((surface): SurfaceUsage => {
    const events: Record<string, number> = {};
    for (const [k, v] of total) if (k.startsWith(`ev_${surface}_`)) events[k.slice(`ev_${surface}_`.length)] = v;
    const opens = events.first_open ?? 0;
    const funnel = FUNNEL.map((step) => ({ step, count: events[step] ?? 0, rate: opens > 0 && !step.startsWith("return_") ? (events[step] ?? 0) / opens : null }));
    const sessionCounts = BUCKETS.map((b) => get(`sess_${surface}_${b}`));
    const sessionsTotal = sessionCounts.reduce((a, b) => a + b, 0);
    const ok = events.run_ok ?? 0;
    const failed = events.run_failed ?? 0;
    return {
      surface,
      visits: get(`visits_${surface}`),
      downloads: surface === "windows" || surface === "android" ? get(`downloads_${surface}`) : 0,
      events,
      funnel,
      sessions: BUCKETS.map((bucket, i) => ({ bucket, count: sessionCounts[i]!, share: sessionsTotal ? sessionCounts[i]! / sessionsTotal : null })),
      sessionsTotal,
      failRate: ok + failed ? failed / (ok + failed) : null,
    };
  });
  const days = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v }));
  return { surfaces, days };
}

export const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
