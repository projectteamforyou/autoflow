/**
 * Windows app window behaviour (Settings → Window, the pin button in the top bar): what the close
 * button does, minimize to tray, always on top, and whether a run gives the clipboard back. The app
 * stores them itself so they apply before this page has loaded; this module mirrors them and keeps
 * the tray texts in the app's language.
 */
import { useSyncExternalStore } from "react";
import type { TrayLabels, WindowPrefs } from "@autoflow/core";
import { getLocale, onLocaleChange, t } from "../i18n";
import { invoke, onBridgeEvent, platform } from "../platform";

/** Only the Windows app has a window and a tray to configure. */
export const hasWindowPrefs = platform === "windows";

let prefs: WindowPrefs | null = null;
const subs = new Set<() => void>();

function publish(next: WindowPrefs): void {
  prefs = next;
  subs.forEach((s) => s());
}

/** What risky steps of a flow use (risk.ts), as the Windows app names it in its question. */
const PERMISSIONS = ["perm.input", "perm.clipboard", "perm.apps", "perm.browser", "perm.windows", "perm.network", "perm.files", "perm.screen", "perm.notifications"] as const;

/** Texts of the tray, dialogs and notices in the current language; the app fills in their `{placeholders}`. */
export function trayLabels(): TrayLabels {
  return {
    show: t("tray.show"),
    hide: t("tray.hide"),
    alwaysOnTop: t("tray.alwaysOnTop"),
    halt: t("tray.halt"),
    quit: t("tray.quit"),
    stillRunning: t("tray.stillRunning"),
    stillRunningBody: t("tray.stillRunningBody"),
    haltName: t("editor.stopHotkey"),
    approveRisk: t("notice.approveRisk"),
    approveScreen: t("notice.approveScreen"),
    approveDisplay: t("notice.approveDisplay"),
    failed: t("notice.failed"),
    notStarted: t("notice.notStarted"),
    someNotStarted: t("notice.someNotStarted"),
    unknownFlow: t("notice.unknownFlow"),
    stillPaused: t("notice.stillPaused"),
    notApproved: t("notice.notApproved"),
    keyTaken: t("notice.keyTaken"),
    keyUsedBy: t("notice.keyUsedBy"),
    keyUsedTwice: t("notice.keyUsedTwice"),
    recordingFull: t("notice.recordingFull"),
    recordingFullBody: t("notice.recordingFullBody"),
    run: t("tray.run"),
    suspend: t("tray.suspend"),
    permissions: Object.fromEntries(PERMISSIONS.map((k) => [k, t(k)])),
  };
}

let started = false;
let lastLabelsLocale: string | null = null;

/** Loads the stored preferences and keeps the tray in the app's language. Safe to call twice. */
export function startWindowPrefs(): void {
  if (!hasWindowPrefs || started) return;
  started = true;
  onBridgeEvent((e) => {
    if (e.kind === "windowPrefs") publish(e.prefs);
  });
  const sendLabels = () => {
    const loc = getLocale();
    if (loc === lastLabelsLocale) return;
    lastLabelsLocale = loc;
    // An older app without these commands simply keeps its English tray.
    void invoke("window_prefs_set", { prefs: { labels: trayLabels() } }).then(publish, () => undefined);
  };
  void invoke("window_prefs_get", {}).then(publish, () => undefined);
  sendLabels();
  onLocaleChange(sendLabels);
}

/** Changes some preferences; resolves with what the app stored. */
export async function setWindowPrefs(patch: Partial<WindowPrefs>): Promise<WindowPrefs> {
  const next = await invoke("window_prefs_set", { prefs: patch });
  publish(next);
  return next;
}

/** The current preferences, or null until the app has answered (or outside the Windows app). */
export function useWindowPrefs(): WindowPrefs | null {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => void subs.delete(cb);
    },
    () => prefs,
    () => prefs,
  );
}

/** Test hook. */
export function resetWindowPrefsForTests(): void {
  prefs = null;
  started = false;
  lastLabelsLocale = null;
  subs.clear();
}
