import { describe, expect, it } from "vitest";
import { makeApp, useTestDb } from "./helpers.js";
import { purgeStalePresence, sessionBucket } from "../src/db/stats.js";

const db = useTestDb();
const sid = (n: number) => `tab_${String(n).padStart(16, "0")}`;

describe("usage funnel and session length (anonymous)", () => {
  it("buckets session lengths", () => {
    expect([0, 9.9, 10, 59, 60, 299, 300, 1799, 1800, -5, Number.NaN].map(sessionBucket)).toEqual(["s10", "s10", "m1", "m1", "m5", "m5", "m30", "m30", "long", "s10", "s10"]);
  });

  it("counts funnel events per surface, visits per surface, and session length on leave and on idle purge", async () => {
    const t = makeApp(db);
    for (const event of ["first_open", "intro_done", "first_flow", "first_run", "run_ok"]) {
      expect((await t.call("POST", "/v1/stats/event", { body: { surface: "android", event } })).status).toBe(204);
    }
    await t.call("POST", "/v1/stats/event", { body: { surface: "windows", event: "first_open" } });
    // Unknown events and surfaces are refused, never stored as free text.
    expect((await t.call("POST", "/v1/stats/event", { body: { surface: "android", event: "drop_table" } })).status).toBe(400);
    expect((await t.call("POST", "/v1/stats/event", { body: { surface: "ios", event: "first_open" } })).status).toBe(400);

    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(1), surface: "android", newVisit: true } });
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(2), surface: "windows", newVisit: true } });
    // A leave right after the first ping: a stretch under 10 s.
    await t.call("POST", "/v1/stats/leave", { body: { sid: sid(1) } });
    // A tab that stopped pinging 10 minutes ago after 6 minutes of use: purged as a 5–30 min stretch.
    await db.sql`UPDATE stats_presence SET first_seen = now() - interval '16 minutes', last_seen = now() - interval '10 minutes' WHERE session_id = ${sid(2)}`;
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(3), surface: "site", newVisit: true } }); // still online: not purged
    expect(await purgeStalePresence(db.sql)).toBe(1);

    const rows = await db.sql<{ key: string; value: string }[]>`SELECT key, value FROM stats_daily`;
    const v = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
    expect(v).toMatchObject({
      ev_android_first_open: 1,
      ev_android_intro_done: 1,
      ev_android_first_flow: 1,
      ev_android_first_run: 1,
      ev_android_run_ok: 1,
      ev_windows_first_open: 1,
      visits_android: 1,
      visits_windows: 1,
      visits_site: 1,
      visits_total: 3,
      sess_android_s10: 1,
      sess_windows_m30: 1,
    });
    expect(v.ev_android_drop_table).toBeUndefined();
  });

  it("a tab that went quiet and comes back counts two sessions, not one long one", async () => {
    const t = makeApp(db);
    const sess = async () => Object.fromEntries((await db.sql<{ key: string; value: string }[]>`SELECT key, value FROM stats_daily WHERE key LIKE 'sess_android_%'`).map((r) => [r.key, Number(r.value)]));
    const before = await sess();
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(9), surface: "android", newVisit: true } });
    // 1 min of use, then 50 min in the background with the leave beacon lost
    await db.sql`UPDATE stats_presence SET first_seen = now() - interval '51 minutes', last_seen = now() - interval '50 minutes' WHERE session_id = ${sid(9)}`;
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(9), surface: "android", newVisit: false } });
    const after = await sess();
    const diff = Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - (before[k] ?? 0)]).filter(([, v]) => v !== 0));
    expect(diff).toEqual({ sess_android_m5: 1 });
    const [p] = await db.sql<{ age: string }[]>`SELECT extract(epoch FROM now() - first_seen) AS age FROM stats_presence WHERE session_id = ${sid(9)}`;
    expect(Number(p!.age)).toBeLessThan(5); // a new stretch started now
    // An ordinary ping inside the window keeps the stretch going and records nothing.
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(9), surface: "android", newVisit: false } });
    expect(await sess()).toEqual(after);
  });

  it("a leave after the tab went quiet ends the stretch at its last ping", async () => {
    const t = makeApp(db);
    const sess = async () => Object.fromEntries((await db.sql<{ key: string; value: string }[]>`SELECT key, value FROM stats_daily WHERE key LIKE 'sess_windows_%'`).map((r) => [r.key, Number(r.value)]));
    const before = await sess();
    await t.call("POST", "/v1/stats/hit", { body: { sid: sid(11), surface: "windows", newVisit: true } });
    // 2 min of use, then the laptop slept for an hour; the window is hidden right after waking (no ping in between).
    await db.sql`UPDATE stats_presence SET first_seen = now() - interval '62 minutes', last_seen = now() - interval '60 minutes' WHERE session_id = ${sid(11)}`;
    expect((await t.call("POST", "/v1/stats/leave", { body: { sid: sid(11) } })).status).toBe(204);
    const after = await sess();
    const diff = Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - (before[k] ?? 0)]).filter(([, v]) => v !== 0));
    expect(diff).toEqual({ sess_windows_m5: 1 });
  });

  it("serves the daily series to admins only", async () => {
    const t = makeApp(db);
    await t.call("POST", "/v1/stats/event", { body: { surface: "app", event: "first_open" } });
    expect((await t.call("GET", "/v1/admin/stats")).status).toBe(401);
    const user = await t.signup();
    expect((await t.call("GET", "/v1/admin/stats", { token: user.token })).status).toBe(403);
    const admin = await t.signup();
    await db.sql`UPDATE users SET role = 'admin' WHERE id = ${admin.user.id}`;
    const r = await t.call("GET", "/v1/admin/stats?days=7", { token: admin.token });
    expect(r.status).toBe(200);
    expect(r.json.days).toBe(7);
    expect(r.json.daily).toEqual(expect.arrayContaining([expect.objectContaining({ key: "ev_app_first_open", value: 1 })]));
    expect(r.json.daily[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.json.events).toContain("first_run");
    expect(r.json.sessionBuckets).toEqual(["s10", "m1", "m5", "m30", "long"]);
    expect((await t.call("GET", "/v1/admin/stats?days=0", { token: admin.token })).status).toBe(400);
  });
});
