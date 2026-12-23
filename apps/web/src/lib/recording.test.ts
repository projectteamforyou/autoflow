import { describe, expect, it } from "vitest";
import type { Hotkey, RecordedEvent } from "@autoflow/core";
import { inParts, recordingRunLimit, trimStopHotkey } from "./recording";

const halt: Hotkey = { key: "Escape", modifiers: ["ctrl", "alt"] };
const key = (kind: "keyDown" | "keyUp", k: string, modifiers: Hotkey["modifiers"] = [], t = 0): RecordedEvent => ({ t, kind, key: k, modifiers });
const click: RecordedEvent = { t: 1, kind: "mouseDown", x: 1, y: 2, button: "left" };

describe("inParts", () => {
  it("splits a recording that does not fit in one flow, and loses nothing", () => {
    const steps = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, type: "wait" as const, ms: 1, jitterMs: 0 }));
    const parts = inParts(steps, 10);
    expect(parts.map((p) => p.length)).toEqual([10, 10, 5]);
    expect(parts.flat()).toEqual(steps);
    expect(inParts(steps.slice(0, 10), 10)).toHaveLength(1);
  });
});

describe("trimStopHotkey", () => {
  it("accepts the keys let go in any order", () => {
    const ev = (kind: string, key: string, modifiers: string[]) => ({ t: 0, kind, key, modifiers }) as never;
    const events = [ev("keyDown", "a", []), ev("keyDown", "Control", ["ctrl"]), ev("keyDown", "Alt", ["ctrl", "alt"]), ev("keyDown", "Escape", ["ctrl", "alt"]), ev("keyUp", "Control", ["alt"]), ev("keyUp", "Escape", ["alt"]), ev("keyUp", "Alt", [])];
    expect(trimStopHotkey(events, { key: "Escape", modifiers: ["ctrl", "alt"] })).toHaveLength(1);
  });

  it("a stop key on the number pad is recorded as what it types", () => {
    const events = [{ t: 0, kind: "keyDown", key: "a", modifiers: [] }, { t: 1, kind: "keyDown", key: "Control", modifiers: ["ctrl"] }, { t: 2, kind: "keyDown", key: "0", modifiers: ["ctrl"] }] as never[];
    expect(trimStopHotkey(events, { key: "Numpad0", modifiers: ["ctrl"] })).toHaveLength(1);
  });

  it("drops the trailing stop-hotkey press", () => {
    const body = [click, key("keyDown", "a"), key("keyUp", "a")];
    expect(trimStopHotkey([...body, key("keyDown", "Control", ["ctrl"]), key("keyDown", "Alt", ["ctrl", "alt"]), key("keyDown", "Escape", ["ctrl", "alt"])], halt)).toEqual(body);
    expect(trimStopHotkey([...body, key("keyDown", "Control", ["ctrl"]), key("keyDown", "Alt", ["ctrl", "alt"])], halt)).toEqual(body);
  });

  it("keeps everything else, including a plain press of the same key", () => {
    const events = [click, key("keyDown", "Escape"), key("keyUp", "Escape")];
    expect(trimStopHotkey(events, halt)).toBe(events);
    const typed = [key("keyDown", "Control", ["ctrl"]), key("keyDown", "c", ["ctrl"]), key("keyUp", "c", ["ctrl"]), click];
    expect(trimStopHotkey(typed, halt)).toBe(typed);
    expect(trimStopHotkey([], halt)).toEqual([]);
  });
});

it("a recording may run as long as it was recorded", () => {
  const minutes = (n: number) => [{ t: 5_000 }, { t: 5_000 + n * 60_000 }];
  expect(recordingRunLimit(minutes(2), 600_000)).toBe(600_000);
  expect(recordingRunLimit(minutes(40), 600_000)).toBe(51 * 60_000);
  expect(recordingRunLimit(minutes(60 * 24 * 30), 600_000)).toBe(7 * 86_400_000);
  expect(recordingRunLimit([], 600_000)).toBe(600_000);
});
