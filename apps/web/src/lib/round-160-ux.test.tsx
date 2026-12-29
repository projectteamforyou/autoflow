/** Round of 1.6, a day with the app: Keyforge says what it does, tables are changed where people look, imports say what they brought. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow, createProfile, describeStep, type BridgeEvent, type Flow } from "@autoflow/core";

const native = vi.hoisted(() => ({ fail: "", active: "p_1" as string | null, on: new Set<(e: unknown) => void>() }));
vi.mock("../platform", async (original) => ({
  ...(await original<typeof import("../platform")>()),
  hasNativeBridge: true,
  platform: "windows",
  shell: "tauri",
  invoke: async (cmd: string) => {
    if (cmd !== "profiles_apply") return undefined;
    if (native.fail) throw new Error(native.fail);
    return { active: native.active, warnings: [] };
  },
  onBridgeEvent: (l: (e: unknown) => void) => (native.on.add(l), () => native.on.delete(l)),
}));

import { ScreenName } from "../app/App";
import { DialogHost } from "../components/Shell";
import { formatDuration, tp } from "../i18n";
import { KeyforgePage } from "../pages/Keyforge";
import { Library } from "../pages/Library";
import { FlowSettings } from "../pages/editor/FlowSettings";
import { restoreBackupFile, toastRestored } from "./actions";
import { buildBackup } from "./backup";
import { db } from "./db";
import { useDialogs } from "./dialog";
import { stepSentences } from "./runTrace";
import { DEFAULT_SETTINGS, useStore } from "./store";
import { formFillFlow } from "./table";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement, root: Root;
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 2)); });
const show = (el: React.ReactElement, path = "/") => act(async () => root.render(<MemoryRouter initialEntries={[path]}>{el}<DialogHost /></MemoryRouter>));
const keyforge = (path: string) => show(<Routes><Route path="/keyforge" element={<KeyforgePage />} /><Route path="/keyforge/:id" element={<KeyforgePage />} /></Routes>, path);
const button = (name: string | RegExp) => {
  const b = [...document.querySelectorAll("button")].find((x) => { const n = (x.getAttribute("aria-label") ?? x.textContent ?? "").trim(); return typeof name === "string" ? n === name : name.test(n); });
  if (!b) throw new Error(`no button ${name}`);
  return b;
};
const click = async (el: HTMLElement) => { act(() => el.click()); await settle(); };
const press = (key: string) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true })));
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const file = (text: string) => ({ name: "x.json", type: "application/json", size: text.length, text: async () => text, slice: (a: number, b: number) => ({ text: async () => text.slice(a, b) }) }) as unknown as File;
const table = (over: Partial<Flow> = {}) => ({ ...formFillFlow(createFlow({ id: "f_t", name: "Orders" }), [["Kim", "1"], ["Lee", "2"]], [{ name: "Name", index: 0 }, { name: "Amount", index: 1 }]), ...over });
const profile = () => createProfile("Game", "p_1");

beforeEach(async () => {
  await db.clearAll();
  Object.assign(native, { fail: "", active: "p_1" });
  useDialogs.setState({ stack: [] });
  useStore.setState({ flows: [], unreadable: [], profiles: [], runs: [], runsLoaded: true, settings: DEFAULT_SETTINGS, toasts: [], active: null, ready: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("a profile nobody applied is not simply “On”; applied, it says whether it is in use, and a failure is seen", async () => {
  useStore.setState({ profiles: [profile()] });
  await keyforge("/keyforge");
  await settle();
  expect(host.textContent).toContain("Not in use yet");
  await click(button("Use on this device"));
  expect(host.textContent).toContain("In use now");
  expect(host.textContent).not.toContain("Use on this device");
  // Another program came to the front.
  act(() => native.on.forEach((l) => l({ kind: "profileActivated", profileId: null } satisfies BridgeEvent)));
  expect(host.textContent).toContain("On, waiting");
  native.fail = "hook refused";
  const { applyProfiles } = await import("./keyforgeApply");
  await act(async () => void (await applyProfiles([profile()], []).catch(() => undefined)));
  expect(host.textContent).toContain("Not in use yet");
});

test("click a key, press what it should do: nothing else to find", async () => {
  useStore.setState({ profiles: [profile()] });
  await keyforge("/keyforge/p_1");
  await click([...host.querySelectorAll<HTMLElement>(".kb-key")].find((k) => k.textContent === "Caps")!);
  expect(document.activeElement?.textContent).toContain("Press keys");
  press("b");
  expect([...host.querySelectorAll("td kbd")].map((x) => x.textContent)).toEqual(["B"]);
  // The same key again leads to its row instead of a second entry.
  await click([...host.querySelectorAll<HTMLElement>(".kb-key")].find((k) => k.textContent === "Caps")!);
  expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
});

test("mouse buttons can be mapped without a mouse, and each only once", async () => {
  useStore.setState({ profiles: [profile()] });
  await keyforge("/keyforge/p_1");
  await click(button("Mouse"));
  await click(button("Forward side button"));
  await click(button("Forward side button"));
  expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
});

test("Keyforge says in words what is missing", async () => {
  useStore.setState({ profiles: [profile()] });
  await keyforge("/keyforge/p_1");
  await click(button("Text snippets"));
  await click(button("Add snippet"));
  type(host.querySelector<HTMLInputElement>('input[aria-label="Abbreviation"]')!, "a");
  expect(host.textContent).toContain("the abbreviation “a” is too short");
  await click(button("When active"));
  await click(button("App"));
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Enter the app");
});

test("the flow settings begin with the table of the flow", async () => {
  let flow = table();
  await show(<FlowSettings flow={flow} onChange={(f) => void (flow = f)} />);
  await click(button("Change the table (rows: 2)"));
  type(document.querySelector("[role=dialog] textarea")!, "Name\tAmount\nA\t1\nB\t2\nC\t3");
  await settle();
  await click(button("Use this table"));
  expect(flow.variables[0]!.initial).toEqual(["A\t1", "B\t2", "C\t3"]);
});

test("a table is changed from the Library, and can be run from there", async () => {
  await useStore.getState().saveFlow(table());
  await useStore.getState().saveFlow(createFlow({ id: "f_x", name: "No table" }));
  await show(<Library />);
  await click(host.querySelector<HTMLElement>('[data-flow-id="f_x"] [aria-haspopup="dialog"]')!);
  expect(() => button("Change the table")).toThrow();
  await click(button("Close"));
  await click(host.querySelector<HTMLElement>('[data-flow-id="f_t"] [aria-haspopup="dialog"]')!);
  await click(button("Change the table"));
  type(document.querySelector("[role=dialog] textarea")!, "Name\tAmount\nZ\t9");
  await settle();
  await click(button("Use this table"));
  expect(useStore.getState().flows.find((f) => f.id === "f_t")!.variables[0]!.initial).toEqual(["Z\t9"]);
  expect(useStore.getState().toasts.at(-1)).toMatchObject({ action: { label: "Run" } });
});

test("the run log names the columns of a table, and one key press is no “×1”", () => {
  const flow = table();
  const said = [...stepSentences(flow).values()].map(tp);
  expect(said[0]).toBe("Each row of the table: Name, Amount");
  expect(said[1]).toBe("Name: column 1 of the table");
  const key = (repeat: number) => tp(describeStep({ id: "k", type: "key", key: "Enter", modifiers: [], action: "press", repeat }));
  expect(key(1)).toBe("Press Enter");
  expect(key(3)).toBe("Press Enter ×3");
  expect(formatDuration(7_200_000)).toBe("2 h");
});

test("an import names the flows it would replace and says which start on their own", async () => {
  const flows = [createFlow({ id: "f_1", name: "Orders" }), { ...createFlow({ id: "f_2", name: "Mail" }), trigger: { type: "schedule" as const, cron: "0 9 * * *" } }];
  for (const f of flows) await useStore.getState().saveFlow(f);
  const text = JSON.stringify(buildBackup({ flows: flows.map((f) => ({ ...f, description: "new" })) }));
  const done = restoreBackupFile(file(text));
  await vi.waitFor(() => expect(useDialogs.getState().stack.length).toBe(1));
  const d = useDialogs.getState().stack[0]!;
  expect(d.body).toContain("“Orders”, “Mail”");
  useDialogs.getState().close(d.id, { ok: true });
  const r = (await done)!;
  expect(r.armed).toBe(1);
  toastRestored(r);
  expect(useStore.getState().toasts.at(-1)!.text).toBe("Imported 2 flows from the file. Starting on their own from now on: 1.");
});

test("an empty library offers the next step, a filter without results the way back", async () => {
  await show(<Library />);
  expect(button("New flow") && button("Import file")).toBeTruthy();
  await act(async () => void (await useStore.getState().saveFlow(createFlow({ id: "f_1", name: "Orders" }))));
  type(host.querySelector("input")!, "zzz");
  await settle();
  await click(button("Show all flows"));
  expect(host.querySelector('[data-flow-id="f_1"]')).toBeTruthy();
});

test("the tab carries the name of the screen", async () => {
  await show(<><div className="topbar-title"><h1>Settings</h1></div><ScreenName /></>, "/settings");
  await vi.waitFor(() => expect(document.title).toBe("Settings – AutoFlow"));
});
