/**
 * Trigger helpers shared by the Library badges and the native trigger sync (pure, unit-tested).
 *
 * A flow is "armed" when the native side has something to watch for it: a non-manual trigger or a
 * start hotkey. Pausing keeps the flow untouched and only leaves it out of `triggers_sync`.
 */
import { TRIGGER_CAPABILITIES, childLists, hotkeyToString, type Flow, type Hotkey, type Platform, type Step } from "@autoflow/core";

/** Every new flow gets this stop hotkey, so sharing it is by design and never a conflict. */
export const DEFAULT_STOP_HOTKEY: Hotkey = { key: "Escape", modifiers: ["ctrl", "alt"] };

export type HotkeyRole = "trigger" | "start" | "pause" | "stop";

export interface HotkeyConflict {
  /** Display form, e.g. "Ctrl+Alt+K". */
  combo: string;
  role: HotkeyRole;
  otherFlowId: string;
  otherFlowName: string;
  otherRole: HotkeyRole;
}

/** True when the native side has to watch something for this flow (trigger or start hotkey). */
export function hasTrigger(flow: Pick<Flow, "trigger" | "hotkeys">): boolean {
  return flow.trigger.type !== "manual" || !!flow.hotkeys.start;
}

/** Whether this flow can start by itself on `platform`: chosen under "Runs on", and something there watches its trigger. */
export function startsHere(flow: Pick<Flow, "trigger" | "hotkeys" | "targets">, platform: Platform): boolean {
  if (!flow.targets.includes(platform) || platform === "web") return false;
  return !!flow.hotkeys.start || TRIGGER_CAPABILITIES[flow.trigger.type][platform].support !== "unsupported";
}

/**
 * Android: what of this flow only works through the AutoFlow accessibility service — key presses (a hotkey
 * trigger or a start hotkey), the app in front (an app trigger) and, once the app is closed, charging, Wi-Fi and the
 * like (the service keeps the process alive that listens). `triggers_sync` registers them anyway,
 * so without the service they silently never fire. Empty = nothing needs it.
 */
export function needsAccessibility(flow: Pick<Flow, "trigger" | "hotkeys">): Array<"hotkey" | "appEvent" | "deviceEvent"> {
  const out: Array<"hotkey" | "appEvent" | "deviceEvent"> = [];
  if (flow.trigger.type === "hotkey" || flow.hotkeys.start) out.push("hotkey");
  if (flow.trigger.type === "appEvent") out.push("appEvent");
  if (flow.trigger.type === "deviceEvent" && flow.trigger.event !== "bootCompleted") out.push("deviceEvent");
  return out;
}

/** Steps the Android app can only perform through its accessibility service (taps, swipes, keys, typing, Back/Home). */
const ANDROID_INPUT_STEPS = new Set<Step["type"]>(["click", "drag", "scroll", "key", "type", "androidGlobal"]);

/**
 * Android: true when running these flows (a flow plus the flows it calls) drives input, so it fails at its
 * first tap while the accessibility service is off. Disabled steps are skipped.
 */
export const drivesInput = (flows: readonly Pick<Flow, "steps">[]): boolean => hasStep(flows, ANDROID_INPUT_STEPS);

/** Whether any of these flows has an enabled step of these types. */
export function hasStep(flows: readonly Pick<Flow, "steps">[], types: ReadonlySet<Step["type"]>): boolean {
  // A disabled container skips its whole body (also how "Run only this step" leaves the other steps out), so its
  // children do not count even though they are not marked disabled themselves.
  const any = (steps: readonly Step[]): boolean => steps.some((s) => !s.disabled && (types.has(s.type) || childLists(s).some(any)));
  return flows.some((f) => any(f.steps));
}

/** Flows handed to `triggers_sync`: armed, not paused by the user and, with `platform`, meant for it. */
export function armedFlows(flows: Flow[], paused: readonly string[] = [], platform?: Platform): Flow[] {
  const off = new Set(paused);
  return flows.filter((f) => hasTrigger(f) && !off.has(f.id) && (!platform || f.targets.includes(platform)));
}

/** Comparison key: modifier order and letter case must not hide a clash. */
export function comboKey(h: Hotkey): string {
  return hotkeyToString(h).toLowerCase();
}

interface Use {
  flow: Flow;
  role: HotkeyRole;
  hotkey: Hotkey;
  /** Set for an app-scoped hotkey trigger: it only fires while that app is in front. */
  app?: string;
}

