import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/config.js";
import { MemoryTokenBucket } from "../src/lib/rate-limit.js";
import { makeApp, useTestDb } from "./helpers.js";

const db = useTestDb();

const WINDOWS_EXE = "https://dl.autoflowmacro.com/windows/AutoFlow-Setup-x64.exe";

function clock(start: Date) {
  const c = { t: start, now: () => c.t, tick: (ms: number) => (c.t = new Date(c.t.getTime() + ms)) };
  return c;
}

/** latest.json is fetched with the global fetch (not deps.fetch); restore it after each use. */
async function withFetch<T>(impl: () => Response | Promise<Response>, run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => impl()) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe("public stats", () => {
  it("counts visits once per new session, online tabs, leaves and downloads — through a 10 s cache", async () => {
    const c = clock(new Date("2026-10-01T00:00:00Z"));
    const t = makeApp(db, { now: c.now });
    const sid = (n: number) => `tab_${String(n).padStart(16, "0")}`;
    expect((await t.call("POST", "/v1/stats/hit", { body: { sid: sid(1), surface: "site", newVisit: true } })).status).toBe(204);
    // Said again by the same tab: still one visit.
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(1), surface: "site", newVisit: true } });
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(1), surface: "site", newVisit: false } });
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(2), surface: "app", newVisit: true } });
    let s = (await withFetch(() => Response.json({ version: "9.8.7" }), () => t.call("GET", "/v1/stats"))).json;
    expect(s.visitsTotal).toBe(2);
    expect(s.onlineNow).toBe(2);
    expect(s.onlineBySurface).toMatchObject({ site: 1, app: 1 });

    expect((await t.call("POST", "/v1/stats/leave", { body: { sid: sid(2) } })).status).toBe(204);
    const dl = await withFetch(() => Response.json({ version: "9.8.7" }), () => t.call("GET", "/v1/stats/download/windows"));
    expect(dl.status).toBe(302);
    expect(dl.headers.get("location")).toBe(`${WINDOWS_EXE}?v=9.8.7`);
    // The site shows the same version next to its download button.
    expect((await t.call("GET", "/v1/stats")).json.windowsVersion).toBe("9.8.7");
    await t.call("GET", "/v1/stats/download/android");
    // A HEAD (link checker, download manager probe) redirects the same way but is not a download.
    const head = await t.call("HEAD", "/v1/stats/download/android");
    expect(head.status).toBe(302);
    expect(head.text).toBe("");

    // Hits, leaves and downloads do not flush the snapshot cache: within 10 s the old numbers are served...
    s = (await t.call("GET", "/v1/stats")).json;
    expect(s.onlineNow).toBe(2);
    expect(s.downloads.total).toBe(0);
    // ...and after it expires the real ones are.
    c.tick(10_001);
    s = (await t.call("GET", "/v1/stats")).json;
    expect(s.onlineNow).toBe(1);
    expect(s.downloads).toEqual({ windows: 1, android: 1, total: 2 });
    expect(s.today.visits).toBe(2);

    // Release version: served stale while a refresh runs in the background once the 5 min TTL passed.
    c.tick(6 * 60_000);
    const stale = await withFetch(() => Response.json({ version: "10.0.0" }), async () => {
      const r = await t.call("GET", "/v1/stats/download/windows");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return r;
    });
    expect(stale.headers.get("location")).toBe(`${WINDOWS_EXE}?v=9.8.7`);
    expect((await t.call("GET", "/v1/stats/download/windows")).headers.get("location")).toBe(`${WINDOWS_EXE}?v=10.0.0`);
    // A failing refresh keeps the last known version.
    c.tick(6 * 60_000);
    await withFetch(() => Promise.reject(new Error("dns down")), async () => {
      await t.call("GET", "/v1/stats/download/windows");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect((await t.call("GET", "/v1/stats/download/windows")).headers.get("location")).toBe(`${WINDOWS_EXE}?v=10.0.0`);
  });

  it("counts people, not crawlers and prefetches, and each once per platform in ten minutes", async () => {
    const t = makeApp(db, { limits: { rate: { download: DEFAULT_LIMITS.rate.download } } });
    const count = async () => Object.fromEntries((await db.sql<{ key: string; value: string }[]>`SELECT key, value FROM stats_counters WHERE key LIKE 'downloads_%'`).map((r) => [r.key, Number(r.value)]));
    const before = await count();
    const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
    let ip = 0;
    const get = async (headers: Record<string, string>, platform = "windows", from = `203.0.113.${++ip}`) => {
      const r = await t.call("GET", `/v1/stats/download/${platform}`, { ip: from, headers: { "User-Agent": chrome, ...headers } });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toContain("https://dl.autoflowmacro.com/");
    };
    await withFetch(() => Response.json({ version: "1.0.0" }), async () => {
      for (const ua of [
        "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
        "Mozilla/5.0 (compatible; Yeti/1.1; +http://naver.me/spd)",
        "facebookexternalhit/1.1;kakaotalk-scrap/1.0; +https://devtalk.kakao.com/t/scrap/33984",
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36",
      ]) await get({ "User-Agent": ua });
      for (const [h, v] of [["Sec-Purpose", "prefetch"], ["Sec-Purpose", "prefetch;prerender"], ["Purpose", "prefetch"]] as const) await get({ [h]: v });
      expect(await count()).toEqual(before);

      // Real visitors whose user agent looks like one of the above.
      await get({ "User-Agent": "Mozilla/5.0 (Linux; Android 14; CUBOT X70) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36" }, "android", "198.51.100.1");
      await get({ "User-Agent": "Mozilla/5.0 (Linux; Android 14; SM-S921N) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36 KAKAOTALK/11.0.0" }, "windows", "198.51.100.1");
      // Again from the same address: a second click, a download manager.
      for (let i = 0; i < 3; i++) await get({}, "windows", "198.51.100.1");
      await get({}, "windows", "198.51.100.2");
    });
    expect(await count()).toEqual({ downloads_android: (before.downloads_android ?? 0) + 1, downloads_windows: (before.downloads_windows ?? 0) + 2 });
    // Nothing that could be read back as an address.
    expect([...(t.deps.limiters.download as unknown as { buckets: Map<string, unknown> }).buckets.keys()].every((k) => /^[\w-]{43}$/.test(k))).toBe(true);
  });

  it("counts the same visitor again after ten minutes, not before", () => {
    let now = 0;
    const b = new MemoryTokenBucket(DEFAULT_LIMITS.rate.download, () => now);
    expect(b.consume("k").allowed).toBe(true);
    now = 5 * 60_000;
    expect(b.consume("k").allowed).toBe(false);
    now = 10 * 60_000 - 1_000;
    expect(b.consume("k").allowed).toBe(false);
    now = 10 * 60_000 + 1_000;
    expect(b.consume("k").allowed).toBe(true);
  });

  it("rejects bad input and unknown download targets", async () => {
    const t = makeApp(db);
    expect((await t.call("POST", "/v1/stats/hit", { body: { sid: "short", surface: "site" } })).status).toBe(400);
    expect((await t.call("POST", "/v1/stats/hit", { body: { sid: "x".repeat(20), surface: "evil" } })).status).toBe(400);
    expect([400, 404]).toContain((await t.call("GET", "/v1/stats/download/linux")).status);
  });
});
