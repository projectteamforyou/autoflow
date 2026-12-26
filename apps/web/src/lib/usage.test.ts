import { describe, expect, it } from "vitest";
import { everyDay, summarize } from "./usage";

describe("admin usage summary", () => {
  it("sums days per surface, computes the funnel against first opens and session shares", () => {
    const rows = [
      { day: "2026-12-16", key: "visits_total", value: 10 },
      { day: "2026-12-16", key: "visits_android", value: 4 },
      { day: "2026-12-17", key: "visits_android", value: 6 },
      { day: "2026-12-17", key: "visits_total", value: 12 },
      { day: "2026-12-17", key: "downloads_android", value: 3 },
      { day: "2026-12-16", key: "ev_android_first_open", value: 6 },
      { day: "2026-12-17", key: "ev_android_first_open", value: 4 },
      { day: "2026-12-17", key: "ev_android_intro_done", value: 5 },
      { day: "2026-12-17", key: "ev_android_first_run", value: 2 },
      { day: "2026-12-17", key: "ev_android_return_d7", value: 15 },
      { day: "2026-12-17", key: "ev_android_run_ok", value: 3 },
      { day: "2026-12-17", key: "ev_android_run_failed", value: 1 },
      { day: "2026-12-17", key: "sess_android_s10", value: 3 },
      { day: "2026-12-17", key: "sess_android_m5", value: 1 },
    ];
    const { surfaces, days } = summarize(rows);
    const a = surfaces.find((s) => s.surface === "android")!;
    expect(a.visits).toBe(10);
    expect(a.downloads).toBe(3);
    expect(a.funnel.find((f) => f.step === "intro_done")).toEqual({ step: "intro_done", count: 5, rate: 0.5 });
    expect(a.funnel.find((f) => f.step === "first_run")!.rate).toBe(0.2);
    // Most of those who come back began before the days that are looked at: a count, never a share.
    expect(a.funnel.find((f) => f.step === "return_d7")).toEqual({ step: "return_d7", count: 15, rate: null });
    expect(a.sessionsTotal).toBe(4);
    expect(a.sessions.find((s) => s.bucket === "s10")!.share).toBe(0.75);
    expect(a.failRate).toBe(0.25);
    const w = surfaces.find((s) => s.surface === "windows")!;
    expect(w.funnel[0]!.rate).toBeNull();
    expect(w.failRate).toBeNull();
    expect(days).toEqual([
      { day: "2026-12-16", visits: 10, downloads: 0 },
      { day: "2026-12-17", visits: 12, downloads: 3 },
    ]);
  });
});

it("days without a visit are days of the chart too", () => {
  const days = everyDay([{ day: "2026-12-30", visits: 3 }], 4, "2027-01-01", { visits: 0 });
  expect(days).toEqual([{ day: "2026-12-29", visits: 0 }, { day: "2026-12-30", visits: 3 }, { day: "2026-12-31", visits: 0 }, { day: "2027-01-01", visits: 0 }]);
});
