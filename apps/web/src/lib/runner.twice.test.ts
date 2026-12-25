/** Pressing Run twice in the desktop or Android app started two copies of the same macro, both clicking at once. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
let runs = 0;
const refuse: Record<string, string> = {};
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "windows",
  shell: "tauri",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string) => {
    if (refuse[cmd]) throw new Error(refuse[cmd]);
    return cmd === "run_start" ? { runId: `r${++runs}` } : undefined;
  }),
}));

const { useStore } = await import("./store");
const { startFlow } = await import("./actions");
const { haltAll, stopRun } = await import("./runner");
const ended = (runId: string) => listener!({ kind: "runEnded", runId, result: { status: "completed", actions: 0, iterations: 0, steps: 1, durationMs: 3 } as never });

test("the same flow starts once at a time; others and the opt-out still start", async () => {
  await useStore.getState().init();
  const flow = createFlow({ name: "Clicker", steps: [{ id: "s", type: "wait", ms: 0, jitterMs: 0 }] });
  await Promise.all([startFlow(flow, () => undefined), startFlow(flow, () => undefined)]);
  await startFlow(flow, () => undefined);
  expect(runs).toBe(1);
  expect(useStore.getState().toasts.at(-1)?.text).toContain("already running");
  await startFlow(createFlow({ name: "Other", steps: flow.steps }), () => undefined);
  expect(runs).toBe(2);
  ended("r1");
  await startFlow(flow, () => undefined);
  expect(runs).toBe(3);
  await startFlow({ ...flow, limits: { ...flow.limits, preventOverlap: false } }, () => undefined);
  expect(runs).toBe(4);
  // Said once its record is stored; the next test looks at the latest message.
  await vi.waitFor(() => expect(useStore.getState().toasts.some((x) => x.text.includes("finished"))).toBe(true));
});

test("Halt and Stop say what really happened, and a run the executor lost does not stay for ever", async () => {
  await useStore.getState().init();
  const last = () => useStore.getState().toasts.at(-1)?.text ?? "";
  const flow = createFlow({ name: "Stuck", steps: [{ id: "s", type: "wait", ms: 0, jitterMs: 0 }] });
  await startFlow(flow, () => undefined);
  const id = `r${runs}`;
  refuse.halt_all = "bridge gone";
  haltAll();
  await vi.waitFor(() => expect(last()).toContain("bridge gone"));
  expect(useStore.getState().active?.runId).toBe(id);
  refuse.run_stop = "no answer";
  stopRun(id);
  await vi.waitFor(() => expect(last()).toContain("no answer"));
  // The executor does not know the run: its end was missed.
  refuse.run_stop = `run "${id}" is not active`;
  stopRun(id);
  await vi.waitFor(() => expect(useStore.getState().active?.runId).not.toBe(id));
  // Stopped, but the end never arrives.
  delete refuse.run_stop;
  delete refuse.halt_all;
  await startFlow(flow, () => undefined);
  vi.useFakeTimers();
  haltAll();
  await vi.advanceTimersByTimeAsync(9000);
  vi.useRealTimers();
  expect(useStore.getState().active?.flowName).not.toBe("Stuck");
});
