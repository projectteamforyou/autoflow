/** Runs from before the page was loaded: what is not known of them is not made up, and an end seen here is not overwritten. */
import { expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent } from "@autoflow/core";
let listener: ((e: BridgeEvent) => void) | undefined;
let runs: unknown;
vi.mock("../platform", () => ({
  hasNativeBridge: true, platform: "android", shell: "capacitor",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => { listener = l; return () => undefined; },
  invoke: vi.fn(async (cmd: string) => { if (cmd === "runs_active") return { runs }; if (cmd === "runs_finished") { await new Promise((r) => setTimeout(r, 250)); return { runs: [] }; } }),
}));
const { useStore } = await import("./store");
const { db } = await import("./db");
const { attachRunBridge } = await import("./runner");
const loop = (n: string) => ({ ...createFlow({ name: n }), steps: [{ id: "l", type: "loop", mode: "count", count: 1000, body: [{ id: "c", type: "click", target: { kind: "current" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] }, { id: "w", type: "wait", ms: 100, jitterMs: 0 }] }] }) as any;
test("adopted run in the middle; and a run that ends while old ones are settled", async () => {
  await useStore.getState().init();
  const flow = await useStore.getState().saveFlow(loop("Long"));
  const other = await useStore.getState().saveFlow(loop("Night"));
  const startedAt = Date.now() - 60_000;
  await useStore.getState().startRun({ id: "old", flowId: flow.id, flowName: "Long", platform: "android", where: "native", status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt, events: [], partial: true });
  // a run started by a trigger after the page loaded, still running while the history is read
  await useStore.getState().startRun({ id: "trig", flowId: other.id, flowName: "Night", platform: "android", where: "native", status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt: Date.now(), events: [] });
  await useStore.getState().init();
  runs = [{ runId: "old", flowId: flow.id, startedAt, paused: false }];
  attachRunBridge();
  await vi.waitFor(() => expect(useStore.getState().active?.runId).toBe("old"));
  // round 500 begins in the app
  listener!({ kind: "run", runId: "old", event: { type: "stepStart", at: Date.now(), stepId: "c", path: "0.body.0", stepType: "click" } } as never);
  expect(useStore.getState().active).toMatchObject({ runId: "old", startedAt });
  expect(useStore.getState().active!.round).toBeUndefined();
  expect(useStore.getState().active!.rounds).toBeUndefined();
  await new Promise((r) => setTimeout(r, 20));
  expect(await db.get("runs", "old")).toMatchObject({ startedAt, partial: true });
  // the triggered run is known and ends as the old ones are being settled
  listener!({ kind: "triggerRun", flowId: other.id, runId: "trig" } as never);
  for (;;) { await new Promise((r) => setTimeout(r, 0)); if (useStore.getState().runsLoaded) break; }
  const realPut = db.put.bind(db);
  vi.spyOn(db, "put").mockImplementation(async (s: any, v: any, k: any) => { await realPut(s, v, k); await new Promise((r) => setTimeout(r, 200)); });
  await new Promise((r) => setTimeout(r, 100));
  listener!({ kind: "runEnded", runId: "trig", result: { status: "completed", actions: 4, iterations: 0, steps: 4, durationMs: 60 } as never } as never);
  await new Promise((r) => setTimeout(r, 400));
  const x = useStore.getState().runs.find((r) => r.id === "trig")!;
  expect(x.status).toBe("completed");
  expect(await db.get("runs", "trig")).toMatchObject({ status: "completed" });
});
