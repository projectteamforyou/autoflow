import type { BridgeArgs, BridgeEvent } from "@autoflow/core";
import { t } from "../i18n";
import { invoke, onBridgeEvent, pickBefore, platform } from "../platform";
import { errorText } from "./errorText";
import { requestAccessibility } from "../components/AccessibilityNeeded";
import { useStore } from "./store";

export interface PickedAt {
  x: number;
  y: number;
  /** The monitor the point is on; absent when the app does not say. */
  display?: { id: string; primary: boolean };
}

const r4 = (v: number) => +v.toFixed(4);

/** Picks this page is waiting for. */
let waiting = 0;

/**
 * Android may close the app's screen while the user is in another app to pick a place. The place then arrives at the new
 * page, where nobody waits for it: say where it was, so it can be typed in.
 */
export function announceLatePicks(): void {
  const say = (e: BridgeEvent) => {
    if (e.kind !== "pointPicked" || waiting > 0) return;
    const at = (p: { x: number; y: number }) => `${Math.round((p.x / e.screen.width) * 1000) / 10} % / ${Math.round((p.y / e.screen.height) * 1000) / 10} %`;
    // It stays until it is closed: nobody reads several places in a few seconds.
    if (e.points && e.points.length > 1) useStore.getState().toast("info", t("pick.lateMany", { list: e.points.map((p, i) => `${i + 1}: ${at(p)}`).join(", ") }), { label: t("common.ok"), run: () => undefined });
    else useStore.getState().toast("info", t("pick.late", { x: Math.round((e.x / e.screen.width) * 1000) / 10, y: Math.round((e.y / e.screen.height) * 1000) / 10 }));
  };
  const before = pickBefore();
  if (before) say(before);
  onBridgeEvent(say);
}

/**
 * "Pick on screen": the app's crosshair. Resolves with the point as 0..1 of its monitor, or null when the
 * person cancelled or it could not be shown — the second is said, or the button just looks dead (Android
 * without the accessibility service is the usual case).
 */
export async function pickOnScreen(): Promise<PickedAt | null> {
  return (await pick({}))[0] ?? null;
}

/**
 * The same for up to `max` places in one go, in the order they were tapped (Android; Windows picks one). Empty when it
 * was cancelled or could not be shown.
 */
export async function pickManyOnScreen(max: number): Promise<PickedAt[]> {
  // The app picks at least two at a time.
  if (max < 1) return [];
  return pick(max > 1 ? { many: true, max } : {});
}

async function pick(args: BridgeArgs<"pick_point">): Promise<PickedAt[]> {
  waiting++;
  try {
    const r = await invoke("pick_point", args);
    if (r.points?.length) return r.points.map((p) => ({ x: r4(p.x / r.screen.width), y: r4(p.y / r.screen.height) }));
    // Stored relative to its monitor, the point replays there even if the monitors move.
    const d = r.displayId ? (await invoke("displays_list", {}).catch(() => [])).find((m) => m.id === r.displayId) : undefined;
    if (d) return [{ x: r4((r.x - d.bounds.x) / d.bounds.w), y: r4((r.y - d.bounds.y) / d.bounds.h), display: { id: d.id, primary: d.primary } }];
    return [{ x: r4(r.x / r.screen.width), y: r4(r.y / r.screen.height) }];
  } catch (e) {
    const toast = useStore.getState().toast;
    if (platform === "android" && (e as { code?: unknown } | null)?.code === "permission") toast("error", t("editor.pickA11yOff"), { label: t("triggers.a11y.turnOn"), run: () => void requestAccessibility() });
    // Both apps answer "… cancelled" when the person closed the crosshair, and "… timed out" when nothing was picked.
    else if (!/cancel|timed out/i.test(errorText(e))) toast("error", errorText(e));
    return [];
  } finally {
    waiting--;
  }
}
