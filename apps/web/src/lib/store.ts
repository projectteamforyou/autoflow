/**
 * App state (zustand) backed by IndexedDB. Local-first: everything works offline.
 */
import { create } from "zustand";
import {
  DEFAULT_GESTURE_SETTINGS,
  InputProfileSchema,
  TEMPLATES,
  instantiateTemplate,
  newId,
  parseFlow,
  upgradeEasyLimits,
  type Flow,
  type GestureReport,
  type GestureSettings,
  type Hotkey,
  type InputProfile,
  type RunEvent,
  type RunResult,
  type Platform,
  type Step,
} from "@autoflow/core";
import { db, kv } from "./db";
import { listenToTabs, type TabChange } from "./tabs";
import { takePendingEdit, takePendingProfile } from "./pendingEdit";
import { deleteAllSecrets } from "./secrets";
import { hasTrigger } from "./triggers";
import { clearCopiedStep } from "./stepClipboard";
import { t } from "../i18n";
import { historyIncomplete } from "./schedulesSeen";
import { readTrash, toTrash } from "./trash";

export type Theme = "system" | "dark" | "light";

export interface AiSettings {
  /** none = AI off · openai = OpenAI-compatible (OpenAI, OpenRouter, LM Studio, Ollama…) · anthropic */
  provider: "none" | "openai" | "anthropic";
  /** Catalog id from @autoflow/core AI_PROVIDERS ("custom" for a hand-entered base URL). */
  presetId?: string;
  baseUrl: string;
  model: string;
  imageModel: string;
  /** Refuse any request that would leave the device (only localhost providers allowed). */
  localOnly: boolean;
  /** Route through the AutoFlow relay instead of calling the provider from the browser. */
  useRelay: boolean;
}

export interface Settings {
  theme: Theme;
  defaultMode: "easy" | "pro";
  countdownMs: number;
  maxDurationMs: number;
  haltHotkey: Hotkey;
  /** Windows: starts and ends a recording from any app. */
  recordHotkey?: Hotkey;
  onboarded: boolean;
  apiUrl: string;
  reduceMotion: boolean;
  canvasSpeed: number;
  /** Simulated monitors in the browser Practice Canvas (1–4; Stage shows at least 2). */
  practiceDisplays: number;
  sync: { enabled: boolean; accountId?: string; email?: string; keyCheck?: string; cursor?: string; lastSyncAt?: number;
    /** Revision of the account's key item (lib/sync.ts) at the last sync; another one means someone started over. */
    keyRev?: number;
    /** Fingerprint of the key the account is being sealed with anew ("Start over"), until all of it is. */
    startOver?: string };
  ai: AiSettings;
  ledgerRetentionDays: number;
  /** Flow ids whose trigger / start hotkey is switched off: the flow is unchanged, it is just not registered natively. */
  pausedTriggers: string[];
  /** Windows: mouse gestures (master switch, trail, full-screen apps, excluded apps). */
  gestures: GestureSettings;
}

export const DEFAULT_API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? "https://api.autoflowmacro.com";

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  defaultMode: "easy",
  countdownMs: 3000,
  maxDurationMs: 10 * 60_000,
  haltHotkey: { key: "Escape", modifiers: ["ctrl", "alt"] },
  onboarded: false,
  apiUrl: DEFAULT_API_URL,
  reduceMotion: false,
  canvasSpeed: 1,
  practiceDisplays: 1,
  sync: { enabled: false },
  ai: { provider: "none", presetId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", imageModel: "gpt-image-1", localOnly: false, useRelay: false },
  ledgerRetentionDays: 30,
  pausedTriggers: [],
  gestures: DEFAULT_GESTURE_SETTINGS,
};

/** Stored gesture settings from older or hand-edited data: every field checked, defaults for the rest. */
export function normalizeGestureSettings(raw: unknown): GestureSettings {
  const d = DEFAULT_GESTURE_SETTINGS;
  const o = raw && typeof raw === "object" ? (raw as Partial<Record<keyof GestureSettings, unknown>>) : {};
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const apps = Array.isArray(o.excludedApps)
    ? [...new Set(o.excludedApps.filter((a): a is string => typeof a === "string").map((a) => a.trim()).filter((a) => a && a.length <= 260))].slice(0, 100)
    : [...d.excludedApps];
  return { enabled: bool(o.enabled, d.enabled), trail: bool(o.trail, d.trail), skipFullscreen: bool(o.skipFullscreen, d.skipFullscreen), excludedApps: apps, sensitivity: o.sensitivity === "low" || o.sensitivity === "high" ? o.sensitivity : "normal" };
}

