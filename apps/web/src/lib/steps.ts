/**
 * Step catalog for the Pro editor palette: category, icon, color and a factory with sensible defaults.
 */
import { newId, walkSteps, type Flow, type Step, type StepType, type VariableDef } from "@autoflow/core";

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
  key: "press hold down release keyboard hotkey shortcut enter 길게 누르기 키보드 단축키 엔터",
  type: "text write input paste keyboard 글자 입력 문자 타자 키보드",
  wait: "pause sleep delay timer random seconds 멈춤 지연 대기 쉬기 초 랜덤 무작위",
  waitFor: "until pause sleep delay 기다리기 대기 까지",
  if: "condition branch else when 조건 만약 분기",
  loop: "repeat for while each row excel table csv 반복 엑셀 표 행 루프",
  setVar: "variable calculate count number excel csv 변수 계산 숫자 카운터 엑셀",
  stop: "end exit finish quit 종료 끝내기 중지",
  notify: "message alert toast sound beep alarm done 알림 메시지 소리 알람",
  confirm: "ask question dialog yes no message box 질문 묻기 확인 창",
  ocr: "read text screen recognize wait for text 글자 읽기 인식 화면 텍스트",
  findImage: "wait for image picture icon screenshot search 이미지 그림 아이콘 찾기 대기",
  pixelCheck: "color colour screen 색 색상 픽셀",
  waitForPixel: "color colour wait until screen 색 색상 픽셀 기다리기",
  matchScene: "screen screenshot compare picture 화면 비교 장면",
  http: "api json web request webhook get post download 웹 요청 제이슨",
  file: "folder read write save append csv text 폴더 파일 저장 읽기 쓰기",
  clipboard: "copy paste 복사 붙여넣기 클립보드",
  launchApp: "open start program run exe shutdown command 프로그램 실행 열기 앱 종료 명령",
  openUrl: "web site link browser page 웹 사이트 링크 브라우저",
  window: "focus minimize maximize close resize move 창 최소화 최대화 닫기 크기",
  androidGlobal: "home back recent apps screenshot lock notifications 홈 뒤로 최근 앱 화면 캡처 잠금",
  log: "comment note print debug 메모 주석 기록",
  group: "folder comment section organize 묶기 폴더 정리",
  try: "error catch retry fail 오류 실패 재시도 예외",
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

/* ------------------------------------------------- the whole flow: repeat and speed */

export type Repeat = { mode: "once" } | { mode: "count"; count: number } | { mode: "forever" };

/** A plain repeat around everything, as [repeatAll] makes it. One with a counter, a pause or remarks of its own is the user's step. */
function outerLoop(root: Step[]): Extract<Step, { type: "loop" }> | null {
  const s = root.length === 1 ? root[0]! : undefined;
  if (s?.type !== "loop" || (s.mode !== "count" && s.mode !== "forever")) return null;
  return s.disabled || s.label !== undefined || s.indexVar || s.cooldownMs || s.onError || s.breakpoint || s.stepTimeoutMs !== undefined ? null : s;
}

/** How often the whole flow runs. */
export function repeatOf(root: Step[]): Repeat {
  const l = outerLoop(root);
  return !l ? { mode: "once" } : l.mode === "forever" ? { mode: "forever" } : { mode: "count", count: l.count ?? 1 };
}

/** "Jump to step" reaches top-level steps only: put into a loop, such a step could no longer be jumped to. */
export function hasJumps(root: Step[]): boolean {
  let hit = false;
  walkSteps(root, (s) => void (hit ||= s.onError?.strategy === "goto"));
  return hit;
}

/** Repeats all steps, or takes that repeat away again. The steps keep their ids. */
export function repeatAll(root: Step[], r: Repeat): Step[] {
  const l = outerLoop(root);
  const body = l ? l.body : root;
  if (r.mode === "once") return l ? body : root;
  const how = r.mode === "forever" ? { mode: "forever" as const } : { mode: "count" as const, count: r.count };
  return [{ id: l?.id ?? newId(), type: "loop", ...how, body }];
}

/** About how long one pass takes: the waits and movements that are written down, and a moment for every step. */
export function roughTime(list: Step[], variables: readonly VariableDef[] = [], unknownRows = 1): number {
  const rows = (s: Extract<Step, { type: "forEach" }>): number => {
    const v = variables.find((x) => x.name === s.list.trim())?.initial;
    return Array.isArray(v) ? v.length : Number(/^\s*range\(\s*(\d+)\s*\)\s*$/.exec(s.list)?.[1] ?? unknownRows);
  };
  return list.reduce((a, s) => {
    if (s.disabled) return a;
    const own = s.type === "wait" ? s.ms + s.jitterMs / 2 : s.type === "drag" || s.type === "move" ? s.durationMs : s.type === "click" ? s.holdMs * s.clicks : s.type === "type" ? s.text.length * s.perCharDelayMs : 0;
    const inside = childLists(s).map((l) => roughTime(l, variables, unknownRows));
    const times = s.type === "loop" && s.mode === "count" ? s.count ?? 1 : s.type === "forEach" ? rows(s) : 1;
    return a + own + times * ((s.type === "loop" ? s.cooldownMs ?? 0 : 0) + s.type === "if" ? Math.max(0, ...inside) : (inside[0] ?? 0));
  }, 0);
}

