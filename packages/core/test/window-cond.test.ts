import { expect, test } from "vitest";
import { joinWindow, splitWindow, type WindowCond } from "../src/window-cond.js";

test.each<[WindowCond, string]>([
  [{ how: "active", match: "notepad" }, "true"],
  [{ how: "open", not: true, match: 'Say "hi" \\ C:\\x' }, "count < 3 || done"],
  [{ how: "open", match: "메모장" }, '(a) || (b == ")")'],
  [{ how: "active", match: "" }, "contains(x, \"(\")"],
])("comes back as it was %#", (w, rest) => {
  expect(splitWindow(joinWindow(w, rest))).toEqual({ window: w, rest });
});

test("what a person wrote otherwise stays one expression", () => {
  for (const e of ["count < 3", 'windowActive("a") || x', 'windowActive("a") && b || c', 'windowActive("a") && (b) || (c)', "windowActive(name)", 'x && windowActive("a")', ""]) expect(splitWindow(e)).toEqual({ rest: e });
  expect(joinWindow(undefined, "a")).toBe("a");
});