export interface RunRecord {
  id: string;
  flowId: string;
  flowName: string;
  platform: Platform;
  where: "canvas" | "native";
  status: RunResult["status"] | "running";
  reason?: string;
  error?: RunResult["error"];
  actions: number;
  iterations: number;
  /** Executed steps (attempts included); absent on runs recorded before it was stored. */
  steps?: number;
  durationMs: number;
  startedAt: number;
  endedAt?: number;
  events: RunEvent[];
  /** In memory only: the events were left in the database (`runEvents` reads them). */
  stored?: true;
  /** Oldest events that were cut because the log is capped (live buffer and storage). */
  dropped?: number;
  /** "Run from here" / "Run only this step": a test run of part of the flow (badge in the Ledger). */
  partial?: boolean;
}

export interface ActiveRun {
  runId: string;
  flowId: string;
  flowName: string;
  where: "canvas" | "native";
  state: string;
  stepId?: string;
  /** Type of the step that is running (Pulse bar label when the step has no name). */
  stepType?: string;
  countdownMs?: number;
  startedAt: number;
  actions: number;
  /** Flows that are one counted loop: the round that is running, of how many, and since when rounds are counted. */
  round?: number;
  rounds?: number;
  roundsSince?: number;
}

export interface Toast {
  id: number;
  kind: "info" | "success" | "error" | "warning";
  text: string;
  action?: { label: string; run: () => void };
  /** Called when the toast is closed by the user (its action or ✕) or times out — not when newer toasts push it out. */
  onDismiss?: () => void;
}

export interface Version {
  key: string;
  flowId: string;
  at: number;
  revision: number;
  flow: Flow;
  note?: string;
}

/** A stored flow that `init` could not load. It stays in IndexedDB untouched; `raw` is what "Export" downloads. */
export interface UnreadableFlow {
  /** Stored id when it is readable, else "". */
  id: string;
  /** Stored name when it is readable. */
  name?: string;
  /** First validation issue ("steps: duplicate step id …"). */
  issue: string;
  raw: unknown;
}

/** "path: message" of the first validation issue — one line for toasts and the editor bar. */
function firstIssue(issues: { path: string; message: string }[]): string {
  const i = issues[0];
  return i ? `${i.path ? `${i.path}: ` : ""}${i.message}` : "invalid flow";
}

interface State {
  ready: boolean;
  flows: Flow[];
  /** Stored flows that failed validation at start-up: kept in IndexedDB, never loaded, reported once (actions.warnUnreadableFlows). */
  unreadable: UnreadableFlow[];
  profiles: InputProfile[];
  runs: RunRecord[];
  /** False until the run history was read (it is not waited for at start-up). */
  runsLoaded: boolean;
  settings: Settings;
  active: ActiveRun | null;
  toasts: Toast[];
  /** flow id → reason from the last `triggers_sync` (native apps): why that trigger could not be registered. */
  triggerFailures: Record<string, string>;
  /** Windows: the gesture hook is watching (gestures on and at least one armed flow uses one). */
  gesturesActive: boolean;
  /**
   * Android: whether the AutoFlow accessibility service is on (null = unknown / not Android). Hotkey and app
   * triggers (and start hotkeys) are registered without it but can never fire (lib/triggers.ts needsAccessibility).
   */
  accessibilityOn: boolean | null;
  /** Windows: recent gesture recognitions, newest first (diagnostics; never saved). */
  gestureLog: Array<GestureReport & { at: number }>;
  init(): Promise<void>;
  /** `created`: a flow the user just made (new, template, import, recording, duplicate) — counted in the anonymous funnel. */
  saveFlow(flow: Flow, opts?: { snapshot?: boolean; note?: string; created?: boolean }): Promise<Flow>;
  /**
   * Saves many flows with one library update per batch (bulk tag / move / undo in the Library): saving them
   * one by one re-rendered every open list after each flow — minutes for 500 flows. A flow that fails is
   * reported, the others are still saved.
   */
  saveFlows(flows: Flow[], opts?: { snapshot?: boolean; note?: string }): Promise<{ saved: Flow[]; failed: { name: string; issue: string }[] }>;
  /** `remote: false` skips the server tombstone (used when applying a deletion that came from the server). */
  deleteFlow(id: string, opts?: { remote?: boolean }): Promise<void>;
  /** Deletes many flows with a single library update (bulk delete in the Library). */
  deleteFlows(ids: string[]): Promise<void>;
  duplicateFlow(id: string): Promise<Flow | undefined>;
  installTemplate(templateId: string): Promise<Flow | undefined>;
  versions(flowId: string): Promise<Version[]>;
  saveProfile(p: InputProfile): Promise<void>;
  deleteProfile(id: string, opts?: { remote?: boolean }): Promise<void>;
  recordRun(r: RunRecord): Promise<void>;
  /** Notes that a run has begun, so that one cut off by a crash or an empty battery is still in the history. */
  startRun(r: RunRecord): Promise<void>;
  /** Answers with the whole record, so that it can be put back. */
  deleteRun(id: string): Promise<RunRecord | undefined>;
  restoreRun(run: RunRecord): Promise<void>;
  clearRuns(): Promise<void>;
  setActive(a: ActiveRun | null | ((prev: ActiveRun | null) => ActiveRun | null)): void;
  updateSettings(patch: Partial<Settings>): Promise<void>;
  toast(kind: Toast["kind"], text: string, action?: Toast["action"], onDismiss?: () => void): void;
  dismissToast(id: number): void;
  setTriggerFailures(failed: { flowId: string; reason: string }[]): void;
  setGesturesActive(active: boolean): void;
  setAccessibilityOn(on: boolean | null): void;
  logGesture(report: GestureReport): void;
  /** Switches a flow's trigger off (paused) or back on without editing the flow. */
  setTriggerPaused(flowIds: string[], paused: boolean): Promise<void>;
  /**
   * Saves validated flows. A flow whose id already exists is saved as a copy with a new id ("copy",
   * the default) or replaces the local one ("replace", the old steps stay in the version history).
   * `idMap` holds old → new id for the copies.
   */
  importFlows(flows: Flow[], onConflict?: "copy" | "replace"): Promise<{ count: number; idMap: Map<string, string>; failed: { name: string; issue: string }[]; /** Copies whose triggers were switched off: the original has them too. */ paused: number }>;
  wipeLocalData(): Promise<void>;
}