/** Limits that let the repeat finish; only ever raised (as in Easy mode). "Until stopped" keeps its time limit. */
export function repeatLimits(limits: Flow["limits"], steps: Step[], variables: readonly VariableDef[] = [], perPass = 0): Flow["limits"] {
  const r = repeatOf(steps);
  if (r.mode === "once") return limits;
  const most = 100_000_000;
  const out = { ...limits, maxActions: most, maxIterations: Math.max(limits.maxIterations, 10_000_000) };
  if (r.mode === "count") {
    let n = 0;
    walkSteps(steps, () => void n++);
    out.maxDurationMs = Math.min(7 * 86_400_000, Math.max(limits.maxDurationMs, r.count * perPass, Math.ceil((roughTime(steps, variables, 2000) + r.count * n * 100) * 1.25 + 60_000)));
  }
  return out;
}

const LONGEST_MS = 86_400_000;

/** Plays everything `factor` times as fast: waits, mouse movements and drags. Time limits and held buttons stay as they are. */
export function changeSpeed(root: Step[], factor: number): Step[] {
  const f = (ms: number) => Math.min(LONGEST_MS, Math.round(ms / factor));
  return mapTree(root, (list) =>
    list.map((s) =>
      s.type === "wait" ? { ...s, ms: f(s.ms), jitterMs: f(s.jitterMs) } : s.type === "move" || s.type === "drag" ? { ...s, durationMs: f(s.durationMs) } : s,
    ),
  );
}

/** Steps whose name, description or everyday words hold every word that was typed. */
export function stepMatches(m: StepMeta, query: string, names: string[]): boolean {
  const all = [...names, m.type, STEP_WORDS[m.type] ?? ""].join(" ").toLowerCase();
  const q = query.trim().toLowerCase();
  return all.includes(q) || q.split(/\s+/).every((w) => all.includes(w));
}

/* ------------------------------------------------- several steps at once, in and out of containers */

/** The steps from `a` to `b` in one list, in order; only `b` when they are not siblings. */
export function siblingRange(root: Step[], a: string, b: string): string[] {
  const from = locate(root, a);
  const to = locate(root, b);
  if (!from || !to || from.parentId !== to.parentId || from.slot !== to.slot) return to ? [b] : [];
  const [lo, hi] = from.index < to.index ? [from.index, to.index] : [to.index, from.index];
  return siblingsAt(root, to).slice(lo, hi + 1).map((s) => s.id);
}

/** Puts neighbouring steps of one list into one new container (see {@link wrapStep}). */
export function wrapSteps(root: Step[], ids: string[], kind: WrapKind): { steps: Step[]; wrapperId?: string } {
  let r = wrapStep(root, ids[0]!, kind);
  if (!r.wrapperId) return { steps: root };
  const parent = r.wrapperId;
  const top = locate(root, ids[0]!)?.parentId === null;
  ids.slice(1).forEach((id, i) => {
    const moved = moveStep(r.steps, id, { parentId: parent, slot: "body", index: i + 1 });
    r = { steps: top ? retargetGoto(moved, id, parent) : moved, wrapperId: parent };
  });
  return r;
}

/** Takes a repeat, a group or a "try" away and leaves its steps where it stood. */
export function unwrapStep(root: Step[], id: string): Step[] {
  const loc = locate(root, id);
  const s = loc && siblingsAt(root, loc)[loc.index];
  if (!s || (s.type !== "loop" && s.type !== "forEach" && s.type !== "group" && s.type !== "try")) return root;
  let steps = removeStep(root, id).steps;
  s.body.forEach((x, i) => (steps = insertStep(steps, { ...loc, index: loc.index + i }, x)));
  return loc.parentId === null && s.body[0] ? retargetGoto(steps, id, s.body[0].id) : steps;
}

const SLOTS: Record<string, Slot[]> = { if: ["then", "else"], try: ["body", "catch"], loop: ["body"], forEach: ["body"], group: ["body"] };

/**
 * Where a step goes when it is moved up or down by one: past its neighbour, into a neighbour that is open, or out of
 * its container at the edge. Without a mouse (a phone, a keyboard) there was no other way in or out. Null: nowhere.
 */
export function placeBeside(root: Step[], id: string, dir: -1 | 1, isCollapsed: (s: Step) => boolean): Location | null {
  const loc = locate(root, id);
  if (!loc) return null;
  const list = siblingsAt(root, loc);
  const next = list[loc.index + dir];
  if (next) {
    if (!isContainer(next) || isCollapsed(next)) return { ...loc, index: dir < 0 ? loc.index - 1 : loc.index + 2 };
    const slots = SLOTS[next.type]!;
    const slot = dir < 0 ? slots.at(-1)! : slots[0]!;
    return { parentId: next.id, slot, index: dir < 0 ? (listOf(next, slot)?.length ?? 0) : 0 };
  }
  if (loc.parentId === null) return null;
  const parent = locate(root, loc.parentId)!;
  const slots = SLOTS[siblingsAt(root, parent)[parent.index]!.type]!;
  const other = slots[slots.indexOf(loc.slot) + dir];
  if (other) return { parentId: loc.parentId, slot: other, index: dir < 0 ? siblingsAt(root, { parentId: loc.parentId, slot: other }).length : 0 };
  return { ...parent, index: dir < 0 ? parent.index : parent.index + 1 };
}
