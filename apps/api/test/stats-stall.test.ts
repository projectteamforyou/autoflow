/** 2026-12-22: the database stalled for minutes. Counting must not hold up downloads, sign-in or sync meanwhile. */
import { afterAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDb } from "../src/db/client.js";
import { makeApp, useTestDb } from "./helpers.js";

const db = useTestDb();
const sid = (i: number) => `stall-session-${String(i).padStart(8, "0")}`;

describe("statistics while the database is stuck", () => {
  let locker: postgres.Sql | undefined;
  afterAll(async () => locker?.end({ timeout: 1 }));

  it("downloads start, other requests get a connection and the last numbers are shown", async () => {
    const pool = createDb(db.url);
    let clock = Date.now();
    let release = () => {};
    const t = makeApp({ ...db, sql: pool } as typeof db, { now: () => new Date(clock) });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ version: "1.2.3" })) as typeof fetch;
    try {
      expect((await t.call("GET", "/v1/stats")).status).toBe(200);
      locker = postgres(db.url, { max: 1 });
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const ready = new Promise<void>((r) => (locked = r));
      const lock = locker.begin(async (tx) => {
        await tx`LOCK TABLE stats_counters, stats_daily, stats_presence IN ACCESS EXCLUSIVE MODE`;
        locked();
        await held;
      });
      await ready;
      const hits = Array.from({ length: 30 }, (_, i) => t.call("POST", "/v1/stats/hit", { body: { sid: sid(i), surface: "site", newVisit: true } }));
      await new Promise((r) => setTimeout(r, 50));
      const timed = async (path: string) => {
        const at = performance.now();
        const res = await t.call("GET", path);
        return { status: res.status, ms: performance.now() - at };
      };
      clock += 60_000;
      const [download, other, numbers] = await Promise.all([timed("/v1/stats/download/windows"), timed("/health"), timed("/v1/stats")]);
      expect(download.status).toBe(302);
      expect(download.ms).toBeLessThan(1_500);
      expect(other.status).toBe(200);
      expect(other.ms).toBeLessThan(1_000);
      expect(numbers.status).toBe(200);
      expect(numbers.ms).toBeLessThan(2_500);
      for (const r of await Promise.all(hits)) expect(r.status).toBe(204);
      release();
      await lock;
      // Nothing that was waiting is lost once the database answers again.
      await expect.poll(async () => Number((await pool`SELECT value FROM stats_counters WHERE key = 'visits_total'`)[0]?.value ?? 0), { timeout: 5_000 }).toBe(30);
    } finally {
      release();
      globalThis.fetch = realFetch;
      await pool.end();
    }
  }, 20_000);
});
