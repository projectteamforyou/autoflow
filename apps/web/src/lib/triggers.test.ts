import { describe, expect, it } from "vitest";
import { createFlow, type Flow, type Hotkey } from "@autoflow/core";
import { armedFlows, comboKey, cronProblem, hasTrigger, hotkeyConflicts, needsAccessibility, needsUnlocked, startsHere } from "./triggers";

const hk = (key: string, ...modifiers: Hotkey["modifiers"]): Hotkey => ({ key, modifiers });
const flow = (id: string, patch: Partial<Flow> = {}): Flow => ({ ...createFlow({ name: id, id }), ...patch });
const hotkeyTrigger = (h: Hotkey, app?: string): Flow["trigger"] => ({ type: "hotkey", hotkey: h, scope: app ? "app" : "global", app });

describe("hasTrigger / armedFlows", () => {
  it("counts non-manual triggers and start hotkeys, and leaves paused flows out", () => {
    const manual = flow("f_manual");
    const start = flow("f_start", { hotkeys: { stop: hk("Escape", "ctrl", "alt"), start: hk("F6") } });
    const sched = flow("f_sched", { trigger: { type: "schedule", everyMs: 60_000 } as Flow["trigger"] });
    expect(hasTrigger(manual)).toBe(false);
    expect(hasTrigger(start)).toBe(true);
    expect(hasTrigger(sched)).toBe(true);
    expect(armedFlows([manual, start, sched]).map((f) => f.id)).toEqual(["f_start", "f_sched"]);
    expect(armedFlows([manual, start, sched], ["f_sched"]).map((f) => f.id)).toEqual(["f_start"]);
  });
});

describe("needsAccessibility (Android)", () => {
  it("lists key presses (hotkey trigger or start hotkey) and app triggers, nothing for schedules or manual flows", () => {
    expect(needsAccessibility(flow("a"))).toEqual([]);
    expect(needsAccessibility(flow("b", { trigger: { type: "schedule", everyMs: 60_000 } as Flow["trigger"] }))).toEqual([]);
    expect(needsAccessibility(flow("c", { trigger: hotkeyTrigger(hk("K", "ctrl")) }))).toEqual(["hotkey"]);
    expect(needsAccessibility(flow("d", { hotkeys: { stop: hk("Escape", "ctrl", "alt"), start: hk("F6") } }))).toEqual(["hotkey"]);
    expect(needsAccessibility(flow("e", { trigger: { type: "appEvent", event: "launched", app: "com.x" } as Flow["trigger"], hotkeys: { stop: hk("Escape"), start: hk("F7") } }))).toEqual(["hotkey", "appEvent"]);
  });

  it("a schedule needs it for its taps, also those of a flow it calls, and the phone unlocked", () => {
    const click = { id: "c", type: "click", target: { kind: "point", x: 0.5, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] } as Flow["steps"][number];
    const daily = { type: "schedule", cron: "0 9 * * *" } as Flow["trigger"];
    const taps = flow("a", { trigger: daily, steps: [click] });
    expect(needsAccessibility(taps)).toEqual(["taps"]);
    expect(needsUnlocked(taps)).toBe(true);
    const calls = flow("b", { trigger: daily, steps: [{ id: "r", type: "runFlow", flowId: "a" } as Flow["steps"][number]] });
    expect(needsAccessibility(calls)).toEqual([]);
    expect(needsAccessibility(calls, [taps])).toEqual(["taps"]);
    expect(needsUnlocked(calls, [taps])).toBe(true);
    // Started by hand, or by a key: somebody is there.
    expect(needsAccessibility(flow("c", { steps: [click] }))).toEqual([]);
    expect(needsUnlocked(flow("d", { steps: [click], trigger: hotkeyTrigger(hk("F6")) }))).toBe(false);
  });
});

