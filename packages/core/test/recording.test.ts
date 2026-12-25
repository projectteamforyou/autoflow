/** What people really do while recording: shortcuts with the mouse, pauses, corrections, Korean and accents. */
import { describe, expect, it } from "vitest";
import { eventsToSteps, parseFlow, createFlow, type RecordedEvent, type Step } from "../src/index.js";

type Mod = "ctrl" | "alt" | "shift" | "meta";
const NAMES: Record<Mod, string> = { ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Meta" };

/** A little script: strings are typed, objects are single actions. */
class Tape {
  t = 0;
  events: RecordedEvent[] = [];
  wait(ms: number) { this.t += ms; return this; }
  down(key: string, modifiers: Mod[] = [], extra: object = {}) { this.events.push({ t: (this.t += 20), kind: "keyDown", key, modifiers, ...extra } as RecordedEvent); return this; }
  up(key: string, modifiers: Mod[] = []) { this.events.push({ t: (this.t += 10), kind: "keyUp", key, modifiers }); return this; }
  press(key: string, modifiers: Mod[] = [], extra: object = {}) { return this.down(key, modifiers, extra).up(key, modifiers); }
  type(text: string) { for (const c of text) this.press(c); return this; }
  hold(m: Mod, f: (t: this) => void) { this.down(NAMES[m]); f(this); return this.up(NAMES[m]); }
  click(x: number, y: number) { this.events.push({ t: (this.t += 20), kind: "mouseDown", x, y, button: "left" }, { t: (this.t += 30), kind: "mouseUp", x, y, button: "left" }); return this; }
  drag(x: number, y: number, x2: number, y2: number) { this.events.push({ t: (this.t += 20), kind: "mouseDown", x, y, button: "left" }, { t: (this.t += 200), kind: "mouseUp", x: x2, y: y2, button: "left" }); return this; }
  wheel(dy: number) { this.events.push({ t: (this.t += 20), kind: "wheel", dx: 0, dy, x: 5, y: 5 }); return this; }
  /** Letters on the key caps, as the Windows recorder reports them while the Korean input method is on. */
  hangul(keys: string) { for (const c of keys) this.press(c.toLowerCase(), c !== c.toLowerCase() ? ["shift"] : [], { ime: "hangul" }); return this; }
}
const brief = (steps: Step[]): string[] =>
  steps.map((s) => (s.type === "type" ? `type ${s.text}` : s.type === "wait" ? "wait" : s.type === "key" ? `${s.action} ${[...s.modifiers, s.key].join("+")}` : s.type === "click" ? `click${s.clicks}${s.modifiers.length ? ` ${s.modifiers.join("+")}` : ""}` : s.type));
const run = (f: (t: Tape) => Tape) => {
  const steps = eventsToSteps(f(new Tape()).events, { minWaitMs: 500 });
  expect(parseFlow(createFlow({ name: "r", id: "f_r", steps }) as unknown).ok).toBe(true);
  return brief(steps);
};

describe("recording", () => {
  it("keeps modifiers held with the mouse", () => {
    expect(run((t) => t.click(1, 1).wait(600).hold("ctrl", (h) => h.click(200, 200)))).toEqual(["click1", "wait", "click1 ctrl"]);
    expect(run((t) => t.hold("shift", (h) => h.drag(1, 1, 300, 300)))).toEqual(["down Shift", "drag", "up Shift"]);
    expect(run((t) => t.hold("ctrl", (h) => h.wheel(120).wheel(120).wheel(120)))).toEqual(["down Control", "scroll", "up Control"]);
    // A plain and a Ctrl click on the same spot are not a double click.
    expect(run((t) => t.click(5, 5).hold("ctrl", (h) => h.click(5, 5)))).toEqual(["click1", "click1 ctrl"]);
    // The release was never recorded: later clicks are plain.
    expect(run((t) => t.down("Control").click(5, 5))).toEqual(["click1"]);
  });

  it("records a lone Win or Alt press, not one that belongs to a shortcut", () => {
    expect(run((t) => t.press("Meta").wait(900).type("notepad").press("Enter"))).toEqual(["press Meta", "wait", "type notepad", "press Enter"]);
    expect(run((t) => t.down("Alt").press("Tab", ["alt"]).up("Alt"))).toEqual(["press alt+Tab"]);
    expect(run((t) => t.down("Control").press("s", ["ctrl"]).up("Control"))).toEqual(["press ctrl+s"]);
  });

  it("does not break a word at Shift, and keeps long pauses", () => {
    expect(run((t) => t.down("Shift").press("H", ["shift"]).up("Shift").type("ello ").down("Shift").press("W", ["shift"]).up("Shift").type("orld"))).toEqual(["type Hello World"]);
    expect(run((t) => t.type("1").wait(2000).type("2").wait(2000).type("3"))).toEqual(["type 1", "wait", "type 2", "wait", "type 3"]);
    expect(run((t) => t.type("ab").wait(700).type("cd"))).toEqual(["type abcd"]);
  });

  it("records corrected text as it ended up", () => {
    expect(run((t) => t.type("helo").press("Backspace").type("lo"))).toEqual(["type hello"]);
    expect(run((t) => t.press("Backspace").type("a"))).toEqual(["press Backspace", "type a"]);
    expect(run((t) => t.press("😀").press("😁").press("Backspace"))).toEqual(["type 😀"]);
  });

  it("types AltGr characters and accents", () => {
    const altgr = (t: Tape, c: string, extra = {}) => t.down("Control").down("AltGraph", ["ctrl"]).press(c, ["ctrl", "alt"], extra).up("AltGraph").up("Control");
    expect(run((t) => altgr(t.type("me"), "@").type("x.de"))).toEqual(["type me@x.de"]);
    expect(run((t) => altgr(t.press("*", [], { sensitive: true }), "*", { sensitive: true }).press("*", [], { sensitive: true }))).toEqual(["type {{secret:recorded_1}}"]);
    const dead = { dead: true };
    const typed = (...keys: (string | [string])[]) => run((t) => (keys.forEach((k) => (typeof k === "string" ? t.type(k) : t.press(k[0], [], dead))), t));
    expect(typed("for", ["^"], "et")).toEqual(["type forêt"]);
    expect(typed(["^"], " ", ["~"], "x")).toEqual(["type ^~x"]);
    expect(typed(["^"], ["^"], "a")).toEqual(["type ^^a"]);
    expect(typed("ma", ["~"], "nana ", ["'"], "e", ["´"], "s")).toEqual(["type mañana éś"]);
    // US-International: quotes are quotes.
    expect(typed("don", ["'"], "t ", ['"'], "hi", ['"'], "  fa", ["'"], "cade")).toEqual(['type don\'t "hi" façade']);
    expect(run((t) => t.type("caf").press("´", [], dead).press("Backspace").type("e"))).toEqual(["type cafe"]);
    expect(run((t) => t.type("a").press("ˇ", [], dead).press("Enter"))).toEqual(["type aˇ", "press Enter"]);
  });

  it("never records a key no engine knows", () => {
    expect(run((t) => t.press("Unidentified", ["ctrl"]).press("Dead").type("a"))).toEqual(["type a"]);
  });

  it("builds Korean syllables from the keys", () => {
    for (const [keys, text] of [["gksrmf", "한글"], ["dkssudgktpdy", "안녕하세요"], ["Rhkcl", "꽈치"], ["dhksfy", "완료"], ["ekfr", "닭"], ["ekfrdl", "닭이"], ["ekfrl", "달기"], ["dlTek", "있다"], ["Qkfrkd", "빨강"], ["rk", "가"], ["ㅋ", "ㅋ"], ["zzz", "ㅋㅋㅋ"], ["kk", "ㅏㅏ"], ["dmldks", "의안"], ["djqtdj", "없어"], ["rKrrk", "각가"]] as const) {
      expect(run((t) => t.hangul(keys)), keys).toEqual([`type ${text}`]);
    }
    expect(run((t) => t.hangul("gksrmf").press(" ").type("abc 1").hangul("wha"))).toEqual(["type 한글 abc 1좀"]);
    // Backspace takes back the last key of the syllable being typed, then whole characters.
    expect(run((t) => t.hangul("gks").press("Backspace").hangul("sl"))).toEqual(["type 하니"]);
    expect(run((t) => t.hangul("gksr").press("Backspace").press("Backspace").hangul("rk"))).toEqual(["type 가"]);
  });

  it("repeats the keys for other input methods, which turn them into text again", () => {
    expect(run((t) => t.press("k", [], { ime: "other" }).press("a", [], { ime: "other" }).press(" ", [], { ime: "other" }).press("Enter"))).toEqual(["press k", "press a", "press Space", "press Enter"]);
  });

  it("names a click after the button it hit, once for a double click", () => {
    const click = (t: number, name?: string): RecordedEvent[] => [{ t, kind: "mouseDown", x: 5, y: 5, button: "left", ...(name ? { name } : {}) }, { t: t + 30, kind: "mouseUp", x: 5, y: 5, button: "left" }];
    const steps = eventsToSteps([...click(0, "저장"), ...click(150, "저장"), ...click(3000)]).filter((s) => s.type === "click");
    expect(steps.map((s) => [s.label, s.type === "click" && s.clicks])).toEqual([["저장", 2], [undefined, 1]]);
    expect(parseFlow({ ...createFlow({ name: "t" }), steps: eventsToSteps(click(0, "x".repeat(500))) }).ok).toBe(true);
  });
});

describe("a real keyboard (Windows)", () => {
  const down = (t: number, key: string, modifiers: ("ctrl" | "alt" | "shift")[] = []): RecordedEvent => ({ t, kind: "keyDown", key, modifiers });
  const up = (t: number, key: string): RecordedEvent => ({ t, kind: "keyUp", key, modifiers: [] });
  const run = (events: RecordedEvent[]) => eventsToSteps(events, { keyboard: true, doubleClickMs: 500 }).map((s) => (s.type === "key" ? `${[...s.modifiers, s.key].join("+")} ${s.action}` : s.type === "wait" ? s.ms : s.type === "type" ? `"${s.text}"` : s.type === "click" ? `click×${s.clicks}` : s.type));
  const repeats = (from: number, to: number, key: string) => Array.from({ length: Math.floor((to - from) / 30) }, (_, i) => down(from + i * 30, key));

  it("a key held down is held, not typed again and again", () => {
    expect(run([down(0, "w"), ...repeats(500, 2000, "w"), up(2000, "w")])).toEqual(["W down", 2000, "W up"]);
  });
  it("walking: other keys and Shift go down and up in between, clicks too", () => {
    expect(run([
      down(0, "w"), down(500, "Shift"), down(700, "D", ["shift"]), up(1000, "D"), up(1200, "Shift"),
      { t: 1500, kind: "mouseDown", x: 5, y: 5, button: "left" }, { t: 1600, kind: "mouseUp", x: 5, y: 5, button: "left" }, up(2000, "w"),
    ])).toEqual(["W down", 500, "Shift down", 200, "D down", 300, "D up", 200, "Shift up", 300, "click×1", 500, "W up"]);
    expect(run([down(0, "Shift"), down(100, "W", ["shift"]), up(900, "W"), up(1000, "Shift")])).toEqual(["Shift down", "W down", 800, "W up", 100, "Shift up"]);
  });
  it("typing stays typing, also with a slow last letter; a lone character is its key", () => {
    expect(run([down(0, "h"), up(90, "h"), down(150, "i"), ...repeats(650, 900, "i"), up(900, "i")])[0]).toMatch(/^"hi+"$/);
    expect(run([down(0, "Tab"), up(50, "Tab"), down(400, " "), up(450, " ")])).toEqual(["Tab press", 400, "Space press"]);
    expect(run([down(0, "1"), up(50, "1"), down(2000, "2"), up(2050, "2")])).toEqual(["1 press", 2000, "2 press"]);
    expect(eventsToSteps([down(0, "1"), up(900, "1")]).map((s) => s.type)).toEqual(["type"]); // Android reports text
  });
  it("a key whose release was not recorded is not left down", () => {
    expect(run([down(0, "w"), ...repeats(500, 700, "w")]).some((s) => String(s).includes("down"))).toBe(false);
  });
  it("number pad keys keep their name, and a lone letter stays text where the key may type Hangul", () => {
    const key = (t: number, kind: "keyDown" | "keyUp", k: string, o: object = {}): RecordedEvent => ({ t, kind, key: k, modifiers: [], ...o });
    expect(run([key(0, "keyDown", "5", { pad: "Numpad5" }), key(50, "keyUp", "5")])).toEqual(["Numpad5 press"]);
    expect(run([key(0, "keyDown", "8", { pad: "Numpad8" }), key(900, "keyUp", "8")])).toEqual(["Numpad8 down", 900, "Numpad8 up"]);
    expect(run([key(0, "keyDown", "y", { cjk: true }), key(50, "keyUp", "y")])).toEqual(['"y"']);
    expect(run([key(0, "keyDown", "w", { cjk: true }), key(900, "keyUp", "w")])).toEqual(["W down", 900, "W up"]);
  });
  it("a release that was lost: the next press of the key is a new one, and Shift is not left down", () => {
    const steps = run([down(0, "w"), down(20_000, "e"), up(20_050, "e"), down(60_000, "w"), up(60_050, "w")]);
    expect(steps).toEqual(["W press", 20_000, "E press", 40_000, "W press"]);
    const shift = run([down(0, "Shift"), down(100, "W", ["shift"]), ...repeats(600, 900, "W"), up(900, "W"), down(2000, "x"), up(2050, "x")]);
    expect(shift.filter((s) => String(s).endsWith("down")).length).toBe(shift.filter((s) => String(s).endsWith("up")).length);
  });
  it("Alt stays down over several Tabs", () => {
    expect(run([down(0, "Alt"), down(100, "Tab", ["alt"]), up(150, "Tab"), down(300, "Tab", ["alt"]), up(350, "Tab"), up(500, "Alt")])).toEqual(["Alt down", "Tab press", 200, "Tab press", 200, "Alt up"]);
    expect(run([down(0, "Alt"), down(100, "Tab", ["alt"]), up(150, "Tab"), up(500, "Alt")])).toEqual(["alt+Tab press"]);
  });
  it("clicks keep their distance: separate ones do not become a double click", () => {
    const click = (t: number, held = 110, x = 5): RecordedEvent[] => [{ t, kind: "mouseDown", x, y: 5, button: "left" }, { t: t + held, kind: "mouseUp", x, y: 5, button: "left" }];
    expect(run([...click(0), ...click(553), ...click(1106)])).toEqual(["click×1", 550, "click×1", 550, "click×1"]);
    expect(run([...click(0), ...click(300)])).toEqual(["click×2"]);
    expect(run([...click(0), ...click(300, 110, 15)])).toEqual(["click×1", 300, "click×1"]);
  });
});

describe("a phone", () => {
  const tap = (t: number, x: number, y: number, held: number, screen: { width: number; height: number }, dx = 0): RecordedEvent[] => [
    { t, kind: "mouseDown", x, y, button: "left", screen }, { t: t + held, kind: "mouseUp", x: x + dx, y, button: "left", screen },
  ];
  const up = { width: 1080, height: 2340 }, lying = { width: 2340, height: 1080 };
  const run = (e: RecordedEvent[]) => eventsToSteps(e, { screen: up, dragThreshold: 21, holdThresholdMs: 400, doubleGapMs: 300 });
  it("touches are kept relative to the screen as it was held", () => {
    const [a, , b] = run([...tap(0, 1800, 540, 50, lying), ...tap(2000, 540, 1170, 50, up)]);
    expect(a).toMatchObject({ target: { x: 0.7692, y: 0.5, space: "normalized" } });
    expect(b).toMatchObject({ target: { x: 0.5, y: 0.5 } });
  });
  it("Android's own limits: a slipping tap is a tap, 420 ms a long press, 340 ms apart two taps", () => {
    expect(run(tap(0, 500, 500, 60, up, 12))[0]).toMatchObject({ type: "click", holdMs: 0 });
    expect(run(tap(0, 500, 500, 420, up))[0]).toMatchObject({ type: "click", holdMs: 420 });
    expect(run([...tap(0, 500, 500, 50, up), ...tap(390, 500, 500, 50, up)]).filter((s) => s.type === "click")).toHaveLength(2);
    expect(run([...tap(0, 500, 500, 50, up), ...tap(200, 500, 500, 50, up)])).toMatchObject([{ clicks: 2 }]);
  });
});
