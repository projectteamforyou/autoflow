import { describe, expect, it } from "vitest";
import { gestureConflicts, gestureMatches, parseFlow, recognizeGesture, recordedDirections, type Flow } from "../src/index.js";

/** Points every 3 px along straight legs. Mirrored in crates/engine/src/gesture.rs (tests). */
function path(start: [number, number], legs: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [start];
  let [x, y] = start;
  for (const [dx, dy] of legs) {
    const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 3));
    for (let i = 1; i <= n; i++) out.push([x + (dx * i) / n, y + (dy * i) / n]);
    x += dx;
    y += dy;
  }
  return out;
}

describe("gesture recognition", () => {
  it("treats a small wobble as a click", () => {
    const r = recognizeGesture(path([500, 500], [[6, 3], [-4, 5]]));
    expect(r.started).toBe(false);
    expect(r.four).toEqual([]);
  });

  it("ends the last stroke at the latest position, also past the capped trail", () => {
    // 5000 samples at half a pixel (a 1000 Hz mouse drawn slowly): the trail stops at 4000 points.
    const pts: [number, number][] = Array.from({ length: 5001 }, (_, i) => [i * 0.5, 0]);
    const r = recognizeGesture(pts);
    expect(r.four).toEqual(["right"]);
    expect(r.eight).toEqual(["right"]);
  });

  it("recognises single and multi-stroke gestures", () => {
    expect(recognizeGesture(path([0, 0], [[120, 0]])).four).toEqual(["right"]);
    expect(recognizeGesture(path([0, 0], [[0, -120]])).four).toEqual(["up"]);
    expect(recognizeGesture(path([0, 0], [[0, 100], [100, 0]])).four).toEqual(["down", "right"]);
    expect(recognizeGesture(path([0, 0], [[-90, 0], [0, 90], [90, 0]])).four).toEqual(["left", "down", "right"]);
  });

  it("forgives slanted strokes and drops a flick at release", () => {
    expect(recognizeGesture(path([0, 0], [[120, 30]])).four).toEqual(["right"]);
    expect(recognizeGesture(path([0, 0], [[0, -100], [100, 0], [-10, 4]])).four).toEqual(["up", "right"]);
  });

  it("only sees diagonals in 8-direction mode", () => {
    const r = recognizeGesture(path([0, 0], [[90, 90]]));
    expect(r.eight).toEqual(["downRight"]);
    expect(r.four).toEqual([]);
    expect(gestureMatches({ directions: ["downRight"], diagonals: true }, r)).toBe(true);
    expect(gestureMatches({ directions: ["down"], diagonals: false }, r)).toBe(false);
    expect(recognizeGesture(path([0, 0], [[-80, -80], [80, -80]])).eight).toEqual(["upLeft", "upRight"]);
  });

  it("rejects scribbles", () => {
    const legs: Array<[number, number]> = [];
    for (let i = 0; i < 12; i++) legs.push(i % 2 ? [-60, 0] : [60, 0]);
    const r = recognizeGesture(path([0, 0], [[0, 60], ...legs]));
    expect(r.overflow).toBe(true);
    expect(recordedDirections(r, false)).toBeNull();
  });

  it("scales thresholds with the display", () => {
    expect(recognizeGesture(path([0, 0], [[24, 0]]), 1).started).toBe(true);
    expect(recognizeGesture(path([0, 0], [[24, 0]]), 2).started).toBe(false);
    expect(recognizeGesture(path([0, 0], [[240, 0]]), 2).four).toEqual(["right"]);
  });

  it("matches exactly", () => {
    const r = recognizeGesture(path([0, 0], [[0, 100], [100, 0]]));
    expect(gestureMatches({ directions: ["down", "right"], diagonals: false }, r)).toBe(true);
    expect(gestureMatches({ directions: ["down"], diagonals: false }, r)).toBe(false);
    expect(recordedDirections(r, false)).toEqual(["down", "right"]);
  });
});

describe("gesture trigger schema", () => {
  const at = "2026-12-03T00:00:00.000Z";
  const flow = (trigger: unknown, id = "f1") => parseFlow({ schemaVersion: "1.0", id, name: id, platforms: ["windows"], createdAt: at, updatedAt: at, trigger, steps: [] });

  it("accepts a gesture trigger with defaults", () => {
    const r = flow({ type: "gesture", directions: ["down", "right"] });
    expect(r.ok).toBe(true);
    if (r.ok && r.flow.trigger.type === "gesture") {
      expect(r.flow.trigger.button).toBe("right");
      expect(r.flow.trigger.diagonals).toBe(false);
      expect(r.flow.trigger.scope).toBe("global");
    }
  });

  it("rejects repeated strokes, diagonals without the mode, the left button and empty gestures", () => {
    expect(flow({ type: "gesture", directions: ["right", "right"] }).ok).toBe(false);
    expect(flow({ type: "gesture", directions: ["upLeft"] }).ok).toBe(false);
    expect(flow({ type: "gesture", directions: ["upLeft"], diagonals: true }).ok).toBe(true);
    expect(flow({ type: "gesture", button: "left", directions: ["up"] }).ok).toBe(false);
    expect(flow({ type: "gesture", directions: [] }).ok).toBe(false);
  });

  it("reports the same gesture in the same scope", () => {
    const mk = (id: string, t: Record<string, unknown>): Flow => {
      const r = flow({ type: "gesture", directions: ["down", "right"], ...t }, id);
      if (!r.ok) throw new Error("invalid");
      return r.flow;
    };
    const a = mk("a", {});
    const b = mk("b", {});
    const c = mk("c", { scope: "app", app: "chrome.exe" });
    const d = mk("d", { scope: "app", app: "Chrome.exe" });
    const e = mk("e", { modifiers: ["ctrl"] });
    const conflicts = gestureConflicts([a, b, c, d, e]);
    expect(conflicts.map((x) => [x.flow.id, x.other.id])).toEqual([["b", "a"], ["d", "c"]]);
  });
});
