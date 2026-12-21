/**
 * First run on Android with the accessibility service off: it used to count down and then fail at the first
 * tap with an English message and no way forward. Now Run asks to turn the service on first, and a run that
 * still fails for that reason offers the switch in its toast; other failures lead to the Ledger entry.
 */
import { beforeEach, expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent, type Step } from "@autoflow/core";

let listener: ((e: BridgeEvent) => void) | undefined;
let endWith: "completed" | "permission" = "completed";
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
    if (cmd === "permission_request" || cmd === "permissions_status") return cmd === "permissions_status" ? [] : undefined;
    if (cmd !== "run_start") throw new Error(`unexpected ${cmd}`);
    const runId = `r${calls.length}`;
    const result =
      endWith === "completed"
        ? { status: "completed", actions: 0, iterations: 0, steps: 1, durationMs: 3 }
        : { status: "failed", error: { message: "AutoFlow's accessibility service is off.", category: "permission" }, actions: 0, iterations: 0, steps: 1, durationMs: 3 };
    queueMicrotask(() => listener?.({ kind: "runEnded", runId, result: result as never }));
    return { runId };
  }),
}));
const asked: string[] = [];
let answer = false;
vi.mock("./dialog", () => ({
  confirmDialog: vi.fn(async (o: { title: string }) => {
    asked.push(o.title);
    return answer;
  }),
}));

const { useStore } = await import("./store");
const { runNative } = await import("./runner");

const click: Step = { id: "c1", type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] };
const wait: Step = { id: "w1", type: "wait", ms: 0, jitterMs: 0 };

beforeEach(async () => {
  await useStore.getState().init();
  useStore.setState({ toasts: [], active: null });
  asked.length = 0;
  calls.length = 0;
  answer = false;
  endWith = "completed";
});

test("a tapping flow is not started while the accessibility service is off; the dialog offers to turn it on", async () => {
  useStore.getState().setAccessibilityOn(false);
  expect(await runNative(createFlow({ name: "Tapper", steps: [click] }))).toBeNull();
  expect(asked).toEqual(["Turn on accessibility first"]);
  expect(calls).not.toContain("run_start");
  answer = true;
  expect(await runNative(createFlow({ name: "Tapper", steps: [{ id: "g", type: "group", name: "G", body: [click] }] }))).toBeNull();
  await vi.waitFor(() => expect(calls).toContain("permission_request"));
});

test("flows without input, a disabled tap, or an unknown service state run as before", async () => {
  useStore.getState().setAccessibilityOn(false);
  expect(await runNative(createFlow({ name: "Waits", steps: [wait, { ...click, disabled: true }] }))).not.toBeNull();
  // Taps inside a disabled group never run (also how "Run only this step" skips the other steps).
  expect(await runNative(createFlow({ name: "Waits", steps: [wait, { id: "g", type: "group", name: "G", body: [click], disabled: true }] }))).not.toBeNull();
  useStore.getState().setAccessibilityOn(null);
  expect(await runNative(createFlow({ name: "Tapper", steps: [click] }))).not.toBeNull();
  expect(asked).toEqual([]);
});

test("a run that fails for lack of the service offers to turn it on; another failure links to the Ledger", async () => {
  useStore.getState().setAccessibilityOn(null);
  endWith = "permission";
  const id = await runNative(createFlow({ name: "Tapper", steps: [click] }));
  await vi.waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === "error")).toBe(true));
  const toast = useStore.getState().toasts.find((t) => t.kind === "error")!;
  expect(toast.text).toContain("Tapper");
  expect(toast.action?.label).toBe("Turn on accessibility");
  // The same failure again replaces the toast instead of stacking a second one.
  await runNative(createFlow({ name: "Tapper", steps: [click] }));
  await vi.waitFor(() => expect(useStore.getState().runs.filter((r) => r.status === "failed").length).toBeGreaterThanOrEqual(2));
  expect(useStore.getState().toasts.filter((t) => t.kind === "error")).toHaveLength(1);

  useStore.setState({ toasts: [] });
  useStore.getState().setAccessibilityOn(true); // on, yet refused (a protected screen in front): nothing to switch on
  await runNative(createFlow({ name: "Banking", steps: [click] }));
  await vi.waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === "error")).toBe(true));
  const other = useStore.getState().toasts.find((t) => t.kind === "error")!;
  expect(other.action?.label).toBe("Details");
  other.action!.run();
  expect(location.hash).toMatch(/^#\/ledger\/r\d+$/);
  expect(id).not.toBeNull();
});
