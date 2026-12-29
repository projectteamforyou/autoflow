/**
 * Cross-page actions: start a flow on the best target, export/share, create from a kind.
 */
import type { NavigateFunction } from "react-router-dom";
import { applyEasy, createFlow, defaultEasyModel, encodeShareCode, exportFlow, sanitizeForSharing, newId, stableStringify, type EasyKind, type Flow, type InputProfile, type Value, type VariableDef } from "@autoflow/core";
import { hasNativeBridge, platform } from "../platform";
import { isFlowRunning, runInCanvas, runNative } from "./runner";
import { useStore, type Settings } from "./store";
import { download } from "../components/ui";
import { chooseDialog, confirmDialog, promptDialog } from "./dialog";
import { MAX_BACKUP_FILE_BYTES, MAX_FLOW_FILE_BYTES, backupFileName, buildBackup, importSizeLimit, looksLikeBackup, mergePausedTriggers, parseBackup } from "./backup";
import { t } from "../i18n";
import { errorText } from "./errorText";
import { SITE_URL } from "./site";
import { formFillFlow, tablesIn, withCsvFile, withoutTableRows, type LiveFile, type TableColumn } from "./table";
import { sameProfile } from "./sync";
import { dropFromTrash } from "./trash";
import { toastUndo } from "./undoToast";
import { hasTrigger, startsHere } from "./triggers";
import { clip } from "./clip";
import { parseListInitial, showListInitial } from "./variables";

/** What was typed as the variable's own type, or undefined when it cannot be read as one. */
function readInput(v: VariableDef, text: string): Value | undefined {
  if (v.type === "list") return parseListInitial(text);
  const word = text.trim().toLowerCase();
  if (v.type === "number") return word !== "" && Number.isFinite(Number(word)) ? Number(word) : undefined;
  if (v.type === "boolean") {
    if (["true", "yes", "y", "on", "1", t("common.yes").toLowerCase()].includes(word)) return true;
    if (["false", "no", "n", "off", "0", t("common.no").toLowerCase()].includes(word)) return false;
    return undefined;
  }
  return text;
}

function showInput(v: VariableDef): string {
  if (v.type === "boolean" && v.initial !== undefined) return t(v.initial === true || v.initial === "true" ? "common.yes" : "common.no");
  return showListInitial(v.initial);
}

/** Answers of this session by flow and variable: a daily run asked for the same city every time. Never stored. */
const answers = new Map<string, { was: string; text: string }>();
const PRIVATE = /passw|passcode|secret|token|\bpin\b|비밀|암호|パスワード|密码|密碼|contraseña|senha|пароль|kata sandi|mật khẩu/i;

/**
 * Collects declared input values (variables with a prompt) before a run, in the variable's type: a list typed
 * as one string made "for each" run once, "yes" counted as no, and "ten" only failed after the run had begun.
 */
export async function collectInputs(flow: Flow): Promise<Record<string, Value> | null> {
  const out: Record<string, Value> = {};
  const tables = new Set(tablesIn(flow).map((x) => x.name));
  for (const v of flow.variables.filter((x) => x.prompt && !tables.has(x.name))) {
    const was = showInput(v);
    const key = `${flow.id}\n${v.name}`;
    const last = answers.get(key);
    // Another default was set since: that one counts.
    let text = last?.was === was ? last.text : was;
    let body: string | undefined = v.type === "list" ? t("run.inputList") : undefined;
    for (;;) {
      const typed = await promptDialog({ title: flow.name, body, input: { label: v.prompt!, value: text, type: v.type === "string" || v.type === "list" ? "textarea" : "text" }, confirmLabel: t("common.next") });
      if (typed === null) return null;
      const value = readInput(v, typed);
      if (value !== undefined) {
        out[v.name] = value;
        if (!PRIVATE.test(`${v.name} ${v.prompt}`)) answers.set(key, { was, text: typed });
        break;
      }
      // Ask the same question again, with what was typed still there.
      text = typed;
      body = v.type === "number" ? t("run.inputNumber") : t("run.inputYesNo", { yes: t("common.yes"), no: t("common.no") });
    }
  }
  return out;
}

