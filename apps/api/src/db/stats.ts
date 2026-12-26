/** Anonymous public counters: cumulative visits, people online now, downloads. */
import type { Db } from "./client.js";

export type Surface = "site" | "app" | "windows" | "android";
export type DownloadPlatform = "windows" | "android";

/** A session counts as online if it pinged within this window (clients ping every 60 s). */
export const ONLINE_WINDOW_SECONDS = 150;

/** Adds one to each (distinct) key, in total and for today, in a single statement. Rows are taken in key order, so two calls cannot deadlock. */
export async function increment(db: Db, ...keys: string[]): Promise<void> {
  await db`
    WITH k AS MATERIALIZED (SELECT DISTINCT key FROM unnest(${keys}::text[]) AS key ORDER BY key),
    c AS (
      INSERT INTO stats_counters (key, value) SELECT key, 1 FROM k ORDER BY key
      ON CONFLICT (key) DO UPDATE SET value = stats_counters.value + 1
    )
    INSERT INTO stats_daily (day, key, value) SELECT (now() AT TIME ZONE 'Asia/Seoul')::date, key, 1 FROM k ORDER BY key
    ON CONFLICT (day, key) DO UPDATE SET value = stats_daily.value + 1`;
}

/**
 * A ping. When the tab had gone quiet (its "leave" was lost, e.g. an Android WebView sent to the background), the
 * quiet stretch is closed and counted first and a new one starts now: 1 min of use + 50 min away + 1 min of use is
 * two short sessions, not one "30 min+". Says whether the tab was not known yet.
 */
export async function touchPresence(db: Db, sessionId: string, surface: Surface): Promise<boolean> {
  const rows = await db<{ surface: Surface | null; secs: string | null; first: boolean }[]>`
    WITH old AS (
      SELECT surface, extract(epoch FROM last_seen - first_seen) AS secs FROM stats_presence
      WHERE session_id = ${sessionId} AND last_seen < now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS})
      FOR UPDATE -- of several pings at once only the first finds the tab quiet
    ), up AS (
      INSERT INTO stats_presence (session_id, surface, first_seen, last_seen) SELECT ${sessionId}, ${surface}, now(), now() FROM (SELECT count(*) FROM old) read_first -- a row this statement has changed cannot be locked by it
      ON CONFLICT (session_id) DO UPDATE SET
        last_seen = now(),
        surface = EXCLUDED.surface,
        first_seen = CASE WHEN stats_presence.last_seen < now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS}) THEN now() ELSE stats_presence.first_seen END
      RETURNING (xmax = 0) AS first -- inserted, not updated
    )
    SELECT old.surface, old.secs, up.first FROM up LEFT JOIN old ON true`;
  await recordEnded(db, rows.filter((r): r is typeof r & { surface: Surface } => r.surface !== null));
  return rows[0]?.first ?? false;
}

/** Session length buckets (one visible stretch of a tab or app window): under 10 s, 1 min, 5 min, 30 min, longer. */
export const SESSION_BUCKETS = ["s10", "m1", "m5", "m30", "long"] as const;
export type SessionBucket = (typeof SESSION_BUCKETS)[number];

export function sessionBucket(seconds: number): SessionBucket {
  if (!(seconds >= 0) || seconds < 10) return "s10";
  if (seconds < 60) return "m1";
  if (seconds < 300) return "m5";
  if (seconds < 1800) return "m30";
  return "long";
}

/** One statement however many stretches ended: housekeeping after an outage may find thousands. */
async function recordEnded(db: Db, rows: readonly { surface: Surface; secs: number | string | null }[]): Promise<void> {
  if (!rows.length) return;
  const n = new Map<string, number>();
  for (const r of rows) {
    const key = `sess_${r.surface}_${sessionBucket(Number(r.secs ?? 0))}`;
    n.set(key, (n.get(key) ?? 0) + 1);
  }
  await db`
    WITH k AS MATERIALIZED (SELECT key, n FROM unnest(${[...n.keys()]}::text[], ${[...n.values()]}::int[]) AS x(key, n) ORDER BY key),
    c AS (
      INSERT INTO stats_counters (key, value) SELECT key, n FROM k ORDER BY key
      ON CONFLICT (key) DO UPDATE SET value = stats_counters.value + EXCLUDED.value
    )
    INSERT INTO stats_daily (day, key, value) SELECT (now() AT TIME ZONE 'Asia/Seoul')::date, key, n FROM k ORDER BY key
    ON CONFLICT (day, key) DO UPDATE SET value = stats_daily.value + EXCLUDED.value`;
}

