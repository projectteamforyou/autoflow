import { calledFlows, type Flow, type InputProfile } from "@autoflow/core";
import { useSyncExternalStore } from "react";
import { invoke, hasNativeBridge, onBridgeEvent } from "../platform";
import { kv } from "./db";

/** Set once the user applied Keyforge profiles on this device; the app then re-applies them on every start and edit. */
export const KEYFORGE_APPLIED_KEY = "keyforgeApplied";

/** Flows that "run flow" mappings start, plus the flows those call: the native side may not have them otherwise. */
export function profileLibrary(profiles: InputProfile[], flows: Flow[]): Flow[] {
  const ids = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (o.kind === "flow" && typeof o.flowId === "string") ids.add(o.flowId);
      Object.values(o).forEach(walk);
    }
  };
  walk(profiles.filter((p) => p.enabled !== false));
  const direct = flows.filter((f) => ids.has(f.id));
  const nested = calledFlows(direct, (id) => flows.find((f) => f.id === id));
  const seen = new Set<string>();
  return [...direct, ...nested].filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)));
}

/** Applies the profiles on this device (Windows/Android). */
export async function applyProfiles(profiles: InputProfile[], flows: Flow[]) {
  const library = profileLibrary(profiles, flows);
  let r: Awaited<ReturnType<typeof invoke<"profiles_apply">>>;
  try {
    r = await invoke("profiles_apply", { profiles, enabled: true, ...(library.length ? { library } : {}) });
  } catch (e) {
    // Said on the screen as well: "On" beside a profile that did not take effect sends people looking for a mistake in it.
    set({ applied: false, active: null });
    throw e;
  }
  set({ applied: true, active: r.active ?? null });
  await kv.set(KEYFORGE_APPLIED_KEY, true).catch(() => undefined);
  return r;
}

export async function wasApplied(): Promise<boolean> {
  listen();
  if (!hasNativeBridge) return false;
  return (await kv.get<boolean>(KEYFORGE_APPLIED_KEY).catch(() => undefined)) === true;
}

export interface KeyforgeState {
  /** Whether the profiles take effect on this device; null until it is known. */
  applied: boolean | null;
  /** The profile that is in use right now (it follows the app in front). */
  active: string | null;
}
let state: KeyforgeState = { applied: null, active: null };
const listeners = new Set<() => void>();
const set = (next: KeyforgeState) => {
  state = next;
  for (const l of listeners) l();
};
/** For the life of the page: the active profile changes on every page, also when all is suspended from the tray. */
let listening = false;
const listen = () => {
  if (listening) return;
  listening = true;
  onBridgeEvent((e) => e.kind === "profileActivated" && set({ ...state, active: e.profileId }));
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  listen();
  if (state.applied === null) void wasApplied().then((yes) => state.applied === null && set({ ...state, applied: yes }));
  return () => void listeners.delete(l);
};
/** What Keyforge does on this device, for the screens that show it. */
export const useKeyforgeState = (): KeyforgeState => useSyncExternalStore(subscribe, () => state);