/** Flows whose start is under way (questions open, the executor not answered yet). */
const starting = new Set<string>();

/**
 * Native app → native executor; browser → Practice Canvas.
 * `transient`: the flow object is a temporary, unsaved variant (editor "run from here"). The native
 * executor takes the object as is; the Practice Canvas page loads flows from the store by id, so in
 * the browser a transient flow runs right here in the sandbox instead (Pulse bar + Ledger as usual).
 */
export async function startFlow(flow: Flow, navigate: NavigateFunction, opts: { transient?: boolean } = {}): Promise<void> {
  if (hasNativeBridge) {
    // A second press of Run (a double click, or during the countdown) started the same macro twice, both clicking at once.
    const refused = () => flow.limits.preventOverlap && isFlowRunning(flow.id);
    if (starting.has(flow.id)) return;
    if (refused()) return useStore.getState().toast("warning", t("run.thisRunning", { name: flow.name }));
    starting.add(flow.id);
    try {
      const inputs = await collectInputs(flow);
      if (inputs === null) return;
      // A trigger can have started it while the questions were open.
      if (refused()) return useStore.getState().toast("warning", t("run.thisRunning", { name: flow.name }));
      await runNative(flow, inputs, { transient: opts.transient });
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    } finally {
      starting.delete(flow.id);
    }
    return;
  }
  if (opts.transient) {
    // One sandbox run at a time: a second one would take over the Pulse bar while the first keeps running unseen.
    if (useStore.getState().active) return useStore.getState().toast("warning", t("run.alreadyRunning"));
    const inputs = await collectInputs(flow);
    if (inputs === null) return;
    if (useStore.getState().active) return useStore.getState().toast("warning", t("run.alreadyRunning"));
    try {
      await runInCanvas(flow, { inputs, speed: useStore.getState().settings.canvasSpeed, partial: true });
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    }
    return;
  }
  navigate(`/canvas?flow=${encodeURIComponent(flow.id)}&autorun=1`);
}

/** Rows of a table are often names, addresses or orders: ask before they go into something for others. */
async function askTableRows(flow: Flow): Promise<Flow | null> {
  const rows = tablesIn(flow).reduce((n, x) => n + x.rows, 0);
  if (!rows) return flow;
  const answer = await chooseDialog({ title: t("share.tableTitle"), body: t("share.tableBody", { n: rows }), confirmLabel: t("share.tableInclude"), otherLabel: t("share.tableLeaveOut"), tone: "warning" });
  return answer && (answer === "main" ? flow : withoutTableRows(flow));
}

/** What may go to other people: null when the user does not want to share it after all. */
export async function forSharing(flow: Flow): Promise<Flow | null> {
  const asked = (await confirmSharingPlace(flow)) ? await askTableRows(flow) : null;
  return asked && sanitizeForSharing(asked);
}

/** Longest link that messengers and mail programs pass on whole. */
const MAX_LINK = 30_000;

export async function exportToFile(original: Flow): Promise<void> {
  const flow = await askTableRows(original);
  if (!flow) return;
  const text = await exportFlow(flow);
  const safe = flow.name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 40) || "flow";
  download(`${safe}.autoflow.json`, text);
  // The file may be the user's own copy, so nothing to approve; but its place must not travel on unnoticed.
  if (flow.trigger.type === "location") useStore.getState().toast("info", t("share.placeInFile"));
}

/** A location trigger holds an exact place, often someone's home: ask before it goes to other people. */
export async function confirmSharingPlace(flow: Flow): Promise<boolean> {
  return flow.trigger.type !== "location" || confirmDialog({ title: t("share.placeTitle"), body: t("share.placeBody"), confirmLabel: t("share.placeOk"), tone: "warning" });
}