const MAX_VERSIONS = 30;
export const MAX_RUNS = 5000;
/** The newest runs keep their events, up to 2,000 each; older ones only what the list and the numbers on Home need. */
export const DETAILED_RUNS = 300;
/** kv: every stored run older than those has been slimmed (versions before 1.5.8 kept 300 runs, very old ones all of them). */
const SLIMMED = "runs:slim";
const MAX_RUN_EVENTS = 2000;
let toastSeq = 0;
let stopTabs: (() => void) | null = null;
/** Counts up when the history is read or emptied: a read that is no longer the latest is dropped. */
let runsRead = 0;

/**
 * The run without its events. 300 runs of 2,000 events each were read before the first screen was drawn, and stayed in
 * memory: seconds of a blank start on a phone, and enough for Android to close the page.
 */
const light = (r: RunRecord): RunRecord => (r.events.length ? { ...r, events: [], stored: true } : r);
/** What stays of a run that is no longer among the newest. */
const slim = (r: RunRecord): RunRecord => (r.events.length ? { ...r, events: [], dropped: (r.dropped ?? 0) + r.events.length } : r);

/** Runs that are no longer among the newest lose their events, in the database and in the list. Tried again with the next run. */
async function slimOldRuns(): Promise<void> {
  const slimmed = new Map<string, RunRecord>();
  for (const old of useStore.getState().runs.slice(DETAILED_RUNS)) {
    if (!old.stored) continue;
    try {
      const whole = await db.get<RunRecord>("runs", old.id);
      if (!whole) continue;
      const small = slim(whole);
      if (small !== whole) await db.put("runs", small);
      slimmed.set(old.id, small);
    } catch (e) {
      console.warn("AutoFlow: an old run could not be made smaller", e);
    }
  }
  if (slimmed.size) useStore.setState((s) => ({ runs: s.runs.map((r) => (r.stored && slimmed.get(r.id)) || r) }));
}

