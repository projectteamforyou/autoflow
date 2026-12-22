import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useGrowingList } from "./growingList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
let reach: (() => void) | undefined;
beforeEach(() => {
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
function List({ n, k }: { n: number; k: string }) {
  const { shown, sentinel } = useGrowingList(Array.from({ length: n }, (_, i) => i), k);
  return <><ul>{shown.map((i) => <li key={i} />)}</ul><i ref={sentinel} /></>;
}
const show = (n: number, k: string) => act(() => root.render(<List n={n} k={k} />));
const rows = () => host.querySelectorAll("li").length;

test("grows at the end of the list, keeps its length on an edit and starts again for a new search", () => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (e: { isIntersecting: boolean }[]) => void) { reach = () => cb([{ isIntersecting: true }]); }
    observe() {}
    disconnect() { reach = undefined; }
  });
  show(150, "a");
  expect(rows()).toBe(60);
  act(() => reach!());
  expect(rows()).toBe(120);
  show(149, "a");
  expect(rows()).toBe(120);
  act(() => reach!());
  expect(rows()).toBe(149);
  expect(reach).toBeUndefined();
  show(149, "b");
  expect(rows()).toBe(60);
});

test("everything is shown where the browser cannot report scrolling", () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  show(150, "a");
  expect(rows()).toBe(150);
});
