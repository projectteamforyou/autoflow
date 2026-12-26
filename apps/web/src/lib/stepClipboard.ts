/**
 * Editor clipboard for one step, or several. Kept in localStorage (not component state) so a step copied in
 * one flow can be pasted into another, also after a reload. What comes back is untrusted (another
 * tab, an older app version, a hand-edited value), so it is re-validated with the core schema.
 */
import { StepSchema, type Step } from "@autoflow/core";

const KEY = "af.editor.clip";
/** Fallback when localStorage is unavailable (private mode, quota): same-session copy & paste still works. */
let memory: string | null = null;
/** The last write did not reach localStorage and the older value could not be removed either: only `memory` is current. */
let storageStale = false;

export function copyStep(step: Step | Step[]): void {
  const text = JSON.stringify(step);
  memory = text;
  try {
    localStorage.setItem(KEY, text);
    storageStale = false;
  } catch {
    // Private mode / quota: the in-memory copy is used. The key may still hold an OLDER step, which
    // paste would otherwise prefer — remove it (removing needs no quota).
    try {
      localStorage.removeItem(KEY);
      storageStale = false;
    } catch {
      storageStale = true;
    }
  }
}

/** The first copied step. */
export const readCopiedStep = (): Step | null => readCopiedSteps()?.[0] ?? null;

/** The copied steps with schema defaults applied, or null when there are none or one of them is not a valid step. */
export function readCopiedSteps(): Step[] | null {
  let text = memory;
  try {
    if (!storageStale) text = localStorage.getItem(KEY) ?? memory;
  } catch {
    /* fall back to memory */
  }
  if (!text) return null;
  try {
    const x: unknown = JSON.parse(text);
    const all = (Array.isArray(x) ? x : [x]).map((s) => StepSchema.safeParse(s));
    return all.length && all.every((r) => r.success) ? all.map((r) => r.data!) : null;
  } catch {
    return null;
  }
}

export function clearCopiedStep(): void {
  memory = null;
  storageStale = false;
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}
