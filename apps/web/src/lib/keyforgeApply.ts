import { calledFlows, type Flow, type InputProfile } from "@autoflow/core";
import { invoke, hasNativeBridge } from "../platform";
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
  const r = await invoke("profiles_apply", { profiles, enabled: true, ...(library.length ? { library } : {}) });
  await kv.set(KEYFORGE_APPLIED_KEY, true).catch(() => undefined);
  return r;
}

export async function wasApplied(): Promise<boolean> {
  if (!hasNativeBridge) return false;
  return (await kv.get<boolean>(KEYFORGE_APPLIED_KEY).catch(() => undefined)) === true;
}
