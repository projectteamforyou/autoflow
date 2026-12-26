/**
 * Easy mode ⇄ Pro mode, lossless.
 *
 * Easy mode edits a small model (what to repeat, how often, for how long). It is stored as
 * ordinary Pro steps with a recognisable shape. `toEasy` reads that shape back; anything it
 * does not recognise stays untouched and the editor shows an "advanced steps" badge.
 */
import type { Flow, Step, Hotkey } from "./schema.js";
import { newId } from "./schema.js";

export type EasyKind = "click" | "multiClick" | "keys" | "text" | "swipe";

export interface EasyPoint {
  /** Normalized (0..1) on the primary display, or on `display` when set. */
  x: number;
  y: number;
  /**
   * Id of the monitor the point was picked on, when it is not the primary one: the click then
   * follows that monitor wherever it is arranged (a primary-relative x of -1.33 would not).
   */
  display?: string;
  button: "left" | "right" | "middle";
  clicks: 1 | 2;
  holdMs: number;
  /** The wait after this place, when it is another one than `intervalMs` of the model. */
  waitMs?: number;
}

export interface EasyKeys {
  key: string;
  modifiers: ("ctrl" | "alt" | "shift" | "meta")[];
  /** Held down this long instead of a short press. */
  holdMs?: number;
}

/** From one place to another, 0..1 of the primary display. */
export interface EasySwipe {
  from: { x: number; y: number };
  to: { x: number; y: number };
  ms: number;
}

export const SWIPES = {
  up: { from: { x: 0.5, y: 0.75 }, to: { x: 0.5, y: 0.25 } },
  down: { from: { x: 0.5, y: 0.25 }, to: { x: 0.5, y: 0.75 } },
  left: { from: { x: 0.85, y: 0.5 }, to: { x: 0.15, y: 0.5 } },
  right: { from: { x: 0.15, y: 0.5 }, to: { x: 0.85, y: 0.5 } },
} as const;

export type EasyRepeat = { mode: "count"; count: number } | { mode: "duration"; ms: number } | { mode: "untilStopped" };

export interface EasyModel {
  kind: EasyKind;
  /** Clicks wherever the pointer is; only the button, clicks and hold of the first point count. */
  atCursor?: boolean;
  points: EasyPoint[];
  keys: EasyKeys[];
  text: string;
  swipe?: EasySwipe;
  intervalMs: number;
  /** Up to this much longer, by chance, after every action. */
  jitterMs?: number;
  repeat: EasyRepeat;
  startHotkey?: Hotkey;
  stopHotkey: Hotkey;
}

export const INTERVAL_PRESETS = { fast: 50, normal: 250, slow: 1000 } as const;

export function defaultEasyModel(kind: EasyKind = "click"): EasyModel {
  return {
    kind,
    points: kind === "click" || kind === "multiClick" ? [{ x: 0.5, y: 0.5, button: "left", clicks: 1, holdMs: 0 }] : [],
    keys: kind === "keys" ? [{ key: "Space", modifiers: [] }] : [],
    text: "",
    ...(kind === "swipe" ? { swipe: { ...SWIPES.up, ms: 300 } } : {}),
    intervalMs: kind === "swipe" ? 2000 : INTERVAL_PRESETS.normal,
    repeat: { mode: "count", count: 100 },
    stopHotkey: { key: "Escape", modifiers: ["ctrl", "alt"] },
  };
}

const START_VAR = "__easyStart";

