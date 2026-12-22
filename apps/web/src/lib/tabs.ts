/**
 * Several AutoFlow tabs open at once. Every tab works on its own copy of the library, runs and settings; a
 * tab that kept an old copy showed deleted flows and, worse, wrote its old settings (sync position, halt
 * hotkey, paused triggers) over newer ones. Each write is announced here and the other tabs read that
 * record again from IndexedDB.
 */
import type { StoreName } from "./db";

/** `key` "" means the whole store. */
export type TabChange = { store: StoreName; key: string };

let channel: BroadcastChannel | null = null;

function open(): BroadcastChannel | null {
  if (channel) return channel;
  try {
    channel = new BroadcastChannel("autoflow");
    // Node (tests) keeps the process alive for an open channel; browsers have no unref.
    (channel as { unref?: () => void }).unref?.();
  } catch {
    channel = null; // very old WebView or an opaque origin: tabs then work on their own, as before
  }
  return channel;
}

export function announce(store: StoreName, key: IDBValidKey | undefined): void {
  // The version history and the other key-value records are read from IndexedDB whenever they are needed.
  if (store === "versions" || (store === "kv" && key !== "settings" && key !== "")) return;
  try {
    open()?.postMessage({ store, key: String(key ?? "") } satisfies TabChange);
  } catch {
    /* channel closed while the page goes away */
  }
}

/** Calls `apply` with what other tabs changed, collected for a moment (an import writes hundreds of flows). */
export function listenToTabs(apply: (changes: TabChange[]) => void, waitMs = 150): () => void {
  const ch = open();
  if (!ch) return () => undefined;
  const waiting = new Map<string, TabChange>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onMessage = (e: MessageEvent<TabChange>) => {
    if (typeof e.data?.store !== "string" || typeof e.data.key !== "string") return;
    waiting.set(`${e.data.store}:${e.data.key}`, e.data);
    timer ??= setTimeout(() => {
      timer = undefined;
      const all = [...waiting.values()];
      waiting.clear();
      apply(all);
    }, waitMs);
  };
  ch.addEventListener("message", onMessage as (e: Event) => void);
  return () => {
    clearTimeout(timer);
    ch.removeEventListener("message", onMessage as (e: Event) => void);
  };
}
