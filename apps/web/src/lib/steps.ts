/**
 * Step catalog for the Pro editor palette: category, icon, color and a factory with sensible defaults.
 */
import { newId, type Step, type StepType } from "@autoflow/core";

export type StepCategory = "input" | "timing" | "logic" | "data" | "apps" | "system" | "vision";

export interface StepMeta {
  type: StepType;
  category: StepCategory;
  icon: string;
  color: string;
  create(): Step;
}

const pt = { kind: "point", x: 0.5, y: 0.5, space: "normalized" } as const;

export const STEP_META: StepMeta[] = [
  { type: "click", category: "input", icon: "MousePointerClick", color: "#7C5CFF", create: () => ({ id: newId(), type: "click", target: { ...pt }, button: "left", clicks: 1, holdMs: 0, modifiers: [] }) },
  { type: "move", category: "input", icon: "Move", color: "#7C5CFF", create: () => ({ id: newId(), type: "move", target: { ...pt }, durationMs: 200 }) },
  { type: "drag", category: "input", icon: "Hand", color: "#7C5CFF", create: () => ({ id: newId(), type: "drag", from: { kind: "point", x: 0.4, y: 0.6, space: "normalized" }, to: { kind: "point", x: 0.6, y: 0.4, space: "normalized" }, durationMs: 300, button: "left" }) },
  { type: "scroll", category: "input", icon: "ArrowDownUp", color: "#7C5CFF", create: () => ({ id: newId(), type: "scroll", dx: 0, dy: 240 }) },
  { type: "key", category: "input", icon: "Keyboard", color: "#3B82F6", create: () => ({ id: newId(), type: "key", key: "Enter", modifiers: [], action: "press", repeat: 1 }) },
  { type: "type", category: "input", icon: "Type", color: "#3B82F6", create: () => ({ id: newId(), type: "type", text: "", perCharDelayMs: 0 }) },
  { type: "wait", category: "timing", icon: "Hourglass", color: "#64748B", create: () => ({ id: newId(), type: "wait", ms: 500, jitterMs: 0 }) },
  { type: "waitFor", category: "timing", icon: "TimerReset", color: "#64748B", create: () => ({ id: newId(), type: "waitFor", condition: { expr: "true" }, pollMs: 250, timeoutMs: 10_000 }) },
  { type: "if", category: "logic", icon: "GitBranch", color: "#F59E0B", create: () => ({ id: newId(), type: "if", condition: { expr: "true" }, then: [], else: [] }) },
  { type: "loop", category: "logic", icon: "Repeat", color: "#F59E0B", create: () => ({ id: newId(), type: "loop", mode: "count", count: 10, body: [] }) },
  { type: "forEach", category: "logic", icon: "ListOrdered", color: "#F59E0B", create: () => ({ id: newId(), type: "forEach", list: "range(3)", itemVar: "item", body: [] }) },
  { type: "try", category: "logic", icon: "ShieldAlert", color: "#F59E0B", create: () => ({ id: newId(), type: "try", body: [], catch: [], errorVar: "error" }) },
  { type: "group", category: "logic", icon: "Boxes", color: "#F59E0B", create: () => ({ id: newId(), type: "group", name: "Group", body: [] }) },
  { type: "break", category: "logic", icon: "CornerDownRight", color: "#F59E0B", create: () => ({ id: newId(), type: "break" }) },
  { type: "continue", category: "logic", icon: "SkipForward", color: "#F59E0B", create: () => ({ id: newId(), type: "continue" }) },
  { type: "stop", category: "logic", icon: "OctagonX", color: "#EF4444", create: () => ({ id: newId(), type: "stop" }) },
  { type: "runFlow", category: "logic", icon: "Workflow", color: "#F59E0B", create: () => ({ id: newId(), type: "runFlow", flowId: "f_unset" }) },
  { type: "setVar", category: "data", icon: "Variable", color: "#10B981", create: () => ({ id: newId(), type: "setVar", name: "count", value: "0" }) },
  { type: "clipboard", category: "data", icon: "Clipboard", color: "#10B981", create: () => ({ id: newId(), type: "clipboard", op: "get", var: "clip" }) },
  { type: "log", category: "data", icon: "ScrollText", color: "#10B981", create: () => ({ id: newId(), type: "log", message: "", level: "info" }) },
  { type: "http", category: "data", icon: "Globe", color: "#10B981", create: () => ({ id: newId(), type: "http", method: "GET", url: "https://example.com", headers: {}, resultVar: "response" }) },
  { type: "file", category: "data", icon: "FileText", color: "#10B981", create: () => ({ id: newId(), type: "file", op: "read", path: "C:/Users/Public/notes.txt", resultVar: "text" }) },
  { type: "notify", category: "apps", icon: "Bell", color: "#EC4899", create: () => ({ id: newId(), type: "notify", title: "AutoFlow", body: "" }) },
  { type: "confirm", category: "apps", icon: "MessageCircleQuestion", color: "#EC4899", create: () => ({ id: newId(), type: "confirm", message: "Continue?", resultVar: "ok" }) },
  { type: "launchApp", category: "apps", icon: "AppWindow", color: "#EC4899", create: () => ({ id: newId(), type: "launchApp", app: "notepad.exe", args: [] }) },
  { type: "openUrl", category: "apps", icon: "ExternalLink", color: "#EC4899", create: () => ({ id: newId(), type: "openUrl", url: "https://example.com" }) },
  { type: "window", category: "system", icon: "PanelsTopLeft", color: "#0EA5E9", create: () => ({ id: newId(), type: "window", op: "focus", match: { title: "" } }) },
  { type: "androidGlobal", category: "system", icon: "Smartphone", color: "#0EA5E9", create: () => ({ id: newId(), type: "androidGlobal", action: "back" }) },
  { type: "switchProfile", category: "system", icon: "Keyboard", color: "#0EA5E9", create: () => ({ id: newId(), type: "switchProfile", profileId: "default" }) },
  { type: "ocr", category: "vision", icon: "ScanText", color: "#A855F7", create: () => ({ id: newId(), type: "ocr", region: { x: 0, y: 0, w: 400, h: 200 }, resultVar: "text" }) },
  { type: "findImage", category: "vision", icon: "ScanSearch", color: "#A855F7", create: () => ({ id: newId(), type: "findImage", target: { kind: "image", ref: "", confidence: 0.9 }, resultVar: "found", timeoutMs: 5000 }) },
  { type: "pixelCheck", category: "vision", icon: "Pipette", color: "#A855F7", create: () => ({ id: newId(), type: "pixelCheck", at: { ...pt }, color: "#2ecc71", tolerance: 24, resultVar: "ready" }) },
  { type: "waitForPixel", category: "vision", icon: "Crosshair", color: "#A855F7", create: () => ({ id: newId(), type: "waitForPixel", at: { ...pt }, color: "#2ecc71", tolerance: 24, pollMs: 250, timeoutMs: 30_000 }) },
  { type: "matchScene", category: "vision", icon: "ScanEye", color: "#A855F7", create: () => ({ id: newId(), type: "matchScene", minSimilarity: 0.9, resultVar: "scene" }) },
];