/** Builds Pro steps from the Easy model. Points are normalized (0..1) so they survive resolution changes. */
export function easyToSteps(m: EasyModel): Step[] {
  const body: Step[] = [];
  const jitterMs = m.jitterMs ?? 0;
  if (m.kind === "click" || m.kind === "multiClick") {
    for (const p of m.atCursor ? m.points.slice(0, 1) : m.points) {
      body.push({ id: newId(), type: "click", target: m.atCursor ? { kind: "current" } : { kind: "point", x: p.x, y: p.y, space: "normalized", ...(p.display !== undefined ? { display: p.display } : {}) }, button: p.button, clicks: p.clicks, holdMs: p.holdMs, modifiers: [] });
      body.push({ id: newId(), type: "wait", ms: m.atCursor ? m.intervalMs : p.waitMs ?? m.intervalMs, jitterMs });
    }
  } else if (m.kind === "keys") {
    for (const k of m.keys) {
      if (k.holdMs) {
        body.push({ id: newId(), type: "key", key: k.key, modifiers: k.modifiers, action: "down", repeat: 1 });
        body.push({ id: newId(), type: "wait", ms: k.holdMs, jitterMs: 0 });
        body.push({ id: newId(), type: "key", key: k.key, modifiers: k.modifiers, action: "up", repeat: 1 });
      } else body.push({ id: newId(), type: "key", key: k.key, modifiers: k.modifiers, action: "press", repeat: 1 });
      body.push({ id: newId(), type: "wait", ms: m.intervalMs, jitterMs });
    }
  } else if (m.kind === "swipe") {
    const w = m.swipe ?? { ...SWIPES.up, ms: 300 };
    body.push({ id: newId(), type: "drag", from: { kind: "point", ...w.from, space: "normalized" }, to: { kind: "point", ...w.to, space: "normalized" }, durationMs: w.ms, button: "left" });
    body.push({ id: newId(), type: "wait", ms: m.intervalMs, jitterMs });
  } else {
    body.push({ id: newId(), type: "type", text: m.text, perCharDelayMs: 0 });
    body.push({ id: newId(), type: "wait", ms: m.intervalMs, jitterMs });
  }
  const loopId = newId("easy");
  if (m.repeat.mode === "count") return [{ id: loopId, type: "loop", mode: "count", count: m.repeat.count, body }];
  if (m.repeat.mode === "untilStopped") return [{ id: loopId, type: "loop", mode: "forever", body }];
  return [
    { id: newId("easy"), type: "setVar", name: START_VAR, value: "now()" },
    { id: loopId, type: "loop", mode: "while", condition: { expr: `now() - ${START_VAR} < ${Math.round(m.repeat.ms)}` }, body },
  ];
}

/** Schema maxima of the run limits (schema.ts Limits). */
const MAX_LIMIT_DURATION_MS = 7 * 86_400_000;
const MAX_LIMIT_COUNT = 100_000_000;
/** Allowance per action for the input itself (pointer travel, key events, typing), on top of the interval. */
const ACTION_ALLOWANCE_MS = 100;
const TYPE_ALLOWANCE_PER_CHAR_MS = 20;

/**
 * Run limits that let the Easy model finish what it asks for. They are only ever raised, never lowered:
 * "repeat 10 000 times every 250 ms" used to stop at the default 10-minute limit (and a fast clicker at
 * 100 000 actions) although the summary promised the full run. "Until I stop it" keeps its time limit (the
 * editor shows it) but no longer runs out of actions or rounds before that time is up.
 */
export function easyLimits(limits: Flow["limits"], m: EasyModel): Flow["limits"] {
  const out = { ...limits };
  const perRound = Math.max(1, m.kind === "keys" ? m.keys.length : m.kind === "text" || m.kind === "swipe" || m.atCursor ? 1 : m.points.length);
  const interval = Math.max(0, m.intervalMs);
  // A held key goes down and up: two actions.
  const pushes = m.kind === "keys" && m.keys.some((k) => k.holdMs) ? 2 : 1;
  const raise = (k: "maxDurationMs" | "maxActions" | "maxIterations", v: number, cap: number) => {
    if (Number.isFinite(v)) out[k] = Math.max(out[k], Math.min(cap, Math.ceil(v)));
  };
  if (m.repeat.mode === "count") {
    const count = m.repeat.count;
    const hold = m.kind === "click" || m.kind === "multiClick" ? m.points.reduce((a, p) => a + p.holdMs, 0) : m.kind === "keys" ? m.keys.reduce((a, k) => a + (k.holdMs ?? 0), 0) : m.kind === "swipe" ? (m.swipe?.ms ?? 300) : 0;
    const typing = m.kind === "text" ? m.text.length * TYPE_ALLOWANCE_PER_CHAR_MS : 0;
    const extra = m.kind === "multiClick" ? m.points.reduce((a, p) => a + Math.max(0, (p.waitMs ?? interval) - interval), 0) : 0;
    const roundMs = extra + perRound * (interval + (m.jitterMs ?? 0) + ACTION_ALLOWANCE_MS) + hold + typing;
    raise("maxDurationMs", (count * roundMs) * 1.25 + 60_000, MAX_LIMIT_DURATION_MS);
    raise("maxActions", count * perRound * pushes, MAX_LIMIT_COUNT);
    raise("maxIterations", count, MAX_LIMIT_COUNT);
    return out;
  }
  if (m.repeat.mode === "duration") raise("maxDurationMs", m.repeat.ms + 60_000, MAX_LIMIT_DURATION_MS);
  // Every action is followed by a wait of `interval`, so the time limit bounds the actions and rounds.
  const shortest = m.kind === "multiClick" ? Math.min(interval, ...m.points.map((p) => p.waitMs ?? interval)) : interval;
  if (shortest > 0) {
    const actions = pushes * (Math.ceil(out.maxDurationMs / shortest) + perRound);
    raise("maxActions", actions, MAX_LIMIT_COUNT);
    raise("maxIterations", Math.ceil(actions / perRound) + 1, MAX_LIMIT_COUNT);
  }
  return out;
}

