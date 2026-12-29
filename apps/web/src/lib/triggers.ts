/**
 * Trigger helpers shared by the Library badges and the native trigger sync (pure, unit-tested).
 *
 * A flow is "armed" when the native side has something to watch for it: a non-manual trigger or a
 * start hotkey. Pausing keeps the flow untouched and only leaves it out of `triggers_sync`.
 */
import { TRIGGER_CAPABILITIES, childLists, hotkeyToString, parseCron, type Flow, type Hotkey, type Platform, type Step } from "@autoflow/core";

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
 * like (the service keeps the process alive that listens); and whatever starts it, its taps ("taps", also those of the
 * flows it calls). `triggers_sync` registers them anyway,
 * so without the service they silently never fire. Empty = nothing needs it.
 */
export function needsAccessibility(flow: Pick<Flow, "trigger" | "hotkeys" | "steps">, called: readonly Pick<Flow, "steps">[] = []): Array<"hotkey" | "appEvent" | "deviceEvent" | "taps"> {
  const out: Array<"hotkey" | "appEvent" | "deviceEvent" | "taps"> = [];
  if (flow.trigger.type === "hotkey" || flow.hotkeys.start) out.push("hotkey");
  if (flow.trigger.type === "appEvent") out.push("appEvent");
  if (flow.trigger.type === "deviceEvent" && flow.trigger.event !== "bootCompleted") out.push("deviceEvent");
  if (flow.trigger.type !== "manual" && drivesInput([flow, ...called])) out.push("taps");
  return out;
}

/** Android: this flow taps and may start while nobody holds the phone, which then has to be on and unlocked. */
export const needsUnlocked = (flow: Pick<Flow, "trigger" | "steps">, called: readonly Pick<Flow, "steps">[] = []): boolean =>
  ["schedule", "deviceEvent", "notification"].includes(flow.trigger.type) && drivesInput([flow, ...called]);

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

/** `triggers_sync` reports the recording key under this name when it cannot be registered. */
export const RECORD_KEY = "record";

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
        // One key may stop (or pause) several flows: it acts on those that run.
        if (a.role === b.role && (a.role === "stop" || a.role === "pause")) continue;
        // Two app-scoped triggers for different apps can never fire at the same time.
        if (a.app !== undefined && b.app !== undefined && a.app !== b.app) continue;
        (out[a.flow.id] ??= []).push({ combo: hotkeyToString(a.hotkey), role: a.role, otherFlowId: b.flow.id, otherFlowName: b.flow.name, otherRole: b.role });
      }
    }
  }
  return out;
}

/**
 * Why the native schedulers would refuse this cron expression (same grammar as crates/engine schedule.rs
 * and the Android engine's Cron.kt: 5 fields, `*`/`?`, lists, ranges, steps, JAN–DEC / SUN–SAT, weekday
 * 0–7), or null when it is fine. `@hourly`/`@daily`-style shortcuts are accepted everywhere (Android's
 * Cron.kt and the Rust scheduler expand the same table, case-insensitively).
 * Without this an invalid expression was saved silently and the trigger never fired (the web app runs
 * no schedules; the desktop app only reported it after the next trigger sync).
 */
export function cronProblem(expr: string): string | null {
  try {
    parseCron(expr);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
