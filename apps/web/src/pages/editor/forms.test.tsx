/**
 * The editor's forms, driven the way a person does (typing key by key, clicking captions): what they hand up
 * must always be a flow the schema accepts — one refused value stops the whole flow from saving.
 */
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyEasy, createFlow, defaultEasyModel, parseFlow, type Flow, type Step } from "@autoflow/core";
import { EasyEditor } from "./EasyEditor";
import { FlowSettings } from "./FlowSettings";
import { StepForm } from "./StepForm";

vi.mock("../../i18n", async (orig) => {
  const mod = await orig<typeof import("../../i18n")>();
  const t = (key: string) => key;
  return { ...mod, t, useT: () => t };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let flow: Flow;
let changes = 0;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  changes = 0;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const noop = () => undefined;
function mount(start: Flow, Form: (p: { flow: Flow; set: (f: Flow) => void }) => JSX.Element) {
  function Harness() {
    const [f, setF] = useState(start);
    flow = f;
    return <Form flow={f} set={(n) => { changes++; setF(n); }} />;
  }
  act(() => root.render(<MemoryRouter><Harness /></MemoryRouter>));
}
const mountStep = (step: Record<string, unknown>, extra: Partial<Flow> = {}) =>
  mount({ ...createFlow({ name: "t" }), ...extra, steps: [{ id: "s", ...step } as Step] }, ({ flow, set }) => (
    <StepForm step={flow.steps[0]!} flow={flow} issues={[]} onChange={(s: Step) => set({ ...flow, steps: [s] })} onDelete={noop} onCopy={() => undefined} onDuplicate={noop} onClose={noop} onMove={noop} position={{ first: true, last: true }} onWrap={noop} onRun={noop} onFlow={set} onShortcuts={noop} />
  ));
const mountSettings = (f: Partial<Flow>) => mount({ ...createFlow({ name: "t" }), ...f }, ({ flow, set }) => <FlowSettings flow={flow} onChange={set} />);

const step = () => flow.steps[0] as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const field = (caption: string) => [...host.querySelectorAll<HTMLElement>(".field")].find((f) => f.querySelector(":scope > span")?.textContent === caption)!;
const input = (caption: string) => field(caption).querySelector<HTMLInputElement>("input,textarea")!;
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const click = (el: Element) => act(() => (el as HTMLElement).click());
const setValue = (el: HTMLInputElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** Clears the field and types `text`; after every key the flow must still be one that can be saved. */
const type = (el: HTMLInputElement, text: string) => {
  act(() => el.focus());
  for (let i = 0; i <= text.length; i++) {
    setValue(el, text.slice(0, i));
    const r = parseFlow(flow);
    expect(r.ok ? "" : JSON.stringify(r.issues), `after "${text.slice(0, i)}"`).toBe("");
  }
};
const point = { kind: "point", x: 0.5, y: 0.5, space: "normalized" };

describe("step forms", () => {
  test("clicking a caption never presses a button of its group", () => {
    mountStep({ type: "click", target: point, button: "middle", clicks: 1, holdMs: 0, modifiers: [] });
    click(field("editor.button").querySelector("span")!);
    expect(step().button).toBe("middle");
    act(() => root.unmount());
    root = createRoot(host);
    mountStep({ type: "http", method: "POST", url: "https://example.com", headers: {} });
    click(field("editor.method").querySelector("span")!);
    expect(step().method).toBe("POST");
  });

  test("a required variable name survives being cleared and a digit or space in it", () => {
    mountStep({ type: "setVar", name: "count", value: "0" });
    const el = input("editor.varName");
    type(el, "my price");
    expect(step().name).toBe("my_price");
    type(el, "1st");
    expect(el.getAttribute("aria-invalid")).toBe("true");
    type(el, "total");
    expect(step().name).toBe("total");
  });

  test("a colour can be typed, with or without #", () => {
    mountStep({ type: "pixelCheck", at: point, color: "#2ecc71", tolerance: 24, resultVar: "ready" });
    const el = [...host.querySelectorAll<HTMLInputElement>('input:not([type="color"])')].find((i) => i.value === "#2ecc71")!;
    type(el, "ff8800");
    expect(step().color.toLowerCase()).toBe("#ff8800");
  });

  test("header lines the request would refuse stay visible but are not stored", () => {
    mountStep({ type: "http", method: "GET", url: "https://example.com", headers: {} });
    type(input("editor.headers"), "X-Ok: 1\nBad Name: 2");
    expect(step().headers).toEqual({ "X-Ok": "1" });
    expect(input("editor.headers").value).toContain("Bad Name");
  });

  test("a URL is stored only once it is one the step may open", () => {
    mountStep({ type: "openUrl", url: "https://example.com" });
    type(input("URL"), "javascript:alert(1)");
    expect(step().url).not.toMatch(/^javascript/);
    type(input("URL"), "mailto:a@example.com");
    expect(step().url).toBe("mailto:a@example.com");
  });

  test("Move / Resize window start with a rectangle, so what the form shows is what runs", () => {
    mountStep({ type: "window", op: "focus", match: { title: "Notes" } });
    const select = [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "move"))!;
    act(() => {
      select.value = "move";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(step().rect).toBeTruthy();
    expect(parseFlow(flow).ok).toBe(true);
  });

  test("switching between two pixel spaces keeps the coordinates", () => {
    mountStep({ type: "click", target: { kind: "point", x: 1200, y: 400, space: "display", display: "secondary" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] });
    const [active, other] = ["display", "screen"].map((s) => button(`editor.space.${s}`) ?? null);
    if (active && other) click(other);
    else click([...host.querySelectorAll<HTMLButtonElement>(".card button[aria-pressed='false'], .card .seg button")].find((b) => /screen/i.test(b.textContent ?? ""))!);
    expect([step().target.x, step().target.y]).toEqual([1200, 400]);
  });

  test("unpicking the last scene means every scene, not none", () => {
    mountStep({ type: "matchScene", minSimilarity: 0.9, resultVar: "scene", scenes: ["lobby"] }, { scenes: [{ name: "lobby", hash: "ff00ff00ff00ff00", region: { x: 0, y: 0, w: 1, h: 1 } }] as Flow["scenes"] });
    click(button("lobby"));
    expect(step().scenes).toBeUndefined();
    expect(parseFlow(flow).ok).toBe(true);
  });

  test("retry count and delay are two separate fields", () => {
    mountStep({ type: "log", message: "x", level: "info", onError: { strategy: "retry", retries: 3, backoffMs: 1500, backoff: "fixed" } });
    expect(field("editor.backoff")).toBeTruthy();
    expect(field("editor.backoff").contains(host.querySelector('[aria-label="editor.retries"]'))).toBe(false);
  });
});

describe("flow settings", () => {
  test("latitude and longitude can be typed, minus and decimals included", () => {
    mountSettings({ trigger: { type: "location", lat: 37.5, lng: 127, radiusM: 300, on: "enter" } as Flow["trigger"] });
    const nums = [...host.querySelectorAll<HTMLInputElement>("input")].filter((i) => i.value === "37.5");
    type(nums[0]!, "-33.86");
    expect((flow.trigger as { lat: number }).lat).toBe(-33.86);
  });

  test("a new variable never takes a name that is in use", () => {
    mountSettings({ variables: [{ name: "a", type: "string" }, { name: "var3", type: "string" }] as Flow["variables"] });
    click([...host.querySelectorAll("button")].find((b) => b.textContent?.includes("editor.addVariable") || b.getAttribute("aria-label") === "editor.addVariable")!);
    expect(new Set(flow.variables.map((v) => v.name)).size).toBe(3);
  });

  test("a schedule is a time and weekdays, stored as a cron line", () => {
    mountSettings({ trigger: { type: "schedule", cron: "0 9 * * *" } as Flow["trigger"] });
    const cron = () => (flow.trigger as { cron?: string }).cron;
    click(button("trigger.schedule.weekdays"));
    expect(cron()).toBe("0 9 * * 1-5");
    setValue(input("trigger.schedule.at"), "18:30");
    expect(cron()).toBe("30 18 * * 1-5");
    const days = () => [...host.querySelectorAll<HTMLButtonElement>(".weekdays button")];
    expect(days().filter((d) => d.getAttribute("aria-pressed") === "true")).toHaveLength(5);
    for (const d of days()) if (d.getAttribute("aria-pressed") === "true") click(d);
    expect(cron(), "never without a day").toMatch(/^30 18 \* \* [1-5]$/);
    click(button("cron"));
    setValue(input("cron"), "*/5 8-18 * * *");
    expect(button("cron").getAttribute("aria-pressed")).toBe("true");
    click(button("trigger.schedule.every"));
    expect(flow.trigger).toMatchObject({ type: "schedule", everyMs: 3_600_000 });
    expect(cron()).toBeUndefined();
    click(button("trigger.schedule.time"));
    expect(flow.trigger).toMatchObject({ cron: "0 9 * * *" });
    expect(flow.trigger).not.toHaveProperty("everyMs");
  });

  test("an interval keeps its unit, and a window its dates", () => {
    mountSettings({ trigger: { type: "schedule", everyMs: 7_200_000, startAt: "2026-06-02T00:00:00.000Z" } as Flow["trigger"] });
    expect(input("editor.every").value).toBe("2");
    const unit = field("editor.every").querySelector("select")!;
    expect(unit.value).toBe("hours");
    act(() => { unit.value = "days"; unit.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(flow.trigger).toMatchObject({ everyMs: 172_800_000, startAt: "2026-06-02T00:00:00.000Z" });
  });

  test("an active-until before active-from is pointed out", () => {
    mountSettings({ trigger: { type: "schedule", everyMinutes: 60, startAt: "2026-06-02T00:00:00.000Z", endAt: "2026-06-01T00:00:00.000Z" } as Flow["trigger"] });
    expect(host.textContent).toContain("editor.scheduleWindowEmpty");
  });
});

describe("Easy editor", () => {
  test("pressing the repeat option that is already on keeps its number", () => {
    const f = createFlow({ name: "t", mode: "easy" });
    mount(applyEasy(f, { ...defaultEasyModel("click"), repeat: { mode: "count", count: 42 } }), ({ flow, set }) => <EasyEditor flow={flow} onChange={set} />);
    click(button("easy.repeat.count"));
    expect(changes).toBe(0);
    expect(JSON.stringify(flow.steps)).toContain('"count":42');
  });
});

test("a table pasted into a for-each step brings its rows and names the cells", async () => {
  mountStep({ type: "forEach", list: "range(3)", itemVar: "item", body: [] });
  click(button("editor.table.paste"));
  const area = document.querySelector<HTMLInputElement>(".modal textarea")!;
  await act(async () => setValue(area, "Name\tPrice\nPen\t1200\nInk, blue\t900"));
  const dialog = document.querySelector(".modal")!;
  expect(dialog.textContent).toContain("table.rows");
  click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "table.insert")!);
  expect(flow.variables).toEqual([{ name: "rows", type: "list", initial: ["Pen\t1200", "Ink, blue\t900"] }]);
  expect(step()).toMatchObject({ list: "rows", itemVar: "item", body: [{ type: "setVar", name: "Name", value: 'split(item, "\\t")[0]' }, { type: "setVar", name: "Price" }] });
  expect(changes).toBe(1);
  expect(button("editor.table.edit")).toBeTruthy();
});

test("the picture of a click goes when the click is moved", () => {
  const look = { png: "iVBORw0KGgo=", dx: 1, dy: 2, onMiss: "point" };
  mountStep({ type: "click", target: { kind: "point", x: 10, y: 20, space: "screen" }, button: "left", clicks: 1, holdMs: 0, modifiers: [], look });
  expect(host.querySelector("img.look")).toBeTruthy();
  setValue(input("x"), "300");
  expect(step().look).toBeUndefined();
  expect(host.querySelector("img.look")).toBeNull();
});

describe("easy editor: point board", () => {
  test("a tap adds a point; a finger scrolling over the board and a point dropped at the edge do not", () => {
    const f = createFlow({ name: "E", id: "f_board" });
    mount(applyEasy(f, defaultEasyModel("click")), ({ flow, set }) => <EasyEditor flow={flow} onChange={set} />);
    const board = document.querySelector<HTMLElement>(".point-board")!;
    const dots = () => document.querySelectorAll(".point-dot").length;
    const at = { bubbles: true, clientX: 5, clientY: 5 };
    // Scrolling: pressed, then taken over by the browser. No click follows.
    act(() => void board.dispatchEvent(new MouseEvent("pointerdown", at)));
    act(() => void board.dispatchEvent(new MouseEvent("pointercancel", at)));
    expect(dots()).toBe(1);
    // A drag of the point that ends over the board: the click lands on the board.
    act(() => void document.querySelector(".point-dot")!.dispatchEvent(new MouseEvent("pointerdown", at)));
    act(() => void window.dispatchEvent(new MouseEvent("pointerup", at)));
    act(() => board.click());
    expect(dots()).toBe(1);
    // The point in the middle that nobody chose moves to the first place chosen; the next one is added.
    act(() => void board.dispatchEvent(new MouseEvent("pointerdown", at)));
    act(() => board.click());
    expect(dots()).toBe(1);
    act(() => void board.dispatchEvent(new MouseEvent("pointerdown", at)));
    act(() => board.click());
    expect(dots()).toBe(2);
  });
});
