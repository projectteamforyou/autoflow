/** Findings of the 2026-12-25 test of the live version (1.5.3). */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyEasy, createFlow, defaultEasyModel, type RunEvent } from "@autoflow/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { keyFromEvent } from "../components/ui";
import { NumberInput } from "../components/DraftInput";
import { PulseBar } from "../components/Shell";
import { browserName } from "./browserName";
import { db } from "./db";
import { dropUntouched, markFresh, touched } from "./freshFlow";
import { EasyEditor } from "../pages/editor/EasyEditor";
import { FlowFinder } from "../pages/editor/FlowFinder";
import { runEvents, useStore, type RunRecord } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});
const show = (el: React.ReactElement) => act(() => (root = createRoot(host)).render(<MemoryRouter>{el}</MemoryRouter>));

test("a keydown without a key (password filling) is no shortcut and no error", () => {
  expect(keyFromEvent(new Event("keydown", { bubbles: true }) as KeyboardEvent)).toBeNull();
});

test("a number field says what it takes instead of silently going back", () => {
  let v = 100;
  show(<NumberInput min={1} max={500} value={v} onChange={(n) => (v = n)} />);
  const input = host.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "-5");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(v).toBe(100);
  expect(host.querySelector("[role=alert]")!.textContent).toMatch(/1.*500/);
  expect(input.getAttribute("aria-invalid")).toBe("true");
});

describe("new flows nobody changed", () => {
  const fresh = async () => {
    const f = await useStore.getState().saveFlow(applyEasy(createFlow({ name: "Auto clicker" }), defaultEasyModel("click")));
    markFresh(f);
    return f;
  };
  const has = (id: string) => useStore.getState().flows.some((f) => f.id === id);
  test("give way to the next new one, unless they were changed or have run", async () => {
    await useStore.getState().init();
    await vi.waitFor(() => expect(useStore.getState().runsLoaded).toBe(true));
    const looked = await fresh();
    const renamed = await fresh();
    await useStore.getState().saveFlow({ ...renamed, name: "Mine" });
    const editing = await fresh();
    touched(editing.id); // changed in the editor, not stored yet
    const ran = await fresh();
    useStore.setState({ runs: [{ id: "r", flowId: ran.id } as RunRecord] });
    expect(has(looked.id)).toBe(true); // still there for Back
    await dropUntouched();
    expect([looked, renamed, editing, ran].map((f) => has(f.id))).toEqual([false, true, true, true]);
    await dropUntouched();
    expect(has(editing.id)).toBe(true);
    useStore.setState({ runs: [] });
  });
});

test("finding in a flow looks at what was typed, not at the names of fields", () => {
  let hit = "";
  const steps = [{ id: "a", type: "wait", ms: 1234, jitterMs: 0 }, { id: "b", type: "type", text: 'say "hi"', perCharDelayMs: 0 }] as never;
  show(<FlowFinder steps={steps} onGo={(id) => (hit = id)} onFold={() => undefined} />);
  const input = host.querySelector("input")!;
  const type = (v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const status = () => host.querySelector("[role=status]")!.textContent;
  type("jitterMs");
  expect(status()).toBe("Nothing found");
  type("1234");
  expect(status()).toBe("1");
  type('"hi"');
  act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(hit).toBe("b");
  expect(status()).toBe("1 / 1");
});

test("a longer time limit for an auto clicker raises the action limit with it", () => {
  let flow = applyEasy(createFlow({ name: "t" }), { ...defaultEasyModel("click"), repeat: { mode: "untilStopped" } });
  show(<EasyEditor flow={flow} onChange={(f) => (flow = f)} />);
  const select = [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "86400000"))!;
  act(() => {
    select.value = "86400000";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(flow.limits.maxDurationMs).toBe(86_400_000);
  expect(flow.limits.maxActions).toBeGreaterThan(86_400_000 / 250);
});

test("the history is read after the start, without its events", async () => {
  const events = Array.from({ length: 50 }, (_, i) => ({ type: "log", level: "info", message: `m${i}`, at: i }) as RunEvent);
  await db.put("runs", { id: "big", flowId: "f", flowName: "F", platform: "web", where: "canvas", status: "completed", actions: 0, iterations: 0, durationMs: 1, startedAt: Date.now(), events } satisfies RunRecord);
  await useStore.getState().init();
  expect(useStore.getState().ready).toBe(true);
  await vi.waitFor(() => expect(useStore.getState().runs.map((r) => r.id)).toContain("big"));
  const r = useStore.getState().runs.find((x) => x.id === "big")!;
  expect(r.events).toEqual([]);
  expect(await runEvents(r)).toHaveLength(50);
});

test("the run bar says how far a counted flow is and about how long it still takes", () => {
  useStore.setState({ active: { runId: "x", flowId: "f", flowName: "F", where: "native", state: "running", startedAt: Date.now() - 100_000, actions: 101, round: 101, rounds: 1000, roundsSince: Date.now() - 100_000 } });
  show(<PulseBar />);
  expect(host.textContent).toMatch(/101 of 1,000 · about 15 ?m/);
  act(() => useStore.setState({ active: null }));
});

test.each([
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Whale/4.35.351.12 Safari/537.36", "Windows · Whale 4"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0", "Windows · Edge 156"],
  ["Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36", "Android · Chrome 156"],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "macOS · Safari 18"],
  ["", ""],
])("browser name %#", (ua, name) => expect(browserName(ua)).toBe(name));
