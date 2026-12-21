/**
 * "{n} runs failed since you were last here" (Home). A scheduled or triggered run that fails while the user is
 * away only shows a toast, which is gone after a restart, so a returning user never learns it.
 *
 * Rule: the user is "away" from the moment the page was last hidden (stored in localStorage, so it survives a
 * restart) until the moment it became visible again (app start, or coming back from the tray / background).
 * Only failed runs that ENDED inside that window count. A run that fails while the page is visible ends after the
 * window and is never counted: the user saw it (toast, Pulse bar). Dismissing closes the window.
 * The very first visit has no stored time: it is stored now and nothing is shown.
 */
import { useSyncExternalStore } from "react";
import type { RunRecord } from "./store";

export const LAST_SEEN_KEY = "af.lastSeen";

function readLastSeen(): number | null {
  try {
    const v = Number(globalThis.localStorage?.getItem(LAST_SEEN_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function writeLastSeen(at: number): void {
  try {
    globalThis.localStorage?.setItem(LAST_SEEN_KEY, String(at));
  } catch {
    // private mode / storage blocked: the callout just never shows
  }
}

export interface AwayWindow {
  from: number;
  to: number;
}

let away: AwayWindow | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** The page became visible (or the app started): the window is [last time the page was hidden, now]. */
export function arrive(now = Date.now()): void {
  const last = readLastSeen();
  if (last === null) writeLastSeen(now);
  away = last !== null && last < now ? { from: last, to: now } : null;
  emit();
}

/** The page is hidden (minimized, tray, app switch, closing): the user is no longer looking. */
export function leave(now = Date.now()): void {
  writeLastSeen(now);
}

/** "Dismiss": everything up to now counts as seen. */
export function dismissAway(now = Date.now()): void {
  writeLastSeen(now);
  away = null;
  emit();
}

export function awayWindow(): AwayWindow | null {
  return away;
}

/** Failed runs that ended while the user was away, newest first. */
export function failedWhileAway(runs: readonly RunRecord[], w: AwayWindow | null): RunRecord[] {
  if (!w) return [];
  return runs
    .filter((r) => {
      if (r.status !== "failed") return false;
      const end = r.endedAt ?? r.startedAt + r.durationMs;
      return end > w.from && end <= w.to;
    })
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
}

export function useAwayFailures(runs: readonly RunRecord[]): RunRecord[] {
  const w = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    awayWindow,
    awayWindow,
  );
  return failedWhileAway(runs, w);
}

let installed = false;
/** Installed once at start-up (Home is part of the main bundle), so leaving from any page is recorded. */
export function installAwayTracking(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  // Started hidden (autostart into the tray): the user arrives when the window is first shown.
  if (document.visibilityState !== "hidden") arrive();
  document.addEventListener("visibilitychange", () => (document.visibilityState === "hidden" ? leave() : arrive()));
  // Older WebViews do not always fire visibilitychange when the window closes.
  window.addEventListener("pagehide", () => leave());
}
