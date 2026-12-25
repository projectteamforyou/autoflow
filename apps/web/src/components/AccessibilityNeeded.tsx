/**
 * Android: hotkey and app triggers (and start hotkeys) are registered by `triggers_sync` even while the
 * AutoFlow accessibility service is off, and then never fire. These show that on the flow (Library / Home
 * badge, editor trigger section) with one tap to the permission screen. Nothing renders elsewhere, nor
 * while the state is unknown.
 */
import { useEffect } from "react";
import type { Flow } from "@autoflow/core";
import { Icon } from "./Icon";
import { t, useT } from "../i18n";
import { confirmDialog } from "../lib/dialog";
import { useStore } from "../lib/store";
import { tryInvoke } from "../lib/native";
import { needsAccessibility } from "../lib/triggers";
import { onBridgeEvent, platform } from "../platform";

/** Re-reads the accessibility state (Android only). */
export async function refreshAccessibility(): Promise<void> {
  if (platform !== "android") return;
  const r = await tryInvoke("permissions_status", {});
  const row = r.ok && Array.isArray(r.value) ? r.value.find((p) => p?.permission === "accessibility") : undefined;
  useStore.getState().setAccessibilityOn(row ? !!row.granted : null);
}

/** Opens the permission flow: the Android app shows its own disclosure (Play policy), then the system page. */
export async function requestAccessibility(): Promise<void> {
  const r = await tryInvoke("permission_request", { permission: "accessibility" });
  if (!r.ok && !(await tryInvoke("open_settings", { page: "accessibility" })).ok) useStore.getState().toast("error", r.error);
  void refreshAccessibility();
}

const WAITING = "af.runAfterA11y";
/** Longer ago, nobody remembers what they were about to run. */
const WAITS_MS = 15 * 60_000;

/** The user pressed Run and is sent to the system settings now. Stored: Android may close the page meanwhile. */
export function runWhenAccessible(flowId: string): void {
  try {
    localStorage.setItem(WAITING, JSON.stringify({ flowId, at: Date.now() }));
  } catch {
    /* then Run has to be pressed again, as before */
  }
}

/** Back from the settings with the service on: offers the run that was asked for. Many never pressed Run a second time. */
async function offerWaitingRun(): Promise<void> {
  let wait: { flowId?: string; at?: number } | null = null;
  try {
    wait = JSON.parse(localStorage.getItem(WAITING) ?? "null");
    localStorage.removeItem(WAITING);
  } catch {
    return;
  }
  const flow = wait && Date.now() - (wait.at ?? 0) < WAITS_MS ? useStore.getState().flows.find((f) => f.id === wait.flowId) : undefined;
  if (!flow || useStore.getState().active) return;
  if (await confirmDialog({ title: t("run.a11y.onTitle"), body: t("run.a11y.onBody", { name: flow.name }), confirmLabel: t("flows.run"), cancelLabel: t("run.a11y.later") })) {
    const now = useStore.getState().flows.find((f) => f.id === flow.id);
    if (now) await (await import("../lib/actions")).startFlow(now, () => undefined);
  }
}

/** Keeps the store's `accessibilityOn` current: at start, when the app comes back from Settings, and on the service's own events. */
export function useAccessibilityWatch(ready: boolean): void {
  useEffect(() => {
    if (platform !== "android" || !ready) return;
    const offer = () => useStore.getState().accessibilityOn === true && void offerWaitingRun();
    const stop = useStore.subscribe((s, before) => s.accessibilityOn !== before.accessibilityOn && offer());
    void refreshAccessibility();
    offer();
    const onVisible = () => document.visibilityState === "visible" && void refreshAccessibility();
    document.addEventListener("visibilitychange", onVisible);
    const off = onBridgeEvent((e) => {
      if (e.kind === "permission" && e.permission === "accessibility") useStore.getState().setAccessibilityOn(e.granted);
    });
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisible);
      off();
    };
  }, [ready]);
}

/** True when this flow has something that cannot fire until the accessibility service is on. */
export function useNeedsAccessibility(flow: Pick<Flow, "trigger" | "hotkeys">): boolean {
  const on = useStore((s) => s.accessibilityOn);
  return platform === "android" && on === false && needsAccessibility(flow).length > 0;
}

/** Compact badge for flow lists. */
export function AccessibilityBadge({ flow }: { flow: Pick<Flow, "trigger" | "hotkeys"> }) {
  const t = useT();
  if (!useNeedsAccessibility(flow)) return null;
  return (
    <button type="button" className="badge warn" title={t("triggers.a11y.body")} onClick={() => void requestAccessibility()}>
      <Icon name="TriangleAlert" size={12} /> <span className="truncate">{t("triggers.a11y.badge")}</span>
    </button>
  );
}

/** Callout for the editor's trigger section. */
export function AccessibilityCallout({ flow }: { flow: Pick<Flow, "trigger" | "hotkeys"> }) {
  const t = useT();
  if (!useNeedsAccessibility(flow)) return null;
  return (
    <div className="callout warn small stack-sm" role="status">
      <div><Icon name="TriangleAlert" size={16} /> {t("triggers.a11y.body")}</div>
      <div><button type="button" className="btn sm" onClick={() => void requestAccessibility()}>{t("triggers.a11y.turnOn")}</button></div>
    </div>
  );
}
