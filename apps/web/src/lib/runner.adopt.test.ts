/** A page that is loaded again while a flow runs in the app: the run is shown, can be stopped, and gets its Ledger entry. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
let runs: unknown;
let finished: { runId: string }[] = [];
const calls: string[] = [];
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "android",
  shell: "capacitor",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    calls.push(cmd);
    if (cmd === "runs_active") return { runs };
    if (cmd === "runs_finished") {
      const { ack } = (args ?? {}) as { ack?: string[] };
      if (ack) finished = finished.filter((r) => !ack.includes(r.runId));
      return { runs: finished };
    }
  }),
}));

const { useStore } = await import("./store");
const { attachRunBridge, haltAll } = await import("./runner");

test("runs from before the page was loaded", async () => {
  await useStore.getState().init();
  const flow = await useStore.getState().saveFlow(createFlow({ name: "Long" }));
  const startedAt = Date.now() - 60_000;
  // A run the app finished while no page was there, and one that a flat battery cut off.
  const result = { status: "completed", actions: 2, iterations: 0, steps: 2, durationMs: 50 };
  finished = [{ runId: "night", flowId: flow.id, flowName: "Long", startedAt: startedAt - 5000, endedAt: startedAt, result, events: [] } as never];
  await useStore.getState().startRun({ id: "cut", flowId: flow.id, flowName: "Long", platform: "android", where: "native", status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt: startedAt - 9000, events: [] });
  await useStore.getState().startRun({ id: "old", flowId: flow.id, flowName: "Long", platform: "android", where: "native", status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt, events: [] });
  await useStore.getState().init();
  runs = [{ runId: "old", flowId: flow.id, startedAt, paused: true }, { runId: "gone", flowId: "deleted", startedAt, paused: false }];
  attachRunBridge();
  await vi.waitFor(() => expect(useStore.getState().active).toMatchObject({ runId: "old", flowName: "Long", state: "paused", startedAt }));
  const run = (id: string) => useStore.getState().runs.find((r) => r.id === id);
  await vi.waitFor(() => expect(run("cut")).toMatchObject({ status: "failed", reason: "interrupted" }));
  expect(run("night")).toMatchObject({ status: "completed", actions: 2 });
  await vi.waitFor(() => expect(finished).toEqual([]));
  expect(run("old")!.status).toBe("running");
  listener!({ kind: "runEnded", runId: "old", result: { status: "completed", actions: 4, iterations: 0, steps: 4, durationMs: 60_000 } as never });
  await vi.waitFor(() => expect(useStore.getState().runs.find((r) => r.id === "old")).toMatchObject({ status: "completed", startedAt }));
  expect(useStore.getState().active).toBeNull();
  // Halt reaches the app even when this page knows of no run.
  haltAll();
  expect(calls).toContain("halt_all");
});