/**
 * The tab was hidden or closed: its stretch ends now — or at its last ping when it had already gone quiet
 * (a laptop that slept, a frozen tab), so the time away is not counted as use, as in touchPresence and the purge.
 */
export async function leave(db: Db, sessionId: string): Promise<void> {
  const rows = await db<{ surface: Surface; secs: string }[]>`
    DELETE FROM stats_presence WHERE session_id = ${sessionId}
    RETURNING surface, extract(epoch FROM
      (CASE WHEN last_seen < now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS}) THEN last_seen ELSE now() END) - first_seen) AS secs`;
  await recordEnded(db, rows);
}

export interface Snapshot {
  visitsTotal: number;
  onlineNow: number;
  onlineBySurface: Record<Surface, number>;
  downloads: { windows: number; android: number; total: number };
  today: { visits: number; downloads: number };
}

export async function snapshot(db: Db): Promise<Snapshot> {
  const [counters, online, today] = await Promise.all([
    db<{ key: string; value: string }[]>`SELECT key, value FROM stats_counters`,
    db<{ surface: Surface; n: string }[]>`SELECT surface, count(*) AS n FROM stats_presence WHERE last_seen > now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS}) GROUP BY surface`,
    db<{ key: string; value: string }[]>`SELECT key, value FROM stats_daily WHERE day = (now() AT TIME ZONE 'Asia/Seoul')::date`,
  ]);
  const c = Object.fromEntries(counters.map((r) => [r.key, Number(r.value)]));
  const d = Object.fromEntries(today.map((r) => [r.key, Number(r.value)]));
  const bySurface: Record<Surface, number> = { site: 0, app: 0, windows: 0, android: 0 };
  for (const r of online) bySurface[r.surface] = Number(r.n);
  const win = c.downloads_windows ?? 0;
  const and = c.downloads_android ?? 0;
  return {
    visitsTotal: c.visits_total ?? 0,
    onlineNow: Object.values(bySurface).reduce((a, b) => a + b, 0),
    onlineBySurface: bySurface,
    downloads: { windows: win, android: and, total: win + and },
    today: { visits: d.visits_total ?? 0, downloads: (d.downloads_windows ?? 0) + (d.downloads_android ?? 0) },
  };
}

/**
 * Tabs that stopped pinging without a "leave" (closed app, killed process, lost network) end at their last ping.
 * Housekeeping runs this hourly; the stretch counts from first to last ping.
 */
export async function purgeStalePresence(db: Db): Promise<number> {
  const rows = await db<{ surface: Surface; secs: string }[]>`
    DELETE FROM stats_presence WHERE last_seen < now() - make_interval(secs => ${ONLINE_WINDOW_SECONDS})
    RETURNING surface, extract(epoch FROM last_seen - first_seen) AS secs`;
  await recordEnded(db, rows);
  return rows.length;
}

// ---------------------------------------------------------------------------------------------
// Funnel events: anonymous daily counts per surface ("ev_<surface>_<event>"), so the admin page shows where
// people stop (first open → intro → first flow → first run → coming back). Nothing identifies a person.
// ---------------------------------------------------------------------------------------------

export const FUNNEL_EVENTS = [
  "first_open",
  "intro_done",
  "intro_skip",
  "flow_created",
  "first_flow",
  "run_started",
  "first_run",
  "run_ok",
  "run_failed",
  "return_d1",
  "return_d7",
] as const;
export type FunnelEvent = (typeof FUNNEL_EVENTS)[number];

export async function recordEvent(db: Db, surface: Surface, event: FunnelEvent): Promise<void> {
  await increment(db, `ev_${surface}_${event}`);
}

export interface DailyRow {
  day: string;
  key: string;
  value: number;
}

/** stats_daily for the last `days` days (today included; the operator's, Asia/Seoul), oldest first. */
export async function daily(db: Db, days: number): Promise<DailyRow[]> {
  const rows = await db<{ day: string; key: string; value: string }[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, key, value FROM stats_daily
    WHERE day > (now() AT TIME ZONE 'Asia/Seoul')::date - ${days}::int
    ORDER BY day, key`;
  return rows.map((r) => ({ day: r.day, key: r.key, value: Number(r.value) }));
}
