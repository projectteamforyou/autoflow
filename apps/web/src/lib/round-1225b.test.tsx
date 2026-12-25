/** Second round of 2026-12-25: findings on the screens nobody had looked at yet. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { createFlow, createProfile, findConflicts, resolveActiveProfile, type Flow } from "@autoflow/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { NumberInput } from "../components/DraftInput";
import { ScheduleEditor } from "../pages/editor/ScheduleEditor";
import { saveImportedFlow } from "./actions";
import { keyName, storedKey } from "./ai";
import { dropFromTrash, readTrash } from "./trash";
import { stepSentences } from "./runTrace";
import { tp } from "../i18n";
import { vault } from "./crypto";
import { missedTimes } from "./missedRuns";
import { formLabels } from "./practiceForm";
import { DurationInput } from "../components/DurationInput";
import { dropUntouched, markFresh } from "./freshFlow";
import { DEFAULT_SETTINGS, useStore } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});
const show = (el: React.ReactElement) => act(() => (root ??= createRoot(host)).render(<MemoryRouter>{el}</MemoryRouter>));

test("a key saved for one AI server is not used for another address", () => {
  const ai = DEFAULT_SETTINGS.ai;
  const openai = { ...ai, presetId: "openai", baseUrl: "https://api.openai.com/v1" };
  expect(keyName(openai)).toBe("ai:openai");
  const names = ["https://evil.example/v1", "https://other.example/v1", "http://localhost:1234/v1"].map((baseUrl) => keyName({ ...openai, presetId: "custom", baseUrl }));
  expect(new Set([...names, "ai:openai"]).size).toBe(4);
  // The provider still says OpenAI, the address does not.
  expect(keyName({ ...openai, baseUrl: "https://evil.example/v1" })).not.toBe("ai:openai");
});

test("a number above the limit becomes the limit, not its first digits", () => {
  let v = 30;
  const draw = () => show(<NumberInput integer min={1} max={365} value={v} onChange={(n) => { v = n; }} />);
  draw();
  const input = host.querySelector("input")!;
  for (const text of ["4", "40", "400"])
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  act(() => void input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(v).toBe(365);
});

test("a new flow that another one runs is not thrown away as untouched", async () => {
  await useStore.getState().init();
  const target = await useStore.getState().saveFlow(createFlow({ name: "Auto clicker" }));
  markFresh(target);
  await useStore.getState().saveFlow({ ...createFlow({ name: "Caller" }), steps: [{ id: "r", type: "runFlow", flowId: target.id }] as unknown as Flow["steps"] });
  await dropUntouched();
  expect(useStore.getState().flows.some((f) => f.id === target.id)).toBe(true);
});

test("a schedule from the community waits until it is switched on", async () => {
  await useStore.getState().init();
  const f: Flow = { ...createFlow({ name: "Every minute" }), trigger: { type: "schedule", everyMs: 60_000 } };
  let armed = false;
  const stop = useStore.subscribe((s) => { armed ||= s.flows.some((x) => x.id === f.id) && !s.settings.pausedTriggers.includes(f.id); });
  await saveImportedFlow(f, { keepOff: true });
  stop();
  expect(armed).toBe(false);
  expect(useStore.getState().settings.pausedTriggers).toContain(f.id);
});

test("a profile for an app finds it with or without .exe and with a path", () => {
  const p = { ...createProfile("P", "p"), rules: [{ kind: "app" as const, app: "chrome" }] };
  for (const app of ["chrome.exe", "CHROME.EXE", "C:\\x\\chrome.exe"]) expect(resolveActiveProfile([p], { app })?.id).toBe("p");
  expect(resolveActiveProfile([p], { app: "msedge.exe" })).toBeUndefined();
  expect(resolveActiveProfile([{ ...p, rules: [{ kind: "app", app: "" }] }], { app: "chrome.exe" })).toBeUndefined();
});

test("a text snippet that a shorter one swallows is named", () => {
  const x = (id: string, abbreviation: string) => ({ id, abbreviation, text: "t", apps: [] });
  const p = { ...createProfile("P", "p"), textExpansions: [x("1", ";a"), x("2", ";ab"), x("3", ";c")] };
  expect(findConflicts(p).map((c) => [c.kind, c.detail])).toEqual([["hidden", ";a → ;ab"]]);
});

test("the schedule keeps its time and days through a look at the other modes, and says when it never comes", () => {
  let tr = { type: "schedule", cron: "59 23 * * 6" } as Extract<Flow["trigger"], { type: "schedule" }>;
  const draw = () => show(<ScheduleEditor trigger={tr} onChange={(x) => { tr = x as typeof tr; }} />);
  draw();
  const modes = () => [...host.querySelectorAll<HTMLButtonElement>(".seg button")];
  act(() => modes()[1]!.click());
  draw();
  expect(tr.everyMs).toBeTruthy();
  act(() => modes()[0]!.click());
  draw();
  expect(tr.cron).toBe("59 23 * * 6");
  tr = { type: "schedule", cron: "0 0 31 2 *" };
  draw();
  expect(host.textContent).toContain("No further start");
});

test("the address typed back is the provider it was, and a key saved for a custom server in 1.5.4 goes along with it", async () => {
  await useStore.getState().init();
  const ai = { ...DEFAULT_SETTINGS.ai, provider: "openai" as const, presetId: "custom" };
  expect(keyName({ ...ai, baseUrl: "https://api.openai.com/v1/" })).toBe("ai:openai");
  const mine = { ...ai, baseUrl: "https://llm.corp.example/v1" };
  await useStore.getState().updateSettings({ ai: mine });
  await vault.set("ai:openai", "sk-corp");
  expect(await storedKey(mine)).toBe("sk-corp");
  expect(await vault.get("ai:openai")).toBeUndefined();
  expect(await storedKey({ ...ai, presetId: "openai", baseUrl: "https://api.openai.com/v1" })).toBe("");
});

test("passing through a field changes nothing, even when its value is beyond what can be typed there", () => {
  let v = 7_200_000;
  show(<DurationInput min={1} max={3_600_000} value={v} onChange={(n) => (v = n)} />);
  const input = host.querySelector("input")!;
  act(() => input.focus());
  act(() => input.blur());
  expect(v).toBe(7_200_000);
});

test("a schedule that was late on a phone, or that rested on purpose, was not missed", () => {
  const f: Flow = { ...createFlow({ name: "F" }), trigger: { type: "schedule", cron: "0 3 * * *" } };
  const at = (d: number, h: number, m = 0) => new Date(2026, 5, d, h, m).getTime();
  const runs = [{ flowId: f.id, startedAt: at(10, 6, 40), durationMs: 1000 }];
  expect(missedTimes(f, at(9, 12), at(10, 12), runs, "android")).toEqual([]);
  expect(missedTimes(f, at(9, 12), at(10, 12), runs, "windows")).toEqual([at(10, 3)]);
  const twice: Flow = { ...f, trigger: { type: "schedule", cron: "0 9,18 * * *" }, limits: { ...f.limits, cooldownMs: 12 * 3_600_000 } };
  expect(missedTimes(twice, at(10, 1), at(10, 20), [{ flowId: f.id, startedAt: at(10, 9), durationMs: 1000 }], "windows")).toEqual([]);
  const hourly: Flow = { ...f, trigger: { type: "schedule", cron: "0 * * * *" } };
  const lost = missedTimes(hourly, new Date(2026, 4, 1).getTime(), at(1, 0, 30), []);
  expect(lost[lost.length - 1]).toBe(at(1, 0));
});

test("switching windows does not make a form", () => {
  const steps = [{ id: "a", type: "type", text: "a" }, { id: "t", type: "key", key: "Tab", modifiers: ["alt"], repeat: 1 }, { id: "b", type: "type", text: "b" }] as unknown as Flow["steps"];
  expect(formLabels({ steps })).toBeNull();
  expect(formLabels({ steps: steps.map((s) => (s.type === "key" ? { ...s, modifiers: [] } : s)) })).toHaveLength(2);
});

test("a deleted flow can be brought back later, for a month", async () => {
  await useStore.getState().init();
  const f = await useStore.getState().saveFlow(createFlow({ name: "By mistake" }));
  await useStore.getState().deleteFlows([f.id]);
  expect((await readTrash()).map((x) => x.flow.id)).toContain(f.id);
  expect(await readTrash(Date.now() + 31 * 86_400_000)).toEqual([]);
  expect((await dropFromTrash([f.id])).map((x) => x.flow.id)).not.toContain(f.id);
});

test("the history says which click it was", () => {
  const f = { steps: [{ id: "c", type: "click", target: { kind: "point", x: 0.25, y: 0.5, space: "normalized" }, button: "left", clicks: 1, holdMs: 0, modifiers: [] }] } as unknown as Flow;
  expect(tp(stepSentences(f).get("c")!)).toMatch(/25/);
});
