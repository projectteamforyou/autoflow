/**
 * What the apps offer outside their window: flows in the tray (Windows), launcher shortcuts and the Quick Settings tile
 * (Android). A flow asked for there is started here, with everything the Run button asks.
 */
import { useSyncExternalStore } from "react";
import type { Flow } from "@autoflow/core";
import { hasNativeBridge, invoke, onBridgeEvent, platform } from "../platform";
import { t } from "../i18n";
import { startFlow } from "./actions";
import { useDialogs } from "./dialog";
import { errorText } from "./errorText";
import { tryInvoke } from "./native";
import { useStore } from "./store";
import { noteSuspended } from "./suspended";

const MOST = 10;

/** Favourites first, then what was run last; flows that were never run and are no favourites are left out. */
export function quickFlows(flows: readonly Flow[], runs: readonly { flowId: string }[]): { id: string; name: string }[] {
  const last = new Map<string, number>();
  runs.forEach((r, i) => void (last.has(r.flowId) || last.set(r.flowId, i)));
  const at = (f: Flow) => last.get(f.id) ?? Infinity;
  return flows
    .filter((f) => f.steps.length > 0 && f.targets.includes(platform) && (f.favorite || last.has(f.id)))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || at(a) - at(b))
    .slice(0, MOST)
    .map((f) => ({ id: f.id, name: f.name }));
}

let suspended = false;
const subs = new Set<() => void>();
const setSuspended = (on: boolean) => {
  noteSuspended(on);
  suspended = on;
  subs.forEach((s) => s());
};
/** Windows: hotkeys, gestures, schedules and key mappings are switched off for now (tray). */
export const useSuspended = (): boolean => useSyncExternalStore((s) => (subs.add(s), () => void subs.delete(s)), () => suspended);
export const resume = (): Promise<unknown> => tryInvoke("suspend_set", { on: false });

/** Windows: the window may be in the tray, where nobody sees a question or why nothing runs. */
async function visibly(work: () => void | Promise<void>): Promise<void> {
  if (platform !== "windows") return void (await work());
  const show = () => void tryInvoke("window_show", {});
  const offs = [
    useDialogs.subscribe((s, b) => void (s.stack.length > b.stack.length && show())),
    useStore.subscribe((s, b) => void (s.toasts !== b.toasts && s.toasts.some((x) => (x.kind === "error" || x.kind === "warning") && !b.toasts.includes(x)) && show())),
  ];
  try {
    await work();
  } finally {
    offs.forEach((off) => off());
  }
}

/** `navigate` as of react-router: a run on its way may have to show a page. */
export function startQuick(navigate: (to: string) => void): () => void {
  if (!hasNativeBridge) return () => undefined;
  const run = (id: string) => {
    void visibly(() => {
      const f = useStore.getState().flows.find((x) => x.id === id);
      return f ? startFlow(f, navigate as never) : useStore.getState().toast("warning", t("quick.gone"));
    });
  };
  let sent = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sync = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const { flows, runs } = useStore.getState();
      const list = quickFlows(flows, runs);
      const key = JSON.stringify(list);
      if (key === sent) return;
      // An app from before 1.6 does not know it.
      void tryInvoke("quick_sync", { flows: list }).then((r) => void (r.ok && (sent = key)));
    }, 1000);
  };
  const off = onBridgeEvent((e) => {
    if (e.kind === "runRequest") run(e.flowId);
    else if (e.kind === "suspended") setSuspended(e.on);
  });
  const un = useStore.subscribe((s, b) => void ((s.flows !== b.flows || s.runs !== b.runs) && sync()));
  sync();
  void tryInvoke("run_requests", {}).then((r) => r.ok && Array.isArray(r.value) && r.value.forEach(run));
  if (platform === "windows") void tryInvoke("suspend_get", {}).then((r) => r.ok && r.value === true && setSuspended(true));
  return () => {
    clearTimeout(timer);
    off();
    un();
  };
}

/** A shortcut on the desktop or the home screen that runs this flow. */
export async function makeShortcut(f: Flow): Promise<void> {
  const toast = useStore.getState().toast;
  try {
    await invoke("flow_shortcut", { flowId: f.id, name: f.name });
  } catch (e) {
    return toast("error", (e as { code?: unknown } | null)?.code === "unsupported" ? t("quick.noPins") : errorText(e));
  }
  // Android's launcher asks and says the rest itself.
  if (platform === "windows") toast("success", t("quick.shortcutMade", { name: f.name }));
}
