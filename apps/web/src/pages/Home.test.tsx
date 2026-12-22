/** Flow card on Home and in the Library. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, test } from "vitest";
import { createFlow } from "@autoflow/core";
import { useStore } from "../lib/store";
import { FlowCard } from "./Home";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function star(favorite: boolean): { pressed: string | null; cls: string } {
  const host = document.createElement("div");
  const root = createRoot(host);
  useStore.setState({ flows: [{ ...createFlow({ id: "f_1", name: "A" }), favorite }] });
  act(() => root.render(<MemoryRouter><FlowCard id="f_1" /></MemoryRouter>));
  const b = host.querySelector('button[aria-label="Toggle favorite"]')!;
  const r = { pressed: b.getAttribute("aria-pressed"), cls: b.querySelector("svg")!.getAttribute("class") ?? "" };
  act(() => root.unmount());
  return r;
}

test("the star of a favourite is drawn (not in the transparent gradient text colour) and says it is on", () => {
  expect(star(true)).toEqual({ pressed: "true", cls: expect.stringContaining("icon-on filled") });
  expect(star(true).cls).not.toContain("gradient-text");
  expect(star(false)).toEqual({ pressed: "false", cls: expect.not.stringContaining("icon-on") });
});
