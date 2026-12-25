import { DurationInput, durationText } from "../../components/DurationInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { INTERVAL_PRESETS, applyEasy, easyLimits, hotkeyToString, toEasy, type EasyModel, type EasyPoint, type Flow, type LintIssue } from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { Field, Group, HotkeyInput, Seg, keyFromEvent, pressableKeys } from "../../components/ui";
import { formatDuration, useT } from "../../i18n";
import { hasNativeBridge, platform } from "../../platform";
import { NumberInput } from "../../components/DraftInput";
import { AccessibilityCallout } from "../../components/AccessibilityNeeded";
import { pickOnScreen } from "../../lib/pickPoint";
import { useStore } from "../../lib/store";

/** Lint findings about the flow's own hotkeys: shown next to the hotkey fields. */
const HOTKEY_ISSUES = new Set(["lint.hotkeyNoModifier", "lint.noStopHotkey"]);

/**
 * `errors`: the flow's lint errors. They disable Run, and the Easy editor has no problems list of its own:
 * without them here a start hotkey like plain "S" left a greyed-out Run button and no reason anywhere.
 */
export function EasyEditor({ flow, onChange, errors = [] }: { flow: Flow; onChange: (f: Flow) => void; errors?: LintIssue[] }) {
  const t = useT();
  const hotkeyErrors = errors.filter((e) => HOTKEY_ISSUES.has(e.key));
  const otherErrors = errors.filter((e) => !HOTKEY_ISSUES.has(e.key));
  const model = useMemo(() => toEasy(flow), [flow]);
  // The flow holds one kind only. What was set up for the others stays here while the editor is open, so a look at
  // "Keys" and back does not cost the points.
  const kept = useRef<Partial<Pick<EasyModel, "points" | "keys" | "text">>>({});
  const keptRepeat = useRef<Partial<Record<EasyModel["repeat"]["mode"], EasyModel["repeat"]>>>({});
  const [custom, setCustom] = useState(false);
  if (!model) return null;
  const set = (patch: Partial<EasyModel>) => onChange(applyEasy(flow, { ...model, ...patch }));
  const preset = custom ? "custom" : (Object.entries(INTERVAL_PRESETS).find(([, v]) => v === model.intervalMs)?.[0] ?? "custom") as keyof typeof INTERVAL_PRESETS | "custom";
  const kindUi = model.kind === "multiClick" ? "click" : model.kind;

  const est = (() => {
    // From click to click (engine.ts waitAfterInput); a button held on purpose comes on top.
    const held = kindUi === "click" ? model.points.reduce((a, p) => a + p.holdMs * p.clicks, 0) : 0;
    const per = (model.kind === "keys" ? model.keys.length : model.kind === "text" ? 1 : model.points.length) * (model.intervalMs + (model.jitterMs ?? 0) / 2) + held;
    if (model.repeat.mode === "count") return t("easy.about", { time: formatDuration(per * model.repeat.count) });
    if (model.repeat.mode === "duration") return formatDuration(model.repeat.ms);
    return t("easy.untilStopped");
  })();

  return (
    <div className="easy-wrap">
      {otherErrors.length > 0 && <LintCallout issues={otherErrors} />}
      <section className="card pad-lg stack">
        <div>
          <h2>{t("easy.what")}</h2>
          <p className="muted small">{t("easy.whatHint")}</p>
        </div>
        <div className="choice-grid">
          {(["click", "keys", "text"] as const).map((k) => (
            <button
              key={k}
              className="choice"
              aria-pressed={kindUi === k}
              onClick={() => {
                if (kindUi === k) return;
                if (kindUi === "click") kept.current.points = model.points;
                else if (kindUi === "keys") kept.current.keys = model.keys;
                else kept.current.text = model.text;
                const points = k === "click" ? kept.current.points ?? model.points : model.points;
                const keys = k === "keys" ? kept.current.keys ?? model.keys : model.keys;
                set({
                  kind: k === "click" && points.length > 1 ? "multiClick" : k,
                  points: k === "click" && !points.length ? [{ x: 0.5, y: 0.5, button: "left", clicks: 1, holdMs: 0 }] : points,
                  keys: k === "keys" && !keys.length ? [{ key: "Space", modifiers: [] }] : keys,
                  text: k === "text" ? kept.current.text ?? model.text : model.text,
                });
              }}
            >
              <Icon name={k === "click" ? "MousePointerClick" : k === "keys" ? "Keyboard" : "Type"} />
              <b>{t(`easy.kind.${k}`)}</b>
              <small>{t(`easy.kind.${k}.desc`)}</small>
            </button>
          ))}
        </div>
      </section>

      {kindUi === "click" && <PointsSection model={model} set={set} />}
      {kindUi === "keys" && <KeysSection model={model} set={set} />}
      {kindUi === "text" && (
        <section className="card pad-lg stack">
          <h2>{t("easy.textTitle")}</h2>
          <textarea className="textarea" rows={4} maxLength={10_000} value={model.text} onChange={(e) => set({ text: e.target.value })} placeholder={t("easy.textPlaceholder")} aria-label={t("easy.textTitle")} />
          {model.text === "" ? <div className="callout warn small" role="status"><Icon name="TriangleAlert" size={16} /> {t("easy.textEmpty")}</div> : <p className="hint">{t("easy.textHint")}</p>}
        </section>
      )}

      <section className="card pad-lg stack">
        <h2>{t("easy.howFast")}</h2>
        <div className="row wrap">
          <Seg
            reselect
            value={preset}
            // "Custom" has nothing to set by itself: it moves the cursor into the interval field next to it
            // (clicking it used to do nothing at all).
            onChange={(v) => {
              setCustom(v === "custom");
              if (v === "custom") document.querySelector<HTMLInputElement>(".easy-interval input")?.focus();
              else set({ intervalMs: INTERVAL_PRESETS[v] });
            }}
            options={[
              { value: "fast", label: t("easy.fast") },
              { value: "normal", label: t("easy.normal") },
              { value: "slow", label: t("easy.slow") },
              { value: "custom", label: t("easy.custom") },
            ]}
          />
          <div className="easy-interval" style={{ width: 220 }}>
            <DurationInput min={10} max={3_600_000} step={100} value={model.intervalMs} onChange={(v) => set({ intervalMs: v })} aria-label={t("easy.intervalMs")} />
          </div>
        </div>
        <Field label={t("editor.jitter")}>
          <div className="easy-jitter" style={{ width: 220 }}><DurationInput min={0} max={600_000} step={50} value={model.jitterMs ?? 0} onChange={(v) => set({ jitterMs: v })} aria-label={t("editor.jitter")} /></div>
        </Field>
        {model.intervalMs < 50 && <div className="callout warn small"><Icon name="ShieldAlert" /> {t("easy.fastWarning")}</div>}
      </section>

      <section className="card pad-lg stack">
        <h2>{t("easy.howLong")}</h2>
        <Seg
          value={model.repeat.mode}
          onChange={(m) => {
            if (m === model.repeat.mode) return;
            keptRepeat.current[model.repeat.mode] = model.repeat;
            set({ repeat: keptRepeat.current[m] ?? (m === "count" ? { mode: "count", count: 100 } : m === "duration" ? { mode: "duration", ms: 60_000 } : { mode: "untilStopped" }) });
          }}
          options={[
            { value: "count", label: t("easy.repeat.count"), icon: "Repeat" },
            { value: "duration", label: t("easy.repeat.duration"), icon: "Timer" },
            { value: "untilStopped", label: t("easy.repeat.until"), icon: "Hand" },
          ]}
        />
        {model.repeat.mode === "count" && (
          <Field label={t("easy.times")}>
            <NumberInput className="input" integer min={1} max={10_000_000} value={model.repeat.count} onChange={(v) => set({ repeat: { mode: "count", count: v } })} style={{ maxWidth: 220 }} />
          </Field>
        )}
        {model.repeat.mode === "duration" && (
          <Field label={t("easy.minutes")}>
            <NumberInput className="input" min={0.1} max={1440} step={0.5} value={+(model.repeat.ms / 60_000).toFixed(2)} onChange={(v) => set({ repeat: { mode: "duration", ms: Math.round(v * 60_000) } })} style={{ maxWidth: 220 }} />
          </Field>
        )}
        {model.repeat.mode === "untilStopped" && (
          <Field label={t("easy.atMost")} hint={t("easy.atMostHint")}>
            <select className="select" style={{ maxWidth: 220 }} value={flow.limits.maxDurationMs} onChange={(e) => onChange({ ...flow, limits: easyLimits({ ...flow.limits, maxDurationMs: Number(e.target.value) }, model), revision: flow.revision + 1, updatedAt: new Date().toISOString() })}>
              {[...new Set([600_000, 1_800_000, 3_600_000, 28_800_000, 86_400_000, flow.limits.maxDurationMs])].sort((a, b) => a - b).map((ms) => <option key={ms} value={ms}>{durationText(ms, "s", t)}</option>)}
            </select>
          </Field>
        )}
      </section>

      <section className="card pad-lg stack">
        <h2>{t(platform === "android" ? "easy.stopping" : "easy.hotkeys")}</h2>
        {/* A phone has no Ctrl+Alt+Esc: what stops a flow there is the button that floats over every app. */}
        {platform === "android" && <p className="row small" style={{ alignItems: "flex-start" }}><Icon name="OctagonX" size={16} /> <span>{t("easy.stopFloating")}</span></p>}
        {/* Keys of a flow made on a PC can still be seen and taken off. */}
        {(platform !== "android" || model.startHotkey || hotkeyErrors.length > 0) && <div className="grid cols-2">
          <Group label={t("easy.startHotkey")} hint={t("easy.startHotkeyHint")}>
            <HotkeyInput value={model.startHotkey} allowClear onChange={(h) => set({ startHotkey: h })} />
          </Group>
          <Group label={t("easy.stopHotkey")} hint={t("easy.stopHotkeyHint")}>
            <HotkeyInput value={model.stopHotkey} onChange={(h) => h && set({ stopHotkey: h })} />
          </Group>
        </div>}
        {platform === "windows" && model.startHotkey && hotkeyToString(model.startHotkey) !== hotkeyToString(model.stopHotkey) && (
          <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => set({ stopHotkey: model.startHotkey! })}><Icon name="Repeat" size={14} /> {t("easy.oneKey", { key: hotkeyToString(model.startHotkey) })}</button>
        )}
        {hotkeyErrors.length > 0 && <LintCallout issues={hotkeyErrors} />}
        <AccessibilityCallout flow={flow} />
      </section>

      <section className="card pad-lg stack" style={{ background: "linear-gradient(135deg, rgba(124,92,255,.12), rgba(34,195,166,.08))" }}>
        <h2>{t("easy.summary")}</h2>
        <div className="summary-line">
          <Icon name="Zap" size={16} />
          {kindUi === "click" ? t("easy.sum.click", { n: model.points.length }) : kindUi === "keys" ? t("easy.sum.keys", { keys: model.keys.map((k) => hotkeyToString(k)).join(" → ") }) : t("easy.sum.text")}
          <span className="badge">{t("easy.sum.every", { ms: model.intervalMs >= 1000 ? durationText(model.intervalMs, "s", t) : `${model.intervalMs} ms` })}</span>
          {model.points.length > 1 && kindUi === "click" && <span className="badge">{t("easy.sum.round", { n: model.points.length, time: durationText(model.points.length * model.intervalMs, "s", t) })}</span>}
          <span className="badge">{est}</span>
          <span className="badge err"><Icon name="OctagonX" size={12} /> {platform === "android" ? t("easy.stopButton") : hotkeyToString(model.stopHotkey)}</span>
          <span className="badge">{t("easy.sum.countdown", { s: Math.round(flow.limits.countdownMs / 1000) })}</span>
        </div>
      </section>
    </div>
  );
}

