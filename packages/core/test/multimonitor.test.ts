/**
 * Multi-monitor replay on realistic Windows layouts (physical virtual-desktop pixels, as a
 * per-monitor-DPI-aware process sees them): monitors left of / above the primary (negative origins),
 * different resolutions and mixed 100 % / 150 % scaling. Every edge pixel of every monitor is
 * recorded, turned into steps and replayed; the click has to land on the very same pixel.
 */
import { describe, expect, it } from "vitest";
import {
  FlowRun,
  SandboxBackend,
  createVirtualClock,
  easyToSteps,
  eventsToSteps,
  findDisplay,
  keepOnDisplay,
  onDisplay,
  parseFlow,
  placePoint,
  sortDisplays,
  toEasy,
  createFlow,
  type DisplayInfo,
  type Flow,
  type FlowInput,
  type RecordedEvent,
  type RunEvent,
  type Step,
  type Target,
} from "../src/index.js";

const display = (id: string, primary: boolean, x: number, y: number, w: number, h: number, scale = 1): DisplayInfo => ({ id, name: id, primary, bounds: { x, y, w, h }, workArea: { x, y, w, h }, scale, orientation: w >= h ? "landscape" : "portrait" });

/** Realistic desks, in the physical pixels Windows reports (monitor ids as `\\.\DISPLAYn`). */
const LAYOUTS: Record<string, DisplayInfo[]> = {
  // 1920x1080 @100 % primary, 2560x1440 @150 % up-left of it.
  leftAbove: [display("\\\\.\\DISPLAY1", true, 0, 0, 1920, 1080), display("\\\\.\\DISPLAY2", false, -2560, -200, 2560, 1440, 1.5)],
  // 4K @150 % primary with a 1080p @100 % monitor to its right.
  fourKRight: [display("\\\\.\\DISPLAY1", true, 0, 0, 3840, 2160, 1.5), display("\\\\.\\DISPLAY2", false, 3840, 0, 1920, 1080)],
  // Laptop 1920x1200 @150 % primary below a 2560x1440 monitor (vertical stacking).
  stacked: [display("\\\\.\\DISPLAY1", true, 0, 0, 1920, 1200, 1.5), display("\\\\.\\DISPLAY2", false, -320, -1440, 2560, 1440)],
  // Portrait left, 1440p primary, 1080p right and lower: three monitors, non-rectangular desktop.
  three: [
    display("\\\\.\\DISPLAY3", false, -1080, -420, 1080, 1920),
    display("\\\\.\\DISPLAY1", true, 0, 0, 2560, 1440),
    display("\\\\.\\DISPLAY2", false, 2560, 360, 1920, 1080, 1.25),
  ],
};

/** Every pixel on the outline of a display (both corners of every row/column end). */
function edgePixels(d: DisplayInfo): { x: number; y: number }[] {
  const { x, y, w, h } = d.bounds;
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < w; i++) out.push({ x: x + i, y }, { x: x + i, y: y + h - 1 });
  for (let j = 1; j < h - 1; j++) out.push({ x, y: y + j }, { x: x + w - 1, y: y + j });
  return out;
}

/** Where the engine puts a recorded point target (the same placement every engine uses). */
function replayed(target: Target, displays: DisplayInfo[]): { x: number; y: number; id: string } {
  if (target.kind !== "point" || target.display === undefined) throw new Error("expected a display-relative point");
  const d = findDisplay(sortDisplays(displays), target.display)!;
  const p = placePoint(d.bounds, target.x, target.y, target.space);
  return { ...p, id: d.id };
}

function clickAt(x: number, y: number, displayId: string | undefined, t: number): RecordedEvent[] {
  return [
    { t, kind: "mouseDown", x, y, button: "left", ...(displayId ? { displayId } : {}) },
    { t: t + 30, kind: "mouseUp", x, y, button: "left", ...(displayId ? { displayId } : {}) },
  ];
}

const mk = (steps: unknown[], extra: Partial<FlowInput> = {}): Flow => {
  const r = parseFlow({ schemaVersion: "1.0", id: "f_mm", name: "t", createdAt: "2026-12-14T00:00:00.000Z", updatedAt: "2026-12-14T00:00:00.000Z", steps, ...extra });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.flow;
};

const run = async (flow: Flow, backend: SandboxBackend, opts: ConstructorParameters<typeof FlowRun>[2] = {}) => {
  const events: RunEvent[] = [];
  const result = await new FlowRun(flow, backend, { clock: createVirtualClock(1_000_000), skipCountdown: true, random: () => 0, confirmRisk: async () => true, onEvent: (e) => events.push(e), ...opts }).start();
  return { result, events };
};

