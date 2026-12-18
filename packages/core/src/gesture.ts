/**
 * Mouse gesture recognition: a pointer path drawn while a button is held becomes a sequence of
 * strokes (up, down, left, right — and the four diagonals when asked for).
 *
 * The same algorithm runs natively in the Windows app (`crates/engine/src/gesture.rs`), where the
 * gestures fire, and here, where the editor records and previews them. Keep both in step; the
 * cases in gesture.test.ts are mirrored by the Rust tests.
 *
 * Distances are in logical pixels × `scale` (the display's DPI scale), so a gesture feels the same
 * on a 100 % and a 200 % monitor.
 */
import type { Flow, GestureButton, GestureDirection, Trigger } from "./schema.js";

/** Movement before a press becomes a gesture; below it, the button acts as an ordinary click. */
export const GESTURE_START_PX = 16;
/** Path length sampled per direction decision. */
export const GESTURE_SEGMENT_PX = 18;
/** Shorter strokes are wobble (a flick at release, a hand tremor) and are dropped. */
export const GESTURE_MIN_STROKE_PX = 36;
/** Longest recognisable sequence; longer paths are scribbles, not gestures. */
export const GESTURE_MAX_STROKES = 8;
/** Half-width (degrees) of the band around each diagonal that 4-direction mode treats as ambiguous. */
const CARDINAL_TOLERANCE = 30;

export interface GestureResult {
  /** The movement went past the start threshold (it was a gesture, not a click). */
  started: boolean;
  /** Strokes with up/down/left/right only. */
  four: GestureDirection[];
  /** Strokes with the diagonals. */
  eight: GestureDirection[];
  /** Too many strokes to be a gesture. */
  overflow: boolean;
}

type Stroke = { dir: GestureDirection; len: number };

const EIGHT: GestureDirection[] = ["right", "upRight", "up", "upLeft", "left", "downLeft", "down", "downRight"];

/** Angle in degrees, 0 = right, 90 = up (screen y grows downwards). */
function angleOf(dx: number, dy: number): number {
  const a = (Math.atan2(-dy, dx) * 180) / Math.PI;
  return a < 0 ? a + 360 : a;
}

export function classifyEight(dx: number, dy: number): GestureDirection {
  return EIGHT[Math.round(angleOf(dx, dy) / 45) % 8]!;
}

/** Up/down/left/right, or null when the segment runs too close to a diagonal to tell. */
export function classifyFour(dx: number, dy: number): GestureDirection | null {
  const a = angleOf(dx, dy);
  const axis = Math.round(a / 90) % 4;
  const off = Math.abs(a - Math.round(a / 90) * 90);
  if (off > CARDINAL_TOLERANCE) return null;
  return (["right", "up", "left", "down"] as const)[axis]!;
}

function add(list: Stroke[], dir: GestureDirection, len: number): void {
  const last = list[list.length - 1];
  if (last && last.dir === dir) last.len += len;
  else list.push({ dir, len });
}

/** Drops wobble strokes, then merges the neighbours that became adjacent. */
function settle(list: Stroke[], minStroke: number): GestureDirection[] {
  const kept: Stroke[] = [];
  for (const s of list) if (s.len >= minStroke) add(kept, s.dir, s.len);
  return kept.map((s) => s.dir);
}

/** Incremental recogniser: feed it pointer positions while the button is held, then `finish()`. */
export class GestureTracker {
  private readonly start: number;
  private readonly segment: number;
  private readonly minStroke: number;
  private readonly origin: [number, number];
  private anchor: [number, number];
  /** Latest position (the trail `path` is capped, this is not). */
  private last: [number, number];
  private isStarted = false;
  private readonly four: Stroke[] = [];
  private readonly eight: Stroke[] = [];
  /** The visited path (for drawing a trail); capped. */
  readonly path: Array<[number, number]> = [];

  constructor(x: number, y: number, scale = 1) {
    const k = Number.isFinite(scale) && scale > 0 ? Math.min(Math.max(scale, 0.5), 4) : 1;
    this.start = GESTURE_START_PX * k;
    this.segment = GESTURE_SEGMENT_PX * k;
    this.minStroke = GESTURE_MIN_STROKE_PX * k;
    this.origin = [x, y];
    this.anchor = [x, y];
    this.last = [x, y];
    this.path.push([x, y]);
  }

  get started(): boolean {
    return this.isStarted;
  }

  /** Adds a position; returns whether the movement is (now) a gesture. */
  push(x: number, y: number): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return this.isStarted;
    this.last = [x, y];
    if (this.path.length < 4000) this.path.push([x, y]);
    if (!this.isStarted && Math.hypot(x - this.origin[0], y - this.origin[1]) >= this.start) this.isStarted = true;
    if (!this.isStarted) return false;
    const dx = x - this.anchor[0];
    const dy = y - this.anchor[1];
    const d = Math.hypot(dx, dy);
    if (d < this.segment) return true;
    add(this.eight, classifyEight(dx, dy), d);
    const f = classifyFour(dx, dy);
    if (f) add(this.four, f, d);
    this.anchor = [x, y];
    return true;
  }

  finish(): GestureResult {
    // The last partial segment still counts (a short final stroke drawn slowly is real). It ends at the
    // latest position, not at the end of the capped trail (that once added a bogus reverse stroke).
    const dx = this.last[0] - this.anchor[0];
    const dy = this.last[1] - this.anchor[1];
    const tail = Math.hypot(dx, dy);
    const eight = this.eight.map((s) => ({ ...s }));
    const four = this.four.map((s) => ({ ...s }));
    if (this.isStarted && tail >= this.segment / 2) {
      add(eight, classifyEight(dx, dy), tail);
      const f = classifyFour(dx, dy);
      if (f) add(four, f, tail);
    }
    const r4 = settle(four, this.minStroke);
    const r8 = settle(eight, this.minStroke);
    const overflow = r4.length > GESTURE_MAX_STROKES && r8.length > GESTURE_MAX_STROKES;
    return { started: this.isStarted, four: r4.slice(0, GESTURE_MAX_STROKES + 1), eight: r8.slice(0, GESTURE_MAX_STROKES + 1), overflow };
  }
}