/** Schema defaults of the limits Easy mode raises: what an Easy flow saved before `easyLimits` (≤ 1.3.5) still carries. */
const DEFAULT_RUN_LIMITS = { maxDurationMs: 10 * 60_000, maxActions: 100_000, maxIterations: 1_000_000 } as const;

/**
 * Brings an Easy flow saved before `easyLimits` existed up to date (on load and import): "repeat 10 000 every
 * 250 ms" saved by 1.3.5 still stopped at the 10-minute default until it was edited again. Only a limit that
 * still has its default value is raised — one the user changed (Flow settings) is kept — and none is ever
 * lowered. Returns the same object when nothing changes.
 */
export function upgradeEasyLimits(flow: Flow): Flow {
  if (flow.mode !== "easy") return flow;
  const m = toEasy(flow);
  if (!m) return flow;
  const fit = easyLimits(flow.limits, m);
  let limits: Flow["limits"] | undefined;
  for (const k of Object.keys(DEFAULT_RUN_LIMITS) as (keyof typeof DEFAULT_RUN_LIMITS)[]) {
    if (flow.limits[k] === DEFAULT_RUN_LIMITS[k] && fit[k] > flow.limits[k]) (limits ??= { ...flow.limits })[k] = fit[k];
  }
  return limits ? { ...flow, limits } : flow;
}

/** Applies an Easy model to a flow, keeping every other property (and id) intact; limits are raised to fit the model. */
export function applyEasy(flow: Flow, m: EasyModel): Flow {
  const steps = easyToSteps(m);
  const limits = easyLimits(flow.limits, m);
  return {
    ...flow,
    mode: "easy",
    steps,
    limits,
    // Clearing the start hotkey in Easy mode clears it on the flow (it used to keep the old one registered).
    hotkeys: (() => {
      const { start: _old, ...rest } = flow.hotkeys;
      return { ...rest, stop: m.stopHotkey, ...(m.startHotkey ? { start: m.startHotkey } : {}) };
    })(),
    updatedAt: new Date().toISOString(),
    revision: flow.revision + 1,
  };
}

/**
 * Reads an Easy model back from Pro steps. Returns null when the flow has advanced structure. `paceMs`: the interval that
 * was just set, for of two places with different waits nothing else says which one has it.
 */