/** What else people call a step: words the step search finds it by, besides its name and description. */
export const STEP_WORDS: Partial<Record<StepType, string>> = {
  click: "tap press double click right click mouse button 탭 더블클릭 더블 클릭 우클릭 누르기 마우스",
  move: "mouse cursor hover pointer 마우스 커서 이동",
  drag: "swipe slide mouse 스와이프 밀기 끌기 마우스",
  scroll: "wheel mouse 휠 스크롤 마우스",
  key: "press keyboard hotkey shortcut enter 키보드 단축키 엔터",
  type: "text write input paste keyboard 글자 입력 문자 타자 키보드",
  wait: "pause sleep delay timer 멈춤 지연 대기 쉬기 초",
  waitFor: "until pause sleep delay 기다리기 대기 까지",
  if: "condition branch else when 조건 만약 분기",
  loop: "repeat for while each row excel table csv 반복 엑셀 표 행 루프",
  setVar: "variable calculate count number excel csv 변수 계산 숫자 카운터 엑셀",
  stop: "end exit finish quit 종료 끝내기 중지",
  notify: "message alert toast 알림 메시지",
  runFlow: "macro call sub 매크로 호출 플로우",
};
export const STEP_BY_TYPE = Object.fromEntries(STEP_META.map((m) => [m.type, m])) as Record<StepType, StepMeta>;
export const STEP_CATEGORIES: StepCategory[] = ["input", "timing", "logic", "data", "apps", "system", "vision"];