/** Recognises a whole path at once (tests, imported recordings). */
export function recognizeGesture(points: ReadonlyArray<readonly [number, number]>, scale = 1): GestureResult {
  const [first, ...rest] = points;
  if (!first) return { started: false, four: [], eight: [], overflow: false };
  const t = new GestureTracker(first[0], first[1], scale);
  for (const p of rest) t.push(p[0], p[1]);
  return t.finish();
}

type GestureSpec = Extract<Trigger, { type: "gesture" }>;

/** Whether a recognised path is this gesture. */
export function gestureMatches(spec: Pick<GestureSpec, "directions" | "diagonals">, r: GestureResult): boolean {
  if (!r.started || r.overflow) return false;
  const seq = spec.diagonals ? r.eight : r.four;
  return seq.length === spec.directions.length && seq.every((d, i) => d === spec.directions[i]);
}

/** The directions to store for a recorded path, or null when it is not a usable gesture. */
export function recordedDirections(r: GestureResult, diagonals: boolean): GestureDirection[] | null {
  const seq = diagonals ? r.eight : r.four;
  if (!r.started || r.overflow || seq.length === 0 || seq.length > GESTURE_MAX_STROKES) return null;
  return seq;
}

export const GESTURE_ARROWS: Record<GestureDirection, string> = {
  up: "↑", down: "↓", left: "←", right: "→", upLeft: "↖", upRight: "↗", downLeft: "↙", downRight: "↘",
};

export function gestureArrows(directions: readonly GestureDirection[]): string {
  return directions.map((d) => GESTURE_ARROWS[d]).join("");
}

function sortedModifiers(m: readonly GestureSpec["modifiers"][number][]): string {
  return [...new Set(m)].sort().join("+");
}

/** Button + modifiers + strokes: two gestures with the same key are the same input. */
export function gestureKey(g: Pick<GestureSpec, "button" | "modifiers" | "directions">): string {
  return `${g.button}|${sortedModifiers(g.modifiers)}|${g.directions.join(",")}`;
}

export interface GestureConflict {
  flow: Flow;
  other: Flow;
  /** Both apply everywhere, or both to the same app. */
  kind: "same";
}

function appOf(g: GestureSpec): string | null {
  return g.scope === "app" && g.app?.trim() ? g.app.trim().toLowerCase() : null;
}

/**
 * Flows whose gesture is the same input in the same scope as another flow's (the native side keeps
 * the first one and reports the others). A gesture limited to an app and the same gesture everywhere
 * is not a conflict: in that app the app's gesture wins. Pass the flows that are armed (not paused).
 */
export function gestureConflicts(flows: readonly Flow[]): GestureConflict[] {
  const seen = new Map<string, Flow>();
  const out: GestureConflict[] = [];
  for (const f of flows) {
    if (f.trigger.type !== "gesture") continue;
    const key = `${gestureKey(f.trigger)}@${appOf(f.trigger) ?? "*"}`;
    const other = seen.get(key);
    if (other) out.push({ flow: f, other, kind: "same" });
    else seen.set(key, f);
  }
  return out;
}

export const GESTURE_BUTTONS: readonly GestureButton[] = ["right", "middle", "x1", "x2"];

/** Executables where gestures are off unless the user changes the list (remote desktops, VMs: their own input goes through). */
export const DEFAULT_GESTURE_EXCLUDED_APPS: readonly string[] = [
  "mstsc.exe", "msrdc.exe", "vmconnect.exe", "VirtualBoxVM.exe", "vmware.exe", "vmware-vmx.exe", "vmplayer.exe", "parsecd.exe", "AnyDesk.exe", "TeamViewer.exe",
];

/** Gesture settings the Windows app applies (Settings → Mouse gestures). */
export interface GestureSettings {
  /** Master switch: off removes the mouse hook entirely. */
  enabled: boolean;
  /** Draw the path on screen while a gesture is drawn. */
  trail: boolean;
  /** Never in full-screen apps (games, video, presentations). */
  skipFullscreen: boolean;
  /** Executables where gestures never start. */
  excludedApps: string[];
  /** How far the pointer travels before a press becomes a gesture (`low` = longer strokes). */
  sensitivity: GestureSensitivity;
}

export type GestureSensitivity = "low" | "normal" | "high";
export const GESTURE_SENSITIVITIES: readonly GestureSensitivity[] = ["low", "normal", "high"];
/** Multiplier for every distance threshold (same as the Windows engine). */
export function gestureSensitivityFactor(s: GestureSensitivity | undefined): number {
  return s === "low" ? 1.4 : s === "high" ? 0.7 : 1;
}

export const DEFAULT_GESTURE_SETTINGS: GestureSettings = {
  enabled: true,
  trail: true,
  skipFullscreen: true,
  excludedApps: [...DEFAULT_GESTURE_EXCLUDED_APPS],
  sensitivity: "normal",
};