export async function shareLink(original: Flow): Promise<string | null> {
  const flow = await forSharing(original);
  if (!flow) return null;
  const code = await encodeShareCode(flow);
  // In the Windows / Android apps the page lives at tauri.localhost / localhost, which means nothing to the
  // person the link is sent to: point it at the web app on the website instead (it opens the same #/import).
  const base = hasNativeBridge ? `${SITE_URL}/app/` : location.href.split("#")[0];
  const url = `${base}#/import?code=${code}`;
  try {
    if (navigator.share && /Mobi|Android/i.test(navigator.userAgent)) await navigator.share({ title: flow.name, text: t("share.text"), url });
    else await navigator.clipboard.writeText(url);
    if (url.length > MAX_LINK) useStore.getState().toast("warning", t("share.tooLong"));
    else useStore.getState().toast("success", t("share.copied"));
  } catch (e) {
    // Cancelling the share sheet is not an error; anything else (clipboard blocked…) gets a manual-copy fallback.
    if ((e as Error).name !== "AbortError") await promptDialog({ title: t("flows.share"), body: t("share.copyManually"), input: { label: "URL", value: url }, confirmLabel: t("common.close") });
  }
  return url;
}

/**
 * Downloads a backup file. No `flows` = the whole library with Keyforge profiles and settings; with
 * `flows` = just those flows (plus which of them have a paused trigger).
 * Not pretty-printed: indentation roughly doubles a file that restore then has to read back.
 */
export function downloadBackup(flows?: Flow[]): void {
  const st = useStore.getState();
  const backup = flows ? buildBackup({ flows, pausedTriggers: st.settings.pausedTriggers }) : buildBackup({ flows: st.flows, profiles: st.profiles, settings: st.settings });
  download(backupFileName(new Date(), flows ? `-${flows.length}-flows` : ""), JSON.stringify(backup));
  // A full backup holds only the flows that loaded. Stored flows that could not be read are not in it:
  // say so (with their own export) instead of letting "I have a backup" be wrong.
  if (!flows && st.unreadable.length) warnUnreadableFlows();
}

/**
 * True when an import file is over its size limit: 2 MB for a single flow / share file, 50 MB for a
 * backup. Which one it is is read from the first bytes only, so a huge non-backup file is never loaded.
 */
export async function importFileTooLarge(file: File): Promise<boolean> {
  if (file.size <= MAX_FLOW_FILE_BYTES) return false;
  if (file.size > MAX_BACKUP_FILE_BYTES) return true;
  let head = "";
  try {
    head = await file.slice(0, 4096).text();
  } catch {
    /* unreadable: treated as "not a backup" */
  }
  return file.size > importSizeLimit(head);
}

/**
 * Start-up warning for stored flows that failed validation (store.init keeps them in IndexedDB but
 * cannot load them): one sticky toast with "Export", which downloads their raw JSON.
 */
export function warnUnreadableFlows(): void {
  const st = useStore.getState();
  const bad = st.unreadable;
  if (!bad.length) return;
  for (const u of bad) console.error(`AutoFlow: stored flow ${u.id || "(no id)"}${u.name ? ` "${u.name}"` : ""} could not be loaded: ${u.issue}`);
  st.toast("warning", bad.length === 1 ? t("flows.unreadable.one", { name: bad[0]!.name || bad[0]!.id || "?", issue: /^\S+: Invalid discriminator value|Unrecognized/i.test(bad[0]!.issue) ? t("flows.unreadable.newer") : clip(bad[0]!.issue, 120) }) : t("flows.unreadable.many", { n: bad.length }), { label: t("flows.unreadable.export"), run: exportUnreadableFlows });
}

/** Downloads the raw stored JSON of the flows that could not be loaded, with the reason for each. */
export function exportUnreadableFlows(): void {
  const bad = useStore.getState().unreadable;
  if (!bad.length) return;
  const body = { format: "autoflow.unreadable", exportedAt: new Date().toISOString(), flows: bad.map((u) => ({ id: u.id, name: u.name, issue: u.issue, raw: u.raw })) };
  download(`autoflow-unreadable-flows-${body.exportedAt.slice(0, 10)}.json`, JSON.stringify(body, null, 2));
}

