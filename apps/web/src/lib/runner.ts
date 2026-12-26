/**
 * Run orchestration for every surface:
 * - "canvas": the TypeScript engine against the SandboxBackend (browser, previews, practice)
 * - "native": the Rust (Windows) or Kotlin (Android) executor through the bridge
 * Both feed the same Pulse bar and Ledger.
 */
import { createElement } from "react";
import {
  usesScreenCoordinates,
  FlowRun,
  SandboxBackend,
  type DisplayInfo,
  type PracticeWorld,
  calledFlows,
  walkSteps,
  type Flow,
  type Platform,
  type RiskReport,
  type RunEvent,
  type RunResult,
  type SandboxEffect,
  type ScreenInfo,
  type BridgeEvent,
  type Value,
} from "@autoflow/core";
import { useStore, type ActiveRun, type RunRecord } from "./store";
import { confirmDialog } from "./dialog";
import { vault } from "./crypto";
import { t } from "../i18n";
import { hasNativeBridge, invoke, onBridgeEvent, platform } from "../platform";
import { drivesInput, hasStep } from "./triggers";
import { errorText } from "./errorText";
import { tryInvoke } from "./native";
import { askForNotices } from "./notices";
import { awayWindow } from "./awayFailures";
import { db } from "./db";
import { historyIncomplete } from "./schedulesSeen";
import { requestAccessibility, runWhenAccessible } from "../components/AccessibilityNeeded";

interface Live {
  runId: string;
  record: RunRecord;
  engine?: FlowRun;
  /** What the run bar shows of this run, also while another one is in it. */
  shown: ActiveRun;
  /** Latest value of every variable set so far, short enough to show. */
  vars: Map<string, string>;
  stepTypes?: Map<string, string>;
  /** First step of the only loop: a new round begins with it. */
  roundStep?: string;
  pausedAt?: number;
}

const live = new Map<string, Live>();

function simulatedPlatform(flow: Flow): Platform {
  if (flow.targets.includes("windows")) return "windows";
  if (flow.targets.includes("android")) return "android";
  return "web";
}

export async function askRisk(report: RiskReport): Promise<boolean> {
  return confirmDialog({
    title: t("run.risk.title"),
    tone: report.level === "high" ? "danger" : "warning",
    body: createElement(
      "div",
      { className: "stack-sm" },
      createElement("p", null, t("run.risk.body", { score: report.score })),
      createElement(
        "ul",
        { className: "bullets" },
        report.findings.filter((f) => f.needsConfirm).map((f, i) => createElement("li", { key: i }, t(f.key))),
      ),
    ),
    confirmLabel: t("run.risk.approve"),
  });
}

export async function askScreenChange(rec: ScreenInfo, now: ScreenInfo): Promise<boolean> {
  return confirmDialog({
    title: t("run.screen.title"),
    tone: "warning",
    body: t("run.screen.body", { from: `${rec.width}×${rec.height} @${rec.scale}x`, to: `${now.width}×${now.height} @${now.scale}x` }),
    confirmLabel: t("run.screen.continue"),
  });
}

function begin(flow: Flow, where: "canvas" | "native", runId: string, plat: Platform, partial = false, adopted = false, waiting = false): Live {
  const record: RunRecord = { id: runId, flowId: flow.id, flowName: flow.name, platform: plat, where, status: "running", actions: 0, iterations: 0, durationMs: 0, startedAt: Date.now(), events: [], ...(partial ? { partial: true } : {}) };
  const l: Live = { runId, record, shown: { runId, flowId: flow.id, flowName: flow.name, where, state: "preflight", startedAt: Date.now(), actions: 0 }, vars: new Map(), stepTypes: new Map() };
  const top = flow.steps.filter((s) => !s.disabled);
  const loop = top.length === 1 && top[0]!.type === "loop" ? top[0]! : undefined;
  // Of a run that was going before this page: how many rounds it has done is not known.
  if (!adopted && loop?.mode === "count" && loop.count && !loop.condition) {
    l.roundStep = loop.body.find((s) => !s.disabled && !s.onError)?.id;
    if (l.roundStep) l.shown.rounds = loop.count;
  }
  walkSteps(flow.steps, (s) => void l.stepTypes!.set(s.id, s.type));
  live.set(runId, l);
  // The app may be killed or the battery run empty: a run without an end is then still in the history (`settleUnfinished`).
  // One that waits at the start bar is not one yet ([onEvent] stores it when it begins).
  if (waiting) l.shown = { ...l.shown, state: "waiting" };
  if (where === "native" && !adopted && !waiting) void useStore.getState().startRun({ ...record, events: [] }).catch((e) => console.warn("run start not saved", e));
  useStore.getState().setActive(l.shown);
  return l;
}