describe("recorded points replay on the same physical pixel", () => {
  for (const [name, desk] of Object.entries(LAYOUTS)) {
    it(`every edge pixel of every monitor (${name})`, () => {
      for (const d of desk) {
        const pixels = edgePixels(d);
        // With the recorder's display id and without it (the web app falls back to the containing monitor).
        for (const withId of [true, false]) {
          const events = pixels.flatMap((p, i) => clickAt(p.x, p.y, withId ? d.id : undefined, i * 1000));
          const steps = eventsToSteps(events, { displays: desk })
            // A recording of more than 2000 steps comes back in numbered groups.
            .flatMap((s) => (s.type === "group" ? s.body : [s]))
            .filter((s): s is Extract<Step, { type: "click" }> => s.type === "click");
          expect(steps).toHaveLength(pixels.length);
          steps.forEach((s, i) => {
            const r = replayed(s.target, desk);
            if (r.x !== pixels[i]!.x || r.y !== pixels[i]!.y || r.id !== d.id) throw new Error(`${name} ${d.id}: (${pixels[i]!.x}, ${pixels[i]!.y}) replays at (${r.x}, ${r.y}) on ${r.id}`);
          });
        }
      }
    });
  }

  it("4-decimal normalized coordinates are exact for every column and row up to 8K", () => {
    for (const size of [800, 1024, 1080, 1200, 1366, 1440, 1600, 1920, 2160, 2560, 3440, 3840, 5120, 7680]) {
      for (const origin of [0, -size, 1920, -200]) {
        for (let k = 0; k < size; k++) {
          const n = +(k / size).toFixed(4);
          const p = placePoint({ x: origin, y: origin, w: size, h: size }, n, n, "normalized");
          if (p.x !== origin + k) throw new Error(`size ${size} origin ${origin}: pixel ${k} replays at ${p.x - origin}`);
        }
      }
    }
  });

  it("replays clicks, double/right clicks, drags across monitors, scrolls, typing and waits on the same pixels", async () => {
    const desk = LAYOUTS.leftAbove!;
    const [main, side] = [desk[0]!, desk[1]!];
    const events: RecordedEvent[] = [
      // Double click on the top-left pixel of the 150 % monitor left of the primary.
      ...clickAt(-2560, -200, side.id, 0),
      ...clickAt(-2560, -200, side.id, 100),
      // Right click on the last pixel of the primary.
      { t: 1000, kind: "mouseDown", x: 1919, y: 1079, button: "right", displayId: main.id },
      { t: 1040, kind: "mouseUp", x: 1919, y: 1079, button: "right", displayId: main.id },
      // Drag from the side monitor's last column across the boundary onto the primary.
      { t: 2000, kind: "mouseDown", x: -1, y: 500, button: "left", displayId: side.id },
      { t: 2600, kind: "mouseUp", x: 300, y: 500, button: "left", displayId: main.id },
      // Scroll down 3 notches over the side monitor's bottom-right pixel.
      { t: 3000, kind: "wheel", dx: 0, dy: 360, x: -1, y: 1239, displayId: side.id },
      { t: 3200, kind: "keyDown", key: "h", modifiers: [] },
      { t: 3210, kind: "keyUp", key: "h", modifiers: [] },
      { t: 3220, kind: "keyDown", key: "i", modifiers: [] },
      { t: 3230, kind: "keyUp", key: "i", modifiers: [] },
    ];
    const steps = eventsToSteps(events, { displays: desk });
    expect(steps.map((s) => s.type)).toEqual(["click", "wait", "click", "wait", "drag", "wait", "scroll", "wait", "type"]);
    const b = new SandboxBackend({ displays: desk, screen: { width: 1920, height: 1080, scale: 1 } });
    const { result } = await run(createFlow({ name: "rec", steps, onMissingDisplay: "ask" }), b);
    expect(result.status).toBe("completed");
    const fx = b.effects.filter((e) => (e.action.type as string) !== "wait");
    expect(fx.map((e) => [e.action.type, e.points ?? []])).toEqual([
      ["click", [{ x: -2560, y: -200 }]],
      ["click", [{ x: 1919, y: 1079 }]],
      ["drag", [{ x: -1, y: 500 }, { x: 300, y: 500 }]],
      ["scroll", [{ x: -1, y: 1239 }]],
      ["type", []],
    ]);
    const click0 = fx[0]!.action;
    expect(click0.type === "click" && click0.clicks).toBe(2);
    const click1 = fx[1]!.action;
    expect(click1.type === "click" && click1.button).toBe("right");
    const scroll = fx[3]!.action;
    expect(scroll.type === "scroll" && scroll.dy).toBe(360);
    expect(b.typed).toEqual(["hi"]);
  });

  it("follows a monitor that was rearranged or changed resolution, and never clicks a missing one silently", async () => {
    const desk = LAYOUTS.leftAbove!;
    const steps = eventsToSteps(clickAt(-1280, 520, "\\\\.\\DISPLAY2", 0), { displays: desk });
    // The side monitor moved to the right of the primary and runs at 1920x1080 now.
    const moved = [desk[0]!, display("\\\\.\\DISPLAY2", false, 1920, 0, 1920, 1080)];
    const b = new SandboxBackend({ displays: moved, screen: { width: 1920, height: 1080, scale: 1 } });
    expect((await run(createFlow({ name: "rec", steps }), b)).result.status).toBe("completed");
    expect(b.effects.find((e) => e.action.type === "click")!.points).toEqual([{ x: 1920 + 960, y: 540 }]);

    // Unplugged: "fail" stops before clicking, "ask" asks and then uses the primary.
    const one = [desk[0]!];
    const failed = new SandboxBackend({ displays: one, screen: { width: 1920, height: 1080, scale: 1 } });
    const r1 = await run(createFlow({ name: "rec", steps, onMissingDisplay: "fail" }), failed);
    expect(r1.result.status).toBe("failed");
    expect(failed.effects.some((e) => e.action.type === "click")).toBe(false);
    const asked: string[] = [];
    const ask = new SandboxBackend({ displays: one, screen: { width: 1920, height: 1080, scale: 1 } });
    const r2 = await run(createFlow({ name: "rec", steps, onMissingDisplay: "ask" }), ask, { confirmMissingDisplay: async (label: string) => (asked.push(label), true) });
    expect(r2.result.status).toBe("completed");
    expect(asked).toHaveLength(1);
    expect(ask.effects.find((e) => e.action.type === "click")!.points).toEqual([{ x: 960, y: 540 }]);
  });
});

