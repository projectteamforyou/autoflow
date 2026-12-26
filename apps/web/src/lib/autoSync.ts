/**
 * Sync without being asked, on devices that remember the key (Settings → "Remember on this device"): when the app opens,
 * is online or in front again, and half a minute after a change. It says something only when there is something to know.
 * What happens to the flows is up to `syncNow`, the same as for the button: nothing is overwritten without a copy.
 */
import { t } from "../i18n";
import { forgetKey, recallKey } from "./account";
import { ApiError } from "./api";
import { errorText } from "./errorText";
import { useStore } from "./store";
import { SyncKeyError, syncNow } from "./sync";

export const AFTER_CHANGE_MS = 30_000;
/** Going back and forth between two apps is no reason to ask the server each time. */
const MIN_GAP_MS = 60_000;

/** How often to look whether the editor that is in the way has been closed. */
const EDITOR_MS = 5_000;

/** An editor holds its own copy of what it shows: another device's version arrives once it is closed. */
const editing = () => /^#\/(flows|keyforge)\/[^/?]/.test(location.hash);

export function startAutoSync(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  /** Something is waiting to go up (or to be tried again). */
  let due = true;
  const said = new Set<string>();
  const once = (key: string, text: string) => {
    if (said.has(key)) return;
    said.add(key);
    useStore.getState().toast("warning", text);
  };

  const later = (ms: number) => {
    due = true;
    timer ??= setTimeout(() => {
      timer = undefined;
      void run();
    }, ms);
  };
  const run = async () => {
    if (document.visibilityState === "hidden" || navigator.onLine === false) return;
    if (!(await recallKey())) return;
    if (editing()) return void later(EDITOR_MS);
    last = Date.now();
    due = false;
    try {
      const r = await syncNow();
      if (r.conflicts) useStore.getState().toast("warning", t("sync.autoConflicts", { n: r.conflicts }));
      for (const x of r.refused ?? []) once(`refused:${x.name}`, `${x.name}: ${errorText(x.error)}`);
    } catch (e) {
      due = true;
      if (e instanceof SyncKeyError) {
        // Someone started over with another passphrase: this key opens nothing any more.
        await forgetKey();
        useStore.getState().toast("warning", t("sync.wrongKey"));
      } else if (e instanceof ApiError && e.code === "business_plan_required") once("plan", t("billing.requiredBody"));
      // No connection, a busy server, signed out meanwhile: tried again next time; Settings shows when the last sync was.
    }
  };
  const back = () => void ((due || Date.now() - last >= MIN_GAP_MS) && run());

  const unsubscribe = useStore.subscribe((s, before) => {
    if (s.flows !== before.flows || s.profiles !== before.profiles) later(AFTER_CHANGE_MS);
  });
  window.addEventListener("online", back);
  document.addEventListener("visibilitychange", back);
  void run();
  return () => {
    clearTimeout(timer);
    unsubscribe();
    window.removeEventListener("online", back);
    document.removeEventListener("visibilitychange", back);
  };
}
