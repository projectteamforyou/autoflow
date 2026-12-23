/**
 * Going back: the page behind this one, and what Android's Back closes before it leaves the page.
 */
import { useEffect, useRef } from "react";
import type { NavigateFunction } from "react-router-dom";
import { openModalCount } from "./modalStack";

/**
 * To the page this one was opened from. Opening the parent instead would put this page behind it: Back came to it
 * again and again. `parent`: for a page opened directly (new tab, shared link, app restart).
 */
export function goBack(navigate: NavigateFunction, parent: string): void {
  if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) navigate(-1);
  else navigate(parent, { replace: true });
}

const layers: (() => boolean | void)[] = [];

/**
 * While `open`, Android's Back calls `close` instead of leaving the page (sheets and menus that are no dialogs).
 * `close` answers false when there was nothing in the way.
 */
export function useBackCloses(open: boolean, close: () => boolean | void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const layer = () => latest.current();
    layers.push(layer);
    return () => void layers.splice(layers.indexOf(layer), 1);
  }, [open]);
}

/** Android's Back key: true when it closed something. */
export function closeOnBack(): boolean {
  if (openModalCount() > 0) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }
  for (let i = layers.length - 1; i >= 0; i--) if (layers[i]!() !== false) return true;
  return false;
}
