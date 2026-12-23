/**
 * Runs that a trigger starts natively (hotkey, mouse gesture, schedule) reach the run bar and the Ledger:
 * the `triggerRun` event claims the events the executor already sent. Gesture reports land in the diagnostics log.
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
  invoke: vi.fn(async () => undefined),
}));

const { useStore, normalizeGestureSettings } = await import("./store");
const { attachRunBridge } = await import("./runner");

test("a gesture-started run is recorded, including events sent before triggerRun", async () => {
  await useStore.getState().init();
  const flow = createFlow({ name: "Close tab", steps: [{ id: "s1", type: "wait", ms: 0, jitterMs: 0 }] });
  await useStore.getState().saveFlow(flow);
  attachRunBridge();
  listener!({ kind: "run", runId: "g1", event: { type: "state", state: "running", at: 1 } });
  listener!({ kind: "triggerRun", runId: "g1", flowId: flow.id, source: "gesture" });
  expect(useStore.getState().active?.runId).toBe("g1");
  listener!({ kind: "runEnded", runId: "g1", result: { runId: "g1", status: "completed", actions: 0, iterations: 0, steps: 1, durationMs: 2 } as never });
  await vi.waitFor(() => expect(useStore.getState().runs.find((r) => r.id === "g1")?.status).toBe("completed"));
  expect(useStore.getState().active).toBeNull();
  // A run of a flow this UI does not know is ignored, not invented.
  listener!({ kind: "triggerRun", runId: "x1", flowId: "missing", source: "schedule" });
  expect(useStore.getState().active).toBeNull();
});

test("gesture reports are kept newest first, at most 20", () => {
  for (let i = 0; i < 25; i++) listener!({ kind: "gesture", report: { outcome: "unmatched", gesture: `${i}` } });
  const log = useStore.getState().gestureLog;
  expect(log).toHaveLength(20);
  expect(log[0]!.gesture).toBe("24");
});

test("stored gesture settings are repaired field by field", () => {
  expect(normalizeGestureSettings(undefined).excludedApps).toContain("mstsc.exe");
  const s = normalizeGestureSettings({ enabled: false, trail: "yes", excludedApps: ["a.exe", " a.exe ", 7, "", "b.exe"] });
  expect(s).toEqual({ enabled: false, trail: true, skipFullscreen: true, excludedApps: ["a.exe", "b.exe"], sensitivity: "normal" });
});

test("a scheduled run that ends gives the run bar back to the longer one", async () => {
  const [long, short] = [createFlow({ name: "Long" }), createFlow({ name: "Short" })];
  await useStore.getState().saveFlow(long);
  await useStore.getState().saveFlow(short);
  listener!({ kind: "triggerRun", runId: "L", flowId: long.id, source: "hotkey" });
  listener!({ kind: "run", runId: "L", event: { type: "state", state: "running", at: 1 } });
  listener!({ kind: "triggerRun", runId: "S", flowId: short.id, source: "schedule" });
  expect(useStore.getState().active?.runId).toBe("S");
  listener!({ kind: "run", runId: "L", event: { type: "stepStart", stepId: "x", stepType: "click", path: "0", at: 2 } });
  listener!({ kind: "runEnded", runId: "S", result: { status: "completed", actions: 0, iterations: 0, steps: 0, durationMs: 1 } as never });
  await vi.waitFor(() => expect(useStore.getState().active?.runId).toBe("L"));
  expect(useStore.getState().active).toMatchObject({ flowName: "Long", state: "running", stepId: "x", actions: 1 });
  listener!({ kind: "runEnded", runId: "L", result: { status: "completed", actions: 0, iterations: 0, steps: 0, durationMs: 1 } as never });
  await vi.waitFor(() => expect(useStore.getState().active).toBeNull());
});