export async function runEvents(r: RunRecord): Promise<RunEvent[]> {
  return r.stored ? ((await db.get<RunRecord>("runs", r.id))?.events ?? []) : r.events;
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  flows: [],
  unreadable: [],
  profiles: [],
  runs: [],
  runsLoaded: false,
  settings: DEFAULT_SETTINGS,
  active: null,
  toasts: [],
  triggerFailures: {},
  gesturesActive: false,
  accessibilityOn: null,
  gestureLog: [],

  async init() {
    const [rawFlows, rawProfiles, storedSettings] = await Promise.all([db.all<unknown>("flows"), db.all<unknown>("profiles"), kv.get<Partial<Settings>>("settings")]);
    const flows: Flow[] = [];
    // A stored flow that no longer validates is never dropped silently: it stays in IndexedDB and is
    // reported (toast with "Export" at start-up), so the user can get the raw JSON out.
    const unreadable: UnreadableFlow[] = [];
    // Easy flows saved by 1.3.5 or older still carry the default limits that cut "repeat 10 000 every 250 ms"
    // off at 10 minutes: raised here once (stored, so native backends and triggers see them too). Revision and
    // updatedAt stay: nothing the user did changed, and the library order must not jump.
    const upgraded: Flow[] = [];
    for (const f of rawFlows) {
      const p = parseFlow(f);
      if (p.ok) {
        const up = upgradeEasyLimits(p.flow);
        if (up !== p.flow) upgraded.push(up);
        flows.push(up);
      } else {
        const o = f && typeof f === "object" ? (f as { id?: unknown; name?: unknown }) : {};
        unreadable.push({ id: typeof o.id === "string" ? o.id : "", name: typeof o.name === "string" ? o.name.slice(0, 120) : undefined, issue: firstIssue(p.issues), raw: f });
      }
    }
    for (const f of upgraded) await db.put("flows", f).catch((e: unknown) => console.warn("AutoFlow: could not store updated run limits", e));
    const profiles: InputProfile[] = [];
    for (const p of rawProfiles) {
      const r = InputProfileSchema.safeParse(p);
      if (r.success) profiles.push(r.data);
    }
    // Move devices that saved the launch-era API address to the custom domain.
    if (storedSettings?.apiUrl === "https://api-production-1dc3.up.railway.app") storedSettings.apiUrl = DEFAULT_API_URL;
    const settings: Settings = { ...DEFAULT_SETTINGS, ...storedSettings, sync: { ...DEFAULT_SETTINGS.sync, ...storedSettings?.sync }, ai: { ...DEFAULT_SETTINGS.ai, ...storedSettings?.ai } };
    // Paused ids of flows that no longer exist (deleted, wiped) are dropped here rather than on delete, so "Undo" keeps the switch off.
    // Flows that could not be loaded still exist: their "paused" switch must survive until they are repaired.
    // Deleted ones can be brought back: a schedule that was switched off must not come back switched on.
    const known = new Set([...flows.map((f) => f.id), ...unreadable.map((u) => u.id), ...(await readTrash()).map((x) => x.flow.id)]);
    settings.pausedTriggers = (Array.isArray(settings.pausedTriggers) ? settings.pausedTriggers : []).filter((id) => known.has(id));
    settings.gestures = normalizeGestureSettings(storedSettings?.gestures);
    // An editor edit flushed while the page was closing (lib/pendingEdit.ts): saved before anything is shown,
    // so an editor opened right away starts from it (it does not re-read a flow that changes under it).
    const pending = takePendingEdit((id) => flows.find((f) => f.id === id));
    if (pending) {
      const at = flows.findIndex((f) => f.id === pending.id);
      const parsed = parseFlow({ ...pending, updatedAt: new Date().toISOString(), revision: flows[at]!.revision + 1 });
      if (parsed.ok) {
        try {
          await db.put("flows", parsed.flow);
          flows[at] = parsed.flow;
        } catch (e) {
          console.warn("AutoFlow: a parked edit could not be saved", e);
        }
      }
    }
    // The same for a Keyforge profile edit (pages/Keyforge.tsx).
    const pendingProfile = takePendingProfile((id) => profiles.find((p) => p.id === id));
    if (pendingProfile) {
      const r = InputProfileSchema.safeParse({ ...pendingProfile, updatedAt: new Date().toISOString() });
      if (r.success) {
        try {
          await db.put("profiles", r.data);
          profiles[profiles.findIndex((p) => p.id === r.data.id)] = r.data;
        } catch (e) {
          console.warn("AutoFlow: a parked profile edit could not be saved", e);
        }
      }
    }
    profiles.sort((a, b) => b.priority - a.priority);
    set({ flows: sortFlows(flows), unreadable, profiles, settings, runs: [], runsLoaded: false, ready: true });
    void loadRuns(settings.ledgerRetentionDays);
    stopTabs?.();
    stopTabs = listenToTabs((changes) => void applyTabChanges(changes).catch((e: unknown) => console.warn("AutoFlow: another tab's change could not be read", e)));
  },

  async saveFlow(flow, opts = {}) {
    const prev = get().flows.find((f) => f.id === flow.id);
    const next = await writeFlow(flow, prev, opts);
    set({ flows: sortFlows([...get().flows.filter((f) => f.id !== next.id), next]) });
    if (opts.created && !prev) {
      void import("./stats").then((m) => {
        m.track("flow_created");
        m.track("first_flow");
      });
    }
    return next;
  },

  async saveFlows(flows, opts = {}) {
    const saved: Flow[] = [];
    const failed: { name: string; issue: string }[] = [];
    const batch = batchedFlows(get, set);
    for (const f of flows) {
      try {
        const next = await writeFlow(f, batch.current(f.id), opts);
        batch.add(next);
        saved.push(next);
      } catch (e) {
        failed.push({ name: f.name, issue: e instanceof Error ? e.message : String(e) });
      }
    }
    batch.publish();
    return { saved, failed };
  },

  async deleteFlows(ids) {
    const gone = new Set<string>();
    await toTrash(get().flows.filter((f) => ids.includes(f.id)));
    try {
      for (const id of ids) {
        await db.delete("flows", id);
        for (const v of await db.byIndex<Version>("versions", "flowId", id)) await db.delete("versions", v.key);
        gone.add(id);
      }
    } finally {
      // Whatever was deleted leaves the list even when a later delete failed.
      if (gone.size) set({ flows: get().flows.filter((f) => !gone.has(f.id)) });
      if (gone.size) void import("./sync").then((m) => { for (const id of gone) void m.deleteRemote("flow", id); });
    }
  },

  async deleteFlow(id, opts) {
    await db.delete("flows", id);
    for (const v of await db.byIndex<Version>("versions", "flowId", id)) await db.delete("versions", v.key);
    set({ flows: get().flows.filter((f) => f.id !== id) });
    if (opts?.remote !== false) void import("./sync").then((m) => m.deleteRemote("flow", id));
  },

  async duplicateFlow(id) {
    const src = get().flows.find((f) => f.id === id);
    if (!src) return undefined;
    const now = new Date().toISOString();
    const copy: Flow = { ...structuredClone(src), id: newId("f"), name: t("flow.copyName", { name: src.name }).slice(0, 120), createdAt: now, updatedAt: now, revision: 0, favorite: false };
    delete copy.copyOf;
    const saved = await get().saveFlow(copy, { snapshot: false, created: true });
    // It would fire on the same schedule or hotkey as the original: everything ran twice.
    if (hasTrigger(saved)) {
      await get().setTriggerPaused([saved.id], true);
      if (!get().settings.pausedTriggers.includes(id)) get().toast("info", t("import.copiesPaused"));
    }
    return saved;
  },

  async installTemplate(templateId) {
    const tpl = TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return undefined;
    const { inLanguage } = await import("./templateTexts");
    const flow = inLanguage(instantiateTemplate(tpl, newId("f")));
    // Use the localized template name/description for the user's copy.
    const { t } = await import("../i18n");
    const name = t(`tpl.${tpl.id}.name`);
    const desc = t(`tpl.${tpl.id}.desc`);
    return get().saveFlow({ ...flow, name: name.startsWith("tpl.") ? flow.name : name, description: desc.startsWith("tpl.") ? flow.description : desc }, { snapshot: false, created: true });
  },

  async versions(flowId) {
    return (await db.byIndex<Version>("versions", "flowId", flowId)).sort((a, b) => b.at - a.at);
  },

  async saveProfile(p) {
    const next = InputProfileSchema.parse({ ...p, updatedAt: new Date().toISOString() });
    await db.put("profiles", next);
    set({ profiles: [...get().profiles.filter((x) => x.id !== p.id), next].sort((a, b) => b.priority - a.priority) });
  },

  async deleteProfile(id, opts) {
    await db.delete("profiles", id);
    set({ profiles: get().profiles.filter((p) => p.id !== id) });
    if (opts?.remote !== false) void import("./sync").then((m) => m.deleteRemote("profile", id));
  },

  async startRun(r) {
    await db.put("runs", r);
  },

  async recordRun(r) {
    const cut = Math.max(0, r.events.length - MAX_RUN_EVENTS);
    const trimmed: RunRecord = cut ? { ...r, events: r.events.slice(-MAX_RUN_EVENTS), dropped: (r.dropped ?? 0) + cut } : r;
    await db.put("runs", trimmed);
    const runs = [trimmed, ...get().runs.filter((x) => x.id !== r.id).map(light)];
    set({ runs: runs.slice(0, MAX_RUNS) });
    for (const old of runs.slice(MAX_RUNS)) await db.delete("runs", old.id).catch(() => undefined); // tried again at the next start
    await slimOldRuns();
  },

  async deleteRun(id) {
    const whole = await db.get<RunRecord>("runs", id);
    await db.delete("runs", id);
    if (get().runs.some((r) => r.id === id && r.startedAt > Date.now() - 3 * 3_600_000)) historyIncomplete();
    set({ runs: get().runs.filter((r) => r.id !== id) });
    return whole;
  },

  async restoreRun(run) {
    await db.put("runs", run);
    set({ runs: [light(run), ...get().runs.filter((r) => r.id !== run.id)].sort((a, b) => b.startedAt - a.startedAt) });
  },

  async clearRuns() {
    await db.clear("runs");
    historyIncomplete();
    runsRead++;
    set({ runs: [], runsLoaded: true });
  },

  setActive(a) {
    set({ active: typeof a === "function" ? a(get().active) : a });
  },

  async updateSettings(patch) {
    // State first: two calls that overlap (a toggle while a sync finishes) must both see each other's change.
    const settings = { ...get().settings, ...patch };
    set({ settings });
    await kv.set("settings", settings);
  },

  toast(kind, text, action, onDismiss) {
    const id = ++toastSeq;
    // At most 4 on screen; plain notices make room first so an "Undo" / "Reload" toast is not pushed out silently.
    let list = [...get().toasts, { id, kind, text, action, onDismiss }];
    while (list.length > 4) {
      const i = list.findIndex((x) => !x.action && x.id !== id);
      const drop = list[i >= 0 ? i : 0]!;
      list = list.filter((x) => x !== drop);
      drop.onDismiss?.();
    }
    set({ toasts: list });
    // Toasts with an action (e.g. "update ready → Reload") stay until used or dismissed.
    if (!action) setTimeout(() => get().dismissToast(id), kind === "error" ? 7000 : 4000);
  },

  dismissToast(id) {
    const gone = get().toasts.find((t) => t.id === id);
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
    gone?.onDismiss?.();
  },

  setGesturesActive(active) {
    if (get().gesturesActive !== active) set({ gesturesActive: active });
  },
  setAccessibilityOn(on) {
    if (get().accessibilityOn !== on) set({ accessibilityOn: on });
  },
  logGesture(report) {
    set({ gestureLog: [{ ...report, at: Date.now() }, ...get().gestureLog].slice(0, 20) });
  },
  setTriggerFailures(failed) {
    set({ triggerFailures: Object.fromEntries(failed.map((f) => [f.flowId, f.reason])) });
  },

  async setTriggerPaused(flowIds, paused) {
    const cur = new Set(get().settings.pausedTriggers);
    for (const id of flowIds) {
      if (paused) cur.add(id);
      else cur.delete(id);
    }
    await get().updateSettings({ pausedTriggers: [...cur] });
    // Switched on by the user: from now on a flow of its own, on the other devices as well.
    if (!paused) for (const f of get().flows.filter((x) => x.copyOf && flowIds.includes(x.id))) await get().saveFlow({ ...f, copyOf: undefined }, { snapshot: false });
  },

  async importFlows(flows, onConflict = "copy") {
    let count = 0;
    const idMap = new Map<string, string>();
    const failed: { name: string; issue: string }[] = [];
    // Pass 1: decide the ids, so that "runFlow" references between the copies can follow them.
    const local = new Set(get().flows.map((x) => x.id));
    // Each saved flow is stamped later than the one before, and the list shows the newest first: last one first keeps the file's order.
    const plan = [...flows].reverse().map((f) => {
      const exists = local.has(f.id);
      if (exists && onConflict === "copy") idMap.set(f.id, newId("f"));
      return { f, exists };
    });
    // Copies next to their originals: with both armed, a schedule ran everything twice. Before the first of them
    // appears in the list, which is when triggers are handed to the executor.
    const armed = plan.flatMap(({ f }) => (hasTrigger(f) && idMap.has(f.id) ? [idMap.get(f.id)!] : []));
    if (armed.length) await get().setTriggerPaused(armed, true);
    // The library is updated in batches, not after every flow: each update re-renders every open list,
    // and a 500-flow backup took over half a minute on the Library page.
    const batch = batchedFlows(get, set);
    for (const { f, exists } of plan) {
      // One flow that cannot be saved (validation, storage quota) must not abort the rest of a restore.
      try {
        const id = idMap.get(f.id);
        // Keep both: a restored copy calls the restored copies of its sub-flows, not the local originals.
        const mapped = idMap.size ? { ...f, steps: remapRunFlow(f.steps, idMap) } : f;
        const target = id ? { ...mapped, id, copyOf: f.id } : mapped;
        const next = await writeFlow(target, batch.current(target.id), id || !exists ? { snapshot: false } : { note: "import" });
        batch.add(next);
        count++;
      } catch (e) {
        idMap.delete(f.id);
        failed.unshift({ name: f.name, issue: e instanceof Error ? e.message : String(e) });
      }
    }
    batch.publish();
    const made = new Set(idMap.values());
    const lost = armed.filter((x) => !made.has(x));
    if (lost.length) await get().setTriggerPaused(lost, false);
    return { count, idMap, failed, paused: armed.length - lost.length };
  },

  async wipeLocalData() {
    // Native keystore secrets live outside IndexedDB: remove them first, while the names are still known.
    await deleteAllSecrets().catch(() => undefined);
    await db.clearAll();
    runsRead++;
    // The copied step lives in localStorage, outside IndexedDB.
    clearCopiedStep();
    set({ flows: [], unreadable: [], profiles: [], runs: [], runsLoaded: true, settings: DEFAULT_SETTINGS, triggerFailures: {} });
  },
}));