export const liveRuns = () => [...live.values()].map((l) => ({ flowId: l.record.flowId, startedAt: l.record.startedAt }));

/** A run of this flow is under way here or in the native executor. */
export function isFlowRunning(flowId: string): boolean {
  // One that still waits at the bar over the other apps has not begun: Run again takes its place.
  return [...live.values()].some((l) => l.record.flowId === flowId && l.shown.state !== "waiting");
}

function show(l: Live, patch: Partial<ActiveRun>): void {
  l.shown = { ...l.shown, ...patch };
  useStore.getState().setActive((a) => (a && a.runId === l.runId ? l.shown : a));
}

/** Characters of a value or log line kept in the run history. A clipboard of a megabyte, read twice a second, filled the memory. */
const LOG_TEXT_MAX = 2_000;
const cut = (s: string) => (s.length > LOG_TEXT_MAX ? `${s.slice(0, LOG_TEXT_MAX)}… (${s.length})` : s);

export function shortEvent(e: RunEvent): RunEvent {
  if (e.type === "log" && e.message.length > LOG_TEXT_MAX) return { ...e, message: cut(e.message) };
  if (e.type !== "var" || typeof e.value === "number" || typeof e.value === "boolean" || e.value === null) return e;
  if (typeof e.value === "string") return e.value.length > LOG_TEXT_MAX ? { ...e, value: cut(e.value) } : e;
  const text = JSON.stringify(e.value) ?? "";
  return text.length > LOG_TEXT_MAX ? { ...e, value: cut(text) } : e;
}

function onEvent(l: Live, e: RunEvent): void {
  l.record.events.push(shortEvent(e));
  if (l.record.events.length > 2500) {
    l.record.events.splice(0, 500);
    l.record.dropped = (l.record.dropped ?? 0) + 500; // the Ledger says how much of the log is missing
  }
  if (e.type === "var") l.vars.set(e.name, typeof e.value === "string" ? e.value.slice(0, 200) : (JSON.stringify(e.value) ?? "").slice(0, 200));
  if (e.type === "stepStart" && e.stepId === l.roundStep) show(l, { round: Math.min((l.shown.round ?? 0) + 1, l.shown.rounds!), roundsSince: l.shown.roundsSince ?? Date.now() });
  // The bar over the other apps was tapped: the run begins now, not when Run was pressed.
  if (l.shown.state === "waiting") {
    l.record.startedAt = Date.now();
    show(l, { state: "preflight", startedAt: l.record.startedAt });
    void useStore.getState().startRun({ ...l.record, events: [] }).catch((err) => console.warn("run start not saved", err));
  }
  if (e.type === "state") {
    // The pace is that of the rounds, not of the time somebody had it paused.
    if (e.state === "paused") l.pausedAt = Date.now();
    else if (l.pausedAt) {
      if (l.shown.roundsSince) show(l, { roundsSince: l.shown.roundsSince + (Date.now() - l.pausedAt) });
      l.pausedAt = undefined;
    }
  }
  if (e.type === "state") show(l, { state: e.state, countdownMs: e.state === "countdown" ? l.shown.countdownMs : undefined });
  else if (e.type === "countdown") show(l, { countdownMs: e.remainingMs });
  // Paused at a breakpoint: the bar names the step that comes next, not the one before it.
  else if (e.type === "breakpoint") show(l, { stepId: e.stepId, stepType: l.stepTypes?.get(e.stepId) ?? l.shown.stepType });
  else if (e.type === "stepStart") show(l, { stepId: e.stepId, stepType: e.stepType, actions: l.shown.actions + (["click", "move", "drag", "scroll", "key", "type"].includes(e.stepType) ? 1 : 0) });
}