/** Deep-copies a step with fresh ids everywhere (duplicate / paste). */
export function cloneWithNewIds(s: Step): Step {
  const c = structuredClone(s) as Step;
  const visit = (x: Step) => {
    x.id = newId();
    if (x.type === "if") [...x.then, ...x.else].forEach(visit);
    else if (x.type === "try") [...x.body, ...x.catch].forEach(visit);
    else if (x.type === "loop" || x.type === "forEach" || x.type === "group") x.body.forEach(visit);
  };
  visit(c);
  return c;
}

/* ------------------------------------------------- immutable tree editing */

export type Slot = "steps" | "then" | "else" | "body" | "catch";
export interface Location {
  parentId: string | null;
  slot: Slot;
  index: number;
}

function listOf(s: Step, slot: Slot): Step[] | undefined {
  if (slot === "then" && s.type === "if") return s.then;
  if (slot === "else" && s.type === "if") return s.else;
  if (slot === "catch" && s.type === "try") return s.catch;
  if (slot === "body" && (s.type === "loop" || s.type === "forEach" || s.type === "group" || s.type === "try")) return s.body;
  return undefined;
}

function mapTree(list: Step[], fn: (list: Step[], parent: Step | null) => Step[], parent: Step | null = null): Step[] {
  const mapped = fn(list, parent).map((s) => {
    const c = { ...s } as Step;
    if (c.type === "if") {
      c.then = mapTree(c.then, fn, c);
      c.else = mapTree(c.else, fn, c);
    } else if (c.type === "try") {
      c.body = mapTree(c.body, fn, c);
      c.catch = mapTree(c.catch, fn, c);
    } else if (c.type === "loop" || c.type === "forEach" || c.type === "group") c.body = mapTree(c.body, fn, c);
    return c;
  });
  return mapped;
}

export function insertStep(root: Step[], loc: Location, step: Step): Step[] {
  if (loc.parentId === null) {
    const copy = [...root];
    copy.splice(loc.index, 0, step);
    return copy;
  }
  return mapTree(root, (list) =>
    list.map((s) => {
      if (s.id !== loc.parentId) return s;
      const c = structuredClone(s) as Step;
      const l = listOf(c, loc.slot);
      l?.splice(loc.index, 0, step);
      return c;
    }),
  );
}

export function removeStep(root: Step[], id: string): { steps: Step[]; removed?: Step } {
  let removed: Step | undefined;
  const steps = mapTree(root, (list) =>
    list.filter((s) => {
      if (s.id === id) {
        removed = s;
        return false;
      }
      return true;
    }),
  );
  return { steps, removed };
}

export function updateStep(root: Step[], id: string, patch: (s: Step) => Step): Step[] {
  return mapTree(root, (list) => list.map((s) => (s.id === id ? patch(s) : s)));
}

export function locate(root: Step[], id: string): Location | null {
  const search = (list: Step[], parentId: string | null, slot: Slot): Location | null => {
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      if (s.id === id) return { parentId, slot, index: i };
      for (const sl of ["then", "else", "body", "catch"] as Slot[]) {
        const l = listOf(s, sl);
        if (l) {
          const r = search(l, s.id, sl);
          if (r) return r;
        }
      }
    }
    return null;
  };
  return search(root, null, "steps");
}

export function moveStep(root: Step[], id: string, to: Location): Step[] {
  const from = locate(root, id);
  if (!from) return root;
  // Dropped where it already is: no change, so no save and no undo entry either.
  if (from.parentId === to.parentId && from.slot === to.slot && (to.index === from.index || to.index === from.index + 1)) return root;
  const { steps, removed } = removeStep(root, id);
  if (!removed) return root;
  // forbid moving a container into itself
  if (to.parentId && JSON.stringify(removed).includes(`"id":"${to.parentId}"`)) return root;
  const adj = from.parentId === to.parentId && from.slot === to.slot && from.index < to.index ? { ...to, index: to.index - 1 } : to;
  return insertStep(steps, adj, removed);
}

