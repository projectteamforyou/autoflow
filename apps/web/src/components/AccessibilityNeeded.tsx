/**
 * Android: hotkey and app triggers (and start hotkeys) are registered by `triggers_sync` even while the
 * AutoFlow accessibility service is off, and then never fire. These show that on the flow (Library / Home
 * badge, editor trigger section) with one tap to the permission screen. Nothing renders elsewhere, nor
 * while the state is unknown.
 */
import { useEffect } from "react";
import type { Flow } from "@autoflow/core";
import { Icon } from "./Icon";
import { useT } from "../i18n";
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

/** Keeps the store's `accessibilityOn` current: at start, when the app comes back from Settings, and on the service's own events. */
export function useAccessibilityWatch(ready: boolean): void {
  useEffect(() => {
    if (platform !== "android" || !ready) return;
    void refreshAccessibility();
    const onVisible = () => document.visibilityState === "visible" && void refreshAccessibility();
    document.addEventListener("visibilitychange", onVisible);
    const off = onBridgeEvent((e) => {
      if (e.kind === "permission" && e.permission === "accessibility") useStore.getState().setAccessibilityOn(e.granted);
    });
    return () => {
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
