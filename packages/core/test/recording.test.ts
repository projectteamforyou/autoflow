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
