/** Android: what a flow that starts by itself needs is said before it fails, and recording ends with one tap. */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow, type BridgeEvent, type Flow, type Step } from "@autoflow/core";

const perms: Record<string, { granted: boolean; detail?: string }> = {};
const calls: [string, unknown][] = [];
const listeners = new Set<(e: BridgeEvent) => void>();
let recordStart: () => Promise<void> = async () => undefined;
let recorded: unknown = { events: [], screen: { width: 1000, height: 2000, scale: 2 } };
vi.mock("../platform", async (orig) => ({
  ...(await orig<typeof import("../platform")>()),
  hasNativeBridge: true,
  platform: "android",
  shell: "capacitor",
  onBridgeEvent: (l: (e: BridgeEvent) => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  invoke: vi.fn(async (cmd: string, args: { permission?: string }) => {
    calls.push([cmd, args]);
    if (cmd === "permissions_status") return Object.entries(perms).map(([permission, p]) => ({ permission, ...p }));
    if (cmd === "permission_request" && args.permission === "exactAlarm") perms.batteryOptimization = { granted: false, detail: "exactAlarms=granted" };
    if (cmd === "record_start") return recordStart();
    if (cmd === "record_stop") return recorded;
    if (cmd === "run_start") return { runId: `r${calls.length}` };
    return cmd === "permission_request" ? {} : [];
  }),
}));
const asked: string[] = [];
let answer = false;
vi.mock("./dialog", async (orig) => ({
  ...(await orig<typeof import("./dialog")>()),
  confirmDialog: vi.fn(async (o: { title: string }) => {
    asked.push(o.title);
    return answer;
  }),
}));

const { useStore } = await import("./store");
const { runNative } = await import("./runner");
const { useNotices } = await import("./notices");
const { AccessibilityBadge, AccessibilityCallout, refreshAccessibility, useAccessibilityWatch } = await import("../components/AccessibilityNeeded");
const { ScheduleEditor } = await import("../pages/editor/ScheduleEditor");
const { NewFlowPage } = await import("../pages/NewFlow");

const click: Step = { id: "c1", type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] };
const daily = { type: "schedule", cron: "0 9 * * *" } as Flow["trigger"];
const flow = (trigger: Flow["trigger"], steps: Step[] = [click]): Flow => createFlow({ name: "Daily", id: "f_daily", targets: ["android"], trigger, steps });

let root: Root;
const box = document.createElement("div");
const show = (el: ReactNode) => act(async () => root.render(el));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const button = (re: RegExp) => [...box.querySelectorAll("button")].find((b) => re.test(b.textContent ?? ""))!;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  await useStore.getState().init();
  useStore.setState({ toasts: [], active: null, flows: [] });
  useStore.getState().setAccessibilityOn(true);
  for (const k of Object.keys(perms)) delete perms[k];
  Object.assign(perms, { accessibility: { granted: true }, notifications: { granted: false }, batteryOptimization: { granted: false, detail: "exactAlarms=denied" } });
  useNotices.setState({ on: null });
  calls.length = asked.length = 0;
  answer = false;
  recordStart = async () => undefined;
  document.body.append(box);
  root = createRoot(box);
});
afterEach(() => act(async () => root.unmount()));

test("the first run asks for notifications, once, and runs whatever the answer is", async () => {
  expect(await runNative(flow({ type: "manual" }))).not.toBeNull();
  expect(asked).toEqual(["Allow notifications?"]);
  expect(calls.some(([c]) => c === "permission_request")).toBe(false);
  expect(await runNative(flow({ type: "manual" }))).not.toBeNull();
  expect(asked).toHaveLength(1);
  localStorage.clear();
  answer = true;
  await runNative(flow({ type: "manual" }));
  expect(calls).toContainEqual(["permission_request", { permission: "notifications", quiet: true }]);
  localStorage.clear();
  perms.notifications = { granted: true };
  await runNative(flow({ type: "manual" }));
  expect(asked).toHaveLength(2);
});