/** The run history, read after the first screen is there. */
async function loadRuns(retentionDays: number): Promise<void> {
  const seq = ++runsRead;
  const cutoff = Date.now() - retentionDays * 86_400_000;
  const failed = (e: unknown) => {
    console.warn("AutoFlow: the run history could not be read", e);
    return null;
  };
  // The newest first: they are what most screens show. The older ones have no events and are read in one go.
  const newest = await db.newest<RunRecord>("runs", "startedAt", DETAILED_RUNS, light).catch(failed);
  if (seq !== runsRead) return;
  if (!newest) return useStore.setState({ runsLoaded: true });
  const kept = newest.filter((r) => r.startedAt >= cutoff);
  // Runs that ended while the history was read are in memory already.
  const show = (more: RunRecord[], runsLoaded: boolean) =>
    useStore.setState((st) => {
      const here = new Set(st.runs.map((r) => r.id));
      return { runs: [...st.runs, ...more.filter((r) => !here.has(r.id))].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_RUNS), runsLoaded };
    });
  const all = kept.length < DETAILED_RUNS;
  show(kept, all);
  if (!all) {
    const older = await olderRuns(kept[kept.length - 1]!.startedAt).catch(failed);
    if (seq !== runsRead) return;
    const known = new Set(kept.map((r) => r.id));
    for (const r of (older ?? []).reverse()) if (r.startedAt >= cutoff && !known.has(r.id) && kept.length < MAX_RUNS) kept.push(r);
    show(kept, true);
    if (!older) return; // not read, so nothing is known to be too old
  }
  // Runs past the retention time or the Ledger's limit are dropped in the background. (A schedule that fires
  // every minute stored tens of thousands of them, and every start read them all with their whole event log.)
  const oldest = kept.length === MAX_RUNS ? Math.max(cutoff, kept[kept.length - 1]!.startedAt) : cutoff;
  await db.deleteBelow("runs", "startedAt", oldest).catch((e: unknown) => console.warn("AutoFlow: old runs could not be removed", e));
}

