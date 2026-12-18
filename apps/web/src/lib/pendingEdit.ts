/**
 * The editor saves 700 ms after the last edit. Closing the tab, reloading or the app being killed inside
 * that window flushes the save on `pagehide`, but Chromium (so also the Windows WebView2 and the Android
 * WebView) drops IndexedDB writes started while the page unloads: the edit was lost. localStorage is
 * written synchronously and survives, so the flushed flow is parked there as well and saved on the next
 * start (lib/store.ts `init`), unless the stored flow is already newer or gone (deleted in another tab).
 */
import type { Flow } from "@autoflow/core";

const KEY = "af.pendingEdit";

interface Pending {
  flow: Flow;
  /** Date.now() when parked; a stored flow with a later updatedAt already has this edit (or a newer one). */
  at: number;
}

export interface PendingStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

const storage = (): PendingStorage | undefined => {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
};

/** Parks the editor's unsaved flow (synchronously). Never throws: a full or blocked storage just skips it. */
export function parkPendingEdit(flow: Flow, now = Date.now(), s = storage()): void {
  try {
    s?.setItem(KEY, JSON.stringify({ flow, at: now } satisfies Pending));
  } catch {
    /* quota / blocked: the IndexedDB flush is all there is */
  }
}

/** Drops the parked edit once the editor saved it itself (only when it is still the one for `flowId`). */
export function clearPendingEdit(flowId: string, s = storage()): void {
  try {
    const raw = s?.getItem(KEY);
    if (raw && (JSON.parse(raw) as Pending).flow?.id === flowId) s?.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

/**
 * Takes (and removes) the parked edit if it is newer than what is stored. `find` looks the flow up among
 * the ones loaded from IndexedDB; not found = the flow is gone (deleted), so the edit is dropped too.
 */
export function takePendingEdit(find: (id: string) => Flow | undefined, s = storage()): Flow | null {
  let raw: string | null | undefined;
  try {
    raw = s?.getItem(KEY);
    if (raw) s?.removeItem(KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Pending;
    if (!p?.flow || typeof p.flow.id !== "string" || typeof p.at !== "number") return null;
    const stored = find(p.flow.id);
    if (!stored) return null;
    const savedAt = Date.parse(stored.updatedAt);
    return Number.isFinite(savedAt) && savedAt >= p.at ? null : p.flow;
  } catch {
    return null;
  }
}
