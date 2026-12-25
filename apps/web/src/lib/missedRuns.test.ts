/** A schedule nobody was there to start is said, once; one that ran, was just made or is paused is not. */
import { beforeEach, expect, test, vi } from "vitest";
import { createFlow, type Flow } from "@autoflow/core";

vi.mock("../platform", async (original) => ({ ...(await original<object>()), platform: "windows", hasNativeBridge: true }));
const { useStore } = await import("./store");
const { checkSchedules, missedTimes } = await import("./missedRuns");

const H = 3_600_000;
const day = (d: number, h = 0, m = 0) => new Date(2026, 11, d, h, m).getTime();
const daily = (id: string, cron = "0 9 * * *"): Flow => ({ ...createFlow({ name: id, id }), targets: ["windows"], trigger: { type: "schedule", cron } }) as Flow;
const ran = (flowId: string, startedAt: number, durationMs = 1000) => ({ id: `r${flowId}${startedAt}`, flowId, startedAt, durationMs, endedAt: startedAt + durationMs, events: [], status: "completed" }) as never;
const missed = () => useStore.getState().runs.filter((r) => r.reason === "missed");

beforeEach(() => {
  localStorage.clear();
  useStore.setState({ flows: [], runs: [], runsLoaded: true, toasts: [], triggerFailures: {}, settings: { ...useStore.getState().settings, pausedTriggers: [] } });
});

test("times without a run", () => {
  const f = daily("a");
  expect(missedTimes(f, day(1, 12), day(4, 12), [ran("a", day(3, 9, 20)), ran("b", day(2, 9))])).toEqual([day(2, 9), day(4, 9)]);
  // The run of the day before was still going.
  expect(missedTimes(f, day(1, 12), day(2, 12), [ran("a", day(2, 1), 9 * H)])).toEqual([]);
  expect(missedTimes(daily("m", "*/10 * * * *"), day(1), day(2), [])).toEqual([]);
});

test("said once, with the latest time, and only from when the schedule was there", async () => {
  useStore.setState({ flows: [daily("a"), daily("ok"), daily("off")], settings: { ...useStore.getState().settings, pausedTriggers: ["off"] } });
  await checkSchedules(day(10, 12));
  expect(missed()).toEqual([]);
  // Asleep for two days; one flow ran elsewhere in time.
  useStore.setState({ runs: [ran("ok", day(11, 9)), ran("ok", day(12, 9, 25))] });
  await checkSchedules(day(12, 9, 30)); // may still be made up for
  expect(missed()).toHaveLength(1);
  expect(missed()[0]).toMatchObject({ flowId: "a", startedAt: day(11, 9), status: "failed" });
  await checkSchedules(day(12, 14));
  await checkSchedules(day(12, 15));
  expect(missed().map((r) => r.startedAt)).toEqual([day(12, 9), day(11, 9)]);
  // Another time of day from now on: the one of this morning is not missed.
  useStore.setState({ flows: [daily("a", "0 10 * * *")] });
  await checkSchedules(day(12, 16));
  await checkSchedules(day(12, 17));
  expect(missed()).toHaveLength(2);
  await checkSchedules(day(15, 12));
  expect(missed()[0]!.error!.message).toMatch(/3 times/);
});

test("a history emptied by hand says nothing about schedules", async () => {
  vi.useFakeTimers({ now: day(20, 12), toFake: ["Date"] });
  useStore.setState({ flows: [daily("a")] });
  await checkSchedules(day(20, 8));
  useStore.setState({ runs: [ran("a", day(20, 9))] });
  await useStore.getState().clearRuns();
  await checkSchedules(day(20, 14));
  expect(missed()).toEqual([]);
  vi.useRealTimers();
});
