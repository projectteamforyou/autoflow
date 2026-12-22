import { t } from "../i18n";
import { invoke, platform } from "../platform";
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

/**
 * "Pick on screen": the app's crosshair. Resolves with the point as 0..1 of its monitor, or null when the
 * person cancelled or it could not be shown — the second is said, or the button just looks dead (Android
 * without the accessibility service is the usual case).
 */
export async function pickOnScreen(): Promise<PickedAt | null> {
  try {
    const r = await invoke("pick_point", {});
    // Stored relative to its monitor, the point replays there even if the monitors move.
    const d = r.displayId ? (await invoke("displays_list", {}).catch(() => [])).find((m) => m.id === r.displayId) : undefined;
    if (d) return { x: r4((r.x - d.bounds.x) / d.bounds.w), y: r4((r.y - d.bounds.y) / d.bounds.h), display: { id: d.id, primary: d.primary } };
    return { x: r4(r.x / r.screen.width), y: r4(r.y / r.screen.height) };
  } catch (e) {
    const toast = useStore.getState().toast;
    if (platform === "android" && (e as { code?: unknown } | null)?.code === "permission") toast("error", t("editor.pickA11yOff"), { label: t("triggers.a11y.turnOn"), run: () => void requestAccessibility() });
    // Both apps answer "… cancelled" when the person closed the crosshair, and "… timed out" when nothing was picked.
    else if (!/cancel|timed out/i.test(errorText(e))) toast("error", errorText(e));
    return null;
  }
}
