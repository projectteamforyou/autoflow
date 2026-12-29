/**
 * Flow linter: catches mistakes before a run (Pro editor gutter + template publishing gate).
 */
import type { Condition, DisplayRef, Flow, Hotkey, Step, Target } from "./schema.js";
import { walkSteps, childLists } from "./schema.js";
import { stepExpressions } from "./capabilities.js";
import { callsFunction, checkExpr, referencedVars, scanPlaceholders } from "./expr.js";
import { parseCron } from "./schedule.js";

export type LintSeverity = "error" | "warning" | "info";

export interface LintIssue {
  severity: LintSeverity;
  stepId?: string;
  /** i18n key, e.g. "lint.unknownVar". */
  key: string;
  params?: Record<string, string | number>;
}

/** The editor's placeholder for a "run flow" step whose flow has not been chosen yet. */
export const UNSET_FLOW_ID = "f_unset";

const RESERVED_VARS = new Set(["__easyStart"]);

export function lintFlow(flow: Flow, opts: { knownFlowIds?: string[] } = {}): LintIssue[] {
  const out: LintIssue[] = [];
  const declared = new Set<string>([...flow.variables.map((v) => v.name), ...RESERVED_VARS]);
  const topIds = new Set(flow.steps.map((s) => s.id));

  // Collect variables assigned anywhere (setVar, loop index, forEach item, resultVars).
  walkSteps(flow.steps, (s) => {
    if (s.type === "setVar") declared.add(s.name);
    if (s.type === "loop" && s.indexVar) declared.add(s.indexVar);
    if (s.type === "forEach") declared.add(s.itemVar);
    if (s.type === "try" && s.errorVar) declared.add(s.errorVar);
    if ("resultVar" in s && s.resultVar) declared.add(s.resultVar);
    if (s.type === "clipboard" && s.var) declared.add(s.var);
    if (s.type === "matchScene" && s.similarityVar) declared.add(s.similarityVar);
  });
  const sceneNames = new Set((flow.scenes ?? []).map((sc) => sc.name));
  const checkScene = (s: Step, name: string) => {
    if (!sceneNames.has(name)) out.push({ severity: "error", stepId: s.id, key: "lint.sceneMissing", params: { name } });
  };
  const checkCondition = (s: Step, c: Condition) => {
    checkExprField(s, c.expr);
    if (c.scene) checkScene(s, c.scene.name);
  };

  // Two variables with one name: the last one silently replaces the others at the start of the run.
  const names = flow.variables.map((v) => v.name);
  for (const name of new Set(names.filter((n, i) => names.indexOf(n) !== i))) out.push({ severity: "warning", key: "lint.duplicateVar", params: { name } });

  if (flow.steps.filter((s) => !s.disabled).length === 0) out.push({ severity: "warning", key: "lint.empty" });

  const checkExprField = (s: Step, src: string) => {
    const err = checkExpr(src);
    if (err) {
      out.push({ severity: "error", stepId: s.id, key: "lint.badExpr", params: { error: err } });
      return;
    }
    for (const v of referencedVars(src)) if (!declared.has(v)) out.push({ severity: "warning", stepId: s.id, key: "lint.unknownVar", params: { name: v } });
  };
  const checkText = (s: Step, text: string) => {
    for (const p of scanPlaceholders(text)) if (!p.inner.startsWith("secret:")) checkExprField(s, p.inner);
  };

  const visit = (list: Step[], inLoop: boolean) => {
    let afterStop = false;
    for (const s of list) {
      if (s.disabled) continue;
      if (afterStop) out.push({ severity: "warning", stepId: s.id, key: "lint.unreachable" });
      switch (s.type) {
        case "if":
          checkCondition(s, s.condition);
          if (!s.then.length && !s.else.length) out.push({ severity: "info", stepId: s.id, key: "lint.emptyBranch" });
          break;
        case "loop":
          if (s.mode === "while" && s.condition) checkCondition(s, s.condition);
          if (!s.body.length) out.push({ severity: "warning", stepId: s.id, key: "lint.emptyLoop" });
          if ((s.mode === "forever" || s.mode === "while") && !s.cooldownMs && !containsWait(s.body)) out.push({ severity: "warning", stepId: s.id, key: "lint.loopNoWait" });
          if (s.mode === "count" && (s.count ?? 0) > flow.limits.maxIterations) out.push({ severity: "warning", stepId: s.id, key: "lint.loopOverLimit", params: { count: s.count ?? 0, limit: flow.limits.maxIterations } });
          break;
        case "forEach":
          checkExprField(s, s.list);
          break;
        case "waitFor":
          checkCondition(s, s.condition);
          break;
        case "waitForPixel":
          if (s.timeoutMs === undefined) out.push({ severity: "warning", stepId: s.id, key: "lint.pixelNoTimeout" });
          break;
        case "matchScene":
          for (const name of s.scenes ?? []) checkScene(s, name);
          if (!s.scenes && sceneNames.size === 0) out.push({ severity: "error", stepId: s.id, key: "lint.noScenes" });
          break;
        case "setVar":
          checkExprField(s, s.value);
          break;
        case "type":
          checkText(s, s.text);
          // Runs every time and types nothing: the run "works" and nothing visible happens.
          if (s.text === "") out.push({ severity: "warning", stepId: s.id, key: "lint.typeEmpty" });
          if (/password|passwd|비밀번호|パスワード|密码|contraseña|mot de passe|passwort|пароль|senha|mật khẩu|kata sandi/i.test(s.label ?? "") && !/\{\{\s*secret:/.test(s.text)) out.push({ severity: "warning", stepId: s.id, key: "lint.plainPassword" });
          break;
        case "log":
        case "notify":
        case "confirm":
          checkText(s, s.type === "log" ? s.message : s.type === "notify" ? `${s.title} ${s.body}` : s.message);
          break;
        case "wait":
          if (s.ms < 10 && inLoop) out.push({ severity: "info", stepId: s.id, key: "lint.tinyWait" });
          break;
        case "break":
        case "continue":
          if (!inLoop) out.push({ severity: "error", stepId: s.id, key: "lint.breakOutsideLoop" });
          break;
        case "runFlow":
          if (s.flowId === flow.id) out.push({ severity: "error", stepId: s.id, key: "lint.selfCall" });
          else if (s.flowId === UNSET_FLOW_ID && !opts.knownFlowIds?.includes(s.flowId)) out.push({ severity: "error", stepId: s.id, key: "lint.flowUnset" });
          else if (opts.knownFlowIds && !opts.knownFlowIds.includes(s.flowId)) out.push({ severity: "error", stepId: s.id, key: "lint.unknownFlow", params: { id: s.flowId } });
          break;
        case "window":
          // The backend refuses it: "rect is required for move/resize".
          checkText(s, s.match.title ?? "");
          if (!s.match.title?.trim() && !s.match.app?.trim()) out.push({ severity: "error", stepId: s.id, key: "lint.windowEmpty" });
          if ((s.op === "move" || s.op === "resize") && !s.rect) out.push({ severity: "error", stepId: s.id, key: "lint.windowNoRect" });
          break;
        case "key":
          if (!isKnownKey(s.key)) out.push({ severity: "warning", stepId: s.id, key: "lint.unknownKey", params: { key: s.key } });
          break;
        case "launchApp":
          if (!s.app.trim()) out.push({ severity: "error", stepId: s.id, key: "lint.launchNoApp" });
          for (const a of s.args) checkText(s, a);
          break;
        case "stop":
          afterStop = true;
          break;
        default:
          break;
      }
      for (const t of targets(s)) if (t.kind === "calc") for (const src of [t.x, t.y]) checkExprField(s, src);
      if (stepExpressions(s).some((e) => callsFunction(e, "windowOpen")) && flow.targets.includes("android")) out.push({ severity: "info", stepId: s.id, key: "lint.windowOpenAndroid" });
      // Shared flows (links, Atlas, exports) never carry the author's template images (share.ts sanitizeForSharing):
      // without this the first run failed inside the backend with "template image is empty". A warning, not an
      // error: the Atlas gate refuses errors, and every shared flow that looks for an image has an empty ref.
      // Nothing to go by: the first thing in the window would be clicked.
      if (elementTargets(s).some((t) => !Object.values(t.selector).some((v) => typeof v === "string" && v.trim()))) out.push({ severity: "error", stepId: s.id, key: "lint.elementEmpty" });
      if (imageTargets(s).some((t) => !t.ref.trim())) out.push({ severity: "warning", stepId: s.id, key: "lint.imageMissing" });
      if (s.onError?.strategy === "goto" && (!s.onError.gotoStepId || !topIds.has(s.onError.gotoStepId))) out.push({ severity: "error", stepId: s.id, key: "lint.badGoto" });
      const loopish = s.type === "loop" || s.type === "forEach";
      for (const child of childLists(s)) visit(child, inLoop || loopish);
    }
  };
  visit(flow.steps, false);

  // Any display other than the primary can be unplugged: make the fallback an explicit choice.
  if (flow.onMissingDisplay === undefined) {
    const other = displayRefs(flow).find((r) => r !== "primary" && !(typeof r === "object" && r.index === 0));
    if (other !== undefined) out.push({ severity: "warning", key: "lint.displayNoFallback", params: { display: typeof other === "object" ? `#${other.index + 1}` : other } });
  }

  if (!flow.hotkeys.stop) out.push({ severity: "error", key: "lint.noStopHotkey" });
  // A global hotkey without a modifier (plain "a", Space, Enter) would swallow that key in every app
  // once registered — the desktop refuses it; say so before the flow is saved or shared.
  const hotkeys: Array<Hotkey | undefined> = [flow.trigger.type === "hotkey" ? flow.trigger.hotkey : undefined, flow.hotkeys.start, flow.hotkeys.pause, flow.hotkeys.stop];
  for (const h of hotkeys) if (h && !isSafeGlobalHotkey(h)) out.push({ severity: "error", key: "lint.hotkeyNoModifier", params: { hotkey: [...h.modifiers, h.key].join("+") } });
  for (const h of hotkeys) if (h && !isKnownKey(h.key)) out.push({ severity: "warning", key: "lint.unknownKey", params: { key: h.key } });
  if (flow.trigger.type === "schedule" && !flow.trigger.cron && !flow.trigger.everyMs) out.push({ severity: "error", key: "lint.scheduleEmpty" });
  if (flow.trigger.type === "schedule" && flow.trigger.cron) {
    try {
      parseCron(flow.trigger.cron);
    } catch (e) {
      out.push({ severity: "warning", key: "lint.cronInvalid", params: { issue: e instanceof Error ? e.message : String(e) } });
    }
  }
  // These start nothing by themselves (the flow still runs by hand): a time window that is never open, no app to watch.
  if (flow.trigger.type === "schedule" && flow.trigger.startAt && flow.trigger.endAt && Date.parse(flow.trigger.endAt) <= Date.parse(flow.trigger.startAt)) out.push({ severity: "warning", key: "lint.scheduleWindow" });
  if ((flow.trigger.type === "appEvent" || flow.trigger.type === "notification" || (flow.trigger.type === "hotkey" && flow.trigger.scope === "app")) && !flow.trigger.app?.trim()) out.push({ severity: "warning", key: "lint.triggerNoApp" });
  if (flow.trigger.type === "gesture" && flow.trigger.scope === "app" && !flow.trigger.app?.trim()) out.push({ severity: "error", key: "lint.gestureNoApp" });
  return out;
}

/** Where one step acts or looks (findImage, click / move / scroll, both ends of a drag). */
function targets(s: Step): Target[] {
  if (s.type === "drag") return [s.from, s.to];
  return (s.type === "findImage" || s.type === "click" || s.type === "move" || s.type === "scroll") && s.target ? [s.target] : [];
}
const imageTargets = (s: Step) => targets(s).filter((t): t is Extract<Target, { kind: "image" | "near" }> => t.kind === "image" || t.kind === "near");
const elementTargets = (s: Step) => targets(s).filter((t): t is Extract<Target, { kind: "element" }> => t.kind === "element");

function containsWait(list: Step[]): boolean {
  let found = false;
  walkSteps(list, (s) => {
    if (!s.disabled && (s.type === "wait" || s.type === "waitFor" || s.type === "waitForPixel" || s.type === "confirm" || (s.type === "loop" && !!s.cooldownMs))) found = true;
  });
  return found;
}

/** Every display reference in a flow (stage, scenes, targets, probes and display-scoped steps). */
export function displayRefs(flow: Pick<Flow, "steps"> & Partial<Pick<Flow, "stage" | "scenes">>): DisplayRef[] {
  const refs: DisplayRef[] = [];
  const add = (r: DisplayRef | undefined) => {
    if (r !== undefined) refs.push(r);
  };
  const target = (t: Target | undefined) => {
    if (t && (t.kind === "point" || t.kind === "region" || t.kind === "image" || t.kind === "near" || t.kind === "calc")) add(t.display);
  };
  add(flow.stage?.display);
  for (const sc of flow.scenes ?? []) add(sc.display);
  walkSteps(flow.steps, (s) => {
    if (s.disabled) return;
    if (s.type === "click" || s.type === "move" || s.type === "scroll" || s.type === "findImage") target(s.target);
    if (s.type === "drag") {
      target(s.from);
      target(s.to);
    }
    if (s.type === "ocr") add(s.display);
    if (s.type === "pixelCheck" || s.type === "waitForPixel") add(s.at.display);
    if ((s.type === "if" || s.type === "waitFor" || s.type === "loop") && s.condition?.pixel) add(s.condition.pixel.at.display);
  });
  return refs;
}

/** Names of keys the engines can press (keys.rs, KeyActions.kt); a single character always can be. */
const KEY_NAMES = new Set(
  "backspace tab clear enter return numpadenter shift control ctrl alt altgraph option pause break cancel capslock kanamode hangulmode hanjamode kanjimode escape esc convert nonconvert space spacebar pageup pgup pagedown pgdn pgdown end home arrowleft left arrowup up arrowright right arrowdown down select execute printscreen prtsc print insert ins delete del help meta win windows os super cmd command contextmenu apps menu sleep numlock scrolllock numpadmultiply numpadadd numpadsubtract numpaddecimal numpaddivide browserback browserforward browserrefresh browserstop browsersearch browserfavorites browserhome goback audiovolumemute audiovolumedown audiovolumeup volumemute mute volumedown volumeup mediatracknext medianexttrack medianext mediatrackprevious mediaprevioustrack mediaprev mediaprevious mediastop mediaplaypause mediaplay mediapause launchmail launchmediaplayer launchapplication1 launchapplication2".split(" "),
);
export function isKnownKey(name: string): boolean {
  const key = name.trim() || name;
  return [...key].length === 1 || KEY_NAMES.has(key.toLowerCase()) || /^(f([1-9]|1\d|2[0-4])|numpad\d|digit\d|key[a-z])$/i.test(key);
}

const MODIFIER_KEYS = new Set(["control", "ctrl", "shift", "alt", "altgraph", "meta", "os", "fn", "capslock", "numlock", "scrolllock"]);

/**
 * A system-wide hotkey the desktop will register without hijacking ordinary typing: a function key
 * on its own, or any other non-modifier key with at least one modifier — and never Shift alone with
 * a printable character (that is just an upper-case letter). Mirrors `check_flow_hotkey` in
 * apps/desktop/src-tauri/src/triggers.rs.
 */
export function isSafeGlobalHotkey(h: Hotkey): boolean {
  const key = h.key.trim();
  if (!key || MODIFIER_KEYS.has(key.toLowerCase())) return false;
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(key)) return true;
  const mods = new Set(h.modifiers);
  if (mods.size === 0) return false;
  if (mods.size === 1 && mods.has("shift") && [...key].length === 1) return false;
  return true;
}
