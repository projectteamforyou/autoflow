/** The gesture pad records strokes with the shared recognizer, a click is not a gesture, and conflicts are shown. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";
import { createFlow, type Trigger } from "@autoflow/core";
import { GestureEditor } from "./GestureEditor";
import { useStore } from "../../lib/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type G = Extract<Trigger, { type: "gesture" }>;

function pointer(el: Element, type: string, x: number, y: number) {
  // jsdom has no PointerEvent: a MouseEvent with the pointer type names reaches React's handlers.
  const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 2, buttons: 2 });
  Object.defineProperty(e, "pointerId", { value: 1 });
  el.dispatchEvent(e);
}

function draw(el: Element, pts: Array<[number, number]>) {
  act(() => pointer(el, "pointerdown", pts[0]![0], pts[0]![1]));
  for (const [x, y] of pts.slice(1)) act(() => pointer(el, "pointermove", x, y));
  const last = pts[pts.length - 1]!;
  act(() => pointer(el, "pointerup", last[0], last[1]));
}

function line(from: [number, number], dx: number, dy: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i <= 20; i++) out.push([from[0] + (dx * i) / 20, from[1] + (dy * i) / 20]);
  return out;
}

test("drawing records strokes; a click does not", () => {
  const trigger: G = { type: "gesture", button: "right", modifiers: [], directions: ["up"], diagonals: false, scope: "global" };
  const flow = createFlow({ name: "g", trigger });
  let current = trigger;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(() => root.render(<MemoryRouter><GestureEditor flow={{ ...flow, trigger: current }} trigger={current} onChange={(t) => { current = t; render(); }} /></MemoryRouter>));
  render();
  const pad = host.querySelector(".gesture-pad")!;
  draw(pad, [[50, 20], ...line([50, 20], 0, 100), ...line([50, 120], 100, 0)]);
  expect(current.directions).toEqual(["down", "right"]);
  expect(host.querySelector(".gesture-arrows")!.textContent).toBe("↓→");
  draw(pad, [[10, 10], [14, 12]]);
  expect(current.directions).toEqual(["down", "right"]);
  expect(host.querySelector("[role=status]")!.className).toContain("err-text");
  act(() => root.unmount());
  host.remove();
});

test("the same gesture on another armed flow is flagged", async () => {
  await useStore.getState().init();
  const trigger: G = { type: "gesture", button: "right", modifiers: [], directions: ["left"], diagonals: false, scope: "global" };
  await useStore.getState().saveFlow(createFlow({ name: "Back", trigger }));
  const flow = createFlow({ name: "Mine", trigger });
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><GestureEditor flow={flow} trigger={trigger} onChange={() => undefined} /></MemoryRouter>));
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Back");
  act(() => root.unmount());
});
