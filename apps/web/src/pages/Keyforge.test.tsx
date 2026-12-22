/** Keyforge: opening a profile from the keyboard, time rules show their days, targets that are gone are named as such, layers can be removed. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { createFlow, createProfile, type InputProfile } from "@autoflow/core";
import { DialogHost } from "../components/Shell";
import { DEFAULT_SETTINGS, useStore } from "../lib/store";
import { KeyforgePage } from "./Keyforge";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
function show(profile: InputProfile, path = `/keyforge/${profile.id}`) {
  useStore.setState({ flows: [createFlow({ id: "f_a", name: "Alpha" })], profiles: [profile], runs: [], settings: DEFAULT_SETTINGS, toasts: [], ready: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/keyforge" element={<KeyforgePage />} /><Route path="/keyforge/:id" element={<KeyforgePage />} /></Routes><DialogHost /></MemoryRouter>));
}
afterEach(() => { act(() => root.unmount()); host.remove(); });
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === name)!;
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

const base = () => createProfile("Work", "p_1");

test("Enter on a profile card opens it", () => {
  show(base(), "/keyforge");
  const card = host.querySelector<HTMLElement>("[role=link]")!;
  act(() => { card.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(host.querySelector<HTMLInputElement>("header input")!.value).toBe("Work");
});

test("a time rule shows its weekdays and they can be changed, but not all switched off", async () => {
  show({ ...base(), rules: [{ kind: "time", from: "09:00", to: "18:00", days: [1] }] });
  await click(button("When active"));
  expect(button("Monday").getAttribute("aria-pressed")).toBe("true");
  expect(button("Monday").disabled).toBe(true);
  expect(button("Sunday").getAttribute("aria-pressed")).toBe("false");
  await click(button("Sunday"));
  expect(button("Sunday").getAttribute("aria-pressed")).toBe("true");
  expect(button("Monday").disabled).toBe(false);
});

test("a mapping to a deleted flow says so instead of showing the first flow", () => {
  const p = base();
  p.layers[0]!.mappings = [{ id: "m1", from: { kind: "key", key: "F1", modifiers: [] }, to: { kind: "flow", flowId: "f_gone" }, repeat: "none", repeatMs: 100, enabled: true }];
  show(p);
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Run flow"]')!;
  expect(select.selectedOptions[0]!.textContent).toBe("(flow not found)");
});

test("removing a layer drops the mappings that switched to it", async () => {
  const p = base();
  p.layers = [{ ...p.layers[0]!, mappings: [{ id: "m1", from: { kind: "key", key: "F1", modifiers: [] }, to: { kind: "layer", layerId: "l2", mode: "hold" }, repeat: "none", repeatMs: 100, enabled: true }] }, { id: "l2", name: "Second", mappings: [] }];
  show(p);
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Layer"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "l2");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(button("Delete layer"));
  expect(select.options).toHaveLength(1);
  expect(host.querySelectorAll("tbody tr")).toHaveLength(0);
});

test("conflicts are named in words, not with internal keys and ids", () => {
  const p = base();
  const m = (id: string, from: InputProfile["layers"][0]["mappings"][0]["from"]) => ({ id, from, to: { kind: "disabled" as const }, repeat: "none" as const, repeatMs: 100, enabled: true });
  p.layers[0]!.mappings = [m("m1", { kind: "mouse", button: "left", gesture: "single" }), m("m2", { kind: "mouse", button: "left", gesture: "single" }), m("m3", { kind: "key", key: "K", modifiers: ["ctrl"] })];
  show(p);
  act(() => useStore.setState({ flows: [{ ...createFlow({ id: "f_a", name: "Alpha" }), trigger: { type: "hotkey", scope: "global", hotkey: { key: "K", modifiers: ["ctrl"] } } }] }));
  const text = host.querySelector(".callout.warn")!.textContent!;
  expect(text).toContain("Left · click");
  expect(text).toContain("(Alpha)");
  expect(text).not.toMatch(/mouse:|f_a/);
});