function usesOf(flow: Flow, shared: Set<string>): Use[] {
  const out: Use[] = [];
  if (flow.trigger.type === "hotkey") out.push({ flow, role: "trigger", hotkey: flow.trigger.hotkey, app: flow.trigger.scope === "app" ? (flow.trigger.app ?? "").toLowerCase() : undefined });
  if (flow.hotkeys.start) out.push({ flow, role: "start", hotkey: flow.hotkeys.start });
  if (flow.hotkeys.pause) out.push({ flow, role: "pause", hotkey: flow.hotkeys.pause });
  // The emergency stop is the same on every flow on purpose.
  if (!shared.has(comboKey(flow.hotkeys.stop))) out.push({ flow, role: "stop", hotkey: flow.hotkeys.stop });
  return out;
}

/**
 * Hotkey combinations used by more than one armed flow, per flow id. Paused and manual flows are
 * ignored (nothing is registered for them). `emergencyStop` is the user's Halt hotkey: like the
 * default Ctrl+Alt+Esc it may be every flow's stop hotkey without counting as a clash.
 */
export function hotkeyConflicts(flows: Flow[], opts: { paused?: readonly string[]; emergencyStop?: Hotkey } = {}): Record<string, HotkeyConflict[]> {
  const shared = new Set([comboKey(DEFAULT_STOP_HOTKEY)]);
  if (opts.emergencyStop) shared.add(comboKey(opts.emergencyStop));
  const byCombo = new Map<string, Use[]>();
  for (const f of armedFlows(flows, opts.paused)) {
    for (const u of usesOf(f, shared)) {
      const k = comboKey(u.hotkey);
      const list = byCombo.get(k);
      if (list) list.push(u);
      else byCombo.set(k, [u]);
    }
  }
  const out: Record<string, HotkeyConflict[]> = {};
  for (const uses of byCombo.values()) {
    if (uses.length < 2) continue;
    for (const a of uses) {
      for (const b of uses) {
        if (a.flow.id === b.flow.id) continue;
        // Two app-scoped triggers for different apps can never fire at the same time.
        if (a.app !== undefined && b.app !== undefined && a.app !== b.app) continue;
        (out[a.flow.id] ??= []).push({ combo: hotkeyToString(a.hotkey), role: a.role, otherFlowId: b.flow.id, otherFlowName: b.flow.name, otherRole: b.role });
      }
    }
  }
  return out;
}

const CRON_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const CRON_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const CRON_MACROS: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *" };

/**
 * Why the native schedulers would refuse this cron expression (same grammar as crates/engine schedule.rs
 * and the Android engine's Cron.kt: 5 fields, `*`/`?`, lists, ranges, steps, JAN–DEC / SUN–SAT, weekday
 * 0–7), or null when it is fine. `@hourly`/`@daily`-style shortcuts are accepted everywhere (Android's
 * Cron.kt and the Rust scheduler expand the same table, case-insensitively).
 * Without this an invalid expression was saved silently and the trigger never fired (the web app runs
 * no schedules; the desktop app only reported it after the next trigger sync).
 */
export function cronProblem(expr: string): string | null {
  const trimmed = expr.trim();
  const src = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed;
  const fields = src.split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return `5 fields needed, got ${fields.length}`;
  const spec: Array<[number, number, string[], number]> = [[0, 59, [], 0], [0, 23, [], 0], [1, 31, [], 0], [1, 12, CRON_MONTHS, 1], [0, 7, CRON_DAYS, 0]];
  for (let i = 0; i < 5; i++) {
    const [min, max, names, base] = spec[i]!;
    const value = (v: string): number | null => (/^\+?\d+$/.test(v) ? Number(v) : names.indexOf(v.toLowerCase()) >= 0 ? names.indexOf(v.toLowerCase()) + base : null);
    for (const part of fields[i]!.split(",")) {
      if (!part) return `empty item in "${fields[i]}"`;
      const [range, step, extra] = part.split("/");
      if (extra !== undefined || (step !== undefined && (!/^\+?\d+$/.test(step) || Number(step) === 0 || Number(step) > 0xffffffff))) return `invalid step in "${part}"`;
      let lo: number | null, hi: number | null;
      if (range === "*" || range === "?") [lo, hi] = [min, max];
      else if (range!.includes("-")) {
        const [a, b, more] = range!.split("-");
        if (more !== undefined) return `invalid range "${part}"`;
        [lo, hi] = [value(a!), value(b!)];
      } else {
        lo = value(range!);
        hi = lo === null ? null : step !== undefined ? max : lo;
      }
      if (lo === null || hi === null) return `invalid value in "${part}"`;
      if (lo < min || hi > max || lo > hi) return `"${part}" is outside ${min}-${max}`;
    }
  }
  return null;
}

