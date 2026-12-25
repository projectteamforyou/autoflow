/**
 * Turns raw recorded input events into editable steps.
 * - mouse down/up pairs become clicks (or drags when the pointer moved),
 * - consecutive printable keys become one `type` step,
 * - pauses become `wait` steps (rounded, tiny gaps dropped), also between typed characters when they are long,
 * - modifiers held during a click, drag or wheel turn are kept; a lone Win or Alt press is a step of its own,
 * - input into sensitive fields (password boxes, flagged apps) is never kept: it becomes
 *   {{secret:…}} so the value is supplied from the OS keystore at run time.
 * - with the device's displays, points are stored relative to the monitor they happened on
 *   (normalized + `display` id), so a recording replays on the same monitor wherever it moved.
 */
import type { ClickLook, Step, Target } from "./schema.js";
import { newId } from "./schema.js";
import { scanPlaceholders } from "./expr.js";
import { HangulComposer } from "./hangul.js";
import { onDisplay, sortDisplays, type DisplayInfo } from "./displays.js";

export type RecordedEvent =
  | { t: number; kind: "mouseDown" | "mouseUp"; x: number; y: number; button: "left" | "right" | "middle" | "x1" | "x2"; displayId?: string; /** The screen as it was held at that moment (Android). */ screen?: { width: number; height: number }; /** mouseDown only, when the recording keeps pictures. */ look?: ClickLook; /** mouseDown only: the button, menu entry or tab that was clicked. */ name?: string }
  | { t: number; kind: "wheel"; dx: number; dy: number; x: number; y: number; displayId?: string }
  | { t: number; kind: "keyDown" | "keyUp"; key: string; modifiers: Modifier[]; sensitive?: boolean; ime?: "hangul" | "other"; dead?: boolean; /** Name of the number pad key that was pressed. */ pad?: string; /** A letter key of a keyboard that also types Hangul, kana or Chinese. */ cjk?: boolean };

type Modifier = "ctrl" | "alt" | "shift" | "meta";
const MODIFIER_KEYS: Record<string, Modifier | null> = { Control: "ctrl", Alt: "alt", Shift: "shift", Meta: "meta", AltGraph: null };
const MODIFIER_NAMES: Record<Modifier, string> = { ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Meta" };

export interface RecordOptions {
  /** Pauses shorter than this are dropped. */
  minWaitMs?: number;
  /** Waits are rounded to this granularity. */
  roundMs?: number;
  /** Pixels of movement that turn a click into a drag. */
  dragThreshold?: number;
  /** Store points as normalized coordinates relative to this screen size. */
  screen?: { width: number; height: number };
  /** Step name for typing in password fields, in the user's language. */
  maskedLabel?: string;
  /** Hold time (ms) above which a click is stored as press-and-hold. */
  holdThresholdMs?: number;
  /**
   * Monitors at recording time (virtual-desktop px). When given, points become normalized
   * coordinates of the display they happened on (the event's displayId, else the one containing it).
   */
  displays?: DisplayInfo[];
  /**
   * The events come from a real keyboard and the engine presses real keys (Windows): keys held down are kept as such,
   * and a lone character is a press of its key. Without it (Android, whose keyboard reports text) all of it is typing.
   */
  keyboard?: boolean;
  /** The longest pause between two taps of a double tap, without `doubleClickMs`. */
  doubleGapMs?: number;
  /** Two clicks whose presses are at most this far apart are a double click to the system. Without it: the pause between them. */
  doubleClickMs?: number;
}

/** Schema bounds of the generated steps (wait.ms, holdMs, durationMs, scroll.dx/dy, type.text, steps per list): a recording must always save as a valid flow. */
const MAX_WAIT_MS = 86_400_000;
const MAX_TEXT = 10_000;
const MAX_LIST_STEPS = 2000;
/** Steps per group of a recording that does not fit in one list. */
const GROUP_STEPS = 1000;
const MAX_SCROLL = 10_000;
/** Characters of click pictures in one recording: a flow has to stay below what sync accepts (2 MB). Later clicks go by place alone. */
const MAX_LOOKS_TOTAL = 800_000;
/** A pause this long between two typed characters is meant (a game macro: 1, two seconds, 2), not typing speed. */
const TYPING_PAUSE_MS = 1000;
/** A key down this long is held on purpose (walking in a game). Typing, even slow, lets go much sooner. */
const HELD_KEY_MS = 400;
/** The longest pause before and between a keyboard's own repeats (Windows' slowest setting is a second). */
const KEY_REPEAT_MS = 1200;
/** How far apart (px) the clicks of a double click may be. */
const DOUBLE_CLICK_PX = 4;
/** Dead keys and the combining mark they put on the next letter. */
const ACCENTS: Record<string, string> = {
  "`": "\u0300", "´": "\u0301", "'": "\u0301", "^": "\u0302", "~": "\u0303", "¯": "\u0304", "˘": "\u0306", "˙": "\u0307", "¨": "\u0308", '"': "\u0308", "°": "\u030a", "˚": "\u030a", "˝": "\u030b", "ˇ": "\u030c", "¸": "\u0327", "˛": "\u0328",
};
/** What a dead key and the key after it type: one letter where keyboards have it, else both characters. */
function accented(accent: string, next: string): string {
  if (next === " ") return accent;
  // US-International: ' and " are quotes unless a vowel follows, and 'c is ç.
  const quote = accent === "'" || accent === '"';
  if (accent === "'" && /^c$/i.test(next)) return next === "c" ? "ç" : "Ç";
  const one = (next + (ACCENTS[accent] ?? "")).normalize("NFC");
  // Up to Latin Extended-A: letters such as ḧ or ẽ exist, but no keyboard makes them this way.
  return [...one].length === 1 && one !== next && one.codePointAt(0)! <= 0x17f && (!quote || /^[aeiouy]$/i.test(next)) ? one : accent + next;
}
const clampScroll = (v: number) => Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, Math.round(v)));