describe("humanize offset near monitor edges", () => {
  it("clamps the jitter to the monitor the point is on", () => {
    const desk = LAYOUTS.leftAbove!;
    // The side monitor's last column: +5 px would land on the primary.
    expect(keepOnDisplay(desk, { x: -1, y: 500 }, { x: 4, y: 505 })).toEqual({ x: -1, y: 505 });
    // The primary's first column: -5 px would land on the side monitor.
    expect(keepOnDisplay(desk, { x: 0, y: 500 }, { x: -5, y: 495 })).toEqual({ x: 0, y: 495 });
    // Top-left corner of the side monitor: off every monitor otherwise.
    expect(keepOnDisplay(desk, { x: -2560, y: -200 }, { x: -2565, y: -205 })).toEqual({ x: -2560, y: -200 });
    // Points on no monitor are left alone (the backend reports them).
    expect(keepOnDisplay(desk, { x: 100, y: -100 }, { x: 105, y: -95 })).toEqual({ x: 105, y: -95 });
  });

  it("a humanized click on the last pixel column of a monitor stays on that monitor", async () => {
    const desk = LAYOUTS.leftAbove!;
    for (const rnd of [0, 0.5, 0.9999]) {
      const b = new SandboxBackend({ displays: desk, screen: { width: 1920, height: 1080, scale: 1 } });
      const flow = mk(
        [
          { id: "a", type: "click", target: { kind: "point", x: 2559, y: 1439, space: "display", display: "\\\\.\\DISPLAY2" } },
          { id: "b", type: "click", target: { kind: "point", x: 0, y: 0, space: "screen" } },
        ],
        { humanize: { offsetPx: 5, delayMs: 0 } },
      );
      const { result } = await run(flow, b, { random: () => rnd });
      expect(result.status).toBe("completed");
      const [a, c] = b.effects.filter((e) => e.action.type === "click").map((e) => e.points![0]!);
      expect(onDisplay(desk[1]!.bounds, a!.x, a!.y)).toBe(true);
      expect(onDisplay(desk[0]!.bounds, c!.x, c!.y)).toBe(true);
      if (rnd === 0.9999) expect([a, c]).toEqual([{ x: -1, y: 1239 }, { x: 5, y: 5 }]);
      if (rnd === 0) expect([a, c]).toEqual([{ x: -6, y: 1234 }, { x: 0, y: 0 }]);
    }
  });
});

describe("Easy mode points on another monitor", () => {
  it("keeps the monitor id through Easy ⇄ Pro and places the click on that monitor", async () => {
    const steps = easyToSteps({
      kind: "multiClick",
      points: [
        { x: 0.5, y: 0.5, button: "left", clicks: 1, holdMs: 0 },
        { x: 0.9996, y: 0, button: "left", clicks: 1, holdMs: 0, display: "\\\\.\\DISPLAY2" },
      ],
      keys: [],
      text: "",
      intervalMs: 100,
      repeat: { mode: "count", count: 1 },
      stopHotkey: { key: "Escape", modifiers: ["ctrl", "alt"] },
    });
    const flow = createFlow({ name: "easy", mode: "easy", steps });
    expect(toEasy(flow)?.points.map((p) => p.display)).toEqual([undefined, "\\\\.\\DISPLAY2"]);
    const b = new SandboxBackend({ displays: LAYOUTS.leftAbove, screen: { width: 1920, height: 1080, scale: 1 } });
    expect((await run(flow, b)).result.status).toBe("completed");
    expect(b.effects.filter((e) => e.action.type === "click").map((e) => e.points![0])).toEqual([{ x: 960, y: 540 }, { x: -1, y: -200 }]);
  });
});
