import { expect, test } from "vitest";
import { FlowRun, SandboxBackend, createFlow, createVirtualClock } from "@autoflow/core";
import { parseListInitial, retypeVariable, showListInitial } from "./variables";

test("a list typed in Flow settings is stored as a list, so forEach visits each item", async () => {
  const initial = parseListInitial("red, green ,, blue");
  expect(initial).toEqual(["red", "green", "blue"]);
  expect(showListInitial(initial)).toBe("red, green, blue");
  const flow = createFlow({
    name: "colors",
    variables: [{ name: "colors", type: "list", initial }, { name: "n", type: "number", initial: 0 }],
    steps: [{ id: "fe", type: "forEach", list: "colors", itemVar: "c", body: [{ id: "inc", type: "setVar", name: "n", value: "n + 1" }] }],
  });
  const r = await new FlowRun(flow, new SandboxBackend(), { skipCountdown: true, clock: createVirtualClock() }).start();
  expect(r.vars.n).toBe(3);
});

test("changing a variable's type keeps only values the new type can hold", () => {
  expect(retypeVariable({ name: "v", type: "string", initial: "abc" }, "number")).toEqual({ name: "v", type: "number" });
  expect(retypeVariable({ name: "v", type: "string", initial: " 5 " }, "number")).toEqual({ name: "v", type: "number", initial: 5 });
  expect(retypeVariable({ name: "v", type: "string", initial: "true" }, "boolean")).toEqual({ name: "v", type: "boolean", initial: true });
  expect(retypeVariable({ name: "v", type: "string", initial: "maybe" }, "boolean")).toEqual({ name: "v", type: "boolean" });
  expect(retypeVariable({ name: "v", type: "string", initial: "a, b" }, "list")).toEqual({ name: "v", type: "list", initial: ["a", "b"] });
  expect(retypeVariable({ name: "v", type: "list", initial: ["a", "b"] }, "string")).toEqual({ name: "v", type: "string", initial: "a, b" });
  expect(retypeVariable({ name: "v", type: "number", prompt: "How many?" }, "string")).toEqual({ name: "v", type: "string", prompt: "How many?" });
});
