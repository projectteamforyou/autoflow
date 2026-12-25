/**
 * A look at "Auto clicker" on the start page makes a flow. Each look used to leave another one of the same name in the
 * library: the next new flow now takes the place of those that were made that way and never touched. Until then they
 * stay, so Back and a second tab find them.
 */
import type { Flow } from "@autoflow/core";
import { useStore } from "./store";

const content = (f: Flow): string => JSON.stringify({ ...f, updatedAt: "", revision: 0 });
const fresh = new Map<string, string>();

export function markFresh(f: Flow): void {
  fresh.set(f.id, content(f));
}

/** The user changed it: it is theirs from this moment, whether or not the change is stored yet. */
export function touched(id: string): void {
  fresh.delete(id);
}

/** Before another new flow is made. */
export async function dropUntouched(): Promise<void> {
  for (const [id, was] of [...fresh]) {
    fresh.delete(id);
    const st = useStore.getState();
    const f = st.flows.find((x) => x.id === id);
    // An open run, or one in the history (which may still be loading): somebody uses it.
    if (!f || content(f) !== was || !st.runsLoaded || st.active?.flowId === id || st.runs.some((r) => r.flowId === id)) continue;
    await st.deleteFlow(id).catch(() => undefined);
  }
}
