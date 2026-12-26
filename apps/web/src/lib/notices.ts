/**
 * Android 13+ keeps an app's notifications off until the user allowed them. AutoFlow asked only for flows with a
 * notification step, so on most phones nothing said that a scheduled flow had failed, and a run had no Stop in the
 * notifications. Asked for once, with the reason, at the first run and when the first flow starts by itself.
 */
import { create } from "zustand";
import { t } from "../i18n";
import { platform } from "../platform";
import { confirmDialog } from "./dialog";
import { tryInvoke } from "./native";

const ASKED = "af.notificationsAsked";

/** Whether Android shows AutoFlow's notifications; null while unknown (and on every other platform). */
export const useNotices = create<{ on: boolean | null }>(() => ({ on: null }));

const asked = (): boolean => {
  try {
    return localStorage.getItem(ASKED) === "1";
  } catch {
    return true; // it could not be remembered, and would be asked with every run
  }
};

/** Asks when they are off and nobody was asked before. Goes on whatever the answer is. */
export async function askForNotices(): Promise<void> {
  if (platform !== "android" || asked()) return;
  const r = await tryInvoke("permissions_status", {});
  const row = r.ok && Array.isArray(r.value) ? r.value.find((p) => p?.permission === "notifications") : undefined;
  if (!row || row.granted) return;
  try {
    localStorage.setItem(ASKED, "1");
  } catch {
    return;
  }
  if (await confirmDialog({ title: t("notif.title"), body: t("notif.body"), confirmLabel: t("notif.allow"), cancelLabel: t("run.a11y.later") })) await tryInvoke("permission_request", { permission: "notifications", quiet: true });
}
