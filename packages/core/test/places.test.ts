import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkExpr, compatibility, createVirtualClock, describeTarget, displayRefs, evalExpr, FlowRun, lintFlow, parseFlow, renderEn, sanitizeForSharing, SandboxBackend, usesScreenCoordinates,
  type Flow, type InputAction, type RunEvent, type Target, type Value,
} from "../src/index.js";

const T = "2026-10-19T00:00:00.000Z";
const mk = (steps: unknown[], extra: object = {}): Flow => {
  const r = parseFlow({ schemaVersion: "1.0", id: "f", name: "t", createdAt: T, updatedAt: T, steps, ...extra });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.flow;
};
const click = (target: object, extra: object = {}) => ({ id: "c", type: "click", target, ...extra });
const near = (dx: number, dy: number, extra: object = {}) => ({ kind: "near", ref: "a", dx, dy, ...extra });

describe("json(), extract() and the window functions", () => {
  type Text = string | { $repeat: [string, number] } | Text[];
  const fx = JSON.parse(readFileSync(new URL("../fixtures/engine/functions.json", import.meta.url), "utf8")) as {
    windows: Record<"active" | "open", string[]>;
    big: Text;
    cases: { expr: string; t?: Text; p?: Text; expect: { value?: unknown; error?: string; depth?: number; len?: number } }[];
  };
  const text = (v: Text | undefined): string => (v === undefined ? "" : Array.isArray(v) ? v.map(text).join("") : typeof v === "object" ? v.$repeat[0].repeat(v.$repeat[1]) : v);
  const depth = (v: Value): number => (Array.isArray(v) ? 1 + Math.max(0, ...v.map(depth)) : 0);
  it("answer as written down in the shared fixture", () => {
    expect(fx.cases.length).toBeGreaterThan(150);
    for (const c of fx.cases) {
      const env = { vars: { t: text(c.t), p: text(c.p), big: text(fx.big) }, window: (q: string, active: boolean) => fx.windows[active ? "active" : "open"].includes(q) };
      let got: unknown;
      try {
        const v = evalExpr(c.expr, env);
        got = c.expect.depth ? { depth: depth(v) } : c.expect.len ? { len: String(v).length } : { value: v };
      } catch (e) {
        got = { error: (e as Error).message };
      }
      expect(got, JSON.stringify(c).slice(0, 200)).toEqual(c.expect);
    }
  });
  it("ask no window without a run", () => {
    expect(checkExpr('windowOpen("a") && windowActive("b")')).toBeNull();
    expect(() => evalExpr('windowOpen("a")', { vars: {} })).toThrow("windowOpen() only works while a flow runs");
  });
  it("matches() still answers as before what extract() reads differently", () => {
    expect(evalExpr('matches("aaa", "^a+?$")', { vars: {} })).toBe(true);
    expect(evalExpr('extract("aaa", "a+?")', { vars: {} })).toBe("a");
  });
});

/** A sandbox that finds the picture, 100 px further to the right each time. */
class Finder extends SandboxBackend {
  finds: InputAction[] = [];
  onFind?: () => void;
  override async perform(a: InputAction, signal: AbortSignal): Promise<Value | void> {
    if (a.type !== "findImage") return super.perform(a, signal);
    this.finds.push(a);
    this.onFind?.();
    return [this.finds.length * 100, 5];
  }
}
const run = async (flow: Flow, backend: SandboxBackend) => {
  const events: RunEvent[] = [];
  const r = new FlowRun(flow, backend, { skipCountdown: true, clock: createVirtualClock(0), random: () => 0, onEvent: (e) => events.push(e) });
  return { r, events, done: r.start() };
};

describe("places beside a picture and calculated places in a run", () => {
  it("a pause while the picture is looked for holds the click, and it is looked for again", async () => {
    const b = new Finder({ platform: "windows" });
    const { r, done } = await run(mk([click(near(7, -1))]), b);
    b.onFind = () => {
      if (b.finds.length === 1) r.pause();
    };
    await new Promise((ok) => setTimeout(ok, 30));
    expect(r.currentState).toBe("paused");
    expect(b.effects).toEqual([]);
    r.resume();
    expect((await done).status).toBe("completed");
    expect(b.finds).toHaveLength(2);
    expect(b.effects.map((e) => e.points)).toEqual([[{ x: 207, y: 4 }]]);
  });
  it("whoever takes the mouse while the picture is looked for keeps it (Stage)", async () => {
    const b = new Finder({ platform: "windows" });
    const { r, events, done } = await run(mk([{ ...click({ kind: "point", x: 10, y: 10 }), id: "first" }, click(near(0, 0))], { stage: { display: "primary" } }), b);
    b.onFind = () => {
      if (b.finds.length === 1) b.pointer = { x: 700, y: 700 };
    };
    await new Promise((ok) => setTimeout(ok, 30));
    expect(r.currentState).toBe("paused");
    expect(events.some((e) => e.type === "log" && e.message.startsWith("takeover:"))).toBe(true);
    expect(b.effects).toHaveLength(1);
    r.resume();
    expect((await done).status).toBe("completed");
    expect(b.effects[1]!.points).toEqual([{ x: 200, y: 5 }]);
  });
  it("runs calculated places on the Practice Canvas, which knows no pictures", async () => {
    const calc = mk([click({ kind: "calc", x: "10 * 4", y: '"7"' })]);
    const b = new SandboxBackend();
    expect((await (await run(calc, b)).done).status).toBe("completed");
    expect(b.effects[0]!.points).toEqual([{ x: 40, y: 7 }]);
    const r = await (await run(mk([click(near(1, 1))]), new SandboxBackend())).done;
    expect(r.error?.category).toBe("unsupported");
  });
  it("says once that there are no windows on the Practice Canvas, and answers yes", async () => {
    const { events, done } = await run(mk([{ id: "l", type: "loop", mode: "count", count: 3, body: [{ id: "x", type: "log", message: '{{windowOpen("x") && windowActive("y")}}' }] }]), new SandboxBackend());
    await done;
    expect(events.flatMap((e) => (e.type === "log" ? [e.message] : []))).toEqual([expect.stringContaining("no real windows"), "true", "true", "true"]);
  });
});

