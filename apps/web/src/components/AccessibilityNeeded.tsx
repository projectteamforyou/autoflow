/**
 * Android: hotkey and app triggers (and start hotkeys) are registered by `triggers_sync` even while the
 * AutoFlow accessibility service is off, and then never fire. These show that on the flow (Library / Home
 * badge, editor trigger section) with one tap to the permission screen. Nothing renders elsewhere, nor
 * while the state is unknown.
 */
import { useEffect } from "react";
import { calledFlows, type Flow } from "@autoflow/core";
import { Icon } from "./Icon";
import { t, useT } from "../i18n";
import { confirmDialog, useDialogs } from "../lib/dialog";
import { useStore } from "../lib/store";
import { tryInvoke } from "../lib/native";
import { askForNotices, useNotices } from "../lib/notices";
import { armedFlows, needsAccessibility, needsUnlocked, startsHere } from "../lib/triggers";
import { onBridgeEvent, platform } from "../platform";

/** Re-reads whether the accessibility service and notifications are on (Android only). */
export async function refreshAccessibility(): Promise<void> {
  if (platform !== "android") return;
  const r = await tryInvoke("permissions_status", {});
  const row = (name: string) => (r.ok && Array.isArray(r.value) ? r.value.find((p) => p?.permission === name) : undefined);
  const a11y = row("accessibility");
  const notices = row("notifications");
  useStore.getState().setAccessibilityOn(a11y ? !!a11y.granted : null);
  useNotices.setState({ on: notices ? !!notices.granted : null });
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

const startsAlone = (flow: Flow): boolean => flow.trigger.type !== "manual" && startsHere(flow, "android");

/** A flow starts by itself now: its failures can only be told in a notification. Not in the editor, in the middle of a choice. */
async function askWhenArmed(): Promise<void> {
  const st = useStore.getState();
  if (!st.settings.onboarded || st.active || useDialogs.getState().stack.length || /^#\/(flows|new)\/./.test(location.hash)) return;
  if (armedFlows(st.flows, st.settings.pausedTriggers, "android").some(startsAlone)) await askForNotices();
}

/** Keeps the store's `accessibilityOn` current: at start, when the app comes back from Settings, and on the service's own events. */
export function useAccessibilityWatch(ready: boolean): void {
  useEffect(() => {
    if (platform !== "android" || !ready) return;
    const offer = () => useStore.getState().accessibilityOn === true && void offerWaitingRun();
    const stop = useStore.subscribe((s, before) => s.accessibilityOn !== before.accessibilityOn && offer());
    void refreshAccessibility();
    offer();
    // A moment later: the page is there, and a question of its own comes first.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void askWhenArmed(), 1500);
    };
    const stopArmed = useStore.subscribe((s, before) => (s.flows !== before.flows || s.settings !== before.settings) && armed());
    window.addEventListener("hashchange", armed);
    armed();
    const onVisible = () => document.visibilityState === "visible" && void refreshAccessibility();
    document.addEventListener("visibilitychange", onVisible);
    const off = onBridgeEvent((e) => {
      if (e.kind === "permission" && e.permission === "accessibility") useStore.getState().setAccessibilityOn(e.granted);
      if (e.kind === "permission" && e.permission === "notifications") useNotices.setState({ on: e.granted });
    });
    return () => {
      clearTimeout(timer);
      stopArmed();
      window.removeEventListener("hashchange", armed);
      stop();
      document.removeEventListener("visibilitychange", onVisible);
      off();
    };
  }, [ready]);
}

type Watched = Pick<Flow, "id" | "trigger" | "hotkeys" | "steps">;

const calledBy = (flow: Watched): Flow[] => {
  const { flows } = useStore.getState();
  return calledFlows([flow as Flow], (id) => flows.find((f) => f.id === id));
};

/** What of this flow does not work until the accessibility service is on: how it starts, or only its taps. */
function useNeedsAccessibility(flow: Watched): "start" | "taps" | null {
  const on = useStore((s) => s.accessibilityOn);
  if (platform !== "android" || on !== false) return null;
  const needs = needsAccessibility(flow, calledBy(flow));
  return needs.length === 0 ? null : needs.some((n) => n !== "taps") ? "start" : "taps";
}
const WHY = { start: "triggers.a11y.body", taps: "triggers.a11y.taps" };

/** It starts by itself, and nobody would hear that it failed. */
function useUnheard(flow: Watched): boolean {
  const on = useNotices((s) => s.on);
  return platform === "android" && on === false && startsAlone(flow as Flow);
}
const allowNotices = () => void tryInvoke("permission_request", { permission: "notifications" });

/** Compact badge for flow lists. One at a time: without the service there is nothing to be told of. */
export function AccessibilityBadge({ flow }: { flow: Watched }) {
  const t = useT();
  const needs = useNeedsAccessibility(flow);
  const unheard = useUnheard(flow);
  if (!needs && !unheard) return null;
  return (
    <button type="button" className="badge warn" title={t(needs ? WHY[needs] : "notif.off")} onClick={() => (needs ? void requestAccessibility() : allowNotices())}>
      <Icon name="TriangleAlert" size={12} /> <span className="truncate">{t(needs ? "triggers.a11y.badge" : "notif.badge")}</span>
    </button>
  );
}

/** Callouts for the editor's trigger section. */
export function AccessibilityCallout({ flow }: { flow: Watched }) {
  const t = useT();
  const needs = useNeedsAccessibility(flow);
  const unheard = useUnheard(flow);
  const unlocked = platform === "android" && needsUnlocked(flow, calledBy(flow));
  return (
    <>
      {needs && (
        <div className="callout warn small stack-sm" role="status">
          <div><Icon name="TriangleAlert" size={16} /> {t(WHY[needs])}</div>
          <div><button type="button" className="btn sm" onClick={() => void requestAccessibility()}>{t("triggers.a11y.turnOn")}</button></div>
        </div>
      )}
      {unlocked && <div className="callout info small"><Icon name="Lock" size={16} /> <span>{t("triggers.unlocked")}</span></div>}
      {unheard && (
        <div className="callout warn small stack-sm" role="status">
          <div><Icon name="TriangleAlert" size={16} /> {t("notif.off")}</div>
          <div><button type="button" className="btn sm" onClick={allowNotices}>{t("notif.allow")}</button></div>
        </div>
      )}
    </>
  );
}
