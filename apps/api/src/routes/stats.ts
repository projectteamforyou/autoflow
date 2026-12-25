/**
 * /v1/stats — public, anonymous counters shown on the website and in the apps.
 *   POST /hit            { sid, surface, newVisit } → counts a visit (once per browser session) and marks the tab online
 *   POST /leave          { sid }                    → removes the tab from "online now" (sent on page hide)
 *   POST /event          { surface, event }         → one anonymous funnel step
 *   GET  /               → { visitsTotal, onlineNow, onlineBySurface, downloads, today, updatedAt, windowsVersion }
 *   GET  /download/:p    → counts a download (not crawlers, prefetches or repeats) and redirects to the installer
 * Nothing personal is stored: no IP, no user id, no user agent — only a random id per tab.
 */
import { createHash, randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../deps.js";
import { enforce, parseJson, parseParams, parseQuery, requireAdmin } from "../lib/http.js";
import { retryOnDrop } from "../db/client.js";
import { within } from "../lib/within.js";
import * as stats from "../db/stats.js";

export const DOWNLOAD_TARGETS: Record<stats.DownloadPlatform, string> = {
  windows: "https://dl.autoflowmacro.com/windows/AutoFlow-Setup-x64.exe",
  android: "https://dl.autoflowmacro.com/android/AutoFlow.apk",
};

/**
 * The download URLs above never change between releases, so a browser that fetched an older build can hand it back
 * from its cache. The redirect carries the current release version (from latest.json) to make each release's URL unique.
 */
const LATEST_URL = "https://dl.autoflowmacro.com/latest.json";
const VERSION_TTL_MS = 5 * 60_000;
let latest: { at: number; version: string | null } | null = null;
let refreshing: Promise<string | null> | null = null;

/** One fetch at a time; a failure keeps the last known version (the redirect still works without one). */
function refreshLatestVersion(now: number): Promise<string | null> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    let version: string | null = latest?.version ?? null;
    try {
      const res = await fetch(LATEST_URL, { signal: AbortSignal.timeout(2_000) });
      const body = (await res.json()) as { version?: unknown };
      if (res.ok && typeof body.version === "string" && /^\d+\.\d+\.\d+$/.test(body.version)) version = body.version;
    } catch {
      // Keep the last known version.
    }
    latest = { at: now, version };
    return version;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/**
 * Stale-while-revalidate: only the very first download waits for latest.json; afterwards the
 * last known version is returned at once and refreshed in the background once the TTL passed.
 */
/** For the public counters: never waits on latest.json — null until the first refresh has landed. */
function peekLatestVersion(now: number): string | null {
  if (!latest || now - latest.at >= VERSION_TTL_MS) void refreshLatestVersion(now);
  return latest?.version ?? null;
}

async function latestVersion(now: number): Promise<string | null> {
  if (!latest) return refreshLatestVersion(now);
  if (now - latest.at >= VERSION_TTL_MS) void refreshLatestVersion(now);
  return latest.version;
}

export async function downloadTarget(platform: stats.DownloadPlatform, now = Date.now()): Promise<string> {
  // Both fixed addresses are overwritten on release: the version query keeps browsers and caches from serving the old file.
  const v = await latestVersion(now);
  return v ? `${DOWNLOAD_TARGETS[platform]}?v=${v}` : DOWNLOAD_TARGETS[platform];
}

const Sid = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/**
 * Short cache so a busy site doesn't hit the database on every page view. Hits, leaves and
 * downloads deliberately do not invalidate it: on a busy site that would mean a query per view.
 */
let cached: { at: number; value: stats.Snapshot } | null = null;
const CACHE_MS = 10_000;
/** The query under way, shared: without it every request arriving while the cache was cold ran its own three statements. */
let loading: Promise<{ at: number; value: stats.Snapshot }> | null = null;

/**
 * Counters are worth a short wait at most, and never the whole connection pool (10): when the database stalls, two
 * pings a second would otherwise keep sign-in and sync waiting behind them. Beyond WAITING_MAX the count is dropped.
 */
const COUNTING_MAX = 6;
const WAITING_MAX = 200;
const COUNT_WAIT_MS = 4_000;
/** A download must start at once, counted or not. */
const DOWNLOAD_WAIT_MS = 300;
/** A slow database: show the last known numbers instead of waiting for new ones. */
const SNAPSHOT_WAIT_MS = 1_000;
let counting = 0;
const waiting: (() => void)[] = [];

async function takeTurn(run: () => Promise<unknown>): Promise<void> {
  if (counting >= COUNTING_MAX) await new Promise<void>((go) => waiting.push(go));
  else counting++;
  try {
    await run();
  } finally {
    // Hand the turn to the next in line, or give it back.
    const next = waiting.shift();
    if (next) next();
    else counting--;
  }
}

async function count(run: () => Promise<unknown>, waitMs = COUNT_WAIT_MS): Promise<void> {
  if (waiting.length >= WAITING_MAX) return;
  await within(takeTurn(run), waitMs);
}

/**
 * Crawlers, link previews and monitors that name themselves. They follow the download link like any other, and made the
 * public number larger than the number of downloads. Not here on purpose: curl and wget (people do download with them),
 * Cubot phones, and the in-app browsers of KakaoTalk, Daum and Facebook, which are real visitors.
 */
const BOT_UA = new RegExp(
  [
    "(?<!cu)bot(?![a-z])",
    "crawl|spider|slurp|scrap(?:er|y)|kakaotalk-scrap",
    "facebookexternalhit|facebookcatalog|meta-external|^whatsapp/|bingpreview|skypeuripreview|embedly|iframely",
    "mediapartners-google|google-inspectiontool|google-read-aloud|google-safety|googleother|feedfetcher|apis-google",
    "\\byeti/|daumoa|\\bdaum/\\d|ia_archiver|archive\\.org",
    "(?:chatgpt|claude|perplexity|mistralai)-user",
    "headlesschrome|lighthouse|pagespeed|gtmetrix|pingdom|statuscake|site24x7|censys|zgrab|masscan|nmap",
    "python-requests|python-urllib|aiohttp|go-http-client|libwww-perl",
  ].join("|"),
  "i",
);
export const isBot = (userAgent: string | undefined): boolean => userAgent !== undefined && BOT_UA.test(userAgent);

/** The browser fetches ahead of a click that may never come (Chromium: Sec-Purpose, older ones and Safari: Purpose). */
const isPrefetch = (c: Context<AppEnv>): boolean => ["sec-purpose", "purpose", "x-moz"].some((h) => /\bprefetch\b/i.test(c.req.header(h) ?? ""));

/** Repeats are told apart by a hash under a key that exists only in this process: no address is kept, not even in memory. */
const visitorKey = randomBytes(32);
const downloadKey = (platform: string, ip: string) => createHash("sha256").update(visitorKey).update(`${platform}\0${ip}`).digest("base64url");

export function statsRoutes() {
  const r = new Hono<AppEnv>();

  r.get("/", async (c) => {
    const deps = c.get("deps");
    const now = deps.now().getTime();
    let snap = cached;
    if (!snap || now - snap.at > CACHE_MS) {
      loading ??= retryOnDrop(() => stats.snapshot(deps.sql))
        .then((value) => (cached = { at: now, value }))
        .finally(() => {
          loading = null;
        });
      snap = cached ? ((await within(loading.catch(() => undefined), SNAPSHOT_WAIT_MS)) ?? cached) : await loading;
    }
    c.header("Cache-Control", "public, max-age=10");
    // The site shows the current Windows version next to its download button; same cached latest.json as the redirect.
    return c.json({ ...snap.value, updatedAt: new Date(snap.at).toISOString(), windowsVersion: peekLatestVersion(now) });
  });

  r.post("/hit", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.stats, `stats:${c.get("ipKey")}`);
    const body = await parseJson(c, z.object({ sid: Sid, surface: z.enum(["site", "app", "windows", "android"]), newVisit: z.boolean().default(false) }));
    await count(async () => {
      if (body.newVisit) await stats.increment(deps.sql, "visits_total", `visits_${body.surface}`);
      // Repeating a ping is harmless: the second run finds no quiet stretch left to close.
      await retryOnDrop(() => stats.touchPresence(deps.sql, body.sid, body.surface));
    });
    return c.body(null, 204);
  });

  r.post("/leave", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.stats, `stats:${c.get("ipKey")}`);
    const raw = await c.req.text();
    const parsed = z.object({ sid: Sid }).safeParse(safeJson(raw));
    // Both production db.unavailable errors (ECONNRESET) were this beacon. A repeat deletes nothing and counts nothing.
    if (parsed.success) await count(() => retryOnDrop(() => stats.leave(deps.sql, parsed.data.sid)));
    return c.body(null, 204);
  });

  // Anonymous funnel step (see db/stats.ts FUNNEL_EVENTS); same limiter as the heartbeat.
  r.post("/event", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.stats, `stats:${c.get("ipKey")}`);
    const body = await parseJson(c, z.object({ surface: z.enum(["site", "app", "windows", "android"]), event: z.enum(stats.FUNNEL_EVENTS) }));
    await count(() => stats.recordEvent(deps.sql, body.surface, body.event));
    return c.body(null, 204);
  });

  r.get("/download/:platform", async (c) => {
    const deps = c.get("deps");
    const { platform } = parseParams(c, z.object({ platform: z.enum(["windows", "android"]) }));
    // Counting is best-effort; the redirect always happens. Hono answers HEAD with the GET handler, and a HEAD (link
    // checkers, download managers probing) is not a download, nor is a crawler or a prefetch. One person clicking twice,
    // or a download manager opening several connections, is one download.
    const counts = c.req.method !== "HEAD" && !isBot(c.req.header("user-agent")) && !isPrefetch(c);
    const ok = counts && (await Promise.resolve(deps.limiters.download.consume(downloadKey(platform, c.get("ipKey")))).then((x) => x.allowed).catch(() => false));
    if (ok) await count(() => stats.increment(deps.sql, `downloads_${platform}`), DOWNLOAD_WAIT_MS).catch(() => undefined);
    c.header("Cache-Control", "no-store");
    return c.redirect(await downloadTarget(platform, deps.now().getTime()), 302);
  });

  return r;
}

/**
 * GET /v1/admin/stats?days=30 — the admin dashboard: daily counters (visits, downloads, funnel events, session
 * length buckets) for the last N days (Asia/Seoul), plus who is online now. Admins only.
 */
export function adminStatsRoutes() {
  const r = new Hono<AppEnv>();
  r.get("/", async (c) => {
    requireAdmin(c);
    const deps = c.get("deps");
    const { days } = parseQuery(c, z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }));
    const [rows, snap] = await Promise.all([stats.daily(deps.sql, days), stats.snapshot(deps.sql)]);
    c.header("Cache-Control", "no-store");
    return c.json({ days, daily: rows, online: snap.onlineBySurface, totals: { visits: snap.visitsTotal, downloads: snap.downloads }, events: stats.FUNNEL_EVENTS, sessionBuckets: stats.SESSION_BUCKETS });
  });
  return r;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