export interface RestoreResult {
  flows: number;
  profiles: number;
  settings: boolean;
  /** Entries in the file this version could not read. */
  skipped?: number;
  /** Flows in the file that could not be saved (first reason in `failedIssue`). */
  failed?: number;
  failedIssue?: string;
  /** Copies whose triggers were switched off, because the original has them too. */
  paused?: number;
  /** Flows that will start on their own from now on (a schedule, a hotkey). */
  armed?: number;
  /** Flows that were here already, just like that: nothing was done with them. */
  same?: number;
  /** The question was closed: nothing was restored. */
  cancelled?: true;
  /** Takes back what the restore did, apart from what was changed since. */
  undo?: () => Promise<void>;
}

/** "Replace / Keep both" for imported flows whose id is already in the library; null when the import is called off. */
async function askConflict(names: string[], withProfiles = false): Promise<"replace" | "copy" | null> {
  // Which ones: with the flows of several people in one file, a number alone is no answer to give.
  const which = names.slice(0, 5).map((n) => `“${n.trim() || t("flows.new")}”`).join(", ") + (names.length > 5 ? " …" : "");
  const body = names.length === 1 ? t("import.conflict.one", { name: names[0]! }) : `${which}\n\n${t(withProfiles ? "import.conflict.mixed" : "import.conflict.many", { n: names.length })}`;
  const answer = await chooseDialog({ title: t("import.conflict.title"), body, tone: "warning", confirmLabel: t("import.conflict.replace"), otherLabel: t("import.conflict.keepBoth") });
  return answer && (answer === "main" ? "replace" : "copy");
}

const sameFlow = (a: Flow, b: Flow): boolean => stableStringify({ ...a, updatedAt: "", revision: 0 }) === stableStringify({ ...b, updatedAt: "", revision: 0 });

/**
 * Restores an "autoflow.backup" file (flows, Keyforge profiles, settings) into the local store.
 * Resolves null when the file is not a backup, so callers can fall back to single-flow import.
 * Flows that already exist ask "Replace / Keep both"; settings are applied only after a confirm.
 */