/** Runs whose end this page has seen, also while it is still being stored. */
const ended = new Set<string>();

async function end(l: Live, result: RunResult): Promise<void> {
  live.delete(l.runId);
  ended.add(l.runId);
  Object.assign(l.record, { status: result.status, reason: result.reason, error: result.error, actions: result.actions, iterations: result.iterations, steps: result.steps, durationMs: result.durationMs, endedAt: Date.now() });
  const st = useStore.getState();
  // The run is over either way: a failed history write (full storage) must not leave the run bar
  // stuck on "running" and every later run refused as "already running".
  // A schedule may have started this run during a longer one: that one gets the bar (and its Stop button) back.
  st.setActive((a) => (a && a.runId === l.runId ? ([...live.values()].at(-1)?.shown ?? null) : a));
  // Cancelled at the bar over the other apps, or replaced by another Run: nothing has happened.
  if (l.shown.state === "waiting" && result.status === "stopped") {
    await db.delete("runs", l.runId).catch(() => undefined);
    return useStore.setState((s) => ({ runs: s.runs.filter((r) => r.id !== l.runId) }));
  }
  await st.recordRun(l.record).catch((e) => console.warn("run history not saved", e));
  void import("./stats").then((m) => {
    m.track(result.status === "failed" ? "run_failed" : "run_ok");
    m.track("first_run");
  });
  // The practice page says how it ended; there the notice only covered the button next to it.
  const seen = l.record.where === "canvas" && location.hash.startsWith("#/canvas");
  if (seen && result.status !== "failed") return;
  if (result.status === "completed") st.toast("success", t("run.done", { name: l.record.flowName }));
  else if (result.status === "stopped") st.toast("info", t("run.stopped", { name: l.record.flowName }));
  else failureToast(l.record, result);
}

/**
 * A failed run: the toast leads to the fix. Android with the accessibility service off → turn it on; otherwise the
 * Ledger entry, which names the failed step, says what to do about this kind of error and opens the step.
 * The same failure again (a schedule firing every minute) replaces the earlier toast instead of piling up.
 */
function failureToast(record: RunRecord, result: RunResult): void {
  const st = useStore.getState();
  const err = result.error;
  const text = t("run.failed", { name: record.flowName, error: err?.message || (err ? t(`errcat.${err.category}`) : "") });
  for (const old of st.toasts) if (old.text === text) st.dismissToast(old.id);
  const a11yOff = platform === "android" && record.where === "native" && err?.category === "permission" && st.accessibilityOn !== true;
  st.toast(
    "error",
    text,
    a11yOff
      ? { label: t("triggers.a11y.turnOn"), run: () => void requestAccessibility() }
      : {
          label: t("run.details"),
          run: () => {
            location.hash = `#/ledger/${encodeURIComponent(record.id)}`;
          },
        },
  );
  // It is in the history as well; left open, it lay over the buttons of whatever page came next.
  const id = useStore.getState().toasts.at(-1)?.id;
  if (id !== undefined && !a11yOff) setTimeout(() => useStore.getState().dismissToast(id), 15_000);
}

export interface CanvasRunOptions {
  onEffect?: (e: SandboxEffect) => void;
  screen?: ScreenInfo;
  debug?: boolean;
  speed?: number;
  skipCountdown?: boolean;
  inputs?: Record<string, Value>;
  notify?: (title: string, body: string) => void;
  /** Simulated monitors, pixels and scenes (Stage / multi-monitor practice). */
  world?: PracticeWorld;
  displays?: DisplayInfo[];
  /** "Run from here" / "Run only this step": the Ledger marks the record as a partial run. */
  partial?: boolean;
}

