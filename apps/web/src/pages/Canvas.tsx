import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { createFlow, eventsToSteps, newId, previewPoint, walkSteps, type Flow, type RecordedEvent, type RunEvent, type SandboxBackend, type SandboxEffect, type FlowRun, hotkeyToString, type Hotkey } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { TrialAfterRun } from "../components/TrialBanner";
import { Icon } from "../components/Icon";
import { Group, Modal, Seg, Switch } from "../components/ui";
import { EventRow } from "../components/EventRow";
import { runEvents, useStore } from "../lib/store";
import { emptyForm, fillForm, formLabels, type PracticeForm } from "../lib/practiceForm";
import { justStarted, liveEvents, runInCanvas, stepRun, stopRun } from "../lib/runner";
import { practiceWorld, renderPractice, usePracticeCount } from "../lib/displays";
import { collectInputs } from "../lib/actions";
import { DOUBLE_CLICK_MS, recordingRunLimit } from "../lib/recording";
import { formatDuration, getLocale, useT } from "../i18n";
import { errorText } from "../lib/errorText";

/** Classic single practice screen; with 2–4 simulated monitors each one is 1280×720 (see lib/displays). */
const SINGLE = { w: 1600, h: 1000 };

interface Fx {
  id: number;
  kind: "ripple" | "trail";
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  right?: boolean;
}

let fxSeq = 0;