/**
 * Typed text as `type` steps that type exactly these characters. `{{name}}` typed while recording (a template, code) is
 * text, not a placeholder: its braces are written as a string expression. Text beyond one step's limit continues in the next.
 */
function typedTexts(text: string): string[] {
  const escape = (s: string) => (scanPlaceholders(s).length ? s.replace(/\{\{/g, '{{"{{"}}') : s);
  const whole = escape(text);
  if (whole.length <= MAX_TEXT) return [whole];
  // Escaping makes text at most 4.5 times longer.
  const out: string[] = [];
  for (let i = 0; i < text.length; i += MAX_TEXT / 5) out.push(escape(text.slice(i, i + MAX_TEXT / 5)));
  return out;
}

/**
 * A list may hold 2000 steps: a longer recording (1000 clicks with their pauses) could not be saved at all, so it
 * becomes numbered groups. Nothing is dropped; past MAX_TOTAL_STEPS (10 000) saving still reports the limit.
 */
function intoGroups(steps: Step[]): Step[] {
  if (steps.length <= MAX_LIST_STEPS) return steps;
  const out: Step[] = [];
  for (let i = 0; i < steps.length; i += GROUP_STEPS) {
    const body = steps.slice(i, i + GROUP_STEPS);
    out.push({ id: newId(), type: "group", name: `${i + 1}–${i + body.length}`, body });
  }
  return out;
}

export function eventsToSteps(events: RecordedEvent[], opts: RecordOptions = {}): Step[] {
  const minWait = opts.minWaitMs ?? 40;
  const round = opts.roundMs ?? 10;
  const dragT = opts.dragThreshold ?? 8;
  const holdT = opts.holdThresholdMs ?? 450;
  const displays = opts.displays?.length ? sortDisplays(opts.displays) : undefined;
  const point = (x: number, y: number, displayId?: string, held?: { width: number; height: number }): Target => {
    if (held?.width && held.height) return { kind: "point", x: +(x / held.width).toFixed(4), y: +(y / held.height).toFixed(4), space: "normalized" };
    if (displays) {
      const d = displays.find((m) => m.id === displayId) ?? displays.find((m) => onDisplay(m.bounds, x, y)) ?? displays[0]!;
      const b = d.bounds;
      return { kind: "point", x: +((x - b.x) / b.w).toFixed(4), y: +((y - b.y) / b.h).toFixed(4), space: "normalized", display: d.id };
    }
    return opts.screen ? { kind: "point", x: +(x / opts.screen.width).toFixed(4), y: +(y / opts.screen.height).toFixed(4), space: "normalized" } : { kind: "point", x, y, space: "screen" };
  };

  const sorted = [...events].sort((a, b) => a.t - b.t);
  const steps: Step[] = [];
  let lastT: number | undefined;
  let textBuf = "";
  let textSensitive = false;
  /** The key behind `textBuf` while that is one plain character. */
  let loneKey: string | undefined;
  let lastClick: { x: number; y: number; t: number } | undefined;
  let secretCount = 0;
  let accent = "";
  let lookChars = 0;
  let wheelMods: Modifier[] | undefined;
  const hangul = new HangulComposer();

  const pushWait = (t: number) => {
    if (lastT === undefined) return;
    const gap = Math.min(MAX_WAIT_MS, Math.round((t - lastT) / round) * round);
    if (gap < minWait) return;
    // A pause before a lone modifier (Ctrl of Ctrl+S) and the one after it add up: the second used to replace the first.
    const prev = steps[steps.length - 1];
    if (prev?.type === "wait") prev.ms = Math.min(MAX_WAIT_MS, prev.ms + gap);
    else steps.push({ id: newId(), type: "wait", ms: gap, jitterMs: 0 });
  };
  const flushText = () => {
    textBuf += hangul.take() + accent;
    accent = "";
    if (!textBuf && !textSensitive) return;
    if (textSensitive) {
      secretCount++;
      steps.push({ id: newId(), type: "type", label: opts.maskedLabel ?? "Sensitive input (masked)", text: `{{secret:recorded_${secretCount}}}`, perCharDelayMs: 0 });
    } else if (loneKey) {
      // A single character is as often a key as text: Space on a checkbox, 1 in a game. Pressed, it is both.
      steps.push({ id: newId(), type: "key", key: keyStepName(loneKey), modifiers: [], action: "press", repeat: 1 });
    } else for (const text of typedTexts(textBuf)) steps.push({ id: newId(), type: "type", text, perCharDelayMs: 0 });
    textBuf = "";
    textSensitive = false;
    loneKey = undefined;
  };

  // Modifiers held at each event. One whose release was not recorded (lock screen, canvas) does not count.
  const heldAt: Modifier[][] = [];
  const altGrAt: boolean[] = [];
  {
    const lastUp = new Map<string, number>();
    sorted.forEach((e, i) => e.kind === "keyUp" && lastUp.set(e.key, i));
    const held = new Set<string>();
    sorted.forEach((e, i) => {
      if ((e.kind === "keyDown" || e.kind === "keyUp") && e.key in MODIFIER_KEYS) {
        if (e.kind === "keyDown" && (lastUp.get(e.key) ?? -1) > i) held.add(e.key);
        else held.delete(e.key);
      } else if (e.kind === "keyDown") for (const k of [...held]) if (MODIFIER_KEYS[k] && !e.modifiers.includes(MODIFIER_KEYS[k]!)) held.delete(k);
      altGrAt[i] = held.has("AltGraph");
      // AltGr is Ctrl + Alt to Windows; it types characters and changes no click.
      heldAt[i] = altGrAt[i] ? [] : [...held].flatMap((k) => MODIFIER_KEYS[k] ?? []);
    });
  }
  /** Pressed and let go with nothing in between: opens the Start menu or the menu bar. */
  const isLone = (i: number, key: string) => {
    for (let j = i + 1; j < sorted.length; j++) {
      const x = sorted[j]!;
      if (x.kind === "keyUp" && x.key === key) return true;
      if (x.kind !== "keyUp" && !(x.kind === "keyDown" && x.key === key)) return false;
    }
    return false;
  };
  const withKeysDown = (mods: Modifier[], step: Step) => {
    for (const m of mods) steps.push({ id: newId(), type: "key", key: MODIFIER_NAMES[m], modifiers: [], action: "down", repeat: 1 });
    steps.push(step);
    for (const m of [...mods].reverse()) steps.push({ id: newId(), type: "key", key: MODIFIER_NAMES[m], modifiers: [], action: "up", repeat: 1 });
  };
  const pushKey = (key: string, action: "down" | "up", modifiers: Modifier[] = []) => steps.push({ id: newId(), type: "key", key: keyStepName(key), modifiers, action, repeat: 1 });
  /** Keys written as pressed and let go separately, until their release: those held on purpose, and what goes with them. */
  const down = new Map<string, "key" | "modifier">();
  /** The key as it was written then: the release does not say that it was one of the number pad. */
  const downAs = new Map<string, string>();
  const holding = () => [...down.values()].includes("key");
  const isDown = (m: Modifier) => down.has(MODIFIER_NAMES[m].toLowerCase());
  /** The release of the key pressed at `i`. Undefined: not recorded (lock screen). */
  const releaseOf = (i: number, key: string): RecordedEvent | undefined => {
    let last = sorted[i]!.t;
    for (let j = i + 1; j < sorted.length; j++) {
      const x = sorted[j]!;
      if ((x.kind !== "keyUp" && x.kind !== "keyDown") || x.key.toLowerCase() !== key) continue;
      if (x.kind === "keyUp") return x;
      // Repeats follow each other quickly: this is a new press.
      if (x.t - last > KEY_REPEAT_MS) return undefined;
      last = x.t;
    }
    return undefined;
  };
  /** Alt stays down over several Tabs: each on its own would only go back and forth between two windows. */
  const tabsAgain = (i: number) => {
    let up = false;
    let again = false;
    for (let j = i + 1; j < sorted.length; j++) {
      const x = sorted[j]!;
      if (x.kind === "keyUp" && x.key === "Alt") return again;
      if (x.kind === "keyUp" && x.key === "Tab") up = true;
      if (x.kind === "keyDown" && x.key === "Tab" && up) again = true;
    }
    return false;
  };
  const sameKeys = (a: Modifier[], b: Modifier[]) => a.length === b.length && a.every((m) => b.includes(m));

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (e.kind === "keyDown") {
      // One character, which an emoji is too (two UTF-16 units); names of keys have more.
      const altGr = altGrAt[i] && !e.modifiers.includes("meta");
      const printable = [...e.key].length === 1 && (altGr || !e.modifiers.some((m) => m !== "shift"));
      if (e.key === "Unidentified" || e.key === "Dead") continue; // no engine can press it: the flow would always fail there
      const id = e.key.toLowerCase();
      // The keyboard's own repeats of a key that is held.
      if (down.has(id)) continue;
      const release = opts.keyboard && !e.sensitive && !e.ime && !e.dead ? releaseOf(i, id) : undefined;
      if (release && e.key in MODIFIER_KEYS && e.key !== "AltGraph" && holding()) {
        // Running while walking: Shift goes down and up between the other keys.
        flushText();
        pushWait(e.t);
        pushKey(e.key, "down");
        down.set(id, "modifier");
        lastT = e.t;
        continue;
      }
      const plain = /^[a-z0-9 ]$/i.test(e.key) && !altGr && !e.modifiers.some((m) => m !== "shift");
      const typingNow = !!textBuf || !hangul.isEmpty || !!accent || textSensitive;
      const letGo = (m: Modifier) => isDown(m) || sorted.some((x, j) => j > i && x.kind === "keyUp" && x.key === MODIFIER_NAMES[m]);
      if (release && plain && e.modifiers.every(letGo) && (holding() || (!typingNow && release.t - e.t >= HELD_KEY_MS))) {
        flushText();
        pushWait(e.t);
        for (const m of e.modifiers) if (!isDown(m)) {
          pushKey(MODIFIER_NAMES[m], "down");
          down.set(MODIFIER_NAMES[m].toLowerCase(), "modifier");
        }
        pushKey(e.pad ?? e.key, "down");
        down.set(id, "key");
        downAs.set(id, e.pad ?? e.key);
        lastT = e.t;
        continue;
      }
      if (e.key in MODIFIER_KEYS) {
        // Held for the next key or click, which has it. Only on its own is it a step.
        if ((e.key === "Meta" || e.key === "Alt") && isLone(i, e.key) && sorted[i - 1]?.kind !== "keyDown") {
          flushText();
          pushWait(e.t);
          steps.push({ id: newId(), type: "key", key: e.key, modifiers: [], action: "press", repeat: 1 });
          lastT = e.t;
        }
        continue;
      }
      if (printable && e.ime === "other") {
        // Kana or Chinese typed through the input method: the same keys again, for it to turn into the same text.
        flushText();
        pushWait(e.t);
        steps.push({ id: newId(), type: "key", key: e.key === " " ? "Space" : e.key, modifiers: e.modifiers, action: "press", repeat: 1 });
        lastT = e.t;
        continue;
      }
      if (printable) {
        const typing = !!textBuf || !hangul.isEmpty || !!accent;
        if (typing && !textSensitive && lastT !== undefined && e.t - lastT >= TYPING_PAUSE_MS) flushText();
        const first = !textBuf && hangul.isEmpty && !accent && !textSensitive;
        if (first) pushWait(e.t);
        loneKey = first && opts.keyboard && /^[a-z0-9 ]$/.test(e.key) && !e.modifiers.length && !e.ime && !e.dead && !e.sensitive && !e.cjk ? (e.pad ?? e.key) : undefined;
        if (e.sensitive) textSensitive = true;
        else if (e.ime === "hangul" && hangul.key(e.key, e.modifiers.includes("shift"))) {
          /* the composer has it */
        } else {
          textBuf += hangul.take();
          if (e.dead && !accent) accent = e.key;
          else {
            textBuf += accent ? (e.dead ? accent + e.key : accented(accent, e.key)) : e.key;
            accent = "";
          }
        }
        lastT = e.t;
        continue;
      }
      // Text corrected while typing is recorded as it ended up. Android keyboards rewrite the word with every letter.
      if (e.key === "Backspace" && e.modifiers.length === 0 && (textBuf || textSensitive || accent || !hangul.isEmpty)) {
        if (textSensitive) {
          /* what the secret ends up as is not known here */
        } else if (accent) accent = "";
        else if (!hangul.isEmpty) hangul.back();
        else textBuf = [...textBuf].slice(0, -1).join("");
        loneKey = undefined;
        lastT = e.t;
        continue;
      }
      flushText();
      pushWait(e.t);
      if (opts.keyboard && e.key === "Tab" && e.modifiers.includes("alt") && !isDown("alt") && tabsAgain(i)) {
        pushKey("Alt", "down");
        down.set("alt", "modifier");
      }
      steps.push({ id: newId(), type: "key", key: e.key, modifiers: e.modifiers.filter((m) => !isDown(m)), action: "press", repeat: 1 });
      lastT = e.t;
    } else if (e.kind === "keyUp") {
      if (!down.delete(e.key.toLowerCase())) continue;
      flushText();
      pushWait(e.t);
      pushKey(downAs.get(e.key.toLowerCase()) ?? e.key, "up");
      downAs.delete(e.key.toLowerCase());
      lastT = e.t;
    } else if (e.kind === "mouseDown") {
      flushText();
      type MouseEv = Extract<RecordedEvent, { kind: "mouseDown" | "mouseUp" }>;
      // The matching release is the next event of this button. When the next one is another press, the
      // release was lost (focus change, secure desktop): the press is a plain click there, never a drag
      // to wherever the later release happened.
      let up: MouseEv | undefined;
      let lost = false;
      for (let j = i + 1; j < sorted.length; j++) {
        const x = sorted[j]!;
        if ((x.kind === "mouseUp" || x.kind === "mouseDown") && x.button === e.button) {
          if (x.kind === "mouseUp") up = x;
          else lost = true;
          break;
        }
      }
      if (lost) up = { ...e, kind: "mouseUp" };
      if (!up) continue;
      const moved = Math.hypot(up.x - e.x, up.y - e.y) > dragT;
      const held = Math.min(MAX_WAIT_MS, up.t - e.t);
      const prevStep = steps[steps.length - 1];
      const mods = heldAt[i]!.filter((m) => !isDown(m));
      const near = opts.doubleClickMs === undefined
        ? lastT !== undefined && e.t - lastT < (opts.doubleGapMs ?? 350)
        : !!lastClick && e.t - lastClick.t <= opts.doubleClickMs && Math.abs(e.x - lastClick.x) <= DOUBLE_CLICK_PX && Math.abs(e.y - lastClick.y) <= DOUBLE_CLICK_PX;
      const isSecondClick = !moved && prevStep?.type === "click" && sameKeys(prevStep.modifiers, mods) && prevStep?.type === "click" && prevStep.clicks === 1 && prevStep.button === e.button && prevStep.holdMs === 0 && held < holdT && prevStep.target.kind === "point" && sameSpot(prevStep.target, point(e.x, e.y, e.displayId, e.screen)) && near;
      if (!isSecondClick) pushWait(e.t);
      if (moved) withKeysDown(mods, { id: newId(), type: "drag", from: point(e.x, e.y, e.displayId, e.screen), to: point(up.x, up.y, up.displayId, up.screen), durationMs: Math.max(50, Math.round(held / round) * round), button: e.button });
      else {
        // merge a quick second click of the same button at the same spot into a double click (a right click
        // right after a left click, or a long press, stays its own step)
        if (isSecondClick && prevStep?.type === "click") {
          prevStep.clicks = 2;
        } else {
          const look = e.look && lookChars + e.look.png.length <= MAX_LOOKS_TOTAL ? e.look : undefined;
          lookChars += look?.png.length ?? 0;
          steps.push({ id: newId(), type: "click", ...(e.name ? { label: e.name.slice(0, 120) } : {}), target: point(e.x, e.y, e.displayId, e.screen), button: e.button, clicks: 1, holdMs: held >= holdT ? Math.round(held / round) * round : 0, modifiers: mods, ...(look ? { look } : {}) });
        }
      }
      lastClick = moved ? undefined : { x: e.x, y: e.y, t: e.t };
      // A short click is played as an instant one: the pause after it counts from the press, or every click came
      // earlier than it was made, and two of them became a double click.
      lastT = moved || held >= holdT || opts.doubleClickMs === undefined ? up.t : e.t;
    } else if (e.kind === "wheel") {
      flushText();
      pushWait(e.t);
      const prev = steps[steps.length - 1];
      const dx = clampScroll(e.dx);
      const dy = clampScroll(e.dy);
      // Merged notches stay within the schema's ±10000 per step; a longer scroll continues in a new step.
      const mods = heldAt[i]!.filter((m) => !isDown(m));
      if (mods.length) {
        // Ctrl + wheel (zoom): notches of one turn stay in the same step, before the keys are let go.
        const last = steps[steps.length - 1 - mods.length];
        const same = wheelMods && sameKeys(wheelMods, mods) && last?.type === "scroll" && lastT !== undefined && e.t - lastT < 150;
        if (same && Math.abs(last.dx + dx) <= MAX_SCROLL && Math.abs(last.dy + dy) <= MAX_SCROLL) {
          last.dx += dx;
          last.dy += dy;
        } else withKeysDown(mods, { id: newId(), type: "scroll", dx, dy, target: point(e.x, e.y, e.displayId) });
        wheelMods = mods;
      } else if (prev && prev.type === "scroll" && lastT !== undefined && e.t - lastT < 150 && Math.abs(prev.dx + dx) <= MAX_SCROLL && Math.abs(prev.dy + dy) <= MAX_SCROLL) {
        prev.dx += dx;
        prev.dy += dy;
      } else steps.push({ id: newId(), type: "scroll", dx, dy, target: point(e.x, e.y, e.displayId) });
      lastT = e.t;
    }
  }
  flushText();
  return intoGroups(steps);
}

/** A key as the editor stores it: letters as printed on the key, the space bar by its name. */
function keyStepName(key: string): string {
  return key === " " ? "Space" : /^[a-z]$/.test(key) ? key.toUpperCase() : key;
}

function sameSpot(a: Target, b: Target): boolean {
  return a.kind === "point" && b.kind === "point" && a.display === b.display && Math.abs(a.x - b.x) < (a.space === "normalized" ? 0.005 : 4) && Math.abs(a.y - b.y) < (a.space === "normalized" ? 0.005 : 4);
}