/** onMissingDisplay "ask" on the canvas: the same question native runs ask in a system dialog. */
export async function askMissingDisplay(label: string): Promise<boolean> {
  return confirmDialog({ title: t("stage.missing.title"), tone: "warning", body: t("stage.missing.body", { display: label }), confirmLabel: t("stage.missing.usePrimary") });
}

/** Runs a flow in the Practice Canvas sandbox (real engine, virtual screen). */
export async function runInCanvas(flow: Flow, opts: CanvasRunOptions = {}): Promise<{ run: FlowRun; done: Promise<RunResult>; backend: SandboxBackend }> {
  const plat = simulatedPlatform(flow);
  const runId = `canvas_${Date.now().toString(36)}`;
  // Read the vault before the run is marked active, so a failure here cannot leave a phantom run.
  const secrets = await vault.snapshot();
  const l = begin(flow, "canvas", runId, plat, opts.partial);
  const flows = useStore.getState().flows;
  const backend = new SandboxBackend({
    platform: plat,
    screen: opts.screen,
    onEffect: opts.onEffect,
    notify: opts.notify,
    confirm: (msg, signal) => confirmDialog({ title: t("run.confirmStep"), body: msg, confirmLabel: t("common.yes"), cancelLabel: t("common.no") }, signal),
    actionDelayMs: Math.round(60 / (opts.speed ?? 1)),
    world: opts.world,
    displays: opts.displays,
  });
  const run = new FlowRun(flow, backend, {
    onEvent: (e) => onEvent(l, e),
    confirmRisk: askRisk,
    confirmScreenChange: async () => true, // the virtual screen always matches by construction
    confirmMissingDisplay: askMissingDisplay,
    resolveFlow: (id) => flows.find((f) => f.id === id),
    secret: (name) => secrets[name],
    debug: opts.debug,
    skipCountdown: opts.skipCountdown ?? true,
    inputs: opts.inputs,
  });
  l.engine = run;
  const done = run.start().then(async (r) => {
    await end(l, r);
    return r;
  });
  return { run, done, backend };
}

/**
 * Events of native runs nobody has claimed yet. The executor starts the run before `run_start` answers,
 * so its first events (and, for a short flow without a countdown, even `runEnded`) can arrive before
 * `runNative` knows the run id; `claimEarly` replays them. Runs started by triggers are claimed by their
 * `triggerRun` event (sent right after the start); the caps bound what an unknown run can leave behind.
 */
const early = new Map<string, Extract<BridgeEvent, { kind: "run" | "runEnded" }>[]>();
const MAX_EARLY_RUNS = 8;
const MAX_EARLY_EVENTS = 200;

function holdEarly(e: Extract<BridgeEvent, { kind: "run" | "runEnded" }>): void {
  let list = early.get(e.runId);
  if (!list) {
    if (early.size >= MAX_EARLY_RUNS) early.delete(early.keys().next().value!);
    early.set(e.runId, (list = []));
  }
  // Keep the end of a run even when its start overflowed the buffer.
  if (list.length >= MAX_EARLY_EVENTS) list.splice(0, 1);
  list.push(e);
}

function dispatchRunEvent(l: Live, e: Extract<BridgeEvent, { kind: "run" | "runEnded" }>): void {
  if (e.kind === "run") {
    if (e.dropped) {
      l.record.dropped = (l.record.dropped ?? 0) + e.dropped;
      // Starts are missing among them: no count is better than a wrong one.
      l.roundStep = undefined;
      show(l, { round: undefined });
    }
    onEvent(l, e.event);
  } else void end(l, e.result);
}

function claimEarly(l: Live): void {
  const list = early.get(l.runId);
  if (!list) return;
  early.delete(l.runId);
  for (const e of list) if (live.get(l.runId) === l) dispatchRunEvent(l, e);
}

