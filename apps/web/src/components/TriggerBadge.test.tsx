/** What starts a flow by itself, as the apps show it in the library: conflicts, the switch, and "not on this device". */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow, type Flow } from "@autoflow/core";

vi.mock("../platform", async (orig) => ({ ...(await orig<object>()), platform: "windows" }));
const { TriggerBadge } = await import("./TriggerBadge");
const { useStore } = await import("../lib/store");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const hotkey = { type: "hotkey", hotkey: { key: "K", modifiers: ["ctrl", "alt"] }, scope: "global" } as const;
const flow = (id: string, name: string, o: Partial<Flow> = {}) => createFlow({ id, name, trigger: hotkey, ...o } as never);
const show = async (flows: Flow[]) => {
  await act(async () => {
    useStore.setState({ flows });
    root.render(<>{flows.map((f) => <div key={f.id} id={f.id}><TriggerBadge flow={f} /></div>)}</>);
  });
};
const conflicts = () => [...host.querySelectorAll("button")].filter((b) => b.textContent?.includes("Hotkey conflict"));

beforeEach(async () => {
  await useStore.getState().init();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("two flows with one hotkey name each other; switching one off clears it without editing the flow", async () => {
  await show([flow("a", "One"), flow("b", "Two")]);
  expect(conflicts().map((b) => b.title.includes("Two") || b.title.includes("One"))).toEqual([true, true]);
  const sw = () => host.querySelector<HTMLInputElement>("#a label.switch input")!;
  expect(sw().checked).toBe(true);
  await act(async () => sw().click());
  expect(host.querySelector("#a")!.textContent).toContain("Trigger paused");
  expect(conflicts()).toHaveLength(0);
  expect(useStore.getState().flows[0]!.trigger).toEqual(hotkey);
  await act(async () => sw().click());
  expect(conflicts()).toHaveLength(2);
});

test("a flow for another device says so and has no switch", async () => {
  await show([flow("a", "Phone", { targets: ["android"] }), flow("b", "Note", { trigger: { type: "notification", app: "x" } })]);
  for (const id of ["a", "b"]) {
    expect(host.querySelector(`#${id}`)!.textContent).toContain("Not on this device");
    expect(host.querySelector(`#${id} label.switch`)).toBeNull();
  }
});