export function toEasy(flow: Flow, paceMs?: number): EasyModel | null {
  // Easy mode rebuilds the steps from its model on every edit, so anything the model cannot hold would be
  // dropped without a word: a disabled step, a label, a time limit, an error policy or a breakpoint keeps
  // the flow in Pro mode instead.
  const extra = (s: Step): boolean => !!s.disabled || s.label !== undefined || s.stepTimeoutMs !== undefined || s.onError !== undefined || !!s.breakpoint || (s.type === "click" && s.look !== undefined);
  if (flow.steps.some((s) => extra(s) || (s.type === "loop" && s.body.some(extra)))) return null;
  let steps = flow.steps.filter((s) => !s.disabled);
  let durationMs: number | undefined;
  if (steps.length === 2 && steps[0]!.type === "setVar" && steps[0]!.name === START_VAR && steps[0]!.value === "now()") {
    const loop = steps[1]!;
    if (loop.type !== "loop" || loop.mode !== "while" || loop.condition?.scene || loop.condition?.pixel) return null;
    const m = new RegExp(`^now\\(\\) - ${START_VAR} < (\\d+)$`).exec(loop.condition?.expr ?? "");
    if (!m) return null;
    durationMs = Number(m[1]);
    steps = [loop];
  }
  if (steps.length !== 1) return null;
  const loop = steps[0]!;
  if (loop.type !== "loop" || loop.indexVar || loop.cooldownMs) return null;
  const body = loop.body.filter((s) => !s.disabled);

  const points: EasyPoint[] = [];
  const keys: EasyKeys[] = [];
  let text: string | undefined;
  let interval: number | undefined;
  const waits: number[] = [];
  let jitter = 0;
  let atCursor = false;
  let kind: EasyKind | undefined;
  let swipe: EasySwipe | undefined;

  for (let i = 0; i < body.length; i += 2) {
    const a = body[i]!;
    let holdMs = 0;
    if (a.type === "key" && a.action === "down") {
      const hold = body[i + 1];
      const up = body[i + 2];
      if (hold?.type !== "wait" || hold.jitterMs || !hold.ms || up?.type !== "key" || up.action !== "up" || up.key !== a.key || up.repeat !== 1 || JSON.stringify(up.modifiers) !== JSON.stringify(a.modifiers)) return null;
      holdMs = hold.ms;
      i += 2;
    }
    const w = body[i + 1];
    if (w?.type !== "wait" || w.onError || a.onError) return null;
    if (interval === undefined) {
      interval = w.ms;
      jitter = w.jitterMs;
    } else if ((interval !== w.ms && a.type !== "click") || jitter !== w.jitterMs) return null;
    waits.push(w.ms);
    if (a.type === "click") {
      if (a.modifiers.length) return null;
      if (a.button !== "left" && a.button !== "right" && a.button !== "middle") return null;
      if (a.clicks !== 1 && a.clicks !== 2) return null;
      if (kind && kind !== "click" && kind !== "multiClick") return null;
      kind = "click";
      const how = { button: a.button, clicks: a.clicks as 1 | 2, holdMs: a.holdMs };
      if (a.target.kind === "current") {
        // At one place, however often: more of them would only be "click twice".
        if (body.length !== 2) return null;
        atCursor = true;
        points.push({ x: 0.5, y: 0.5, ...how });
        continue;
      }
      if (a.target.kind !== "point" || a.target.space !== "normalized" || (a.target.display !== undefined && typeof a.target.display !== "string")) return null;
      points.push({ x: a.target.x, y: a.target.y, ...how, ...(a.target.display !== undefined ? { display: a.target.display } : {}) });
    } else if (a.type === "key") {
      if (a.action !== (holdMs ? "down" : "press") || a.repeat !== 1 || (kind && kind !== "keys")) return null;
      kind = "keys";
      keys.push({ key: a.key, modifiers: a.modifiers, ...(holdMs ? { holdMs } : {}) });
    } else if (a.type === "drag") {
      const at = (p: typeof a.from) => (p.kind === "point" && p.space === "normalized" && p.display === undefined ? { x: p.x, y: p.y } : null);
      const from = at(a.from);
      const to = at(a.to);
      if (kind || body.length !== 2 || a.button !== "left" || !from || !to) return null;
      kind = "swipe";
      swipe = { from, to, ms: a.durationMs };
    } else if (a.type === "type") {
      if (kind || body.length !== 2 || a.perCharDelayMs !== 0) return null;
      kind = "text";
      text = a.text;
    } else return null;
  }
  if (!kind || interval === undefined) return null;
  if (kind === "click" && points.length > 1) kind = "multiClick";
  if (kind === "multiClick") {
    // The pace is the wait most places have, the shorter one of two; the others keep theirs.
    const often = (ms: number) => waits.filter((x) => x === ms).length;
    const pace = paceMs !== undefined && waits.includes(paceMs) ? paceMs : [...waits].sort((a, b) => often(b) - often(a) || a - b)[0]!;
    interval = pace;
    points.forEach((p, i) => waits[i] !== pace && (p.waitMs = waits[i]!));
  }

  let repeat: EasyRepeat;
  if (durationMs !== undefined) repeat = { mode: "duration", ms: durationMs };
  else if (loop.mode === "count") repeat = { mode: "count", count: loop.count ?? 1 };
  else if (loop.mode === "forever") repeat = { mode: "untilStopped" };
  else return null;

  return { kind, ...(atCursor ? { atCursor } : {}), points, keys, text: text ?? "", ...(swipe ? { swipe } : {}), intervalMs: interval, ...(jitter ? { jitterMs: jitter } : {}), repeat, startHotkey: flow.hotkeys.start, stopHotkey: flow.hotkeys.stop };
}

export function isEasyCompatible(flow: Flow): boolean {
  return toEasy(flow) !== null;
}