let bridgeAttached = false;
/** Listens to the native executor from app start, so runs started by hotkeys, gestures and schedules reach the run bar and the Ledger. */
export function attachRunBridge(): void {
  attachBridge();
}
function attachBridge(): void {
  if (bridgeAttached || !hasNativeBridge) return;
  bridgeAttached = true;
  onBridgeEvent((e: BridgeEvent) => {
    if (e.kind === "run" || e.kind === "runEnded") {
      const l = live.get(e.runId);
      if (l) dispatchRunEvent(l, e);
      else holdEarly(e);
    } else if (e.kind === "triggerRun") {
      if (live.has(e.runId)) return;
      const flow = useStore.getState().flows.find((f) => f.id === e.flowId);
      // A flow deleted meanwhile: its buffered events age out of `early`.
      if (flow) claimEarly(begin(flow, "native", e.runId, platform, false, false, e.waiting));
    } else if (e.kind === "gesture") {
      useStore.getState().logGesture(e.report);
    } else if (e.kind === "hotkey" && e.action === "halt") {
      useStore.getState().toast("warning", t("pulse.halted"));
    }
  });
  void adopt();
}

/**
 * Runs that were started before this page was loaded (Android made the screen anew, the page was reloaded): without
 * this they went on with no run bar, no Stop button and no entry in the Ledger.
 */
async function adopt(): Promise<void> {
  const r = await tryInvoke("runs_active", {}); // apps before 1.5.1 do not know it
  for (const x of (r.ok && r.value?.runs) || []) {
    const flow = useStore.getState().flows.find((f) => f.id === x.flowId);
    if (!flow || live.has(x.runId)) continue;
    const l = begin(flow, "native", x.runId, platform, false, true);
    l.record.startedAt = x.startedAt;
    show(l, { startedAt: x.startedAt, state: x.waiting ? "waiting" : x.paused ? "paused" : "running" });
    claimEarly(l);
    void db.get<RunRecord>("runs", x.runId).then((was) => was?.partial && (l.record.partial = true), () => undefined);
  }
  if (r.ok) {
    await settleUnfinished(new Set((r.value?.runs ?? []).map((x) => x.runId)));
    // Only now are all runs known that began without this page.
    void import("./missedRuns").then((m) => m.watchSchedules());
  }
}

/** False when the page was loaded again in the same window of the app. */
function firstPage(): boolean {
  try {
    const again = sessionStorage.getItem("af.page") === "1";
    sessionStorage.setItem("af.page", "1");
    return !again;
  } catch {
    return true;
  }
}

/** Ends of runs this page did not see: from the app's own notes, and the runs that never came to an end. */
async function settleUnfinished(going: ReadonlySet<string>): Promise<void> {
  if (!useStore.getState().runsLoaded) await new Promise<void>((done) => { const off = useStore.subscribe((s) => { if (s.runsLoaded) { off(); done(); } }); });
  const st = useStore.getState();
  // Windows: the page alone was loaded again, the app went on. A run may have ended in between, nobody knows how.
  const sameApp = !firstPage();
  // A few at a time; the ones that are stored are acknowledged with the next question.
  let known = false; // apps before 1.5.4 and Windows do not know the command
  let ack: string[] = [];
  let received = 0;
  for (let i = 0; i < 20; i++) {
    const finished = await tryInvoke("runs_finished", ack.length ? { ack } : {});
    known ||= finished.ok;
    const list = (finished.ok && finished.value?.runs) || [];
    ack = [];
    received += list.length;
    for (const x of list) {
      const r = x.result;
      const was = useStore.getState().runs.find((y) => y.id === x.runId);
      try {
        if (!was || was.status === "running")
          await st.recordRun({ id: x.runId, flowId: x.flowId, flowName: x.flowName, platform, where: "native", status: r.status, reason: r.reason, error: r.error, actions: r.actions, iterations: r.iterations, steps: r.steps, durationMs: r.durationMs, startedAt: x.startedAt, endedAt: x.endedAt, events: x.events.map(shortEvent) });
        ack.push(x.runId);
      } catch (e) {
        console.warn("run history not saved", e);
      }
    }
    if (!ack.length) break;
  }
  // The app keeps only the newest of them: with many, older runs of a rare schedule may be gone.
  if (received >= 12) historyIncomplete();
  for (const x of useStore.getState().runs) {
    if (x.status !== "running" || live.has(x.id) || going.has(x.id) || ended.has(x.id)) continue;
    // It ended while this page was starting: its end was heard, but not whose it was.
    const end = early.get(x.id)?.find((e) => e.kind === "runEnded");
    if (end?.kind === "runEnded") {
      const r = end.result;
      early.delete(x.id);
      await st.recordRun({ ...x, stored: undefined, status: r.status, reason: r.reason, error: r.error, actions: r.actions, iterations: r.iterations, steps: r.steps, durationMs: r.durationMs, endedAt: Date.now() }).catch((e) => console.warn("run history not saved", e));
      continue;
    }
    if (!known && (platform === "android" || sameApp)) {
      await st.deleteRun(x.id).catch(() => undefined);
      continue;
    }
    await st.recordRun({ ...x, stored: undefined, events: [], status: "failed", reason: "interrupted", endedAt: awayWindow()?.to ?? Date.now(), error: { stepId: "", path: "", message: t("run.interrupted"), category: "environment" } }).catch((e) => console.warn("run history not saved", e));
  }
  useStore.setState((s) => ({ runs: [...s.runs].sort((a, b) => b.startedAt - a.startedAt) }));
}