test("a flow that starts by itself asks too, but not in the middle of the editor", async () => {
  vi.useFakeTimers();
  try {
    function Watch() {
      useAccessibilityWatch(true);
      return null;
    }
    useStore.setState((s) => ({ settings: { ...s.settings, onboarded: true } }));
    location.hash = "#/flows/f_daily";
    await show(<Watch />);
    await act(async () => useStore.setState({ flows: [flow(daily)] }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(asked).toEqual([]);
    location.hash = "#/";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    expect(asked).toEqual(["Allow notifications?"]);
  } finally {
    vi.useRealTimers();
    location.hash = "";
  }
});

test("a schedule that taps warns while the service or the notifications are off, and says the phone must be unlocked", async () => {
  perms.accessibility = { granted: false };
  await refreshAccessibility();
  await show(<AccessibilityBadge flow={flow(daily)} />);
  expect(box.textContent).toContain("Accessibility off");
  await show(<AccessibilityBadge flow={flow(daily, [{ id: "w", type: "wait", ms: 1, jitterMs: 0 }])} />);
  expect(box.textContent).toContain("Notifications off");
  await show(<AccessibilityCallout flow={flow(daily)} />);
  expect(box.textContent).toMatch(/fails every time it starts by itself/);
  expect(box.textContent).toMatch(/on and unlocked/);
  perms.accessibility = perms.notifications = { granted: true };
  await act(async () => refreshAccessibility());
  await show(<AccessibilityCallout flow={flow({ type: "manual" })} />);
  expect(box.textContent).toBe("");
});

test("a time of day offers exact alarms while they are off; an hourly interval needs none", async () => {
  await show(<ScheduleEditor trigger={{ type: "schedule", everyMs: 3_600_000 }} onChange={() => undefined} />);
  await settle();
  expect(button(/exact times/)).toBeUndefined();
  await show(<ScheduleEditor trigger={{ type: "schedule", everyMs: 60_000 }} onChange={() => undefined} />);
  expect(box.textContent).toMatch(/Less than 15 minutes apart/);
  await show(<ScheduleEditor trigger={daily as never} onChange={() => undefined} />);
  expect(box.textContent).toMatch(/sometimes by hours/);
  await act(async () => button(/exact times/).click());
  await settle();
  expect(calls).toContainEqual(["permission_request", { permission: "exactAlarm" }]);
  expect(button(/exact times/)).toBeUndefined();
});

test("recording: says what to do, begins over the other app and is saved when it is finished there", async () => {
  let begin = () => undefined as void;
  recordStart = () => new Promise<void>((done) => (begin = done));
  const at = (t: number, kind: string) => ({ t, kind, x: 500, y: 1000, button: "left", screen: { width: 1000, height: 2000 } });
  recorded = { events: [at(0, "mouseDown"), at(50, "mouseUp")], screen: { width: 1000, height: 2000, scale: 2 }, missed: 2 };
  // NewFlowPage reads :kind; without it, it would create a clicker.
  const { Route, Routes } = await import("react-router-dom");
  await show(
    <MemoryRouter initialEntries={["/new/record"]}>
      <Routes>
        <Route path="/new/:kind" element={<NewFlowPage />} />
        <Route path="*" element={<p>editor</p>} />
      </Routes>
    </MemoryRouter>,
  );
  expect(box.textContent).toMatch(/AutoFlow steps aside/);
  await act(async () => button(/Start recording/).click());
  expect(box.textContent).toMatch(/Open the app you want to record/);
  await act(async () => begin());
  expect(box.textContent).toMatch(/Tap the red bar over the app/);
  expect(box.textContent).not.toMatch(/Escape/);
  await act(async () => listeners.forEach((l) => l({ kind: "recordingEnded" })));
  await vi.waitFor(() => expect(useStore.getState().flows.some((f) => f.steps[0]?.type === "click")).toBe(true));
  await settle();
  expect(box.textContent).toContain("editor");
  expect(useStore.getState().toasts.some((x) => /missing: 2/.test(x.text))).toBe(true);
});
