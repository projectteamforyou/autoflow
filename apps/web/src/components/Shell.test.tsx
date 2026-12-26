/** Theme "System" and the command palette. */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { openModalCount } from "../lib/modalStack";
import { DEFAULT_SETTINGS, useStore } from "../lib/store";
import { DialogHost, Shell, applyTheme } from "./Shell";
import { Modal } from "./ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined, root: Root;
function show(node: JSX.Element) {
  useStore.setState({ flows: [], runs: [], settings: DEFAULT_SETTINGS, toasts: [], ready: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<MemoryRouter>{node}</MemoryRouter>));
}
afterEach(() => { if (host) act(() => root.unmount()); host?.remove(); host = undefined; vi.unstubAllGlobals(); });
const key = (el: EventTarget, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => { el.dispatchEvent(e); });
  return e;
};

test("theme System puts the OS theme on <html> and follows it", () => {
  let light = true;
  const subs = new Set<() => void>();
  vi.stubGlobal("matchMedia", () => ({ get matches() { return light; }, addEventListener: (_: string, f: () => void) => subs.add(f), removeEventListener: (_: string, f: () => void) => subs.delete(f) }));
  const off = applyTheme("system");
  // The light-only rules in app.css match this attribute.
  expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  light = false;
  subs.forEach((f) => f());
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  off();
  expect(subs.size).toBe(0);
  applyTheme("light");
  expect(document.documentElement.getAttribute("data-theme")).toBe("light");
});

test("the command palette scrolls to the chosen row, keeps Tab, counts as a dialog and returns the focus", () => {
  const seen = vi.fn(() => Promise.resolve()); // what Chrome answers
  Element.prototype.scrollIntoView = seen;
  show(<Shell><button id="here">x</button></Shell>);
  const here = document.getElementById("here")!;
  here.focus();
  key(window, "k", { ctrlKey: true });
  const input = host!.querySelector<HTMLInputElement>("[role=combobox]")!;
  expect(document.activeElement).toBe(input);
  expect(openModalCount()).toBe(1);
  seen.mockClear();
  key(input, "ArrowDown");
  expect(seen).toHaveBeenCalled();
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)!.getAttribute("aria-selected")).toBe("true");
  expect(key(input, "Tab").defaultPrevented).toBe(true);
  key(window, "Escape");
  expect(document.getElementById("here")).not.toBeNull(); // the page behind it did not go down with it
  expect(host!.querySelector("[role=combobox]")).toBeNull();
  expect(openModalCount()).toBe(0);
  expect(document.activeElement).toBe(here);
});

test("the command palette finds settings, deleted flows and the shortcuts by everyday words", () => {
  show(<Shell>x</Shell>);
  key(window, "k", { ctrlKey: true });
  const input = host!.querySelector<HTMLInputElement>("[role=combobox]")!;
  const find = (q: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, q);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return [...host!.querySelectorAll("[role=option]")].map((x) => x.textContent!.trim());
  };
  expect(find("language")).toContain("Settings");
  expect(find("dark")).toEqual(expect.arrayContaining(["Settings", "Toggle theme"]));
  expect(find("trash")).toEqual(["Recently deleted"]);
  expect(find("shortcut")).toEqual(["Keyboard shortcuts"]);
  expect(key(input, "Enter").defaultPrevented).toBe(true); // or it would press the new dialog's Close
  expect(host!.querySelector("[role=dialog] h2")!.textContent).toBe("Keyboard shortcuts");
});

test("the command palette does not open on top of a dialog", () => {
  show(<Shell><Modal title="T" onClose={() => undefined}>body</Modal></Shell>);
  key(window, "k", { ctrlKey: true });
  expect(host!.querySelector("[role=combobox]")).toBeNull();
});

test("leaving the page answers its open question with No; a running flow's question and the new page's own stay", async () => {
  let go: (to: string) => void = () => {};
  const asked: Record<string, unknown> = {};
  function Page() {
    const nav = useNavigate();
    go = nav;
    return null;
  }
  function Next() {
    useEffect(() => void confirmDialog({ title: "Next page" }).then((v) => { asked.next = v; }), []);
    return null;
  }
  const { Route, Routes } = await import("react-router-dom");
  show(<><Routes><Route path="/" element={<Page />} /><Route path="/b" element={<Next />} /></Routes><DialogHost /></>);
  act(() => {
    void confirmDialog({ title: "From the run" }, new AbortController().signal).then((v) => { asked.run = v; });
    void confirmDialog({ title: "Delete?" }).then((v) => { asked.page = v; });
    void promptDialog({ title: "Name", input: { label: "Name" } }).then((v) => { asked.prompt = v; });
  });
  await act(async () => go("/?tab=2"));
  expect(asked).toEqual({});
  await act(async () => go("/b"));
  expect(asked).toEqual({ page: false, prompt: null });
  expect(host!.querySelector("[role=dialog] h2")!.textContent).toBe("Next page");
});