/** Runs from `at` back, oldest first. Where an earlier version left them whole, one at a time: together they may not fit into memory. */
async function olderRuns(at: number): Promise<RunRecord[]> {
  if (await kv.get(SLIMMED)) return db.upTo<RunRecord>("runs", "startedAt", at);
  const out = await db.shrink<RunRecord>("runs", "startedAt", at, DETAILED_RUNS, MAX_RUNS, slim);
  await kv.set(SLIMMED, true);
  return out;
}

/** Reads again what another tab wrote (lib/tabs.ts). Only the memory of this tab changes; nothing is written back. */
async function applyTabChanges(changes: TabChange[]): Promise<void> {
  const of = (store: TabChange["store"]) => changes.filter((c) => c.store === store).map((c) => c.key);
  // Another tab erased everything: start over from what is stored now.
  if (of("kv").includes("")) return useStore.getState().init();
  /** The changed records as they are stored now (null: gone or not readable here); `all`: the store was emptied. */
  const read = async <T>(store: "flows" | "profiles" | "runs", parse: (v: unknown) => T | null) => {
    const keys = of(store);
    const values = new Map<string, T | null>();
    await Promise.all(keys.filter(Boolean).map(async (k) => {
      const v = await db.get<unknown>(store, k);
      values.set(k, v === undefined ? null : parse(v));
    }));
    return { all: keys.includes(""), values };
  };
  const flows = await read<Flow>("flows", (v) => { const p = parseFlow(v); return p.ok ? p.flow : null; });
  const profiles = await read<InputProfile>("profiles", (v) => { const p = InputProfileSchema.safeParse(v); return p.success ? p.data : null; });
  const runs = await read<RunRecord>("runs", (v) => light(v as RunRecord));
  const settings = of("kv").includes("settings") ? await kv.get<Partial<Settings>>("settings") : undefined;
  // Merged into the state of this moment: this tab may have saved something while the records were read.
  const merge = <T extends { id: string }>(current: T[], r: { all: boolean; values: Map<string, T | null> }): T[] | null =>
    r.all || r.values.size ? [...(r.all ? [] : current.filter((x) => !r.values.has(x.id))), ...[...r.values.values()].filter((v): v is Awaited<T> => v !== null)] : null;
  const st = useStore.getState();
  const f = merge(st.flows, flows);
  const p = merge(st.profiles, profiles);
  const r = merge(st.runs, runs);
  useStore.setState({
    ...(f && { flows: sortFlows(f) }),
    ...(p && { profiles: p.sort((a, b) => b.priority - a.priority) }),
    ...(r && { runs: r.sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_RUNS) }),
    ...(settings && { settings: { ...st.settings, ...settings } }),
  });
}

