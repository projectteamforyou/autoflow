/**
 * Ledger list: the flow filter must never leave an empty list with no way out.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../i18n", async (orig) => {
  const mod = await orig<typeof import("../i18n")>();
  const t = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
  return { ...mod, t, useT: () => t };
});
vi.mock("../components/Shell", async (orig) => {
  const mod = await orig<typeof import("../components/Shell")>();
  return { ...mod, Shell: ({ title, actions, children }: { title?: ReactNode; actions?: ReactNode; children: ReactNode }) => <div><header>{title}{actions}</header>{children}</div> };
});

const { DEFAULT_SETTINGS, useStore } = await import("../lib/store");
const { LedgerPage } = await import("./Ledger");
type RunRecord = import("../lib/store").RunRecord;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const run = (id: string, flowId: string, flowName: string, at: number): RunRecord => ({ id, flowId, flowName, platform: "web", where: "canvas", status: "failed", actions: 0, iterations: 0, durationMs: 10, startedAt: at, events: [] });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  useStore.setState({ flows: [], runs: [run("r1", "f_a", "Alpha", 3), run("r2", "f_b", "Beta", 2), run("r3", "f_b", "Beta", 1)], settings: DEFAULT_SETTINGS, toasts: [], ready: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <MemoryRouter initialEntries={["/ledger"]}>
        <Routes>
          <Route path="/ledger" element={<LedgerPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const rows = () => host.querySelectorAll("tbody tr").length;

test("deleting every run of the chosen flow shows the other runs again instead of an empty list without a picker", () => {
  const select = host.querySelector<HTMLSelectElement>("select")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "f_a");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(rows()).toBe(1);
  act(() => useStore.setState({ runs: useStore.getState().runs.filter((r) => r.flowId !== "f_a") }));
  // One flow left: the picker is gone, so the filter must not stay on the deleted flow.
  expect(host.querySelector("select")).toBeNull();
  expect(rows()).toBe(2);
});

test("?status=failed opens the Ledger filtered to failed runs (Home's away-failures link)", () => {
  act(() => useStore.setState({ runs: [...useStore.getState().runs, { ...run("r4", "f_a", "Alpha", 4), status: "completed" }] }));
  expect(rows()).toBe(4);
  act(() => root.unmount());
  root = createRoot(host);
  act(() =>
    root.render(
      <MemoryRouter initialEntries={["/ledger?status=failed"]}>
        <Routes>
          <Route path="/ledger" element={<LedgerPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  expect(rows()).toBe(3);
});