function LintCallout({ issues }: { issues: LintIssue[] }) {
  const t = useT();
  return (
    <div className="callout err small" role="alert">
      <Icon name="OctagonX" size={16} />
      <div className="stack-xs">
        {issues.map((l, i) => <div key={i}>{t(l.key, l.params as Record<string, string | number>)}</div>)}
      </div>
    </div>
  );
}

function PointsSection({ model, set }: { model: EasyModel; set: (p: Partial<EasyModel>) => void }) {
  const t = useT();
  const board = useRef<HTMLDivElement>(null);
  const pressedBoard = useRef(false);
  const [selected, setSelected] = useState(0);
  const [drag, setDrag] = useState<number | null>(null);
  const pts = model.points;
  const sel = pts[selected];
  // A real run clicks the real screen, and a new clicker's point is the middle of it — often this very board in the
  // AutoFlow window. Each of those clicks used to add a point (up to 20) to the flow while it ran.
  const nativeRun = useStore((s) => s.active?.where === "native");

  const toNorm = (e: { clientX: number; clientY: number }) => {
    const r = board.current!.getBoundingClientRect();
    return { x: +Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)).toFixed(4), y: +Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)).toFixed(4) };
  };
  const setPoint = (i: number, patch: Partial<EasyPoint>) => set({ points: pts.map((p, j) => (j === i ? { ...p, ...patch } : p)), kind: pts.length > 1 ? "multiClick" : "click" });

  useEffect(() => {
    if (drag === null) return;
    const move = (e: PointerEvent) => setPoint(drag, toNorm(e));
    const up = () => setDrag(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    // The browser can take the gesture away (a call, a system swipe): the point must not follow the next touch.
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag, pts]);

  /** A new clicker starts with a point in the middle nobody chose: the first place chosen takes its seat. */
  const others = pts.length === 1 && pts[0]!.x === 0.5 && pts[0]!.y === 0.5 && pts[0]!.button === "left" && pts[0]!.clicks === 1 && !pts[0]!.holdMs && !pts[0]!.display ? [] : pts;
  const pick = async () => {
    const at = await pickOnScreen();
    if (!at) return;
    const next = [...others, { x: at.x, y: at.y, ...(at.display && !at.display.primary ? { display: at.display.id } : {}), button: "left" as const, clicks: 1 as const, holdMs: 0 }];
    set({ points: next, kind: next.length > 1 ? "multiClick" : "click" });
    setSelected(next.length - 1);
  };

  return (
    <section className="card pad-lg stack">
      <div className="row between wrap">
        <div>
          <h2>{t("easy.where")}</h2>
          <p className="muted small">{t("easy.whereHint")}</p>
        </div>
        {/* The board takes a click; a keyboard gets a point here and moves it with the arrows. */}
        <button
          className="btn sm"
          disabled={pts.length >= 20 || nativeRun}
          onClick={() => {
            // Beside the others: 20 places in rows of five.
            const x = 0.1 + 0.2 * (pts.length % 5);
            const y = 0.15 + 0.2 * Math.floor(pts.length / 5);
            set({ points: [...pts, { x: +x.toFixed(4), y: +y.toFixed(4), button: "left", clicks: 1, holdMs: 0 }], kind: "multiClick" });
            setSelected(pts.length);
            setTimeout(() => board.current?.querySelectorAll<HTMLElement>(".point-dot")[pts.length]?.focus());
          }}
        >
          <Icon name="Plus" size={14} /> {t("easy.addPoint")}
        </button>
        {hasNativeBridge && (
          <button className="btn" onClick={() => void pick()} disabled={pts.length >= 20}>
            <Icon name="Target" size={16} /> {t("easy.pickOnScreen")}
          </button>
        )}
      </div>
      <div
        ref={board}
        className="point-board"
        // A click, not a press: a finger that scrolls the page over the board must not add a point.
        onPointerDownCapture={(e) => void (pressedBoard.current = e.target === board.current)}
        onClick={(e) => {
          // A point dragged to the edge is let go over the board: that is not a new point.
          if (e.target !== board.current || !pressedBoard.current || pts.length >= 20 || nativeRun) return;
          const p = toNorm(e);
          const next = [...others, { ...p, button: "left" as const, clicks: 1 as const, holdMs: 0 }];
          set({ points: next, kind: next.length > 1 ? "multiClick" : "click" });
          setSelected(next.length - 1);
        }}
        role="application"
        aria-label={t("easy.boardLabel")}
      >
        {pts.map((p, i) => (
          <div
            key={i}
            className={`point-dot ${p.button}`}
            style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%`, outline: i === selected ? "3px solid rgba(255,255,255,.5)" : undefined }}
            onPointerDown={(e) => {
              e.stopPropagation();
              setSelected(i);
              setDrag(i);
            }}
            tabIndex={0}
            role="button"
            // Keyboard users reach a point with Tab: the button / clicks / hold row below must follow it.
            onFocus={() => setSelected(i)}
            aria-label={t("easy.pointAt", { n: i + 1, x: Math.round(p.x * 100), y: Math.round(p.y * 100) })}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 0.05 : 0.01;
              const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
              if (d) {
                e.preventDefault();
                setPoint(i, { x: +Math.min(1, Math.max(0, p.x + d[0]!)).toFixed(4), y: +Math.min(1, Math.max(0, p.y + d[1]!)).toFixed(4) });
              }
            }}
          >
            {i + 1}
          </div>
        ))}
      </div>
      {sel && (
        <div className="row wrap">
          <span className="badge primary">{t("easy.pointN", { n: selected + 1 })}</span>
          <span className="small muted">{t("editor.button")}</span>
          <Seg value={sel.button} label={t("editor.button")} onChange={(b) => setPoint(selected, { button: b })} options={[{ value: "left", label: t("button.left") }, { value: "right", label: t("button.right") }, { value: "middle", label: t("button.middle") }]} />
          <Seg value={String(sel.clicks) as "1" | "2"} onChange={(c) => setPoint(selected, { clicks: Number(c) as 1 | 2 })} options={[{ value: "1", label: t("easy.single") }, { value: "2", label: t("easy.double") }]} />
          <label className="row small">
            {t("easy.hold")}
            <span style={{ width: 130 }}><DurationInput hint={false} max={60_000} step={100} value={sel.holdMs} onChange={(v) => setPoint(selected, { holdMs: v })} /></span>
          </label>
          <span className="small subtle mono">x {Math.round(sel.x * 100)}% · y {Math.round(sel.y * 100)}%</span>
          <span className="grow" />
          <button
            className="btn sm ghost"
            disabled={pts.length <= 1}
            onClick={() => {
              const next = pts.filter((_, j) => j !== selected);
              set({ points: next, kind: next.length > 1 ? "multiClick" : "click" });
              setSelected(Math.max(0, selected - 1));
            }}
          >
            <Icon name="Trash2" size={14} /> {t("common.remove")}
          </button>
        </div>
      )}
    </section>
  );
}

function KeysSection({ model, set }: { model: EasyModel; set: (p: Partial<EasyModel>) => void }) {
  const t = useT();
  const [listening, setListening] = useState(false);
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey) return setListening(false);
      const h = keyFromEvent(e);
      if (h) {
        set({ keys: [...model.keys, h].slice(0, 20) });
        setListening(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, model.keys, set]);
  return (
    <section className="card pad-lg stack">
      <div>
        <h2>{t("easy.whichKeys")}</h2>
        <p className="muted small">{t("easy.whichKeysHint")}</p>
      </div>
      <div className="row wrap">
        {model.keys.map((k, i) => (
          <span key={i} className="row" style={{ gap: 4 }}>
            {i > 0 && <Icon name="ChevronRight" size={14} className="subtle" />}
            <span className="keycap">{hotkeyToString(k)}</span>
            <button className="btn ghost icon sm" onClick={() => set({ keys: model.keys.filter((_, j) => j !== i) })} disabled={model.keys.length <= 1} aria-label={t("common.remove")}>
              <Icon name="X" size={13} />
            </button>
          </span>
        ))}
        <button className={`btn sm capture${listening ? " listening" : ""}`} onClick={() => setListening(true)} onBlur={() => setListening(false)}>
          <Icon name="Plus" size={14} /> {listening ? t("hotkey.listening") : t("easy.addKey")}
        </button>
        {/* Without a keyboard there is nothing to press: the keys are also in a list. */}
        <select className="select" style={{ width: "auto", height: 32 }} value="" disabled={model.keys.length >= 20} aria-label={t("easy.pickKey")} onChange={(e) => e.target.value && set({ keys: [...model.keys, { key: e.target.value, modifiers: [] }] })}>
          <option value="">{t("easy.pickKey")}</option>
          {pressableKeys().map((k) => <option key={k}>{k}</option>)}
        </select>
      </div>
    </section>
  );
}
