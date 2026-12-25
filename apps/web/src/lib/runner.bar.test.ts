/** Android: a flow started in the app waits at the bar over the other apps. It begins when "Start" is tapped there. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent, type Step } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
const sent: Record<string, unknown>[] = [];
vi.mock("../platform", () => ({
  hasNativeBridge: true,
  platform: "android",
  shell: "capacitor",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listener = l;
    return () => undefined;
  },
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd !== "run_start") return [];
    sent.push(args);
    return { runId: "r1", waiting: true };
  }),
}));
const { useStore } = await import("./store");
const { runNative } = await import("./runner");
const click: Step = { id: "c1", type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] };

test("waits, begins with the tap on the bar, and counts its time from there", async () => {
  await useStore.getState().init();
  await vi.waitFor(() => expect(useStore.getState().runsLoaded).toBe(true));
  useStore.getState().setAccessibilityOn(true);
  const flow = await useStore.getState().saveFlow(createFlow({ name: "Tapper", steps: [click] }));
  const pressed = Date.now();
  expect(await runNative(flow)).toBe("r1");
  expect(sent[0]).toMatchObject({ bar: true });
  expect(useStore.getState().active?.state).toBe("waiting");
  await new Promise((r) => setTimeout(r, 60));
  listener!({ kind: "run", runId: "r1", event: { type: "state", state: "preflight", at: Date.now() } });
  listener!({ kind: "run", runId: "r1", event: { type: "state", state: "running", at: Date.now() } });
  await vi.waitFor(() => expect(useStore.getState().active?.state).toBe("running"));
  expect(useStore.getState().active!.startedAt - pressed).toBeGreaterThanOrEqual(50);
  listener!({ kind: "runEnded", runId: "r1", result: { status: "completed", actions: 1, iterations: 0, steps: 1, durationMs: 5 } as never });
  await vi.waitFor(() => expect(useStore.getState().active).toBeNull());
  const saved = () => useStore.getState().runs.find((r) => r.id === "r1");
  await vi.waitFor(() => expect(saved()).toMatchObject({ status: "completed", actions: 1 }));
  const run = saved()!;
  expect(run.startedAt - pressed).toBeGreaterThanOrEqual(50);
});

test("cancelled at the bar: it ends as stopped", async () => {
  const flow = useStore.getState().flows.find((f) => f.name === "Tapper")!;
  await runNative(flow);
  listener!({ kind: "runEnded", runId: "r1", result: { status: "stopped", actions: 0, iterations: 0, steps: 0, durationMs: 0 } as never });
  await vi.waitFor(() => expect(useStore.getState().active).toBeNull());
});

test("the bar offers another run after the first: it waits, too, and is in the history only once it began", async () => {
  const flow = useStore.getState().flows.find((f) => f.name === "Tapper")!;
  const ids = () => useStore.getState().runs.map((r) => r.id);
  listener!({ kind: "triggerRun", runId: "r2", flowId: flow.id, source: "manual", waiting: true });
  await vi.waitFor(() => expect(useStore.getState().active).toMatchObject({ runId: "r2", state: "waiting" }));
  listener!({ kind: "runEnded", runId: "r2", result: { status: "stopped", actions: 0, iterations: 0, steps: 0, durationMs: 0 } as never });
  await vi.waitFor(() => expect(useStore.getState().active).toBeNull());
  expect(ids()).not.toContain("r2");
  listener!({ kind: "triggerRun", runId: "r3", flowId: flow.id, source: "manual", waiting: true });
  listener!({ kind: "run", runId: "r3", event: { type: "state", state: "running", at: Date.now() } });
  await vi.waitFor(() => expect(useStore.getState().active).toMatchObject({ runId: "r3", state: "running" }));
  listener!({ kind: "runEnded", runId: "r3", result: { status: "completed", actions: 2, iterations: 0, steps: 1, durationMs: 9 } as never });
  await vi.waitFor(() => expect(useStore.getState().runs.find((r) => r.id === "r3")).toMatchObject({ status: "completed", actions: 2 }));
});