export async function restoreBackupFile(file: File): Promise<RestoreResult | null> {
  if (await importFileTooLarge(file)) throw new Error(t("import.tooLarge"));
  const text = await file.text();
  const backup = parseBackup(text);
  if (!backup) {
    // Starts like a backup but cannot be read (cut-off download, partial copy): say so here, instead of
    // falling through to the single-flow import and its "ask the sender for a new link".
    if (looksLikeBackup(text.slice(0, 4096))) throw new Error(t("import.backupDamaged"));
    return null;
  }
  const st = useStore.getState();
  const have = new Map(st.flows.map((f) => [f.id, f]));
  // Those that have not changed since the backup need no second copy, and no question.
  const wanted = backup.flows.filter((f) => !have.has(f.id) || !sameFlow(have.get(f.id)!, f));
  const same = backup.flows.length - wanted.length;
  const clashes = wanted.filter((f) => have.has(f.id)).map((f) => have.get(f.id)!.name);
  // A profile edited since the backup was overwritten without a word, and profiles have no version history.
  const mine = new Map(st.profiles.map((p) => [p.id, p]));
  const profileClashes = backup.profiles.filter((p) => mine.has(p.id) && !sameProfile(mine.get(p.id)!, p));
  const names = [...clashes, ...profileClashes.map((p) => mine.get(p.id)!.name)];
  const choice = names.length ? await askConflict(names, profileClashes.length > 0) : "copy";
  if (!choice) return { flows: 0, profiles: 0, settings: false, cancelled: true };
  const { count, idMap, failed, paused } = await st.importFlows(wanted, choice);
  // Paused triggers follow their flows right away — not with the optional settings below: a restored
  // flow must not be armed while that dialog is open, or when the user skips the settings.
  const { pausedTriggers: pausedInBackup, ...otherSettings } = backup.settings;
  if (pausedInBackup?.length) {
    const now = useStore.getState();
    const merged = mergePausedTriggers(now.settings.pausedTriggers, pausedInBackup, idMap, new Set(now.flows.map((f) => f.id)));
    if (merged.length !== now.settings.pausedTriggers.length) await now.updateSettings({ pausedTriggers: merged });
  }
  const profileIds: string[] = [];
  for (const p of backup.profiles) {
    if (mine.has(p.id) && sameProfile(mine.get(p.id)!, p)) continue;
    // Kept both: the older one does not start remapping keys next to the current one.
    const next = mine.has(p.id) && choice === "copy" ? { ...p, id: newId("p"), enabled: false } : p;
    await st.saveProfile(next);
    profileIds.push(next.id);
  }
  let settings = false;
  if (Object.keys(otherSettings).length && (await confirmDialog({ title: t("import.settings.title"), body: t("import.settings.body"), confirmLabel: t("import.settings.apply"), cancelLabel: t("import.settings.skip") }))) {
    await useStore.getState().updateSettings(otherSettings);
    settings = true;
  }
  const now = useStore.getState();
  const ids = new Set(wanted.map((f) => idMap.get(f.id) ?? f.id));
  const armed = now.flows.filter((f) => ids.has(f.id) && hasTrigger(f) && startsHere(f, platform) && !now.settings.pausedTriggers.includes(f.id)).length;
  const undo = undoRestore(st, wanted.map((f) => idMap.get(f.id) ?? f.id), profileIds, settings ? (Object.keys(otherSettings) as (keyof Settings)[]) : []);
  return { flows: count, profiles: backup.profiles.length, settings, skipped: backup.skipped, ...(same ? { same } : {}), ...(count || profileIds.length || settings ? { undo } : {}), ...(paused ? { paused } : {}), ...(armed ? { armed } : {}), ...(failed.length ? { failed: failed.length, failedIssue: `${failed[0]!.name}: ${failed[0]!.issue}` } : {}) };
}

/** Puts back what was there `before`. A flow or profile that was changed after the restore stays: that is newer work. */
function undoRestore(before: { flows: Flow[]; profiles: InputProfile[]; settings: Settings }, flowIds: string[], profileIds: string[], settingKeys: (keyof Settings)[]): () => Promise<void> {
  const done = useStore.getState();
  const left = <T extends { id: string; updatedAt: string }>(ids: string[], then: T[], now: T[]) => {
    const at = new Map(then.map((x) => [x.id, x.updatedAt]));
    return ids.filter((id) => at.has(id) && now.find((x) => x.id === id)?.updatedAt === at.get(id));
  };
  return async () => {
    const st = useStore.getState();
    const flows = left(flowIds, done.flows, st.flows);
    const profiles = left(profileIds, done.profiles, st.profiles);
    const was = new Set(before.flows.map((f) => f.id));
    const added = flows.filter((id) => !was.has(id));
    await st.deleteFlows(added);
    // They came from the file and are still in it.
    await dropFromTrash(added);
    await st.saveFlows(before.flows.filter((f) => flows.includes(f.id)), { snapshot: false });
    for (const id of profiles) {
      const old = before.profiles.find((p) => p.id === id);
      await (old ? st.saveProfile(old) : st.deleteProfile(id));
    }
    const now = useStore.getState().settings;
    const newlyPaused = new Set(done.settings.pausedTriggers.filter((id) => !before.settings.pausedTriggers.includes(id)));
    await st.updateSettings({ ...Object.fromEntries(settingKeys.map((k) => [k, before.settings[k]])), pausedTriggers: now.pausedTriggers.filter((id) => !newlyPaused.has(id)) });
    st.toast("info", t("import.undone"));
  };
}

