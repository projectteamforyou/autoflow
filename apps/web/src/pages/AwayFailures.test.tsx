/**
 * Home "{n} runs failed since you were last here": only failures that ended while the user was away count.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../i18n", async (orig) => {
  const mod = await orig<typeof import("../i18n")>();
  const t = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
  return { ...mod, t, useT: () => t };
});

const { AwayFailures } = await import("./Home");
const away = await import("../lib/awayFailures");
type RunRecord = import("../lib/store").RunRecord;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = (id: string, status: RunRecord["status"], endedAt: number, flowName = "Alpha"): RunRecord => ({ id, flowId: `f_${id}`, flowName, platform: "web", where: "native", status, actions: 0, iterations: 0, durationMs: 10, startedAt: endedAt - 10, endedAt, events: [] });

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

let host: HTMLDivElement;
let root: Root;
const render = (runs: RunRecord[]) =>
  act(() =>
    root.render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="*" element={<><AwayFailures runs={runs} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    ),
  );
const callout = () => host.querySelector('[role="status"]');

beforeEach(() => {
  localStorage.clear();
  act(() => away.dismissAway(0)); // reset the in-memory window
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("first ever visit stores the time and shows nothing", () => {
  act(() => away.arrive(5_000));
  expect(localStorage.getItem(away.LAST_SEEN_KEY)).toBe("5000");
  render([run("a", "failed", 4_000)]);
  expect(callout()).toBeNull();
});

test("counts only failed runs that ended while away; a run that fails in this session is not counted", () => {
  localStorage.setItem(away.LAST_SEEN_KEY, "1000");
  act(() => away.arrive(10_000)); // app start
  render([
    run("before", "failed", 900), // before the user left: already seen
    run("f1", "failed", 2_000),
    run("f2", "failed", 3_000),
    run("ok", "completed", 4_000),
    run("stop", "stopped", 5_000),
    run("now", "failed", 11_000), // failed while the user was looking
  ]);
  expect(callout()?.textContent).toContain('home.away.many {"n":2}');
  const link = callout()!.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("/ledger?status=failed");
  act(() => link.click());
  expect(host.querySelector('[data-testid="where"]')!.textContent).toBe("/ledger?status=failed");
});

test("one failure names the flow and opens that run", () => {
  localStorage.setItem(away.LAST_SEEN_KEY, "1000");
  act(() => away.arrive(10_000));
  render([run("f1", "failed", 2_000, "Daily report")]);
  expect(callout()?.textContent).toContain('home.away.one {"name":"Daily report"}');
  expect(callout()!.querySelector("a")!.getAttribute("href")).toBe("/ledger/f1");
});

test("dismiss hides the callout and counts everything so far as seen", () => {
  localStorage.setItem(away.LAST_SEEN_KEY, "1000");
  act(() => away.arrive(10_000));
  const runs = [run("f1", "failed", 2_000)];
  render(runs);
  const dismiss = callout()!.querySelector<HTMLButtonElement>('button[aria-label="common.dismiss"]')!;
  expect(dismiss.type).toBe("button");
  act(() => dismiss.click());
  expect(callout()).toBeNull();
  expect(Number(localStorage.getItem(away.LAST_SEEN_KEY))).toBeGreaterThan(1000);
  // Next start: the dismissed failure is not shown again.
  act(() => away.arrive(Date.now() + 1));
  render(runs);
  expect(callout()).toBeNull();
});

test("hidden then visible again: failures while in the tray/background are shown, earlier ones are not", () => {
  localStorage.setItem(away.LAST_SEEN_KEY, "1000");
  act(() => away.arrive(2_000));
  act(() => away.leave(5_000)); // minimized
  act(() => away.arrive(9_000)); // shown again
  render([run("seen", "failed", 3_000), run("bg", "failed", 6_000)]);
  expect(callout()?.textContent).toContain('home.away.one {"name":"Alpha"}');
  expect(callout()!.querySelector("a")!.getAttribute("href")).toBe("/ledger/bg");
});

test("blocked storage never throws and shows nothing", () => {
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(() => act(() => away.arrive(10_000))).not.toThrow();
  render([run("f1", "failed", 2_000)]);
  expect(callout()).toBeNull();
  get.mockRestore();
  set.mockRestore();
});
