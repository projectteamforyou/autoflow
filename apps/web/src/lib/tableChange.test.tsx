/**
 * Another table for a flow that fills in a form, through the real dialog: every value has to reach the field it was typed
 * into before. A wrong match writes wrong data into a real form and still ends as "finished".
 */
import { FlowRun, SandboxBackend, createFlow, createVirtualClock, parseFlow, type Flow, type Step } from "@autoflow/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, test } from "vitest";
import { TableDialog } from "../components/TableDialog";
import { columnsOf, formFillFlow, stillUsed, tableOf, withPastedTable, type TableColumn } from "./table";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type ForEach = Extract<Step, { type: "forEach" }>;
interface Options {
  header?: boolean;
  /** Columns whose tick box is clicked. */
  click?: number[];
  names?: Record<number, string>;
}

/** What the flow types into the form, "|" for Tab. */
async function typed(f: Flow): Promise<string> {
  const parsed = parseFlow(JSON.parse(JSON.stringify(f)));
  if (!parsed.ok) return `INVALID ${JSON.stringify(parsed.issues)}`;
  const backend = new SandboxBackend();
  const r = await new FlowRun(parsed.flow, backend, { skipCountdown: true, clock: createVirtualClock(0) }).start();
  const keys = backend.effects.map((e) => (e.action.type === "type" ? e.action.text : "key" in e.action ? (e.action.key === "Tab" ? "|" : e.action.key) : ""));
  return keys.filter(Boolean).join(" ") + (r.error ? ` ERROR ${r.error.message}` : "");
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const setValue = (el: HTMLInputElement | HTMLTextAreaElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

async function dialog(initial: { rows: string[][]; columns: TableColumn[] } | undefined, rows: string[][] | null, o: Options = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let out: { rows: string[][]; columns: TableColumn[]; absent: string[] } | undefined;
  act(() => root.render(<TableDialog initial={initial} taken={new Set(["row"])} note={() => ""} confirmLabel="Use it" onDone={(r, columns, _live, absent) => (out = { rows: r, columns, absent })} onClose={() => undefined} />));
  if (rows) {
    setValue(document.querySelector("textarea")!, rows.map((r) => r.join("\t")).join("\n"));
    await settle();
  }
  const header = document.querySelector<HTMLInputElement>(".modal .switch input")!;
  if (o.header !== undefined && header.checked !== o.header) act(() => header.click());
  await settle();
  for (const i of o.click ?? []) act(() => document.querySelectorAll<HTMLElement>("th input[type=checkbox]")[i]!.click());
  for (const [i, name] of Object.entries(o.names ?? {})) setValue(document.querySelectorAll<HTMLInputElement>("th input.mono")[Number(i)]!, name);
  await settle();
  const hint = document.querySelector(".modal .callout.warn")?.textContent ?? "";
  act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Use it")!.click());
  act(() => root.unmount());
  host.remove();
  if (!out) throw new Error("the dialog did not accept the table");
  return { ...out, hint };
}

async function make(first: string[][], o?: Options): Promise<Flow> {
  const d = await dialog(undefined, first, o);
  return formFillFlow(createFlow({ name: "t" }), d.rows, d.columns);
}
async function change(f: Flow, rows: string[][] | null, o?: Options, at = 0): Promise<{ flow: Flow; hint: string }> {
  const loop = f.steps[at] as ForEach;
  const d = await dialog({ rows: tableOf(f.variables, loop)!.rows, columns: columnsOf(loop) }, rows, o);
  return { flow: withPastedTable(f, loop.id, d.rows, d.columns, d.absent), hint: d.hint };
}
const NPA = [["Name", "Phone", "Amount"], ["Ann", "555", "9"]];

describe("another table for a flow that fills in a form", () => {
  test.each<[string, string[][], string[][], string, Options?, Options?]>([
    ["the same sheet", NPA, [NPA[0]!, ["Bo", "666", "7"]], "Bo | 666 | 7 Enter"],
    ["columns in another order", NPA, [["Amount", "Name", "Phone"], ["7", "Bo", "666"]], "Bo | 666 | 7 Enter"],
    ["a table just as long as the one before", [["Name", "Age"], ["Ann", "34"]], [["Age", "Name"], ["56", "Bob"]], "Bob | 56 Enter"],
    ["only text below the titles", [["Name", "City"], ["Ann", "Rome"]], [["City", "Name"], ["Oslo", "Bo"]], "Bo | Oslo Enter", { header: true }],
    ["a digit in a title", [["Name", "Address 1", "Amount"], ["Ann", "Rome", "9"]], [["Amount", "Name", "Address 1"], ["7", "Bo", "Oslo"]], "Bo | Oslo | 7 Enter", { header: true }],
    ["one title changed", NPA, [["Name", "Tel", "Amount"], ["Bo", "666", "7"]], "Bo | 666 | 7 Enter"],
    ["another case", NPA, [["name", "Phone", "Amount"], ["Bo", "666", "7"]], "Bo | 666 | 7 Enter"],
    ["two columns of one title", [["Name", "Name", "Amount"], ["Ann", "Smith", "9"]], [["Name", "Name", "Amount"], ["Bo", "Jones", "7"]], "Bo | Jones | 7 Enter", { header: true }, { header: true }],
    ["a column without a title", [["Name", "", "Amount"], ["Ann", "Smith", "9"]], [["Name", "", "Amount"], ["Bo", "Jones", "7"]], "Bo | Jones | 7 Enter", { header: true }, { header: true }],
    ["titles that make the same name", [["Price ($)", "Price", "Qty"], ["1", "2", "3"]], [["Price ($)", "Price", "Qty"], ["10", "20", "30"]], "10 | 20 | 30 Enter"],
    ["Korean titles in another order", [["이름", "전화", "금액"], ["Ann", "555", "9"]], [["금액", "이름 ", "전화"], ["7", "Bo", "666"]], "Bo | 666 | 7 Enter"],
    ["no titles at all", [["Ann", "555", "9"]], [["Bo", "666", "7"]], "Bo | 666 | 7 Enter"],
    ["a column that is not in it: its field stays empty", NPA, [["Name", "Amount"], ["Bo", "7"]], "Bo | | 7 Enter"],
    ["the last column is not in it", NPA, [["Name", "Phone"], ["Bo", "666"]], "Bo | 666 | Enter"],
    ["a column taken out: no field for it", NPA, [NPA[0]!, ["Bo", "666", "7"]], "Bo | 7 Enter", undefined, { click: [1] }],
    ["a new column is not typed unasked", NPA, [["Id", "Name", "Phone", "Amount"], ["1", "Bo", "666", "7"]], "Bo | 666 | 7 Enter"],
    ["a new column that was ticked, at the end", NPA, [["Name", "Phone", "Amount", "Note"], ["Bo", "666", "7", "hi"]], "Bo | 666 | 7 | hi Enter", undefined, { click: [3] }],
    ["a new column that was ticked, in between and first", NPA, [["Id", "Name", "Mail", "Phone", "Amount"], ["1", "Bo", "m", "666", "7"]], "1 | Bo | m | 666 | 7 Enter", undefined, { click: [0, 2] }],
    ["names swapped by hand", NPA, [NPA[0]!, ["Bo", "666", "7"]], "Bo | 666 | 7 Enter", undefined, { names: { 0: "Phone", 1: "Name" } }],
  ])("%s", async (_, first, second, expected, a, b) => {
    expect(await typed((await change(await make(first, a), second, b)).flow)).toBe(expected);
  });

  test("a column taken out and put in again is back in its field, and an empty field is filled again", async () => {
    const out = (await change(await make(NPA), null, { click: [1] })).flow;
    expect(await typed(out)).toBe("Ann | 9 Enter");
    expect(await typed((await change(out, null, { click: [1] })).flow)).toBe("Ann | 555 | 9 Enter");
    const empty = (await change(await make(NPA), [["Name", "Amount"], ["Bo", "7"]])).flow;
    const back = await change(empty, [NPA[0]!, ["Cy", "1", "2"]], { click: [1] });
    expect(back.hint).toBe("");
    expect(await typed(back.flow)).toBe("Cy | 1 | 2 Enter");
  });

  test("what changes is said before it is used", async () => {
    const f = await make(NPA);
    expect((await change(f, [["Name", "Amount"], ["Bo", "7"]])).hint).toMatch(/Phone/);
    expect((await change(f, [["Name", "Tel", "Amount"], ["Bo", "6", "7"]])).hint).toMatch(/Phone → Tel/);
    expect((await change(f, [["Name", "Phone", "Amount", "Note"], ["Bo", "6", "7", "x"]])).hint).toMatch(/Note/);
    expect((await change(f, [NPA[0]!, ["Bo", "6", "7"]])).hint).toBe("");
  });

  const step = (o: object) => ({ id: `s${Math.random().toString(36).slice(2)}`, ...o }) as unknown as Step;
  const withSteps = (f: Flow, edit: (body: Step[]) => Step[]): Flow => ({ ...f, steps: f.steps.map((s, i) => (i || s.type !== "forEach" ? s : { ...s, body: edit(s.body) })) });

  test("steps made by hand follow a new name; another loop's column of the same name does not", async () => {
    const own = withSteps(await make(NPA), (b) => [...b.slice(0, 3), step({ type: "setVar", name: "Name", value: "upper(Name)" }), ...b.slice(3)]);
    expect(await typed((await change(own, null, { names: { 0: "Who" } })).flow)).toBe("ANN | 555 | 9 Enter");

    const a = await make(NPA);
    const b = await make([NPA[0]!, ["Zed", "111", "222"]]);
    const second = { ...(b.steps[0] as ForEach), id: "second", list: "rowsB" };
    const two: Flow = { ...a, variables: [...a.variables, { ...b.variables[0]!, name: "rowsB" }], steps: [...a.steps, second] };
    expect(await typed((await change(two, null, { names: { 0: "Who" } })).flow)).toBe("Ann | 555 | 9 Enter Zed | 111 | 222 Enter");
    expect(await typed((await change(two, null, { names: { 0: "Who" } }, 1)).flow)).toBe("Ann | 555 | 9 Enter Zed | 111 | 222 Enter");
  });

  test("a copy of the loop keeps its own table", async () => {
    const a = await make(NPA);
    const copy = JSON.parse(JSON.stringify(a.steps[0]).replace(/"id":"/g, '"id":"c')) as Step;
    const two: Flow = { ...a, steps: [...a.steps, copy] };
    expect(await typed((await change(two, [["Amount", "Name", "Phone"], ["7", "Bo", "5"]], undefined, 1)).flow)).toBe("Ann | 555 | 9 Enter Bo | 5 | 7 Enter");
  });

  test("a second use of a column after Enter is no field of the form", async () => {
    const f = withSteps(await make(NPA), (b) => [...b, step({ type: "type", text: "{{Name}}", perCharDelayMs: 0 }), step({ type: "key", key: "Enter", modifiers: [], action: "press", repeat: 1 })]);
    expect(await typed((await change(f, [["Name", "Phone", "Amount", "Note"], ["Bo", "5", "7", "hi"]], { click: [3] })).flow)).toBe("Bo | 5 | 7 | hi Enter Bo Enter");
  });

  test("texts, secrets and quoted words stay as they are, and what still asks for a missing column is named", async () => {
    const f = withSteps(await make(NPA), (b) => [...b, step({ type: "log", level: "info", message: "Phone: {{ Phone }} {{upper(Phone)}} {{secret:Phone}} {{ Amount > 1 ?Phone:Name }}" }), step({ type: "if", condition: { expr: 'Phone == "Phone"' }, then: [], else: [] })]);
    const body = (x: Flow) => (x.steps[0] as ForEach).body;
    const renamed = (await change(f, null, { names: { 1: "Tel" } })).flow;
    expect(body(renamed).at(-2)).toMatchObject({ message: "Phone: {{ Tel }} {{upper(Tel)}} {{secret:Phone}} {{ Amount > 1 ?Tel:Name }}" });
    expect(body(renamed).at(-1)).toMatchObject({ condition: { expr: 'Tel == "Phone"' } });
    const before = columnsOf(f.steps[0] as ForEach);
    const without = (await change(f, [["Name", "Amount"], ["Bo", "7"]])).flow;
    expect(stillUsed(without, f.steps[0]!.id, before, columnsOf(without.steps[0] as ForEach))).toEqual(["Phone"]);
    const plain = (await change(await make(NPA), [["Name", "Amount"], ["Bo", "7"]])).flow;
    expect(stillUsed(plain, plain.steps[0]!.id, before, columnsOf(plain.steps[0] as ForEach))).toEqual([]);
  });
});