/** Toast for a finished restore (counts profiles only when the backup had any). */
export function toastRestored(r: Omit<RestoreResult, "settings"> & { settings?: boolean }): void {
  if (r.cancelled) return;
  // Entries this version could not read (a newer app's step type, a hand-edited file) are never dropped silently.
  if (r.skipped) useStore.getState().toast("warning", t("import.skipped", { n: r.skipped }));
  if (!r.flows && !r.profiles && !r.settings && (r.skipped || r.failed)) {
    if (r.failed) useStore.getState().toast("error", t("import.someFailed", { n: r.failed, issue: r.failedIssue ?? "" }));
    return;
  }
  if (r.same) useStore.getState().toast("info", t("import.same", { n: r.same }));
  if (r.same && !r.undo && !r.failed) return;
  const undo = r.undo;
  const text = r.profiles ? t("import.restoredProfiles", { n: r.flows, p: r.profiles }) : t("import.restored", { n: r.flows });
  const said = [text, r.armed && t("import.armed", { n: r.armed }), r.settings && t("import.settings.applied")].filter(Boolean).join(" ");
  if (undo) toastUndo("success", said, () => void undo().catch((e: unknown) => useStore.getState().toast("error", errorText(e))), 30_000);
  else useStore.getState().toast("success", said);
  if (r.failed) useStore.getState().toast("error", t("import.someFailed", { n: r.failed, issue: r.failedIssue ?? "" }));
  if (r.paused) useStore.getState().toast("info", t("import.copiesPaused"));
}

/**
 * Saves a reviewed single-flow import. When a flow with the same id is already in the library the
 * user picks "Replace" (same id, old steps go to the version history) or "Keep both" (new id), or calls it off (null).
 */
export async function saveImportedFlow(flow: Flow, opts: { keepOff?: boolean } = {}): Promise<Flow | null> {
  const st = useStore.getState();
  const existing = st.flows.find((f) => f.id === flow.id);
  const now = new Date().toISOString();
  const choice = existing ? await askConflict([existing.name]) : "copy";
  if (!choice) return null;
  if (existing && choice === "replace") {
    // Local-only fields follow the library copy: a shared file carries neither folder nor favorite.
    return st.saveFlow({ ...flow, favorite: existing.favorite, folder: existing.folder, createdAt: existing.createdAt, updatedAt: now }, { note: "import" });
  }
  const id = existing ? newId("f") : flow.id;
  // Before it is saved: the triggers of the library are registered as soon as it changes.
  if (!existing && opts.keepOff && hasTrigger(flow)) {
    await st.setTriggerPaused([id], true);
    st.toast("info", t("import.triggerOff"));
  }
  const saved = await st.saveFlow({ ...flow, id, createdAt: now, updatedAt: now, revision: 0, ...(existing ? { copyOf: existing.id } : {}) }, { snapshot: false, created: true });
  if (existing && hasTrigger(saved)) {
    await st.setTriggerPaused([saved.id], true);
    st.toast("info", t("import.copiesPaused"));
  }
  return saved;
}

/** Several reviewed files at once, with one question for all that are in the library already. False when it was called off. */
export async function saveImportedFlows(files: Flow[]): Promise<boolean> {
  const st = useStore.getState();
  const here = new Map(st.flows.map((f) => [f.id, f]));
  // The same flow twice among the files is one flow; two versions of it are two.
  const flows: Flow[] = [];
  for (const f of files) {
    const twin = flows.filter((x) => x.id === f.id);
    if (!twin.length) flows.push(f);
    else if (!twin.some((x) => sameFlow(x, f))) flows.push({ ...f, id: newId("f"), copyOf: f.id, trigger: { type: "manual" } });
  }
  const names = flows.flatMap((f) => (here.has(f.id) ? [here.get(f.id)!.name] : []));
  const choice = names.length ? await askConflict(names) : "copy";
  if (!choice) return false;
  // Local-only fields follow the library copy, as with a single file.
  const mine = (f: Flow): Flow => {
    const old = choice === "replace" ? here.get(f.id) : undefined;
    return old ? { ...f, favorite: old.favorite, folder: old.folder, createdAt: old.createdAt } : { ...f, revision: 0, createdAt: new Date().toISOString() };
  };
  // The list shows names, not schedules: what starts by itself stays off until the user has seen it. Before they are saved,
  // because the triggers of the library are registered as soon as it changes.
  const started = (f: Flow) => JSON.stringify([f.trigger, f.hotkeys.start]);
  const armed = flows.filter((f) => hasTrigger(f) && (!here.has(f.id) || (choice === "replace" && started(here.get(f.id)!) !== started(f)))).map((f) => f.id);
  if (armed.length) await st.setTriggerPaused(armed, true);
  const { count, failed, paused } = await st.importFlows(flows.map(mine), choice);
  if (count) st.toast("success", t("import.many.saved", { n: count }));
  if (failed.length) st.toast("error", t("import.someFailed", { n: failed.length, issue: `${failed[0]!.name}: ${failed[0]!.issue}` }));
  if (armed.length) st.toast("info", t("import.triggerOff"));
  if (paused) st.toast("info", t("import.copiesPaused"));
  return true;
}