describe("hotkeyConflicts", () => {
  it("ignores modifier order and letter case", () => {
    expect(comboKey(hk("k", "alt", "ctrl"))).toBe(comboKey(hk("K", "ctrl", "alt")));
  });

  it("reports the same combination on two armed flows, on both of them", () => {
    const a = flow("f_a", { trigger: hotkeyTrigger(hk("K", "ctrl", "alt")) });
    const b = flow("f_b", { hotkeys: { stop: hk("Escape", "ctrl", "alt"), start: hk("k", "alt", "ctrl") } });
    const c = flow("f_c", { trigger: hotkeyTrigger(hk("J", "ctrl")) });
    const r = hotkeyConflicts([a, b, c]);
    expect(Object.keys(r).sort()).toEqual(["f_a", "f_b"]);
    expect(r.f_a).toEqual([{ combo: "Ctrl+Alt+K", role: "trigger", otherFlowId: "f_b", otherFlowName: "f_b", otherRole: "start" }]);
    expect(r.f_b![0]).toMatchObject({ role: "start", otherFlowId: "f_a", otherRole: "trigger" });
  });

  it("does not count the shared default stop hotkey or the user's Halt hotkey", () => {
    const a = flow("f_a", { trigger: hotkeyTrigger(hk("F1")) });
    const b = flow("f_b", { trigger: hotkeyTrigger(hk("F2")) });
    expect(hotkeyConflicts([a, b])).toEqual({});
    const halt = hk("F12", "ctrl");
    const a2 = { ...a, hotkeys: { stop: halt } };
    const b2 = { ...b, hotkeys: { stop: halt } };
    expect(hotkeyConflicts([a2, b2], { emergencyStop: halt })).toEqual({});
    // One key may stop several flows: it acts on those that run.
    expect(hotkeyConflicts([a2, b2])).toEqual({});
    // But not stop one and start another.
    expect(Object.keys(hotkeyConflicts([a2, { ...b, trigger: hotkeyTrigger(halt) }])).sort()).toEqual(["f_a", "f_b"]);
  });

  it("sees pause/stop hotkeys clashing with another flow's trigger", () => {
    const a = flow("f_a", { trigger: hotkeyTrigger(hk("F8")) });
    const b = flow("f_b", { trigger: hotkeyTrigger(hk("F9")), hotkeys: { stop: hk("Escape", "ctrl", "alt"), pause: hk("F8") } });
    expect(hotkeyConflicts([a, b]).f_b).toEqual([{ combo: "F8", role: "pause", otherFlowId: "f_a", otherFlowName: "f_a", otherRole: "trigger" }]);
  });

  it("ignores paused flows, manual flows and a combination reused inside one flow", () => {
    const a = flow("f_a", { trigger: hotkeyTrigger(hk("F8")) });
    const b = flow("f_b", { trigger: hotkeyTrigger(hk("F8")) });
    const manual = flow("f_m", { hotkeys: { stop: hk("Escape", "ctrl", "alt"), pause: hk("F8") } });
    const self = flow("f_s", { trigger: hotkeyTrigger(hk("F3")), hotkeys: { stop: hk("Escape", "ctrl", "alt"), pause: hk("F3") } });
    expect(hotkeyConflicts([a, b], { paused: ["f_b"] })).toEqual({});
    expect(hotkeyConflicts([a, manual, self])).toEqual({});
  });

  it("lets two app-scoped triggers share a combination when the apps differ", () => {
    const a = flow("f_a", { trigger: hotkeyTrigger(hk("F8"), "notepad.exe") });
    const b = flow("f_b", { trigger: hotkeyTrigger(hk("F8"), "calc.exe") });
    const c = flow("f_c", { trigger: hotkeyTrigger(hk("F8"), "Notepad.exe") });
    const g = flow("f_g", { trigger: hotkeyTrigger(hk("F8")) });
    expect(hotkeyConflicts([a, b])).toEqual({});
    expect(Object.keys(hotkeyConflicts([a, c])).sort()).toEqual(["f_a", "f_c"]);
    expect(Object.keys(hotkeyConflicts([a, g])).sort()).toEqual(["f_a", "f_g"]);
  });
});

describe("cronProblem (same grammar as the native schedulers)", () => {
  it("accepts what the engines parse", () => {
    for (const ok of ["*/05 * * * *", "0 9 * * 1-5/02", "+5 * * * *", "* * * * *", "0 9 * * 1-5", "*/15 8-18 * * MON-FRI", "0 0 1,15 * *", "30 6 * JAN-MAR sun", "5 4 * * 7", "0 0 ? * ?", "10-50/10 * * * *", " 0  9 * * 1 "]) expect(cronProblem(ok), ok).toBeNull();
  });
  it("refuses what they would refuse", () => {
    for (const bad of ["", "0 9 * *", "0 9 * * 1 2", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "a * * * *", "5-1 * * * *", "1-2-3 * * * *", "1,,2 * * * *", "*/x * * * *", "@sometimes", "@daily 9", "@"]) expect(cronProblem(bad), bad).not.toBeNull();
    // The shortcuts are understood on every platform (Android Cron.kt and the Rust scheduler share the table).
    for (const m of ["@hourly", "@daily", "@midnight", "@weekly", "@monthly", "@yearly", "@annually", " @DAILY ", "@Weekly"]) expect(cronProblem(m), m).toBeNull();
  });
});

describe("where a flow starts by itself", () => {
  const f = (o: object) => createFlow({ name: "F", trigger: { type: "schedule", everyMs: 3_600_000 }, ...o } as never);
  it("only on the devices chosen under Runs on, and never in the browser", () => {
    expect(startsHere(f({}), "android")).toBe(true);
    expect(startsHere(f({}), "web")).toBe(false);
    expect(startsHere(f({ targets: ["windows"] }), "android")).toBe(false);
    expect(startsHere(f({ trigger: { type: "notification", app: "x" } }), "windows")).toBe(false);
    expect(armedFlows([f({ targets: ["windows"] })], [], "android")).toEqual([]);
    expect(armedFlows([f({ targets: ["windows"] })], [], "windows")).toHaveLength(1);
  });
  it("device events need the accessibility service to be heard for long, a restart does not", () => {
    expect(needsAccessibility(f({ trigger: { type: "deviceEvent", event: "charging" } }))).toEqual(["deviceEvent"]);
    expect(needsAccessibility(f({ trigger: { type: "deviceEvent", event: "bootCompleted" } }))).toEqual([]);
  });
});
