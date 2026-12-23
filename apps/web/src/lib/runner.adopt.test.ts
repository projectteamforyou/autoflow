/** A page that is loaded again while a flow runs in the app: the run is shown, can be stopped, and gets its Ledger entry. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
let runs: unknown;
const calls: string[] = [];
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "android",
  shell: "capacitor",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string) => {
    calls.push(cmd);
    if (cmd === "runs_active") return { runs };
  }),
}));

const { useStore } = await import("./store");
const { attachRunBridge, haltAll } = await import("./runner");

test("runs from before the page was loaded", async () => {
  await useStore.getState().init();
  const flow = await useStore.getState().saveFlow(createFlow({ name: "Long" }));
  const startedAt = Date.now() - 60_000;
  runs = [{ runId: "old", flowId: flow.id, startedAt, paused: true }, { runId: "gone", flowId: "deleted", startedAt, paused: false }];
  attachRunBridge();
  await vi.waitFor(() => expect(useStore.getState().active).toMatchObject({ runId: "old", flowName: "Long", state: "paused", startedAt }));
  listener!({ kind: "runEnded", runId: "old", result: { status: "completed", actions: 4, iterations: 0, steps: 4, durationMs: 60_000 } as never });
  await vi.waitFor(() => expect(useStore.getState().runs.find((r) => r.id === "old")).toMatchObject({ status: "completed", startedAt }));
  expect(useStore.getState().active).toBeNull();
  // Halt reaches the app even when this page knows of no run.
  haltAll();
  expect(calls).toContain("halt_all");
});
