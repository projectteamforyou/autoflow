/** An Android app that does not know `runs_finished`: how a run ended while the page was away is not guessed. */
import { expect, test, vi } from "vitest";
import { createFlow } from "@autoflow/core";

vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "android",
  shell: "capacitor",
  onBridgeEvent: () => () => undefined,
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "runs_active") return { runs: [] };
    throw new Error(`unknown command ${cmd}`);
  }),
}));

const { useStore } = await import("./store");
const { attachRunBridge } = await import("./runner");

test("the run is dropped, not called failed", async () => {
  await useStore.getState().init();
  const flow = await useStore.getState().saveFlow(createFlow({ name: "F" }));
  await useStore.getState().startRun({ id: "x", flowId: flow.id, flowName: "F", platform: "android", where: "native", status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt: Date.now(), events: [] });
  await useStore.getState().init();
  await vi.waitFor(() => expect(useStore.getState().runs).toHaveLength(1));
  attachRunBridge();
  await vi.waitFor(() => expect(useStore.getState().runs).toEqual([]));
});