/** Runs a flow on this device's native executor (Windows / Android app). */
export async function runNative(flow: Flow, inputs?: Record<string, unknown>, opts: { transient?: boolean } = {}): Promise<string | null> {
  attachBridge();
  // The approval passed to the executor has to cover the flows this one calls ("run flow"), too.
  const library = useStore.getState().flows;
  const { risk, blocked } = FlowRun.preflight(flow, platform, (id) => library.find((f) => f.id === id));
  if (blocked.length) {
    useStore.getState().toast("error", t("run.unsupported", { n: blocked.length }));
    return null;
  }
  // Android without the accessibility service: every tap, swipe or key fails. Ask for it now instead of counting
  // down and failing at the first click (the most common way a first run on Android went wrong).
  const called = calledFlows([flow], (id) => library.find((f) => f.id === id));
  if (platform === "android" && useStore.getState().accessibilityOn === false && drivesInput([flow, ...called])) {
    const turnOn = await confirmDialog({ title: t("run.a11y.title"), body: t("run.a11y.body"), tone: "warning", confirmLabel: t("triggers.a11y.turnOn") });
    if (turnOn) {
      if (!opts.transient) runWhenAccessible(flow.id);
      void requestAccessibility();
    }
    return null;
  }
  // Android 13+: a notification step fails until this was allowed. Asked right here, once per run that needs it.
  if (platform === "android" && hasStep([flow, ...called], new Set(["notify"]))) {
    const r = await tryInvoke("permissions_status", {});
    if (r.ok && Array.isArray(r.value) && r.value.some((p) => p?.permission === "notifications" && !p.granted)) await tryInvoke("permission_request", { permission: "notifications", quiet: true });
  } else await askForNotices();
  let approvedRisk = !risk.needsConfirm;
  if (risk.needsConfirm) approvedRisk = await askRisk(risk);
  if (!approvedRisk) return null;
  let approvedScreenChange = false;
  // Like the engines: only flows that click or look at screen coordinates care about the screen they were made on.
  if (flow.screen && usesScreenCoordinates(flow.steps)) {
    try {
      const info = await invoke("device_info", {});
      const live0 = info.screens.find((s) => s.primary) ?? info.screens[0];
      if (
        live0 &&
        (live0.width !== flow.screen.width ||
          live0.height !== flow.screen.height ||
          // Same resolution, different Windows scaling (e.g. 100% → 150%): coordinates no longer line up either.
          Math.abs((live0.scale ?? 1) - (flow.screen.scale ?? 1)) > 0.01)
      ) {
        approvedScreenChange = await askScreenChange({ ...flow.screen, scale: flow.screen.scale ?? 1 }, live0);
        if (!approvedScreenChange) return null;
      }
    } catch {
      /* device_info unavailable — the executor will re-check */
    }
  }
  // `transient` (run from here / only this step): the temporary flow keeps the real flow's id, so the executor
  // must not store it as the copy that hotkeys and schedules start, nor remember its approval.
  // The executor only knows flows with triggers: the flows this one calls travel with it (`called`, above).
  const { runId, waiting } = await invoke("run_start", { flow, inputs, approvedRisk, approvedScreenChange, ...(platform === "android" ? { bar: true } : {}), ...(opts.transient ? { transient: true } : {}), ...(called.length ? { library: called } : {}) });
  const l = begin(flow, "native", runId, platform, opts.transient, false, waiting);
  claimEarly(l);
  return runId;
}

