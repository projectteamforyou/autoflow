/**
 * A look at "Auto clicker" on the start page makes a flow. Each look used to leave another one of the same name in the
 * library: the next new flow now takes the place of those that were made that way and never touched. Until then they
 * stay, so Back and a second tab find them.
 */
import { walkSteps, type Flow } from "@autoflow/core";
import { useStore } from "./store";

const content = (f: Flow): string => JSON.stringify({ ...f, updatedAt: "", revision: 0 });
const fresh = new Map<string, string>();

export function markFresh(f: Flow): void {
  fresh.set(f.id, content(f));
}

/** Made on the start page and not changed yet. */
export const isFresh = (id: string): boolean => fresh.has(id);

/** The user changed it: it is theirs from this moment, whether or not the change is stored yet. */
export function touched(id: string): void {
  fresh.delete(id);
}

/** Another flow runs it, or a key starts it. */
function inUse(id: string): boolean {
  const { flows, profiles } = useStore.getState();
  let used = profiles.some((p) => p.layers.some((l) => l.mappings.some((m) => m.to.kind === "flow" && m.to.flowId === id)));
  for (const f of flows) if (!used && f.id !== id) walkSteps(f.steps, (s) => void (used ||= s.type === "runFlow" && s.flowId === id));
  return used;
}

/** Before another new flow is made. */
export async function dropUntouched(): Promise<void> {
  for (const [id, was] of [...fresh]) {
    fresh.delete(id);
    const st = useStore.getState();
    const f = st.flows.find((x) => x.id === id);
    // An open run, or one in the history (which may still be loading): somebody uses it.
    if (!f || content(f) !== was || !st.runsLoaded || st.active?.flowId === id || st.runs.some((r) => r.flowId === id) || inUse(id)) continue;
    await st.deleteFlow(id).catch(() => undefined);
  }
}
