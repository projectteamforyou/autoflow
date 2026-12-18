/**
 * The editors save shortly after the last edit (flow editor 700 ms, Keyforge profile editor 500 ms). Closing
 * the tab, reloading or the app being killed inside that window flushes the save on `pagehide`, but Chromium
 * (so also the Windows WebView2 and the Android WebView) drops IndexedDB writes started while the page
 * unloads: the edit was lost. localStorage is written synchronously and survives, so the flushed item is
 * parked there as well and saved on the next start (lib/store.ts `init`), unless the stored item is already
 * newer or gone (deleted in another tab).
 *
 * One slot per kind: only one flow editor and one profile editor are open at a time.
 */
import type { Flow, InputProfile } from "@autoflow/core";

export type PendingKind = "flow" | "profile";

const KEYS: Record<PendingKind, string> = { flow: "af.pendingEdit", profile: "af.pendingProfile" };

interface Item {
  id: string;
  updatedAt: string;
}

interface Pending<T extends Item> {
  item: T;
  /** Date.now() when parked; a stored item with a later updatedAt already has this edit (or a newer one). */
  at: number;
  /** Older builds parked flows as `{ flow, at }`. */
  flow?: T;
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

const parsed = <T extends Item>(raw: string): { item: T; at: number } | null => {
  const p = JSON.parse(raw) as Partial<Pending<T>> | null;
  const item = p?.item ?? p?.flow;
  if (!item || typeof item.id !== "string" || typeof p?.at !== "number") return null;
  return { item, at: p.at };
};

/** Parks an editor's unsaved item (synchronously). Never throws: a full or blocked storage just skips it. */
export function parkPending<T extends Item>(kind: PendingKind, item: T, now = Date.now(), s = storage()): void {
  try {
    s?.setItem(KEYS[kind], JSON.stringify({ item, at: now }));
  } catch {
    /* quota / blocked: the IndexedDB flush is all there is */
  }
}

/** Drops the parked item once the editor saved it itself (only when it is still the one for `id`). */
export function clearPending(kind: PendingKind, id: string, s = storage()): void {
  try {
    const raw = s?.getItem(KEYS[kind]);
    if (!raw) return;
    const p = parsed(raw);
    if (!p || p.item.id === id) s?.removeItem(KEYS[kind]);
  } catch {
    /* nothing to clear */
  }
}

/**
 * Takes (and removes) the parked item if it is newer than what is stored. `find` looks it up among the
 * ones loaded from IndexedDB; not found = the item is gone (deleted), so the edit is dropped too.
 */
export function takePending<T extends Item>(kind: PendingKind, find: (id: string) => T | undefined, s = storage()): T | null {
  let raw: string | null | undefined;
  try {
    raw = s?.getItem(KEYS[kind]);
    if (raw) s?.removeItem(KEYS[kind]);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const p = parsed<T>(raw);
    if (!p) return null;
    const stored = find(p.item.id);
    if (!stored) return null;
    const savedAt = Date.parse(stored.updatedAt);
    return Number.isFinite(savedAt) && savedAt >= p.at ? null : p.item;
  } catch {
    return null;
  }
}

// Flow editor (pages/editor/Editor.tsx).
export const parkPendingEdit = (flow: Flow, now = Date.now(), s = storage()) => parkPending("flow", flow, now, s);
export const clearPendingEdit = (flowId: string, s = storage()) => clearPending("flow", flowId, s);
export const takePendingEdit = (find: (id: string) => Flow | undefined, s = storage()) => takePending("flow", find, s);

// Keyforge profile editor (pages/Keyforge.tsx).
export const parkPendingProfile = (p: InputProfile, now = Date.now(), s = storage()) => parkPending("profile", p, now, s);
export const clearPendingProfile = (id: string, s = storage()) => clearPending("profile", id, s);
export const takePendingProfile = (find: (id: string) => InputProfile | undefined, s = storage()) => takePending("profile", find, s);