/**
 * Validates and stores one flow (plus a version snapshot of `prev` when what it does changes); the caller
 * updates the store. The same check `init` runs when loading (schema + duplicate step ids, nesting depth,
 * step count, scene names): anything saved must load again on the next start, so it is refused up front.
 */
async function writeFlow(flow: Flow, prev: Flow | undefined, opts: { snapshot?: boolean; note?: string }): Promise<Flow> {
  const parsed = parseFlow({ ...flow, updatedAt: new Date().toISOString(), revision: (prev?.revision ?? flow.revision) + (prev ? 1 : 0) });
  if (!parsed.ok) throw new Error(firstIssue(parsed.issues));
  // A star, a folder or a tag is no edit: "Updated" and its order stay, and older runs keep their sentences (Ledger).
  // Sync goes by the content (flowContentHash), not by this date.
  if (prev && contentOf(prev) === contentOf(parsed.flow)) parsed.flow.updatedAt = prev.updatedAt;
  // A new flow (import, shared link, backup, sync from an older app) gets the same limit update `init` does.
  const next: Flow = prev ? parsed.flow : upgradeEasyLimits(parsed.flow);
  await db.put("flows", next);
  if (opts.snapshot !== false && prev && !sameBehaviour(prev, next)) {
    const v: Version = { key: `${prev.id}:${prev.revision}:${Date.now()}`, flowId: prev.id, at: Date.now(), revision: prev.revision, flow: prev, note: opts.note };
    await db.put("versions", v);
    const all = (await db.byIndex<Version>("versions", "flowId", prev.id)).sort((a, b) => b.at - a.at);
    for (const old of all.slice(MAX_VERSIONS)) await db.delete("versions", old.key);
  }
  return next;
}