describe("what the rest of the app knows about the new targets", () => {
  it("shared flows carry no picture, and the check says that one is missing", () => {
    const f = mk([click(near(1, 2)), { id: "d", type: "drag", from: near(1, 2), to: near(3, 4) }, { id: "s", type: "scroll", target: near(0, 0) }]);
    expect(lintFlow(f).filter((i) => i.key === "lint.imageMissing")).toEqual([]);
    const shared = sanitizeForSharing(f);
    expect(JSON.stringify(shared.steps)).not.toContain('"ref":"a"');
    expect(lintFlow(shared).filter((i) => i.key === "lint.imageMissing").map((i) => i.stepId)).toEqual(["c", "d", "s"]);
  });
  it("checks the expressions of a calculated place like any other", () => {
    const issues = lintFlow(mk([{ id: "d", type: "drag", from: { kind: "calc", x: "found[0] + 1", y: "2 +" }, to: { kind: "calc", x: "1", y: "1" } }]));
    expect(issues.map((i) => [i.stepId, i.key, i.params?.name])).toEqual([
      ["d", "lint.unknownVar", "found"],
      ["d", "lint.badExpr", undefined],
    ]);
  });
  it("counts their displays and screen positions like those of points and pictures", () => {
    const f = mk([click({ kind: "calc", x: "1", y: "1", space: "display", display: "B" }), { ...click(near(1, 1, { display: { index: 2 } })), id: "n" }]);
    expect(displayRefs(f)).toEqual(["B", { index: 2 }]);
    expect(usesScreenCoordinates(f.steps)).toBe(false);
    expect(usesScreenCoordinates(mk([click({ kind: "calc", x: "1", y: "1" })]).steps)).toBe(true);
  });
  it("says beforehand where the window functions cannot answer", () => {
    const steps = mk([
      { id: "a", type: "waitFor", condition: { expr: 'windowOpen("x")' } },
      { id: "b", type: "http", url: 'https://x.dev/', headers: { h: '{{windowOpen("x")}}' } },
      { id: "c", type: "setVar", name: "v", value: 'windowActive("x")' },
      { id: "d", type: "log", message: 'windowOpen("x") {{"windowOpen(1)"}} {{secret:windowOpen(1)}}' },
    ]).steps;
    const notes = (p: "android" | "web" | "windows") => compatibility(steps, p).map((i) => `${i.stepId} ${i.noteKey}`);
    expect(notes("android")).toEqual(["a cap.windowOpen.android", "b cap.windowOpen.android"]);
    expect(notes("web")).toEqual(["a cap.sandbox", "b cap.http.web", "c cap.sandbox"]);
    expect(notes("windows")).toEqual([]);
    const lint = (targets: string[]) => lintFlow(mk(steps, { targets })).filter((i) => i.key === "lint.windowOpenAndroid").map((i) => `${i.severity} ${i.stepId}`);
    expect(lint(["windows", "android"])).toEqual(["info a", "info b"]);
    expect(lint(["windows"])).toEqual([]);
  });
  it("explains them without minus signs", () => {
    const say = (t: object) => renderEn(describeTarget((mk([click(t)]).steps[0] as { target: Target }).target));
    expect(say(near(40, -12))).toBe("the place 40 px to the right and 12 px up from the middle of the image “a”");
    expect(say(near(-3, 0))).toBe("the place 3 px to the left from the middle of the image “a”");
    expect(say(near(0, 8))).toBe("the place 8 px down from the middle of the image “a”");
    expect(say(near(0, 0))).toBe("the image “a”");
    expect(say({ kind: "calc", x: "found[0] + 1", y: "y" })).toBe("the calculated place (found[0] + 1, y)");
  });
});
