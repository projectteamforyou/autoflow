/** Round of 2026-12-26, Library, history and dialogs: findings W2, W8–W10, W12, W17, W18, W21–W24. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow, flowContentHash, type Flow, type RunEvent, type Step } from "@autoflow/core";
import { EventRow } from "../components/EventRow";
import { readImportFiles } from "../components/ImportMany";
import { DialogHost } from "../components/Shell";
import { Modal } from "../components/ui";
import { Library } from "../pages/Library";
import { collectInputs, restoreBackupFile, saveImportedFlow, saveImportedFlows, toastRestored } from "./actions";
import { buildBackup } from "./backup";
import { db } from "./db";
import { OTHER, promptDialog, useDialogs } from "./dialog";
import { runErrorText } from "./runErrors";
import { DEFAULT_SETTINGS, useStore } from "./store";
import { readTrash } from "./trash";
import { toastUndo } from "./undoToast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS;
let root: Root;
let host: HTMLElement;
const log = (id: string, message = id): Step => ({ id, type: "log", message, level: "info" });
const flow = (id: string, over: Partial<Flow> = {}): Flow => ({ ...createFlow({ name: id, id }), createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", steps: [log("s1")], ...over });
const file = (text: string, name = "x.json") => ({ name, type: "application/json", size: text.length, text: async () => text, slice: (a: number, b: number) => ({ text: async () => text.slice(a, b) }) }) as unknown as File;
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 2)); });
const dialog = async () => {
  await vi.waitFor(() => expect(useDialogs.getState().stack.length).toBeGreaterThan(0));
  return useDialogs.getState().stack.at(-1)!;
};
const answer = async (r: { ok: boolean; value?: string }) => useDialogs.getState().close((await dialog()).id, r);
const flows = () => useStore.getState().flows;
const show = (el: React.ReactElement) => act(async () => root.render(<MemoryRouter>{el}<DialogHost /></MemoryRouter>));
const button = (name: string | RegExp, last = false) => {
  const all = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => (typeof name === "string" ? (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name : name.test(b.getAttribute("aria-label") ?? b.textContent!)));
  if (!all.length) throw new Error(`no button ${name}`);
  return last ? all.at(-1)! : all[0]!;
};
const click = async (el: HTMLElement) => { act(() => el.click()); await settle(); };
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(async () => {
  await db.clearAll();
  useDialogs.setState({ stack: [] });
  useStore.setState({ flows: [], unreadable: [], profiles: [], runs: [], runsLoaded: true, settings: DEFAULT_SETTINGS, toasts: [], active: null, ready: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("closing the question of a restore restores nothing, and says nothing", async () => {
  await useStore.getState().saveFlow(flow("f_a", { name: "Edited" }));
  const done = restoreBackupFile(file(JSON.stringify(buildBackup({ flows: [flow("f_a"), flow("f_b")], settings: { ...DEFAULT_SETTINGS, theme: "light" } }))));
  await answer({ ok: false });
  const r = (await done)!;
  expect(r.cancelled).toBe(true);
  toastRestored(r);
  expect(flows().map((f) => f.name)).toEqual(["Edited"]);
  expect(useStore.getState().toasts).toEqual([]);
  expect(useDialogs.getState().stack).toEqual([]);
});

test("flows that did not change since the backup are neither asked about nor doubled", async () => {
  const saved = await useStore.getState().saveFlow(flow("f_a"));
  const r = (await restoreBackupFile(file(JSON.stringify(buildBackup({ flows: [saved] })))))!;
  toastRestored(r);
  expect(r).toMatchObject({ flows: 0, same: 1 });
  expect(flows()).toHaveLength(1);
  expect(useStore.getState().toasts.map((x) => x.text)).toEqual([expect.stringContaining("same as yours")]);
});

test("a restore can be undone: copies go, replaced flows and settings come back, later edits stay", async () => {
  const st = useStore.getState();
  await st.saveFlow(flow("f_a", { name: "Mine" }));
  await st.saveFlow(flow("f_c", { name: "Mine too" }));
  const backup = buildBackup({ flows: [flow("f_a"), flow("f_c"), flow("f_new")], settings: { ...DEFAULT_SETTINGS, theme: "light", pausedTriggers: ["f_new"] } });
  const done = restoreBackupFile(file(JSON.stringify(backup)));
  await answer({ ok: true }); // replace
  await vi.waitFor(() => expect(flows()).toHaveLength(3));
  await answer({ ok: true }); // settings
  const r = (await done)!;
  expect(useStore.getState().settings.theme).toBe("light");
  await new Promise((x) => setTimeout(x, 5));
  await useStore.getState().saveFlow({ ...flows().find((f) => f.id === "f_c")!, name: "Edited after it" });
  await r.undo!();
  expect(Object.fromEntries(flows().map((f) => [f.id, f.name]))).toEqual({ f_a: "Mine", f_c: "Edited after it" });
  expect(useStore.getState().settings).toMatchObject({ theme: DEFAULT_SETTINGS.theme, pausedTriggers: [] });
  expect(await readTrash()).toEqual([]);
});

test("calling off the question about a single file saves nothing", async () => {
  await useStore.getState().saveFlow(flow("f_a", { name: "Mine" }));
  const done = saveImportedFlow(flow("f_a"));
  await answer({ ok: false });
  expect(await done).toBeNull();
  expect(flows().map((f) => f.name)).toEqual(["Mine"]);
});

test("a star, a folder or a tag leaves the date alone; the tag still syncs", async () => {
  const st = useStore.getState();
  const a = await st.saveFlow(flow("f_a"));
  await new Promise((r) => setTimeout(r, 5));
  const b = await st.saveFlow({ ...a, favorite: true, folder: "Work" });
  const c = await st.saveFlow({ ...b, tags: ["x"] });
  expect([b.updatedAt, c.updatedAt]).toEqual([a.updatedAt, a.updatedAt]);
  expect(c.revision).toBe(a.revision + 2);
  expect(await flowContentHash(c)).not.toBe(await flowContentHash(b)); // what lib/sync.ts looks at
  expect((await st.saveFlow({ ...c, name: "New name" })).updatedAt).not.toBe(a.updatedAt);
});

test("another schedule, variable or limit makes a version; a name, a color or a tag does not", async () => {
  const st = useStore.getState();
  let f = await st.saveFlow(flow("f_a", { trigger: { type: "schedule", cron: "45 17 * * *" } }));
  f = await st.saveFlow({ ...f, name: "n", color: "#000000", tags: ["x"], description: "d" });
  expect(await st.versions("f_a")).toHaveLength(0);
  f = await st.saveFlow({ ...f, trigger: { type: "manual" } });
  f = await st.saveFlow({ ...f, variables: [{ name: "v", type: "string" }] });
  await st.saveFlow({ ...f, limits: { ...f.limits, countdownMs: 0 } });
  const v = await st.versions("f_a");
  expect(v).toHaveLength(3);
  expect(v.map((x) => x.flow.trigger)).toContainEqual({ type: "schedule", cron: "45 17 * * *" });
});

test("a dialog with typed text ignores a click beside it and asks before Esc; Cancel and an untouched one close", async () => {
  const closed = vi.fn();
  await show(<Modal title="T" onClose={closed} footer={<button onClick={closed}>Cancel it</button>}><textarea id="area" defaultValue="was" /></Modal>);
  const beside = () => act(() => void document.querySelector(".backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  const esc = () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  type(document.querySelector<HTMLTextAreaElement>("#area")!, "a long text");
  beside();
  expect(closed).not.toHaveBeenCalled();
  await esc();
  expect((await dialog()).title).toBe("Discard what you entered?");
  await click(button("Keep editing"));
  expect(closed).not.toHaveBeenCalled();
  await esc();
  await click(button("Discard"));
  expect(closed).toHaveBeenCalledTimes(1);
  type(document.querySelector<HTMLTextAreaElement>("#area")!, "was");
  beside();
  expect(closed).toHaveBeenCalledTimes(2);
});

test("a long answer survives the question whether to discard it", async () => {
  await show(<div />);
  let got: string | null | undefined;
  act(() => void promptDialog({ title: "Ask", input: { label: "L", type: "textarea" } }).then((v) => { got = v; }));
  type(document.querySelector("textarea")!, "typed");
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  await click(button("Keep editing"));
  expect(document.querySelector("textarea")!.value).toBe("typed");
  await click(button("OK"));
  expect(got).toBe("typed");
});

test("several files: a review of all, backups and damaged ones named, one question for those that are here", async () => {
  await useStore.getState().saveFlow(flow("f_1", { name: "Mine", folder: "Work" }));
  const read = await readImportFiles([file(JSON.stringify(flow("f_1", { name: "One" })), "1.json"), file(JSON.stringify(flow("f_2", { name: "Two", trigger: { type: "schedule", cron: "0 9 * * *" } })), "2.json"), file("{oops", "3.json"), file(JSON.stringify(buildBackup({ flows: [flow("f_9")] })), "4.json")]);
  expect(read.map((x) => [x.file, x.flow?.name ?? !!x.problem])).toEqual([["1.json", "One"], ["2.json", "Two"], ["3.json", true], ["4.json", true]]);
  const list = read.flatMap((x) => (x.flow ? [x.flow] : []));
  let done = saveImportedFlows(list);
  await answer({ ok: false });
  expect(await done).toBe(false);
  expect(flows()).toHaveLength(1);
  done = saveImportedFlows(list);
  await answer({ ok: true });
  expect(await done).toBe(true);
  expect(flows().map((f) => [f.name, f.folder]).sort()).toEqual([["One", "Work"], ["Two", undefined]]);
  expect(useStore.getState().settings.pausedTriggers).toEqual(["f_2"]); // a schedule stays off until it was looked at
  done = saveImportedFlows([flow("f_1", { name: "Again" })]);
  await answer({ ok: true, value: OTHER });
  await done;
  expect(flows()).toHaveLength(3);
});

test("run errors are said in the user's language, and a step without a name by its kind", async () => {
  expect(runErrorText('unknown variable "who"')).toBe("The variable “who” does not exist.");
  expect(runErrorText('variable "n": "ten" is not a number')).toBe("“ten” is not a number.");
  expect(runErrorText("maximum number of loop iterations reached (1000)")).toContain("(1,000)");
  expect(runErrorText("something else")).toBe("something else");
  const f = flow("f_a");
  const e = { type: "stepEnd", stepId: "s1", ok: false, durationMs: 1, at: 1, error: { stepId: "s1", path: "", message: 'unknown variable "who"', category: "expression" } } as unknown as RunEvent;
  await show(<><p><EventRow e={e} t0={1} flow={f} /></p><p><EventRow e={{ ...e, stepId: "s_gone" } as RunEvent} t0={1} flow={f} /></p></>);
  const [a, b] = [...host.querySelectorAll("p")].map((x) => x.textContent!);
  expect(a).toContain("✕ Log — The variable “who” does not exist.");
  expect(b).not.toContain("s_gone");
});

test("the Library: hidden selection, numbers in names, undo of moves and tags, full flows named", async () => {
  const st = useStore.getState();
  for (const n of [10, 2, 1]) await st.saveFlow(flow(`f_${n}`, { name: `Step ${n}`, folder: `F ${n}`, tags: n === 1 ? Array.from({ length: 20 }, (_, i) => `t${i}`) : [] }));
  await show(<Library />);
  await click(button("Name"));
  const cards = () => [...host.querySelectorAll(".flow-card a")].map((x) => x.textContent);
  expect(cards()).toEqual(["Step 1", "Step 2", "Step 10"]);
  await click(button("Select"));
  const boxes = () => [...host.querySelectorAll<HTMLInputElement>(".flow-card input.check")];
  await click(boxes()[0]!);
  type(host.querySelector<HTMLInputElement>(".page input.input")!, "Step 2");
  await settle();
  const bar = () => host.querySelector(".bulk-bar b")!.textContent;
  expect(bar()).toBe("1 selected, 1 not shown");
  await click(host.querySelector<HTMLInputElement>(".bulk-bar input")!);
  expect(bar()).toBe("2 selected, 1 not shown"); // adds, does not replace
  await click(button("Delete"));
  expect(String((await dialog()).body)).toMatch(/“Step 1”.*[\s\S]*1 of them are not shown/);
  await answer({ ok: false });
  await settle();
  // A tag: Step 1 is full.
  await click(button("Add tag"));
  await act(async () => answer({ ok: true, value: "new" }));
  await settle();
  expect(flows().find((f) => f.id === "f_2")!.tags).toEqual(["new"]);
  const toast = (re: RegExp) => useStore.getState().toasts.find((x) => re.test(x.text))!;
  expect(toast(/already have 20 tags/).text).toContain("“Step 1”");
  await act(async () => toast(/Added #new to 1/).action!.run());
  await settle();
  expect(flows().find((f) => f.id === "f_2")!.tags).toEqual([]);
  // A move, and back into the folder each one had.
  await click(button("Move to folder…"));
  await click(button("F 10"));
  expect(flows().every((f) => f.folder === "F 10")).toBe(true);
  await act(async () => toast(/Moved 2/).action!.run());
  await settle();
  expect(flows().map((f) => f.folder).sort()).toEqual(["F 1", "F 10", "F 2"]);
});

test("Recently deleted: one for good, all back; the focus goes on to the next card after a delete", async () => {
  const st = useStore.getState();
  for (const n of [3, 2, 1]) await st.saveFlow(flow(`f_${n}`, { name: `N${n}` }));
  await show(<Library />);
  type(host.querySelector<HTMLInputElement>(".page input.input")!, ""); // the page remembers the search
  await click(button("Name"));
  await click(document.querySelector<HTMLElement>(".flow-card [aria-haspopup=dialog]")!);
  await click(button("Delete", true));
  await click(button("Delete", true));
  await act(async () => void (await new Promise((r) => setTimeout(r, 40))));
  expect(flows().map((f) => f.name).sort()).toEqual(["N2", "N3"]);
  expect(document.activeElement?.textContent).toBe("N2");
  await st.deleteFlows(["f_2", "f_3"]);
  await click(button("Recently deleted"));
  await click(button("Delete “N1” for good"));
  await act(async () => answer({ ok: true }));
  await settle();
  expect((await readTrash()).map((x) => x.flow.name).sort()).toEqual(["N2", "N3"]);
  await click(button("Restore all"));
  expect(flows().map((f) => f.name).sort()).toEqual(["N2", "N3"]);
  expect(await readTrash()).toEqual([]);
});

test("a question before a run remembers the last answer, but not a password or after the default changed", async () => {
  const ask = (over: object) => flow("f_ask", { variables: [{ name: "city", type: "string", prompt: "Which city?", ...over }] });
  const next = async (f: Flow, value: string) => {
    const done = collectInputs(f);
    const d = await dialog();
    useDialogs.getState().close(d.id, { ok: true, value });
    await done;
    return d.input!.value;
  };
  expect(await next(ask({}), "Busan")).toBe("");
  expect(await next(ask({}), "Busan")).toBe("Busan");
  expect(await next(ask({ initial: "Seoul" }), "x")).toBe("Seoul");
  const secret = ask({ name: "pw", prompt: "Password" });
  await next(secret, "hunter2");
  expect(await next(secret, "y")).toBe("");
});

test("an Undo notice leaves by itself: it lies over the buttons of the page", () => {
  vi.useFakeTimers();
  try {
    toastUndo("info", "Moved", () => undefined);
    vi.advanceTimersByTime(11_000);
    expect(useStore.getState().toasts).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(useStore.getState().toasts).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
