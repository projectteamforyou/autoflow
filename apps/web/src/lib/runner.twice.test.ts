/** Pressing Run twice in the desktop or Android app started two copies of the same macro, both clicking at once. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
let runs = 0;
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "windows",
  shell: "tauri",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string) => (cmd === "run_start" ? { runId: `r${++runs}` } : undefined)),
}));

const { useStore } = await import("./store");
const { startFlow } = await import("./actions");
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
});
