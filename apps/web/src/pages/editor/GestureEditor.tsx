/**
 * Mouse gesture trigger editor: a drawing pad that records strokes with the same recognizer the
 * Windows app uses, arrow buttons for composing (or fixing) a gesture without a mouse, the button
 * and modifiers held while drawing, 4/8 directions, the app scope and conflicts with other flows.
 */
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Link } from "react-router-dom";
import {
  GESTURE_ARROWS,
  GESTURE_BUTTONS,
  GESTURE_MAX_STROKES,
  GestureTracker,
  gestureSensitivityFactor,
  gestureArrows,
  gestureConflicts,
  recordedDirections,
  type Flow,
  type GestureDirection,
  type Trigger,
} from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { Switch } from "../../components/ui";
import { useT } from "../../i18n";
import { useStore } from "../../lib/store";
import { armedFlows } from "../../lib/triggers";
import { AppInput } from "./NativePickers";

type GestureTrigger = Extract<Trigger, { type: "gesture" }>;

const CARDINAL: GestureDirection[] = ["up", "down", "left", "right"];
const DIAGONAL: GestureDirection[] = ["upLeft", "upRight", "downLeft", "downRight"];
const MODIFIERS = ["ctrl", "alt", "shift", "meta"] as const;
const MOD_LABEL: Record<(typeof MODIFIERS)[number], string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", meta: "Win" };

/** Removes diagonals and the repeats that leaves behind (switching back to 4 directions). */
function toCardinal(dirs: GestureDirection[]): GestureDirection[] {
  const out: GestureDirection[] = [];
  for (const d of dirs) if (CARDINAL.includes(d) && out[out.length - 1] !== d) out.push(d);
  return out;
}

