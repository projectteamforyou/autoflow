/**
 * Turns raw recorded input events into editable steps.
 * - mouse down/up pairs become clicks (or drags when the pointer moved),
 * - consecutive printable keys become one `type` step,
 * - pauses become `wait` steps (rounded, tiny gaps dropped),
 * - input into sensitive fields (password boxes, flagged apps) is never kept: it becomes
 *   {{secret:…}} so the value is supplied from the OS keystore at run time.
 * - with the device's displays, points are stored relative to the monitor they happened on
 *   (normalized + `display` id), so a recording replays on the same monitor wherever it moved.
 */
import type { Step, Target } from "./schema.js";
import { newId } from "./schema.js";
import { scanPlaceholders } from "./expr.js";
import { onDisplay, sortDisplays, type DisplayInfo } from "./displays.js";

export type RecordedEvent =
  | { t: number; kind: "mouseDown" | "mouseUp"; x: number; y: number; button: "left" | "right" | "middle" | "x1" | "x2"; displayId?: string }
  | { t: number; kind: "wheel"; dx: number; dy: number; x: number; y: number; displayId?: string }
  | { t: number; kind: "keyDown" | "keyUp"; key: string; modifiers: ("ctrl" | "alt" | "shift" | "meta")[]; sensitive?: boolean };

export interface RecordOptions {
  /** Pauses shorter than this are dropped. */
  minWaitMs?: number;
  /** Waits are rounded to this granularity. */
  roundMs?: number;
  /** Pixels of movement that turn a click into a drag. */
  dragThreshold?: number;
  /** Store points as normalized coordinates relative to this screen size. */
  screen?: { width: number; height: number };
  /** Hold time (ms) above which a click is stored as press-and-hold. */
  holdThresholdMs?: number;
  /**
   * Monitors at recording time (virtual-desktop px). When given, points become normalized
   * coordinates of the display they happened on (the event's displayId, else the one containing it).
   */
  displays?: DisplayInfo[];
}

/** Schema bounds of the generated steps (wait.ms, holdMs, durationMs, scroll.dx/dy, type.text, steps per list): a recording must always save as a valid flow. */
const MAX_WAIT_MS = 86_400_000;
const MAX_TEXT = 10_000;
const MAX_LIST_STEPS = 2000;
/** Steps per group of a recording that does not fit in one list. */
const GROUP_STEPS = 1000;
const MAX_SCROLL = 10_000;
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
  const point = (x: number, y: number, displayId?: string): Target => {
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
  let secretCount = 0;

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
    if (!textBuf && !textSensitive) return;
    if (textSensitive) {
      secretCount++;
      steps.push({ id: newId(), type: "type", label: "Sensitive input (masked)", text: `{{secret:recorded_${secretCount}}}`, perCharDelayMs: 0 });
    } else for (const text of typedTexts(textBuf)) steps.push({ id: newId(), type: "type", text, perCharDelayMs: 0 });
    textBuf = "";
    textSensitive = false;
  };

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (e.kind === "keyDown") {
      const printable = e.key.length === 1 && !e.modifiers.some((m) => m !== "shift");
      if (printable) {
        if (!textBuf && !textSensitive) {
          pushWait(e.t);
        }
        if (e.sensitive) textSensitive = true;
        else textBuf += e.key;
        lastT = e.t;
        continue;
      }
      flushText();
      pushWait(e.t);
      if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) {
        lastT = e.t;
        continue;
      }
      steps.push({ id: newId(), type: "key", key: e.key, modifiers: e.modifiers, action: "press", repeat: 1 });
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
      const isSecondClick = !moved && prevStep?.type === "click" && prevStep.clicks === 1 && prevStep.button === e.button && prevStep.holdMs === 0 && held < holdT && prevStep.target.kind === "point" && sameSpot(prevStep.target, point(e.x, e.y, e.displayId)) && lastT !== undefined && e.t - lastT < 350;
      if (!isSecondClick) pushWait(e.t);
      if (moved) steps.push({ id: newId(), type: "drag", from: point(e.x, e.y, e.displayId), to: point(up.x, up.y, up.displayId), durationMs: Math.max(50, Math.round(held / round) * round), button: e.button });
      else {
        // merge a quick second click of the same button at the same spot into a double click (a right click
        // right after a left click, or a long press, stays its own step)
        if (isSecondClick && prevStep?.type === "click") {
          prevStep.clicks = 2;
        } else {
          steps.push({ id: newId(), type: "click", target: point(e.x, e.y, e.displayId), button: e.button, clicks: 1, holdMs: held >= holdT ? Math.round(held / round) * round : 0, modifiers: [] });
        }
      }
      lastT = up.t;
    } else if (e.kind === "wheel") {
      flushText();
      pushWait(e.t);
      const prev = steps[steps.length - 1];
      const dx = clampScroll(e.dx);
      const dy = clampScroll(e.dy);
      // Merged notches stay within the schema's ±10000 per step; a longer scroll continues in a new step.
      if (prev && prev.type === "scroll" && lastT !== undefined && e.t - lastT < 150 && Math.abs(prev.dx + dx) <= MAX_SCROLL && Math.abs(prev.dy + dy) <= MAX_SCROLL) {
        prev.dx += dx;
        prev.dy += dy;
      } else steps.push({ id: newId(), type: "scroll", dx, dy, target: point(e.x, e.y, e.displayId) });
      lastT = e.t;
    }
  }
  flushText();
  return intoGroups(steps);
}

function sameSpot(a: Target, b: Target): boolean {
  return a.kind === "point" && b.kind === "point" && a.display === b.display && Math.abs(a.x - b.x) < (a.space === "normalized" ? 0.005 : 4) && Math.abs(a.y - b.y) < (a.space === "normalized" ? 0.005 : 4);
}