const contentOf = ({ favorite: _f, folder: _d, tags: _t, updatedAt: _u, revision: _r, copyOf: _c, ...rest }: Flow): string => JSON.stringify(rest);

/** Whether two versions of a flow do the same: a new name or color alone makes no version, another schedule, variable or limit does. */
export function sameBehaviour(a: Flow, b: Flow): boolean {
  const of = ({ name: _n, description: _d, icon: _i, color: _c, mode: _m, createdAt: _a, ...rest }: Flow) => contentOf(rest as Flow);
  return a === b || of(a) === of(b);
}

/** Collects written flows and puts them into the store every 50 (and on `publish`), newest version first. */
function batchedFlows(get: () => State, set: (p: Partial<State>) => void) {
  const written = new Map<string, Flow>();
  const publish = () => {
    if (!written.size) return;
    set({ flows: sortFlows([...get().flows.filter((x) => !written.has(x.id)), ...written.values()]) });
    written.clear();
  };
  return {
    current: (id: string) => written.get(id) ?? get().flows.find((x) => x.id === id),
    add(f: Flow) {
      written.set(f.id, f);
      if (written.size >= 50) publish();
    },
    publish,
  };
}

function sortFlows(flows: Flow[]): Flow[] {
  return flows.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updatedAt.localeCompare(a.updatedAt));
}

/** Rewrites `runFlow` references (schema field `flowId`) through an old → new id map; untouched lists keep their identity. */
export function remapRunFlow(steps: Step[], idMap: ReadonlyMap<string, string>): Step[] {
  let changed = false;
  const out = steps.map((s): Step => {
    let n: Step = s;
    if (s.type === "runFlow") {
      const to = idMap.get(s.flowId);
      if (to) n = { ...s, flowId: to };
    } else if (s.type === "if") {
      const then = remapRunFlow(s.then, idMap);
      const els = remapRunFlow(s.else, idMap);
      if (then !== s.then || els !== s.else) n = { ...s, then, else: els };
    } else if (s.type === "try") {
      const body = remapRunFlow(s.body, idMap);
      const c = remapRunFlow(s.catch, idMap);
      if (body !== s.body || c !== s.catch) n = { ...s, body, catch: c };
    } else if (s.type === "loop" || s.type === "forEach" || s.type === "group") {
      const body = remapRunFlow(s.body, idMap);
      if (body !== s.body) n = { ...s, body };
    }
    if (n !== s) changed = true;
    return n;
  });
  return changed ? out : steps;
}
