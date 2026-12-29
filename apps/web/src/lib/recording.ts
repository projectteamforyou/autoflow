import { MAX_TOTAL_STEPS, countSteps, createFlow, eventsToSteps, newId, type BridgeResult, type Flow, type Hotkey, type RecordedEvent, type Step } from "@autoflow/core";
import { hasNativeBridge, invoke, platform } from "../platform";
import { getLocale, t } from "../i18n";
import { errorText } from "./errorText";
import { tryInvoke } from "./native";
import { useStore } from "./store";

const MODIFIER_KEYS = new Set(["control", "alt", "shift", "meta", "altgraph"]);

/**
 * A recording that was ended with the emergency-stop hotkey ends with that key press itself
 * (modifiers going down, possibly the key). Those trailing key events are dropped so the new flow
 * does not finish by pressing the stop hotkey — replaying that would halt the run.
 */
export function trimStopHotkey(events: RecordedEvent[], hotkey: Hotkey): RecordedEvent[] {
  // The recorder reports a number pad key by its name or by what it types.
  const typed = (k: string) => {
    const pad = /^numpad(.+)$/i.exec(k)?.[1]?.toLowerCase();
    return pad ? ({ add: "+", subtract: "-", multiply: "*", divide: "/", decimal: "." }[pad] ?? pad) : k.toLowerCase();
  };
  const key = typed(hotkey.key);
  let end = events.length;
  while (end > 0) {
    const e = events[end - 1]!;
    if (e.kind !== "keyDown" && e.kind !== "keyUp") break;
    const k = typed(e.key);
    if (!MODIFIER_KEYS.has(k) && k !== key) break;
    // The stop key counts only with the hotkey's modifiers held; a plain press of the same key was the user's own.
    // Its release may come after theirs: fingers leave the keys in any order.
    if (k === key && e.kind === "keyDown" && hotkey.modifiers.some((m) => !e.modifiers.includes(m))) {
      const release = events.findIndex((x, i) => i >= end && x.kind === "keyUp" && typed(x.key) === key);
      if (release >= 0) end = release + 1;
      break;
    }
    end--;
  }
  return end === events.length ? events : events.slice(0, end);
}

/**
 * The run limit a recording needs. Replaying takes as long as recording did, so with the usual 10 minutes a
 * longer recording always stopped before its end. Never below the limit from Settings, at most the schema's 7 days.
 */
export function recordingRunLimit(events: readonly { t: number }[], settingMs: number): number {
  const span = events.length ? events[events.length - 1]!.t - events[0]!.t : 0;
  return Math.min(7 * 86_400_000, Math.max(settingMs, Math.ceil((span * 1.25) / 60_000 + 1) * 60_000));
}

/** Recorders on screen: the recording key is theirs while there is one. */
let recorders = 0;
export const recorderOpen = (): boolean => recorders > 0;
export function claimRecorder(): () => void {
  recorders++;
  return () => void recorders--;
}

export interface Recorded {
  steps: Step[];
  /** The run limit the recording needs, starting from the given one. */
  runLimit: (settingMs: number) => number;
  /** What the flow that holds the steps has to know about the screen. */
  screen: Pick<Flow, "screen" | "onMissingDisplay">;
}

/** The steps of a recording. `stopKey`: the hotkey it was ended with is not part of the macro. */
export async function recordedSteps(r: BridgeResult<"record_stop">, stopKey?: Hotkey): Promise<Recorded> {
  const events = stopKey ? trimStopHotkey(r.events, stopKey) : r.events;
  // With several monitors, points are stored relative to the monitor they were recorded on.
  const displays = await invoke("displays_list", {}).catch(() => []);
  const multi = displays.length > 1;
  const steps = eventsToSteps(events, { maskedLabel: t("record.maskedStep"), ...(platform === "windows" ? { keyboard: true, doubleClickMs: DOUBLE_CLICK_MS } : {}), ...(platform === "android" ? androidTouch(r.screen.scale) : {}), ...(multi ? { displays } : { screen: { width: r.screen.width, height: r.screen.height } }) });
  if (r.missed) useStore.getState().toast("warning", t("record.missed", { n: r.missed }), { label: t("common.ok"), run: () => undefined });
  return { steps, runLimit: (ms) => recordingRunLimit(events, ms), screen: multi ? { onMissingDisplay: "ask" as const } : { screen: r.screen } };
}

/** Saves a recording as a flow of its own; null when nothing was recorded. */
export async function saveRecording(rec: Recorded): Promise<Flow | null> {
  const { settings, saveFlow } = useStore.getState();
  if (!rec.steps.length) return null;
  const name = t("canvas.recordedName", { date: new Intl.DateTimeFormat(getLocale(), { dateStyle: "short", timeStyle: "short" }).format(new Date()) });
  const parts = inParts(rec.steps);
  // The first part is saved last: it is the newest in the library, and the one that opens.
  let first: Flow | null = null;
  for (let i = parts.length - 1; i >= 0; i--) first = await save(parts[i]!, parts.length > 1 ? `${name} (${i + 1}/${parts.length})` : name);
  if (parts.length > 1) useStore.getState().toast("info", t("record.split", { n: parts.length }));
  return first;

  function save(steps: Step[], name: string) {
    return saveFlow(createFlow({ name, id: newId("f"), mode: "pro", icon: "sparkles", color: "#EF4444", limits: { maxDurationMs: rec.runLimit(settings.maxDurationMs) }, steps, ...rec.screen }), { snapshot: false, created: true });
  }
}

/** Android's own limits: how far a tap may slip (8 dp), when it is a long press, and how close two taps are a double tap. */
const androidTouch = (scale = 1) => ({ dragThreshold: Math.round(8 * scale), holdThresholdMs: 400, doubleGapMs: 300 });

/** Windows' own setting unless the user changed it. */
export const DOUBLE_CLICK_MS = 500;

/** A flow holds a limited number of steps: what a very long recording has beyond that goes into further flows. */
export function inParts(steps: Step[], max = MAX_TOTAL_STEPS): Step[][] {
  const parts: Step[][] = [[]];
  let n = 0;
  for (const s of steps) {
    const size = countSteps([s]);
    if (n + size > max && n) {
      parts.push([]);
      n = 0;
    }
    parts[parts.length - 1]!.push(s);
    n += size;
  }
  return parts;
}

/**
 * The page was loaded again while the recorder was running (Android makes the screen anew, a reload): nothing on it
 * would show or stop the recording, so it ends here and what it caught is kept.
 */
export async function rescueRecording(): Promise<void> {
  if (!hasNativeBridge) return;
  const r = await tryInvoke("record_stop", {});
  if (!r.ok || !r.value?.events?.length) return;
  try {
    const f = await saveRecording(await recordedSteps(r.value));
    if (f) useStore.getState().toast("success", t("canvas.recordingSaved", { name: f.name }), { label: t("copilot.showDraft"), run: () => void (location.hash = `#/flows/${f.id}`) });
  } catch (e) {
    useStore.getState().toast("error", errorText(e));
  }
}