const FLOW_KINDS = new Set(["click", "multiClick", "keys", "text", "record", "pro"]);

/** What the user's settings say about every new flow. */
function newFlow(wanted: string): Flow {
  const { settings: s, flows } = useStore.getState();
  // "Auto clicker 2": cards of one name could not be told apart.
  const taken = new Set(flows.map((f) => f.name));
  let name = wanted;
  for (let n = 2; taken.has(name); n++) name = `${wanted} ${n}`;
  return createFlow({ name, id: newId("f"), limits: { countdownMs: s.countdownMs, maxDurationMs: s.maxDurationMs }, hotkeys: { stop: s.haltHotkey } });
}

export function createFromTable(rows: string[][], columns: TableColumn[], live?: LiveFile): Promise<Flow> {
  const base = { ...newFlow(t("home.quick.table")), icon: "table", color: "#0EA5E9" };
  let flow = formFillFlow(base, rows, columns);
  // The same steps, over a file that is read at every run: the rows themselves stay out of the flow.
  if (live) flow = withCsvFile({ ...flow, variables: base.variables }, flow.steps[0]!.id, live, rows.length, columns);
  return useStore.getState().saveFlow(flow, { snapshot: false, created: true });
}

/** `fromIntro`: the flow the welcome tour opens automatically — not counted as the user's first flow. */
export async function createFromKind(requested: string, opts: { fromIntro?: boolean } = {}): Promise<Flow> {
  // An unknown /new/<kind> (old link, typo, "easy") must not create a flow named after a raw i18n key.
  const kind = FLOW_KINDS.has(requested) ? requested : requested === "easy" ? "click" : "pro";
  const st = useStore.getState();
  const s = st.settings;
  const base = newFlow(t(`new.name.${kind}`));
  let flow: Flow;
  if (kind === "click" || kind === "multiClick" || kind === "keys" || kind === "text") {
    const m = defaultEasyModel(kind as EasyKind);
    // The stop key of a new flow is the Halt hotkey the user chose, not the one it is by default.
    if (base.hotkeys.stop) m.stopHotkey = base.hotkeys.stop;
    if (kind === "multiClick") m.points = [{ x: 0.35, y: 0.5, button: "left", clicks: 1, holdMs: 0 }, { x: 0.65, y: 0.5, button: "left", clicks: 1, holdMs: 0 }];
    flow = applyEasy(base, m);
    // Pro users get the same flow opened in the full editor (it stays Easy-compatible).
    if (s.defaultMode === "pro") flow = { ...flow, mode: "pro" };
    flow.icon = kind === "keys" ? "keyboard" : kind === "text" ? "pen" : kind === "multiClick" ? "target" : "cursor";
  } else {
    flow = { ...base, mode: "pro", icon: kind === "record" ? "sparkles" : "workflow", color: kind === "record" ? "#EF4444" : "#F59E0B" };
  }
  return st.saveFlow(flow, { snapshot: false, created: !opts.fromIntro });
}
