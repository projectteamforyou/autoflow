import { describe, expect, test } from "vitest";
import { SWIPES, applyEasy, createFlow, defaultEasyModel, lintFlow, parseFlow, toEasy, type EasyModel } from "../src/index.js";

const round = (m: EasyModel) => {
  const f = applyEasy(createFlow({ name: "x" }), m);
  const p = parseFlow(JSON.parse(JSON.stringify(f)));
  expect(p.ok && p.flow.steps).toEqual(f.steps);
  expect(lintFlow(f).filter((l) => l.severity === "error")).toEqual([]);
  return { f, back: toEasy(f) };
};

describe("Easy: another wait after some places", () => {
  const at = (x: number, waitMs?: number) => ({ x, y: 0.5, button: "left" as const, clicks: 1 as const, holdMs: 0, ...(waitMs !== undefined ? { waitMs } : {}) });
  test.each([[[at(0.1, 5000), at(0.2)]], [[at(0.1), at(0.2, 5000)]], [[at(0.1), at(0.2, 40), at(0.3)]], [[at(0.1), at(0.2)]]])("comes back %#", (points) => {
    const { f, back } = round({ ...defaultEasyModel("click"), kind: "multiClick", points });
    expect(back).toMatchObject({ kind: "multiClick", intervalMs: 250 });
    expect(back!.points).toEqual(points);
    expect(applyEasy(f, back!).steps).toMatchObject(JSON.parse(JSON.stringify(f.steps, (k, v) => (k === "id" ? undefined : v))));
  });
  test("the limits count the longer waits", () => {
    const { f } = round({ ...defaultEasyModel("click"), kind: "multiClick", points: [at(0.1, 60_000), at(0.2)], repeat: { mode: "count", count: 100 } });
    expect(f.limits.maxDurationMs).toBeGreaterThan(100 * 60_000);
  });
});

describe("Easy: swipes and held keys", () => {
  test("a swipe comes back as it was", () => {
    const m = { ...defaultEasyModel("swipe"), swipe: { from: { ...SWIPES.left.from }, to: { ...SWIPES.left.to }, ms: 450 } };
    const { f, back } = round(m);
    expect(back).toMatchObject({ kind: "swipe", swipe: m.swipe, intervalMs: 2000 });
    expect((f.steps[0] as { body: { type: string }[] }).body.map((s) => s.type)).toEqual(["drag", "wait"]);
  });
  test("held and pressed keys mix", () => {
    const keys = [{ key: "W", modifiers: [], holdMs: 1500 }, { key: "Space", modifiers: [] }, { key: "A", modifiers: ["shift" as const], holdMs: 20 }];
    const { f, back } = round({ ...defaultEasyModel("keys"), keys });
    expect(back).toMatchObject({ kind: "keys", keys });
    expect((f.steps[0] as { body: { type: string }[] }).body).toHaveLength(10);
  });
  test("a key that stays down is not Easy", () => {
    const { f } = round({ ...defaultEasyModel("keys"), keys: [{ key: "W", modifiers: [], holdMs: 100 }] });
    (f.steps[0] as { body: unknown[] }).body.splice(2, 1);
    expect(toEasy(f)).toBeNull();
  });
});

test("the interval that was just set stays the interval", () => {
  const at = (x: number, waitMs?: number) => ({ x, y: 0.5, button: "left" as const, clicks: 1 as const, holdMs: 0, ...(waitMs ? { waitMs } : {}) });
  const f = applyEasy(createFlow({ name: "x" }), { ...defaultEasyModel("click"), kind: "multiClick", intervalMs: 80_000, points: [at(0.1), at(0.2, 5000)] });
  expect(toEasy(f, 80_000)).toMatchObject({ intervalMs: 80_000, points: [{ x: 0.1 }, { x: 0.2, waitMs: 5000 }] });
  expect(toEasy(f, 80_000)!.points[0]!.waitMs).toBeUndefined();
});
