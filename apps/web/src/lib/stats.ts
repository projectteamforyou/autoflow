/**
 * Anonymous public counters (same as the website footer): one visit per app session, a heartbeat
 * while visible ("online now"), and totals for the About screen. No account, IP or device data.
 */
import { useEffect, useState } from "react";
import { useStore } from "./store";
import { shell } from "../platform";

export interface PublicStats {
  visitsTotal: number;
  onlineNow: number;
  downloads: { windows: number; android: number; total: number };
}

const surface = shell === "tauri" ? "windows" : shell === "capacitor" ? "android" : "app";
const base = () => useStore.getState().settings.apiUrl.replace(/\/+$/, "");

/**
 * Automated browsers (smoke tests, link checkers, crawlers that run JS) and dev servers are not people: counting them
 * fills "online now" and the funnel with sessions that never come back, which hides real drop-off.
 */
export function isAutomated(): boolean {
  if (typeof navigator === "undefined") return true;
  if (navigator.webdriver) return true;
  // "CUBOT" is a phone brand in Android user agents (e.g. "Android 12; CUBOT P50"), not a crawler.
  if (/HeadlessChrome|Lighthouse|bot\b|crawler|spider/i.test(navigator.userAgent.replace(/cubot/gi, ""))) return true;
  return import.meta.env.DEV && import.meta.env.MODE !== "test";
}

function sessionId(): { sid: string; isNew: boolean } {
  try {
    const existing = sessionStorage.getItem("af-sid");
    if (existing) return { sid: existing, isNew: false };
  } catch {
    /* private mode */
  }
  const a = crypto.getRandomValues(new Uint8Array(16));
  const sid = `a${[...a].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  try {
    sessionStorage.setItem("af-sid", sid);
  } catch {
    /* ignore */
  }
  return { sid, isNew: true };
}

async function hit(sid: string, newVisit: boolean): Promise<void> {
  await fetch(`${base()}/v1/stats/hit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, surface, newVisit }), keepalive: true }).catch(() => undefined);
}

// --- Anonymous funnel (API db/stats.ts FUNNEL_EVENTS): where people stop, never who they are ---------------

export type FunnelEvent = "first_open" | "intro_done" | "intro_skip" | "flow_created" | "first_flow" | "first_run" | "run_ok" | "run_failed" | "return_d1" | "return_d7";

const EV_KEY = "af.ev";
/** Run results counted per device per day, at most: a schedule every minute must not flood the counters. */
const RUNS_PER_DAY = 30;

interface EvState {
  /** UTC day number of the first open on this device. */
  first?: number;
  /** One-time events already sent. */
  once?: string[];
  /** Run results sent today: [day, count]. */
  runs?: [number, number];
}

/** Local calendar day number (a return "the next day" means the next day where the user is, not UTC). */
const today = () => {
  const d = new Date();
  return Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
};
function readEv(): EvState {
  try {
    return JSON.parse(localStorage.getItem(EV_KEY) ?? "{}") as EvState;
  } catch {
    return {};
  }
}
function writeEv(s: EvState) {
  try {
    localStorage.setItem(EV_KEY, JSON.stringify(s));
  } catch {
    /* private mode: events may repeat, which only over-counts */
  }
}

function send(event: FunnelEvent): void {
  if (typeof window === "undefined" || typeof fetch === "undefined" || isAutomated()) return;
  void fetch(`${base()}/v1/stats/event`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ surface, event }), keepalive: true }).catch(() => undefined);
}

/** Counts a funnel step. One-time steps (first_open, first_flow, first_run, return_*) are sent once per device. */
export function track(event: FunnelEvent): void {
  const st = readEv();
  const once = new Set(st.once ?? []);
  const sendOnce = (e: FunnelEvent) => {
    if (once.has(e)) return;
    once.add(e);
    send(e);
  };
  if (event === "first_open" || event === "first_flow" || event === "first_run" || event === "return_d1" || event === "return_d7") sendOnce(event);
  else if (event === "run_ok" || event === "run_failed") {
    const d = today();
    const [day, n] = st.runs ?? [d, 0];
    const count = day === d ? n : 0;
    if (count >= RUNS_PER_DAY) return;
    st.runs = [d, count + 1];
    send(event);
  } else send(event);
  st.once = [...once];
  writeEv(st);
}

/** App start: first open on this device, or a return on a later day (1+ and 7+ days after the first open). */
function trackOpen(): void {
  const st = readEv();
  const d = today();
  if (st.first === undefined) {
    st.first = d;
    // Someone who used AutoFlow before this counter existed (intro done or flows saved) is not a new install:
    // count their return days from today, but never a "first open".
    const s0 = useStore.getState();
    const existing = s0.settings.onboarded || s0.flows.length > 0;
    // Their returns are not part of the new-install cohort either (the dashboard divides returns by first opens).
    if (existing) st.once = [...new Set([...(st.once ?? []), "first_open", "first_flow", "first_run", "return_d1", "return_d7"])];
    writeEv(st);
    if (!existing) track("first_open");
    return;
  }
  if (d - st.first >= 1) track("return_d1");
  if (d - st.first >= 7) track("return_d7");
}

let started = false;
export function startPresence(): void {
  if (started || typeof window === "undefined" || isAutomated()) return;
  started = true;
  // The funnel needs the saved settings (new install or not): wait until the library has loaded.
  if (useStore.getState().ready) trackOpen();
  else {
    const stop = useStore.subscribe((x) => {
      if (!x.ready) return;
      stop();
      trackOpen();
    });
  }
  const { sid, isNew } = sessionId();
  void hit(sid, isNew);
  setInterval(() => document.visibilityState === "visible" && void hit(sid, false), 60_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") navigator.sendBeacon?.(`${base()}/v1/stats/leave`, new Blob([JSON.stringify({ sid })], { type: "text/plain" }));
    else void hit(sid, false);
  });
}

export function usePublicStats(): PublicStats | null {
  const [s, setS] = useState<PublicStats | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`${base()}/v1/stats`)
        .then((r) => (r.ok ? (r.json() as Promise<PublicStats>) : null))
        .then((v) => alive && v && setS(v))
        .catch(() => undefined);
    void load();
    const id = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  return s;
}
