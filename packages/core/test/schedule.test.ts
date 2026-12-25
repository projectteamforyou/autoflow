import { describe, expect, it } from "vitest";
import { cronTime, describeTrigger, nextTimes, parseCron, renderPhrase, timeCron, EXPLAIN_EN, type Trigger } from "../src/index.js";

type S = Extract<Trigger, { type: "schedule" }>;
const cron = (c: string, o: Partial<S> = {}): S => ({ type: "schedule", cron: c, ...o });
const local = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
// Friday, 25 December 2026, 16:00 on this machine's clock.
const now = new Date(2026, 11, 25, 16, 0);

describe("the picker's time and weekdays", () => {
  it("reads back what it wrote, and lines people write themselves", () => {
    for (const weekdays of [[0, 1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5], [0, 6], [3], [1, 4]]) expect(cronTime(timeCron({ hour: 9, minute: 5, weekdays }))).toEqual({ hour: 9, minute: 5, weekdays });
    expect(timeCron({ hour: 9, minute: 0, weekdays: [5, 1, 2, 4, 3] })).toBe("0 9 * * 1-5");
    expect(cronTime("30 6 * * MON,sun")).toEqual({ hour: 6, minute: 30, weekdays: [0, 1] });
    expect(cronTime("0 0 * * 7")).toEqual({ hour: 0, minute: 0, weekdays: [0] });
    expect(cronTime("@daily")).toEqual({ hour: 0, minute: 0, weekdays: [0, 1, 2, 3, 4, 5, 6] });
    for (const more of ["*/5 * * * *", "0 9,18 * * *", "0 9 1 * *", "0 9 * 6 *", "nonsense", ""]) expect(cronTime(more), more).toBeNull();
  });
  it("is described in words", () => {
    const say = (c: string) => renderPhrase(describeTrigger(cron(c)), (k) => EXPLAIN_EN[k]);
    expect(say("0 9 * * *")).toBe("Every day at 09:00");
    expect(say("30 18 * * 1-5")).toBe("Monday to Friday at 18:30");
    expect(say("0 9 * * 1,3")).toBe("Mon, Wed at 09:00");
    expect(say("*/5 * * * *")).toBe("On schedule (*/5 * * * *)");
  });
});

describe("the next times", () => {
  it("cron", () => {
    const next = (c: string, o?: Partial<S>, n = 3) => nextTimes(cron(c, o), now, n).map(local);
    expect(next("0 9 * * *")).toEqual(["2026-12-26 9:00", "2026-12-27 9:00", "2026-12-28 9:00"]);
    expect(next("0 9 * * 1-5")).toEqual(["2026-12-28 9:00", "2026-12-29 9:00", "2026-12-30 9:00"]);
    expect(next("*/20 16 * * *")).toEqual(["2026-12-25 16:20", "2026-12-25 16:40", "2026-12-26 16:00"]);
    expect(next("0 0 29 2 *", {}, 1)).toEqual(["2028-2-29 0:00"]);
    expect(next("0 0 1 * 1", {}, 3)).toEqual(["2026-12-28 0:00", "2027-1-1 0:00", "2027-1-4 0:00"]); // either day field
    expect(next("0 0 31 2 *")).toEqual([]);
    expect(next("0 9 * * *", { startAt: new Date(2027, 0, 5, 9, 0).toISOString(), endAt: new Date(2027, 0, 6, 9, 0).toISOString() })).toEqual(["2027-1-5 9:00", "2027-1-6 9:00"]);
  });
  it("an interval follows its start date; without one the time is not known here", () => {
    const every = (h: number, o: Partial<S>) => nextTimes({ type: "schedule", everyMs: h * 3_600_000, ...o }, now, 2).map(local);
    expect(every(24, { startAt: new Date(2026, 11, 20, 9, 0).toISOString() })).toEqual(["2026-12-26 9:00", "2026-12-27 9:00"]);
    expect(every(2, { startAt: new Date(2026, 11, 26, 7, 0).toISOString() })).toEqual(["2026-12-26 7:00", "2026-12-26 9:00"]);
    expect(every(2, {})).toEqual([]);
  });
  it("a broken line has a reason", () => {
    expect(() => parseCron("0 25 * * *")).toThrow('"25" is outside 0-23');
  });
});
