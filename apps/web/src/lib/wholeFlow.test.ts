import { describe, expect, test } from "vitest";
import { lintFlow, createFlow, type Step } from "@autoflow/core";
import { STEP_BY_TYPE, changeSpeed, hasJumps, placeBeside, moveStep, repeatAll, repeatLimits, repeatOf, roughTime, siblingRange, stepMatches, unwrapStep, wrapSteps } from "./steps";
import { renameVariable } from "./table";

const wait = (id: string, ms = 100): Step => ({ id, type: "wait", ms, jitterMs: 0 });
const loop = (id: string, body: Step[]): Step => ({ id, type: "loop", mode: "count", count: 3, body });
const ids = (l: Step[]): unknown[] => l.map((s) => (s.type === "loop" || s.type === "group" ? [s.id, ids(s.body)] : s.id));
const open = () => false;

describe("the whole flow", () => {
  test("repeats, changes the number and stops repeating, with the same steps", () => {
    const steps = [wait("a"), wait("b")];
    const ten = repeatAll(steps, { mode: "count", count: 10 });
    expect(repeatOf(ten)).toEqual({ mode: "count", count: 10 });
    const more = repeatAll(ten, { mode: "forever" });
    expect(more).toHaveLength(1);
    expect(more[0]!.id).toBe(ten[0]!.id);
    expect(repeatAll(more, { mode: "once" })).toEqual(steps);
    expect(repeatAll(steps, { mode: "once" })).toBe(steps);
    expect(lintFlow(createFlow({ name: "x", steps: ten })).filter((l) => l.severity === "error")).toEqual([]);
  });
  test("a repeat with a counter of its own is a step like any other", () => {
    expect(repeatOf([{ ...loop("l", [wait("a")]), indexVar: "i" } as Step])).toEqual({ mode: "once" });
  });
  test("the limits let it finish and are never lowered", () => {
    const f = createFlow({ name: "x" });
    const l = repeatLimits(f.limits, repeatAll([wait("a", 60_000)], { mode: "count", count: 100 }));
    expect(l.maxDurationMs).toBeGreaterThan(100 * 60_000);
    expect(repeatLimits({ ...f.limits, maxDurationMs: 7 * 86_400_000 }, repeatAll([wait("a")], { mode: "count", count: 2 })).maxDurationMs).toBe(7 * 86_400_000);
  });
  test("jumps are found, also inside", () => {
    expect(hasJumps([loop("l", [{ ...wait("a"), onError: { strategy: "goto", gotoStepId: "b" } } as Step])])).toBe(true);
    expect(hasJumps([wait("a")])).toBe(false);
  });
  test("faster: waits and drags, not time limits", () => {
    const s = [loop("l", [wait("a", 1000), { id: "d", type: "drag", from: { kind: "current" }, to: { kind: "current" }, durationMs: 300, button: "left" } as Step, { id: "w", type: "waitFor", condition: { expr: "true" }, pollMs: 250, timeoutMs: 10_000 }])];
    const [l] = changeSpeed(s, 2) as [Extract<Step, { type: "loop" }>];
    expect(l.body.map((x) => ("ms" in x ? x.ms : "durationMs" in x ? x.durationMs : "timeoutMs" in x ? x.timeoutMs : 0))).toEqual([500, 150, 10_000]);
    expect(roughTime(s)).toBe(3900);
  });
});

