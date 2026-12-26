import { invoke } from "../platform";
import { t } from "../i18n";
import { pickOnScreen } from "./pickPoint";
import { useStore } from "./store";

/** An area of the screen, picked by two opposite corners, in px of its monitor; null when cancelled. */
export async function pickArea(): Promise<{ region: { x: number; y: number; w: number; h: number }; display?: string } | null> {
  const a = await pickOnScreen();
  const b = a && (await pickOnScreen());
  if (!a || !b) return null;
  const displays = await invoke("displays_list", {}).catch(() => []);
  const d = displays.find((m) => (a.display ? m.id === a.display.id : m.primary)) ?? displays[0];
  if (!d) return null;
  if ((a.display?.id ?? d.id) !== (b.display?.id ?? d.id)) {
    useStore.getState().toast("warning", t("editor.pickAreaTwo"));
    return null;
  }
  const [x, y] = [Math.round(Math.min(a.x, b.x) * d.bounds.w), Math.round(Math.min(a.y, b.y) * d.bounds.h)];
  const region = { x, y, w: Math.max(1, Math.round(Math.abs(a.x - b.x) * d.bounds.w)), h: Math.max(1, Math.round(Math.abs(a.y - b.y) * d.bounds.h)) };
  // Without a monitor the area counts from the primary one's corner.
  return d.primary ? { region } : { region, display: d.id };
}