export function pauseRun(runId: string): void {
  const l = live.get(runId);
  if (l?.engine) l.engine.pause();
  else void invoke("run_pause", { runId }).catch((e) => notDone(runId, e));
}

export function resumeRun(runId: string): void {
  const l = live.get(runId);
  if (l?.engine) l.engine.resume();
  else void invoke("run_resume", { runId }).catch((e) => notDone(runId, e));
}

export function stepRun(runId: string): void {
  live.get(runId)?.engine?.stepOver();
}

export function stopRun(runId: string, reason = "user"): void {
  const l = live.get(runId);
  if (l?.engine) l.engine.stop(reason);
  else void invoke("run_stop", { runId, reason }).then(() => settle([runId]), (e) => notDone(runId, e));
}

/** How long the executor has to report the end of a run it was told to stop (it takes well under a second). */
const STOP_GRACE_MS = 8000;

/** The executor stopped these runs but their end never arrived: the run bar and "already running" must not stay for ever. */
function settle(runIds: string[]): void {
  setTimeout(() => runIds.forEach(endLost), STOP_GRACE_MS);
}

function endLost(runId: string): void {
  const l = live.get(runId);
  if (l && !l.engine) void end(l, { status: "stopped", actions: l.shown.actions, iterations: 0, steps: 0, durationMs: Date.now() - l.record.startedAt, vars: {}, startedAt: l.record.startedAt, endedAt: Date.now() });
}

/** Stop or pause did not reach the run: say so, or clean up when the executor does not know the run any more. */
function notDone(runId: string, e: unknown): void {
  if (/is not active/.test(e instanceof Error ? e.message : String(e))) return endLost(runId);
  useStore.getState().toast("error", errorText(e));
}

/** Halt: stop everything, everywhere, immediately. */
export function haltAll(): void {
  // Nothing running anywhere: no stop calls, no "halted" toast. The apps are asked in any case: they may know of a run
  // this page does not.
  if (!hasNativeBridge && live.size === 0 && !useStore.getState().active) return;
  for (const l of live.values()) l.engine?.stop("halt");
  const halted = () => useStore.getState().toast("warning", t("pulse.halted"));
  if (!hasNativeBridge) return halted();
  const native = [...live.values()].filter((l) => !l.engine).map((l) => l.runId);
  // "All automation stopped" only when it is.
  void invoke("halt_all", {}).then(
    () => {
      halted();
      settle(native);
    },
    (e) => useStore.getState().toast("error", errorText(e)),
  );
}

export function liveEngine(runId: string): FlowRun | undefined {
  return live.get(runId)?.engine;
}

/** Stop stands where Run was: the second click of a double click on Run must not end what the first one started. */
export const justStarted = (r: { startedAt: number }): boolean => Date.now() - r.startedAt < 400;

/** Live counters of a canvas run (loop rounds for the Stage HUD); native runs report none. */
export function liveCounters(runId: string): { actions: number; iterations: number; steps: number } | undefined {
  return live.get(runId)?.engine?.counters;
}

/** Variables of a running flow with their latest values (run bar). */
export function liveVars(runId: string): [string, string][] {
  return [...(live.get(runId)?.vars ?? [])];
}

/** Live event buffer of a running flow (for the Practice Canvas log). */
export function liveEvents(runId: string): RunEvent[] | undefined {
  return live.get(runId)?.record.events;
}