describe("several steps, in and out", () => {
  const tree = () => [wait("a"), loop("l", [wait("x"), wait("y")]), wait("b"), wait("c")];
  test("a range only among siblings", () => {
    expect(siblingRange(tree(), "c", "l")).toEqual(["l", "b", "c"]);
    expect(siblingRange(tree(), "a", "x")).toEqual(["x"]);
  });
  test("wrap and unwrap are opposites", () => {
    const r = wrapSteps(tree(), ["l", "b", "c"], "group");
    expect(ids(r.steps)).toEqual(["a", [r.wrapperId, [["l", ["x", "y"]], "b", "c"]]]);
    expect(ids(unwrapStep(r.steps, r.wrapperId!))).toEqual(ids(tree()));
  });
  test("jumps follow a wrapped and an unwrapped step", () => {
    const root = [{ ...wait("a"), onError: { strategy: "goto", gotoStepId: "c" } } as Step, wait("b"), wait("c")];
    const r = wrapSteps(root, ["b", "c"], "group");
    expect(r.steps[0]!.onError!.gotoStepId).toBe(r.wrapperId);
    expect(unwrapStep(r.steps, r.wrapperId!)[0]!.onError!.gotoStepId).toBe("b");
  });
  test("moving goes into an open container and out at its edge, past a closed one", () => {
    let t = tree();
    const down = (id: string, closed = open as (s: Step) => boolean) => (t = moveStep(t, id, placeBeside(t, id, 1, closed)!));
    down("a");
    expect(ids(t)).toEqual([["l", ["a", "x", "y"]], "b", "c"]);
    down("a"); down("a"); down("a");
    expect(ids(t)).toEqual([["l", ["x", "y"]], "a", "b", "c"]);
    t = tree();
    down("a", () => true);
    expect(ids(t)).toEqual([["l", ["x", "y"]], "a", "b", "c"]);
    expect(placeBeside(t, "c", 1, open)).toBeNull();
    const branch: Step[] = [{ id: "i", type: "if", condition: { expr: "true" }, then: [wait("p")], else: [] }];
    expect(placeBeside(branch, "p", 1, open)).toEqual({ parentId: "i", slot: "else", index: 0 });
  });
});

test("steps are found by everyday words, in any order", () => {
  const found = (q: string, type: "key" | "findImage" | "http" | "notify") => stepMatches(STEP_BY_TYPE[type], q, [type]);
  expect(found("hold key", "key")).toBe(true);
  expect(found("wait for image", "findImage")).toBe(true);
  expect(found("json", "http")).toBe(true);
  expect(found("sound", "notify")).toBe(true);
  expect(found("excel", "notify")).toBe(false);
  expect(found("", "notify")).toBe(true);
});

test("a renamed variable is renamed where it is used", () => {
  const steps: Step[] = [{ id: "s", type: "setVar", name: "who", value: "who + 1" }, { id: "t", type: "type", text: "who {{who}} {{ whole }}", perCharDelayMs: 0 }];
  expect(renameVariable(steps, "who", "person")).toMatchObject([{ name: "person", value: "person + 1" }, { text: "who {{person}} {{ whole }}" }]);
});

test("a renamed variable is renamed in a clipboard step, too", () => {
  const steps: Step[] = [{ id: "c", type: "clipboard", op: "get", var: "clip" }, { id: "t", type: "type", text: "{{clip}}", perCharDelayMs: 0 }];
  expect(renameVariable(steps, "clip", "copied")).toMatchObject([{ var: "copied" }, { text: "{{copied}}" }]);
});

test("the limits know rows, typing and what one pass was allowed", () => {
  const f = createFlow({ name: "x" });
  const rows: Step = { id: "f", type: "forEach", list: "range(200)", itemVar: "i", body: [wait("w", 1000)] };
  expect(repeatLimits(f.limits, repeatAll([rows], { mode: "count", count: 10 })).maxDurationMs).toBeGreaterThan(2_000_000);
  expect(roughTime([{ ...rows, list: "people" } as Step], [{ name: "people", type: "list", initial: ["a", "b", "c"] }])).toBe(3000);
  const typing: Step = { id: "t", type: "type", text: "x".repeat(500), perCharDelayMs: 50 };
  expect(repeatLimits(f.limits, repeatAll([typing], { mode: "count", count: 100 })).maxDurationMs).toBeGreaterThan(2_500_000);
  // A step that waits for something: each pass gets what one had.
  expect(repeatLimits(f.limits, repeatAll([wait("w")], { mode: "count", count: 10 }), [], 600_000).maxDurationMs).toBe(6_000_000);
});

test("a calculated place follows a renamed variable", () => {
  const steps = [{ id: "a", type: "click", target: { kind: "calc", x: "posX + 5", y: "posY", space: "screen" } }, { id: "b", type: "click", target: { kind: "point", x: 1, y: 2, space: "screen" } }] as never;
  expect(renameVariable(steps, "posX", "left")).toMatchObject([{ target: { x: "left + 5", y: "posY" } }, { target: { x: 1, y: 2 } }]);
});