export function CanvasPage() {
  const t = useT();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const flows = useStore((s) => s.flows);
  const active = useStore((s) => s.active);
  const save = useStore((s) => s.saveFlow);
  const speed = useStore((s) => s.settings.canvasSpeed);
  const updateSettings = useStore((s) => s.updateSettings);
  const [flowId, setFlowId] = useState<string>(() => {
    // Without a choice in the address: the flow that is running here, else the newest one.
    const wanted = params.get("flow") ?? (active?.where === "canvas" ? active.flowId : null);
    return wanted && flows.some((f) => f.id === wanted) ? wanted : flows[0]?.id ?? "";
  });
  // Another flow was asked for while this page is open (command palette, "Practice").
  useEffect(() => {
    const wanted = params.get("flow");
    if (wanted && useStore.getState().flows.some((f) => f.id === wanted)) setFlowId(wanted);
  }, [params]);
  const flow = flows.find((f) => f.id === flowId);
  // `?flow=` may name a flow that no longer exists (or flows may load after mount): fall back to the first one.
  useEffect(() => {
    if (flow || !flows.length) return;
    const wanted = params.get("flow");
    setFlowId(wanted && flows.some((f) => f.id === wanted) ? wanted : flows[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow, flows]);
  const monitors = usePracticeCount(1);
  const world = monitors > 1 ? practiceWorld(monitors) : null;
  const W = world ? monitors * 1280 : SINGLE.w;
  const H = world ? 720 : SINGLE.h;
  const backendRef = useRef<SandboxBackend | null>(null);
  const [cursor, setCursor] = useState({ x: W / 2, y: H / 2 });
  const [fx, setFx] = useState<Fx[]>([]);
  const [typed, setTyped] = useState("");
  const [notif, setNotif] = useState<{ title: string; body: string } | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [hits, setHits] = useState<Record<number, number>>({});
  // A breakpoint somebody set means they want to stop there: without the debugger the run went straight past it.
  const [debugChoice, setDebug] = useState<{ flow: string; on: boolean } | null>(null);
  const hasBreakpoint = useMemo(() => {
    let found = false;
    if (flow) walkSteps(flow.steps, (s) => void (found ||= !!s.breakpoint && !s.disabled));
    return found;
  }, [flow]);
  const debug = debugChoice?.flow === flowId ? debugChoice.on : hasBreakpoint;
  const [options, setOptions] = useState(false);
  const [recording, setRecording] = useState(false);
  const recEvents = useRef<RecordedEvent[]>([]);
  const recordingRef = useRef(false);
  const stage = useRef<HTMLDivElement>(null);
  const runRef = useRef<FlowRun | null>(null);
  const autoran = useRef<URLSearchParams | null>(null);

  const myActive = active && active.where === "canvas" ? active : null;

  /** Practice targets = every normalized click/drag point in the flow (accuracy at a glance). */
  const targets = useMemo(() => {
    const pts: { x: number; y: number }[] = [];
    if (!flow) return pts;
    walkSteps(flow.steps, (s) => {
      if (s.type !== "click" || s.target.kind !== "point") return;
      if (world) {
        const p = previewPoint(s.target, world.displays, flow.stage?.display);
        if (p) pts.push({ x: p.x, y: p.y });
      } else pts.push(s.target.space === "normalized" ? { x: s.target.x * W, y: s.target.y * H } : { x: s.target.x, y: s.target.y });
    });
    return pts.slice(0, 24);
  }, [flow, world, W, H]);

  // A flow that fills in a form gets one to fill in.
  const labels = useMemo(() => (flow ? formLabels(flow) : null), [flow]);
  const [form, setForm] = useState<PracticeForm | null>(null);
  useEffect(() => setForm(labels && emptyForm(labels)), [labels]);

  const onEffect = useCallback(
    (e: SandboxEffect) => {
      const a = e.action;
      if (a.type === "type" || a.type === "key") setForm((f) => f && fillForm(f, a));
      if (a.type === "click" || a.type === "move") {
        const p = e.points![0]!;
        setCursor(p);
        if (a.type === "click") {
          const id = ++fxSeq;
          setFx((f) => [...f.slice(-30), { id, kind: "ripple", x: p.x, y: p.y, right: a.button === "right" }]);
          setTimeout(() => setFx((f) => f.filter((x) => x.id !== id)), 650);
          const idx = targets.findIndex((tg) => Math.hypot(tg.x - p.x, tg.y - p.y) < 40);
          if (idx >= 0) setHits((h) => ({ ...h, [idx]: (h[idx] ?? 0) + a.clicks }));
        }
      } else if (a.type === "drag") {
        const [p1, p2] = e.points!;
        setCursor(p2!);
        const id = ++fxSeq;
        setFx((f) => [...f.slice(-30), { id, kind: "trail", x: p1!.x, y: p1!.y, x2: p2!.x, y2: p2!.y }]);
        setTimeout(() => setFx((f) => f.filter((x) => x.id !== id)), 1000);
      } else if (a.type === "type") setTyped((s) => (s + a.text).slice(-600));
      else if (a.type === "key") setTyped((s) => (s + (a.key.length === 1 && a.modifiers.every((m) => m === "shift") ? (a.modifiers.length ? a.key.toUpperCase() : a.key.toLowerCase()) : ` [${hotkeyToString({ key: a.key, modifiers: a.modifiers as Hotkey["modifiers"] })}] `)).slice(-600));
      else if (a.type === "scroll") setTyped((s) => (s + ` ⇅${a.dy} `).slice(-600));
    },
    [targets],
  );

  const start = useCallback(async () => {
    if (!flow) return;
    const busy = useStore.getState().active;
    if (busy) {
      // Show the flow that is running, not the one that did not start.
      if (busy.where === "canvas" && flows.some((f) => f.id === busy.flowId)) setParams({ flow: busy.flowId }, { replace: true });
      return useStore.getState().toast("warning", t("run.alreadyRunning"));
    }
    const inputs = await collectInputs(flow);
    if (inputs === null) return;
    // One run at a time, also when the second one was asked for behind the input question.
    if (useStore.getState().active) return useStore.getState().toast("warning", t("run.alreadyRunning"));
    setEvents([]);
    setTyped("");
    setForm(labels && emptyForm(labels));
    setHits({});
    setNotif(null);
    const started = await runInCanvas(flow, {
      onEffect,
      screen: world ? { width: 1280, height: 720, scale: 1 } : { width: W, height: H, scale: 1 },
      debug,
      speed,
      inputs,
      notify: (title, body) => {
        setNotif({ title, body });
        setTimeout(() => setNotif(null), 3500);
      },
      ...(world ? { world, displays: world.displays } : {}),
    }).catch((e: unknown) => {
      useStore.getState().toast("error", errorText(e));
      return null;
    });
    if (!started) return;
    const { run, done, backend } = started;
    runRef.current = run;
    backendRef.current = backend;
    void done.finally(() => {
      runRef.current = null;
      backendRef.current = null;
    });
  }, [flow, flows, setParams, onEffect, debug, speed, world, W, H, t]);

  /** Moves the virtual pointer onto monitor 1 as if you grabbed the mouse (Stage takeover guard). */
  const simulateTakeover = () => {
    if (backendRef.current) backendRef.current.pointer = { x: 200, y: 200 };
  };

  // Live pixels of the simulated monitors (the idle game on monitor 2).
  const monitorCanvases = useRef<(HTMLCanvasElement | null)[]>([]);
  useEffect(() => {
    if (!world) return;
    const draw = () => {
      world.displays.forEach((d, i) => {
        const c = monitorCanvases.current[i];
        const ctx = c?.getContext("2d");
        if (c && ctx) ctx.putImageData(renderPractice(world, d, c.width, c.height), 0, 0);
      });
    };
    draw();
    const id = setInterval(draw, 200);
    return () => clearInterval(id);
  }, [world]);

  const runs = useStore((s) => s.runs);
  useEffect(() => {
    // after a run ends, show its events from the ledger record; another flow starts with an empty log
    if (myActive) return;
    const last = runs[0]?.where === "canvas" && runs[0].flowId === flowId ? runs[0] : undefined;
    if (!last?.stored) return setEvents(last?.events ?? []);
    let on = true;
    void runEvents(last).catch(() => []).then((e) => on && setEvents(e));
    return () => void (on = false);
  }, [myActive, runs, flowId]);

  useEffect(() => {
    if (params.get("autorun") !== "1" || autoran.current === params || !flow) return;
    const wanted = params.get("flow");
    if (wanted && wanted !== flow.id && flows.some((f) => f.id === wanted)) return; // shown with the next render
    autoran.current = params;
    const rest = new URLSearchParams(params);
    rest.delete("autorun");
    setParams(rest, { replace: true });
    void start();
  }, [flow, flows, start, params, setParams]);

  /** Whether the flow types at all: the line for typed text covered a third of a phone's stage for flows that only click. */
  const types = useMemo(() => {
    let yes = false;
    if (flow) walkSteps(flow.steps, (x) => void (yes ||= x.type === "type" || x.type === "key" || x.type === "runFlow"));
    return yes;
  }, [flow]);

  /* ---------------- recording on the stage ---------------- */
  const toVirtual = (e: { clientX: number; clientY: number }) => {
    const r = stage.current!.getBoundingClientRect();
    return { x: Math.round(((e.clientX - r.left) / r.width) * W), y: Math.round(((e.clientY - r.top) / r.height) * H) };
  };
  const startRecording = () => {
    recEvents.current = [];
    setEvents([]); // the run before has nothing to do with it
    recordingRef.current = true;
    setRecording(true);
    setTyped("");
    stage.current?.focus();
  };
  const stopRecording = async (leaving = false) => {
    recordingRef.current = false;
    if (!leaving) setRecording(false);
    const steps = eventsToSteps(recEvents.current, { doubleClickMs: DOUBLE_CLICK_MS, ...(world ? { displays: world.displays } : { screen: { width: W, height: H } }) });
    if (!steps.length) return leaving ? undefined : useStore.getState().toast("info", t("canvas.recordEmpty"));
    const f = createFlow({ name: t("canvas.recordedName", { date: new Intl.DateTimeFormat(getLocale(), { dateStyle: "short", timeStyle: "short" }).format(new Date()) }), id: newId("f"), mode: "pro", icon: "sparkles", color: "#EF4444", limits: { maxDurationMs: recordingRunLimit(recEvents.current, useStore.getState().settings.maxDurationMs) }, steps: [{ id: newId(), type: "group", name: t("canvas.recordedActions"), body: steps }], ...(world ? {} : { screen: { width: W, height: H, scale: 1 } }) });
    try {
      const saved = await save(f, { snapshot: false, created: true });
      if (leaving) useStore.getState().toast("success", t("canvas.recordingSaved", { name: saved.name }));
      else navigate(`/flows/${saved.id}`);
    } catch (e) {
      // Full storage: said out loud — the recording is not in the library.
      useStore.getState().toast("error", errorText(e));
    }
  };
  // "Record a macro" on the start page leads here: recording is what was asked for.
  const wantsRecording = params.has("record");
  useEffect(() => {
    if (!wantsRecording) return;
    setParams({}, { replace: true });
    if (!myActive) startRecording();
  }, [wantsRecording]); // eslint-disable-line react-hooks/exhaustive-deps
  // Leaving the page (Edit, the menu, Back) while recording: what was recorded is saved, not dropped.
  const saveOnLeave = useRef(stopRecording);
  saveOnLeave.current = stopRecording;
  useEffect(() => () => void (recordingRef.current && saveOnLeave.current(true)), []);
  /** Where the pointer was last seen: a cancelled press has no position of its own. */
  const lastPoint = useRef({ x: 0, y: 0 });
  const recHandlers = recording
    ? {
        onPointerDown: (e: React.PointerEvent) => {
          // The release counts too when the drag ends outside the stage: without it the drag was lost.
          e.currentTarget.setPointerCapture?.(e.pointerId);
          const p = toVirtual(e);
          lastPoint.current = p;
          setCursor(p);
          recEvents.current.push({ t: performance.now(), kind: "mouseDown", ...p, button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" });
          const id = ++fxSeq;
          setFx((f) => [...f, { id, kind: "ripple", ...p, right: e.button === 2 }]);
          setTimeout(() => setFx((f) => f.filter((x) => x.id !== id)), 650);
        },
        onPointerUp: (e: React.PointerEvent) => recEvents.current.push({ t: performance.now(), kind: "mouseUp", ...toVirtual(e), button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left" }),
        onPointerMove: (e: React.PointerEvent) => {
          lastPoint.current = toVirtual(e);
        },
        // The browser took the press over (a gesture of its own): it ends where it was, instead of not being recorded.
        onPointerCancel: () => recEvents.current.push({ t: performance.now(), kind: "mouseUp", ...lastPoint.current, button: "left" }),
        // Text selected by a double click would be dragged by the next press, and that press lost.
        onDragStart: (e: React.DragEvent) => e.preventDefault(),
        onWheel: (e: React.WheelEvent) => recEvents.current.push({ t: performance.now(), kind: "wheel", dx: Math.round(e.deltaX), dy: Math.round(e.deltaY), ...toVirtual(e) }),
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Escape" && e.ctrlKey && e.altKey) return void stopRecording();
          e.preventDefault();
          // AltGr (@ and € on many keyboards) is reported as Ctrl+Alt: it belongs to the character.
          const altGr = e.key.length === 1 && e.getModifierState("AltGraph");
          const mods = (["ctrl", "alt", "shift", "meta"] as const).filter((m) => !(altGr && (m === "ctrl" || m === "alt"))).filter((m) => (m === "ctrl" ? e.ctrlKey : m === "alt" ? e.altKey : m === "shift" ? e.shiftKey : e.metaKey));
          recEvents.current.push({ t: performance.now(), kind: "keyDown", key: e.key === " " ? " " : e.key, modifiers: [...mods] });
          setTyped((s) => (s + (e.key.length === 1 ? e.key : ` [${e.key}] `)).slice(-600));
        },
        // Releases too: a modifier held during a click belongs to it.
        onKeyUp: (e: React.KeyboardEvent) => recEvents.current.push({ t: performance.now(), kind: "keyUp", key: e.key, modifiers: [] }),
        onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
      }
    : {};

  // Mirror live events from the active run record (runner keeps them on the record).
  const [liveEventList, setLiveEvents] = useState<RunEvent[]>([]);
  // Keyed on the run id: myActive is a new object on every step, which would reset the interval before it fires.
  const activeRunId = myActive?.runId;
  useEffect(() => {
    if (!activeRunId) return;
    const id = setInterval(() => {
      const ev = liveEvents(activeRunId);
      if (ev) setLiveEvents([...ev]);
    }, 200);
    return () => clearInterval(id);
  }, [activeRunId]);
  const shownEvents = myActive ? liveEventList : events;
  const lastVars = useMemo(() => {
    const v: Record<string, string> = {};
    for (const e of shownEvents) if (e.type === "var") v[e.name] = JSON.stringify(e.value).slice(0, 60);
    return v;
  }, [shownEvents]);
  const t0 = shownEvents[0]?.at ?? 0;
  // The newest event stays in view, until somebody scrolls up to read.
  const log = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  useEffect(() => void (follow.current = true), [activeRunId]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  });

  // Last run on this canvas ended: point browser users at the real apps.
  const lastState = [...events].reverse().find((e) => e.type === "state");
  const runFinished = !myActive && !!lastState && lastState.type === "state" && (lastState.state === "completed" || lastState.state === "stopped");

  const monitorSeg = <Seg value={String(monitors)} onChange={(v) => void updateSettings({ practiceDisplays: Number(v) })} label={t("canvas.monitors")} options={["1", "2", "3", "4"].map((v) => ({ value: v, label: v === "1" ? t("canvas.oneScreen") : t("stage.nMonitors", { n: v }) }))} />;
  const speedSeg = <Seg value={String(speed)} onChange={(v) => void updateSettings({ canvasSpeed: Number(v) })} label={t("canvas.speed")} options={["0.5", "1", "2", "4"].map((v) => ({ value: v, label: `${v}×` }))} />;
  const debugSwitch = <Switch checked={debug} onChange={(on) => setDebug({ flow: flowId, on })} label={t("canvas.debug")} />;

  return (
    <Shell
      flush
      dense
      title={
        <div className="row grow">
          <h1 className="truncate">{t("nav.canvas")}</h1>
          <select className="select" style={{ width: "auto", maxWidth: 260, minWidth: 0, flex: "0 1 auto", height: 32 }} value={flowId} onChange={(e) => { setFlowId(e.target.value); params.set("flow", e.target.value); setParams(params, { replace: true }); }} aria-label={t("canvas.pickFlow")} disabled={!!myActive}>
            {!flows.length && <option value="">{t("canvas.noFlows")}</option>}
            {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </div>
      }
      actions={
        <div className="row">
          {/* Wide windows show the options here; phones get one button and a sheet, or the bar takes half the screen. */}
          <div className="row canvas-options">
            {monitorSeg}
            <label className="row small muted">{t("canvas.debug")}{debugSwitch}</label>
            {speedSeg}
          </div>
          <button className="btn sm ghost icon canvas-options-btn" onClick={() => setOptions(true)} aria-label={t("canvas.options")} title={t("canvas.options")} aria-haspopup="dialog"><Icon name="SlidersHorizontal" size={16} /></button>
          {flow && <button className="btn sm ghost" onClick={() => navigate(`/flows/${flow.id}`)}><Icon name="Pen" size={14} /> {t("common.edit")}</button>}
          {recording ? (
            <button className="btn sm danger" onClick={() => void stopRecording()}><Icon name="Square" size={14} /> {t("canvas.stopRecording")}</button>
          ) : (
            <button className="btn sm" onClick={startRecording} disabled={!!myActive}><Icon name="Radio" size={14} /> {t("canvas.record")}</button>
          )}
          {myActive ? (
            <>
              {myActive.state === "paused" && debug && <button className="btn sm" onClick={() => stepRun(myActive.runId)}><Icon name="StepForward" size={14} /> {t("canvas.step")}</button>}
              {world && flow?.stage && <button className="btn sm ghost" onClick={simulateTakeover}><Icon name="Hand" size={14} /> {t("stage.simulateTakeover")}</button>}
              <button className="btn sm danger" onClick={() => !justStarted(myActive) && stopRun(myActive.runId)}><Icon name="Square" size={14} /> {t("pulse.stop")}</button>
            </>
          ) : (
            <button className="btn sm primary" onClick={() => void start()} disabled={!flow || recording}><Icon name="Play" size={14} /> {t("canvas.run")}</button>
          )}
        </div>
      }
    >
      {/* One column: the after-run note above the stage. As a sibling in the flush (row) layout it took a column
          of its own and squeezed the stage and the event log, one character per line on a phone. */}
      <div className="practice-col">
      {runFinished && <TrialAfterRun />}
      <div className="practice">
        <div className="stage-wrap">
          <div
            ref={stage}
            className="stage"
            tabIndex={recording ? 0 : -1}
            aria-label={t("canvas.stageLabel")}
            style={{ outline: recording ? "3px solid var(--af-danger)" : undefined, cursor: recording ? "crosshair" : "default", ...(recording ? { userSelect: "none", WebkitUserSelect: "none", touchAction: "none" } : {}), ...(world ? { aspectRatio: `${W} / ${H}`, width: "min(100%, 1500px)" } : {}) }}
            {...recHandlers}
          >
            {world ? (
              <div className="practice-monitors" style={{ gridTemplateColumns: `repeat(${monitors}, 1fr)` }} aria-hidden="true">
                {world.displays.map((d, i) => (
                  <div key={d.id} className="pm">
                    <canvas ref={(el) => { monitorCanvases.current[i] = el; }} width={160} height={90} />
                    <span className="pm-num">{i + 1}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid-lines" />
            )}
            <div className="hud">
              <span className="badge primary">{W}×{H}</span>
              {recording && <span className="badge err">● {t("canvas.recording")} · Ctrl+Alt+Esc</span>}
              {myActive && <span className="badge accent">{t(`pulse.state.${myActive.state}`)}</span>}
              {targets.length > 0 && <span className="badge">{t("canvas.hits", { n: Object.values(hits).reduce((a, b) => a + b, 0) })}</span>}
            </div>
            {targets.map((tg, i) => (
              <div key={i} className={`target${hits[i] ? " hit" : ""}`} style={{ left: `${(tg.x / W) * 100}%`, top: `${(tg.y / H) * 100}%` }}>
                {hits[i] ?? i + 1}
              </div>
            ))}
            {fx.map((f) =>
              f.kind === "ripple" ? (
                <div key={f.id} className={`ripple${f.right ? " right" : ""}`} style={{ left: `${(f.x / W) * 100}%`, top: `${(f.y / H) * 100}%` }} />
              ) : (
                <TrailLine key={f.id} f={f} W={W} H={H} />
              ),
            )}
            <svg className="cursor" viewBox="0 0 24 24" style={{ left: `${(cursor.x / W) * 100}%`, top: `${(cursor.y / H) * 100}%` }} aria-hidden="true">
              <path d="M3 2l7.5 19 2.4-7.6L20.5 11z" fill="#fff" stroke="#0B0B1A" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
            {notif && (
              <div className="notif">
                <b>{notif.title}</b>
                <div className="small muted">{notif.body}</div>
              </div>
            )}
            {form && !recording && <FormStage form={form} />}
            {myActive?.state === "countdown" && <div className="countdown">{Math.ceil((myActive.countdownMs ?? 0) / 1000)}</div>}
            {(recording || (!form && (typed || types))) && <div className="typed" aria-live="polite" ref={(el) => void (el && (el.scrollTop = el.scrollHeight))}>{typed || <span style={{ opacity: 0.5 }}>{recording ? t("canvas.recordHint") : t("canvas.typedHint")}</span>}</div>}
          </div>
        </div>
        <aside className="event-log" aria-label={t("canvas.events")} ref={log} onScroll={(e) => {
          // Only a move upwards is somebody reading: how far the end is says nothing while new events pour in.
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) follow.current = true;
          else if (el.scrollTop < lastTop.current) follow.current = false;
          lastTop.current = el.scrollTop;
        }}>
          <div className="row between" style={{ marginBottom: 6 }}>
            <b>{t("canvas.events")}</b>
            <span className="small subtle">{shownEvents.length}</span>
          </div>
          {Object.keys(lastVars).length > 0 && (
            <div className="card" style={{ padding: 10, marginBottom: 8 }}>
              <div className="label" style={{ marginBottom: 4 }}>{t("canvas.vars")}</div>
              {Object.entries(lastVars).map(([k, v]) => (
                <div key={k} className="mono small row between"><span>{k}</span><span className="muted truncate" style={{ maxWidth: 180 }}>{v}</span></div>
              ))}
            </div>
          )}
          {shownEvents.length === 0 && <p className="small muted">{flow ? t("canvas.eventsEmpty") : t("canvas.noFlows")}</p>}
          {shownEvents.slice(-300).map((e, i) => <EventRow key={i} e={e} t0={t0} flow={flow} />)}
        </aside>
      </div>
      </div>
      {options && (
        <Modal title={t("canvas.options")} icon="SlidersHorizontal" onClose={() => setOptions(false)}>
          <Group label={t("canvas.speed")}>{speedSeg}</Group>
          <Group label={t("canvas.monitors")}>{monitorSeg}</Group>
          <div className="row between"><span className="label">{t("canvas.debug")}</span>{debugSwitch}</div>
        </Modal>
      )}
    </Shell>
  );
}

/** The practice form: what is typed lands in its fields, Tab goes on, Enter sends the row. */
function FormStage({ form }: { form: PracticeForm }) {
  const t = useT();
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => void field.current?.scrollIntoView?.({ block: "nearest" }), [form.at]);
  return (
    <div className="practice-form" role="group" aria-label={t("canvas.form")}>
      <div className="row between"><b>{t("canvas.form")}</b><span className="badge accent">{t("canvas.formSent", { n: form.total })}</span></div>
      <div className="fields">
        {form.labels.map((l, i) => (
          <div key={i} ref={i === form.at ? field : undefined} className={i === form.at ? "at" : undefined}>
            <small className="truncate">{l}</small>
            <span className="truncate">{form.values[i] || "\u00a0"}</span>
          </div>
        ))}
      </div>
      {form.sent.length > 0 && (
        <div className="sent">
          {form.sent.map((r, i) => <div key={form.total - i} className="truncate"><span className="muted">{form.total - i}</span> {r.join(" · ")}</div>)}
        </div>
      )}
    </div>
  );
}

function TrailLine({ f, W, H }: { f: Fx; W: number; H: number }) {
  const dx = ((f.x2! - f.x) / W) * 100;
  const dy = ((f.y2! - f.y) / H) * 100;
  // percent lengths differ per axis; compute in px via the stage's aspect ratio
  const len = Math.hypot(dx * W, dy * H) / W;
  const ang = (Math.atan2(dy * H, dx * W) * 180) / Math.PI;
  return <div className="trail" style={{ left: `${(f.x / W) * 100}%`, top: `${(f.y / H) * 100}%`, width: `${len}%`, transform: `rotate(${ang}deg)` }} />;
}