export function GestureEditor({ flow, trigger: tr, onChange }: { flow: Flow; trigger: GestureTrigger; onChange: (t: GestureTrigger) => void }) {
  const t = useT();
  const library = useStore((s) => s.flows);
  const sensitivity = useStore((s) => s.settings.gestures.sensitivity);
  const paused = useStore((s) => s.settings.pausedTriggers);
  const enabled = useStore((s) => s.settings.gestures.enabled);
  const pad = useRef<HTMLDivElement>(null);
  const tracker = useRef<GestureTracker | null>(null);
  const [path, setPath] = useState<Array<[number, number]>>([]);
  const [status, setStatus] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  // The same check the Windows app runs on sync: this flow (as edited) against the other armed flows.
  const conflict = useMemo(() => {
    const others = armedFlows(library.filter((f) => f.id !== flow.id), paused);
    const hit = gestureConflicts([...others, { ...flow, trigger: tr }]).find((c) => c.flow.id === flow.id || c.other.id === flow.id);
    return hit ? (hit.flow.id === flow.id ? hit.other : hit.flow) : null;
  }, [library, paused, flow, tr]);

  const set = (patch: Partial<GestureTrigger>) => onChange({ ...tr, ...patch });
  const setDirections = (directions: GestureDirection[]) => {
    if (directions.length) set({ directions });
  };

  const local = (e: ReactPointerEvent): [number, number] => {
    const r = pad.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Any button draws here (also on touch screens and pens); the trigger's button is chosen below.
    e.preventDefault();
    pad.current?.setPointerCapture?.(e.pointerId);
    const [x, y] = local(e);
    tracker.current = new GestureTracker(x, y, gestureSensitivityFactor(sensitivity));
    setPath([[x, y]]);
    setStatus(null);
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const tk = tracker.current;
    if (!tk) return;
    const [x, y] = local(e);
    tk.push(x, y);
    setPath([...tk.path]);
  };
  const onUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const tk = tracker.current;
    tracker.current = null;
    if (!tk) return;
    if (pad.current?.hasPointerCapture?.(e.pointerId)) pad.current.releasePointerCapture(e.pointerId);
    const r = tk.finish();
    const dirs = recordedDirections(r, tr.diagonals);
    if (!r.started) setStatus({ tone: "err", text: t("gesture.pad.tooShort") });
    else if (r.overflow || (r.four.length > GESTURE_MAX_STROKES && r.eight.length > GESTURE_MAX_STROKES)) setStatus({ tone: "err", text: t("gesture.pad.tooMany", { n: GESTURE_MAX_STROKES }) });
    else if (!dirs) setStatus({ tone: "err", text: tr.diagonals ? t("gesture.pad.unclear") : t("gesture.pad.unclearFour") });
    else {
      setDirections(dirs);
      setStatus({ tone: "ok", text: t("gesture.pad.recorded", { gesture: gestureArrows(dirs) }) });
    }
  };

  const palette = tr.diagonals ? [...CARDINAL, ...DIAGONAL] : CARDINAL;
  const last = tr.directions[tr.directions.length - 1];
  const svgPath = path.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

  return (
    <div className="stack gesture-editor">
      {!enabled && (
        <div className="callout warn">
          <Icon name="TriangleAlert" size={16} />
          <span className="small">
            {t("gesture.off")} <Link to="/settings#gestures">{t("gesture.openSettings")}</Link>
          </span>
        </div>
      )}
      <div
        ref={pad}
        className="gesture-pad"
        role="application"
        aria-label={t("gesture.pad.label")}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => {
          tracker.current = null;
          setPath([]);
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {path.length > 1 ? (
          <svg aria-hidden="true">
            <polyline points={svgPath} />
          </svg>
        ) : (
          <span className="gesture-pad-hint">
            <Icon name="MousePointer2" size={18} />
            {t("gesture.pad.hint", { button: t(`button.${tr.button}`) })}
          </span>
        )}
      </div>
      {status && <p className={`small ${status.tone === "ok" ? "ok-text" : "err-text"}`} role="status">{status.text}</p>}

      <div className="gesture-seq" aria-label={t("gesture.sequence")}>
        <span className="gesture-arrows" aria-live="polite">{gestureArrows(tr.directions)}</span>
        <span className="row" style={{ gap: 4, flexWrap: "wrap" }}>
          {palette.map((d) => (
            <button
              key={d}
              type="button"
              className="btn sm ghost gesture-key"
              title={t(`gesture.dir.${d}`)}
              aria-label={t("gesture.add", { dir: t(`gesture.dir.${d}`) })}
              disabled={d === last || tr.directions.length >= GESTURE_MAX_STROKES}
              onClick={() => setDirections([...tr.directions, d])}
            >
              {GESTURE_ARROWS[d]}
            </button>
          ))}
          <button type="button" className="btn sm ghost" disabled={tr.directions.length <= 1} onClick={() => setDirections(tr.directions.slice(0, -1))} aria-label={t("gesture.removeLast")} title={t("gesture.removeLast")}>
            <Icon name="Undo2" size={14} />
          </button>
          <button type="button" className="btn sm ghost" disabled={tr.directions.length <= 1} onClick={() => setDirections(tr.directions.slice(0, 1))} title={t("gesture.restart")}>
            {t("gesture.restart")}
          </button>
        </span>
      </div>

      <div className="field">
        <span>{t("gesture.button")}</span>
        <div className="seg" role="group" aria-label={t("gesture.button")} style={{ flexWrap: "wrap" }}>
          {GESTURE_BUTTONS.map((b) => (
            <button key={b} type="button" aria-pressed={tr.button === b} onClick={() => set({ button: b })}>
              {t(`button.${b}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <span>{t("gesture.modifiers")}</span>
        <div className="row wrap" style={{ gap: 6 }}>
          {MODIFIERS.map((m) => {
            const on = tr.modifiers.includes(m);
            return (
              <button key={m} type="button" className={`badge chip${on ? " ok" : ""}`} aria-pressed={on} onClick={() => set({ modifiers: on ? tr.modifiers.filter((x) => x !== m) : [...tr.modifiers, m] })}>
                {MOD_LABEL[m]}
              </button>
            );
          })}
        </div>
        <small className="hint">{t("gesture.modifiersHint")}</small>
      </div>

      <div className="row between">
        <span>
          {t("gesture.diagonals")}
          <small className="hint" style={{ display: "block" }}>{t("gesture.diagonalsHint")}</small>
        </span>
        <Switch
          checked={tr.diagonals}
          label={t("gesture.diagonals")}
          onChange={(v) => {
            if (v) return set({ diagonals: true });
            const four = toCardinal(tr.directions);
            set({ diagonals: false, directions: four.length ? four : ["down", "right"] });
          }}
        />
      </div>

      <div className="row wrap">
        <select className="select" style={{ width: "auto" }} value={tr.scope} onChange={(e) => set({ scope: e.target.value as "global" | "app" })}>
          <option value="global">{t("editor.scope.global")}</option>
          <option value="app">{t("editor.scope.app")}</option>
        </select>
        {tr.scope === "app" && <AppInput placeholder="chrome.exe" label={t("editor.app")} value={tr.app ?? ""} onChange={(v) => set({ app: v || undefined })} />}
      </div>
      {tr.scope === "app" && !tr.app?.trim() && <p className="small err-text">{t("gesture.needApp")}</p>}

      {conflict && (
        <div className="callout warn" role="alert">
          <Icon name="TriangleAlert" size={16} />
          <span className="small">{t("gesture.conflict", { gesture: gestureArrows(tr.directions), name: conflict.name })}</span>
        </div>
      )}
      <p className="hint">{t("gesture.howItWorks", { button: t(`button.${tr.button}`) })}</p>
    </div>
  );
}
