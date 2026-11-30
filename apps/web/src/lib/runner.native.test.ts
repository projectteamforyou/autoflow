/**
 * A native run that ends before `run_start` has answered (no countdown, one quick step) used to lose
 * its events: the Pulse bar stayed on "preflight" forever and the run never reached the Ledger.
 */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "windows",
  shell: "tauri",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string) => {
    if (cmd !== "run_start") throw new Error(`unexpected ${cmd}`);
    // The executor's thread is faster than the command's answer.
    listener?.({ kind: "run", runId: "r1", event: { type: "state", state: "running", at: 1 } });
    listener?.({ kind: "runEnded", runId: "r1", result: { runId: "r1", status: "completed", actions: 0, iterations: 0, steps: 1, durationMs: 3 } as never });
    return { runId: "r1" };
  }),
}));

const { useStore } = await import("./store");
const { runNative } = await import("./runner");

test("events that arrive before run_start answers are replayed into the run", async () => {
  await useStore.getState().init();
  const flow = createFlow({ name: "Quick", steps: [{ id: "s1", type: "wait", ms: 0, jitterMs: 0 }] });
  const id = await runNative(flow);
  expect(id).toBe("r1");
  await vi.waitFor(() => expect(useStore.getState().runs.find((r) => r.id === "r1")?.status).toBe("completed"));
  expect(useStore.getState().active).toBeNull();
  expect(useStore.getState().runs.find((r) => r.id === "r1")!.events.some((e) => e.type === "state")).toBe(true);
});