/* ------------------------------------------------- editor helpers (wrap, collapse, navigation) */

/** Child lists of a container in display order (empty for leaf steps). */
export function childLists(s: Step): Step[][] {
  if (s.type === "if") return [s.then, s.else];
  if (s.type === "try") return [s.body, s.catch];
  if (s.type === "loop" || s.type === "forEach" || s.type === "group") return [s.body];
  return [];
}

export function isContainer(s: Step): boolean {
  return s.type === "if" || s.type === "try" || s.type === "loop" || s.type === "forEach" || s.type === "group";
}

/** Number of steps nested anywhere inside a container (the "N steps" badge of a collapsed node). */
export function countNested(s: Step): number {
  return childLists(s).reduce((n, l) => n + l.reduce((m, c) => m + 1 + countNested(c), 0), 0);
}

/** Containers around a step, outermost first; [] for top-level or unknown ids. */
export function ancestorsOf(root: Step[], id: string): Step[] {
  const search = (list: Step[], trail: Step[]): Step[] | null => {
    for (const s of list) {
      if (s.id === id) return trail;
      for (const l of childLists(s)) {
        const r = search(l, [...trail, s]);
        if (r) return r;
      }
    }
    return null;
  };
  return search(root, []) ?? [];
}

/** Step ids in the order they are drawn, skipping the children of collapsed containers. */
export function visibleStepIds(root: Step[], isCollapsed: (s: Step) => boolean): string[] {
  const out: string[] = [];
  const walk = (list: Step[]) => {
    for (const s of list) {
      out.push(s.id);
      if (!isCollapsed(s)) childLists(s).forEach(walk);
    }
  };
  walk(root);
  return out;
}

/** The list a location points into (the siblings of a located step); [] when the parent is gone. */
export function siblingsAt(root: Step[], loc: Pick<Location, "parentId" | "slot">): Step[] {
  if (loc.parentId === null) return root;
  let found: Step[] | undefined;
  const search = (list: Step[]) => {
    for (const s of list) {
      if (found) return;
      if (s.id === loc.parentId) found = listOf(s, loc.slot) ?? [];
      else childLists(s).forEach(search);
    }
  };
  search(root);
  return found ?? [];
}

export type WrapKind = "group" | "loop" | "try";

/**
 * Puts a step inside a new container at the same place. Only the wrapper gets a new id: the step
 * keeps its own (and its children's) ids, so breakpoints stay valid. "Jump to step" can only land on
 * a top-level step, so jumps that pointed at a wrapped top-level step now point at its wrapper.
 */
export function wrapStep(root: Step[], id: string, kind: WrapKind): { steps: Step[]; wrapperId?: string } {
  const loc = locate(root, id);
  if (!loc) return { steps: root };
  const { steps, removed } = removeStep(root, id);
  if (!removed) return { steps: root };
  const wrapper = STEP_BY_TYPE[kind].create() as Extract<Step, { type: WrapKind }>;
  wrapper.body = [removed];
  const wrapped = insertStep(steps, loc, wrapper);
  return { steps: loc.parentId === null ? retargetGoto(wrapped, id, wrapper.id) : wrapped, wrapperId: wrapper.id };
}

/** Rewrites every `onError.gotoStepId` that points at `from`. Returns the same array when nothing pointed there. */
export function retargetGoto(root: Step[], from: string, to: string): Step[] {
  let hit = false;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const oe = o.onError as { gotoStepId?: string } | undefined;
    if (oe && typeof oe === "object" && oe.gotoStepId === from) {
      oe.gotoStepId = to;
      hit = true;
    }
    for (const child of Object.values(o)) if (child && typeof child === "object") walk(child);
  };
  const copy = structuredClone(root);
  walk(copy);
  return hit ? copy : root;
}
