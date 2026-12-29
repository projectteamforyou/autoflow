import { DurationInput, OptionalDurationInput } from "../../components/DurationInput";
import { useState, type ReactNode } from "react";
import { FUNCTION_NAMES, STEP_CAPABILITIES, checkExpr, type ClickLook, type Flow, type LintIssue, type OnError, type Step, type Target } from "@autoflow/core";
import { pickArea } from "../../lib/pickArea";
import { Icon } from "../../components/Icon";
import { Field, Group, HotkeyInput, Seg, Switch, pressableKeys } from "../../components/ui";
import { DraftInput, parseNumberDraft, NumberInput } from "../../components/DraftInput";
import { parseArgs, showArgs } from "../../lib/launchArgs";
import { pickOnScreen } from "../../lib/pickPoint";
import { STEP_BY_TYPE, updateStep, type WrapKind } from "../../lib/steps";
import { columnsOf, liveFileOf, stillUsed, tableOf, withCsvFile, withPastedTable } from "../../lib/table";
import { TableDialog } from "../../components/TableDialog";
import type { PartialMode } from "../../lib/partialRun";
import { useStore } from "../../lib/store";
import { useT } from "../../i18n";
import { hasNativeBridge, platform } from "../../platform";
import { ConditionEditor, DisplayPicker, MatchSceneFields, PixelCheckFields, WaitForPixelFields } from "./MultiMonitorFields";
import { COORDS, HeadersField, PAIR, UrlField, VarField } from "./fields";
import { AppInput, ImageRefField, WindowMatchFields } from "./NativePickers";

type Props = {
  step: Step;
  flow: Flow;
  issues: LintIssue[];
  onChange: (s: Step) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onClose: () => void;
  /** Reorder among siblings — the only way to move a step on a phone (no drag & drop, no Alt+arrows). */
  onMove: (dir: -1 | 1) => void;
  position: { first: boolean; last: boolean };
  onWrap: (kind: WrapKind) => void;
  /** Takes this container away and keeps its steps. */
  onUnwrap?: () => void;
  onCopy: (cut: boolean) => void;
  /** Starts a temporary, unsaved partial run (see lib/partialRun.ts). */
  onRun: (mode: PartialMode) => void;
  /** For a change that is more than this step (a table brings its rows as a variable). */
  onFlow: (f: Flow) => void;
  onShortcuts: () => void;
};

export function StepForm({ step, flow, issues, onChange, onDelete, onDuplicate, onClose, onMove, position, onWrap, onUnwrap, onCopy, onRun, onFlow, onShortcuts }: Props) {
  const t = useT();
  const meta = STEP_BY_TYPE[step.type];
  const cap = STEP_CAPABILITIES[step.type][platform];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const set = (patch: Record<string, unknown>) => onChange({ ...step, ...patch } as any);
  return (
    <div className="stack">
      <div className="row">
        <span className="tile-icon" style={{ background: meta.color, width: 34, height: 34 }}>
          <Icon name={meta.icon} size={17} />
        </span>
        <div className="grow">
          <h2 className="h3">{t(`step.${step.type}`)}</h2>
          <div className="small subtle mono">{step.id}</div>
        </div>
        <button className="btn ghost icon sm" onClick={onClose} aria-label={t("common.close")}><Icon name="X" size={16} /></button>
      </div>
      <p className="small muted">{t(`step.${step.type}.desc`)}</p>
      {cap.support !== "supported" && (
        <div className={`callout ${cap.support === "unsupported" ? "err" : "warn"} small`}>
          <Icon name="Info" size={16} /> {cap.noteKey ? t(cap.noteKey) : t(`cap.${cap.support}`)}
        </div>
      )}
      {issues.map((i, n) => (
        <div key={n} className={`callout ${i.severity === "error" ? "err" : "warn"} small`}>
          <Icon name="Bug" size={16} /> {t(i.key, i.params as Record<string, string | number>)}
        </div>
      ))}

      <TypeFields step={step} set={set} flow={flow} onFlow={onFlow} />

      <div className="divider" />
      <Field label={t("editor.label")} hint={t("editor.labelHint")}>
        <input className="input" value={step.label ?? ""} maxLength={120} onChange={(e) => set({ label: e.target.value || undefined })} />
      </Field>
      <Field label={t("editor.stepTimeout")} hint={t("editor.stepTimeoutHint")}>
        {/* Whole milliseconds (1 ms … 24 h) in the flow; empty = no limit. */}
        <OptionalDurationInput value={step.stepTimeoutMs} min={1} step={500} onChange={(stepTimeoutMs) => set({ stepTimeoutMs })} aria-label={t("editor.stepTimeout")} />
      </Field>
      <OnErrorEditor step={step} set={set} flow={flow} />
      <div className="row between">
        <span className="label">{t("editor.disabledStep")}</span>
        <Switch checked={!!step.disabled} onChange={(v) => set({ disabled: v || undefined })} label={t("editor.disabledStep")} />
      </div>
      <div className="row between">
        <span className="label">{t("editor.breakpoint")}</span>
        <Switch checked={!!step.breakpoint} onChange={(v) => set({ breakpoint: v || undefined })} label={t("editor.breakpoint")} />
      </div>
      <div className="divider" />
      <div className="row wrap">
        <button className="btn sm" onClick={() => onRun("from")}><Icon name="SkipForward" size={14} /> {t("editor.runFromHere")}</button>
        <button className="btn sm" onClick={() => onRun("only")}><Icon name="PlayCircle" size={14} /> {t("editor.runOnlyThis")}</button>
      </div>
      <p className="hint">{t("editor.partialRunHint")}</p>
      <div className="divider" />
      <div className="row wrap">
        <button className="btn sm" disabled={position.first} onClick={() => onMove(-1)}><Icon name="ArrowUp" size={14} /> {t("editor.moveUp")}</button>
        <button className="btn sm" disabled={position.last} onClick={() => onMove(1)}><Icon name="ArrowDown" size={14} /> {t("editor.moveDown")}</button>
        <button className="btn sm" onClick={() => onCopy(false)}><Icon name="Clipboard" size={14} /> {t("editor.copy")}</button>
        <button className="btn sm" onClick={() => onCopy(true)}><Icon name="Scissors" size={14} /> {t("editor.cut")}</button>
        <button className="btn sm" onClick={onDuplicate}><Icon name="Copy" size={14} /> {t("flows.duplicate")}</button>
        <button className="btn sm danger" onClick={onDelete}><Icon name="Trash2" size={14} /> {t("common.delete")}</button>
      </div>
      <div className="row wrap" role="group" aria-label={t("editor.wrapIn")}>
        <span className="label">{t("editor.wrapIn")}</span>
        {(["group", "loop", "try"] as const).map((kind) => (
          <button key={kind} className="btn sm" onClick={() => onWrap(kind)}><Icon name={STEP_BY_TYPE[kind].icon} size={14} /> {t(`step.${kind}`)}</button>
        ))}
      </div>
      {onUnwrap && <button type="button" className="btn sm" style={{ justifySelf: "start" }} onClick={onUnwrap}><Icon name="CornerDownRight" size={14} /> {t("editor.unwrap")}</button>}
      <button type="button" className="btn sm ghost" style={{ justifySelf: "start" }} onClick={onShortcuts}><Icon name="Keyboard" size={14} /> {t("shortcuts.title")}</button>
    </div>
  );
}

/**
 * Number field for an optional value: empty means "not set" (undefined). Keeps the typed text as a
 * draft so "0." or a cleared field is not rewritten mid-typing, and follows outside changes (undo).
 * `scale` converts the shown unit to the stored one (1000: seconds shown, milliseconds stored).
 */
function OnErrorEditor({ step, set, flow }: { step: Step; set: (p: Record<string, unknown>) => void; flow: Flow }) {
  const t = useT();
  const oe: OnError = step.onError ?? { strategy: "stop", retries: 0, backoffMs: 500 };
  const patch = (p: Partial<OnError>) => set({ onError: { ...oe, ...p } });
  // "Jump to step" can only land on a top-level step (schema + engine), so that is all the list offers.
  const targets = flow.steps.map((s, i) => ({ id: s.id, text: `${i + 1}. ${s.label ?? t(`step.${s.type}`)}` }));
  const others = targets.filter((x) => x.id !== step.id);
  const gotoOk = !!oe.gotoStepId && targets.some((x) => x.id === oe.gotoStepId);
  const pick = (strategy: OnError["strategy"]) => {
    if (strategy === "stop") return set({ onError: undefined });
    // The schema rejects "goto" without a target (the save would fail), so one is chosen right away.
    patch({ strategy, retries: strategy === "retry" ? Math.max(1, oe.retries) : oe.retries, gotoStepId: strategy === "goto" && !gotoOk ? others[0]?.id : oe.gotoStepId });
  };
  return (
    <>
      <Field label={t("editor.onError")}>
        <select className="select" value={oe.strategy} onChange={(e) => pick(e.target.value as OnError["strategy"])}>
          {(["stop", "continue", "retry", "goto"] as const).map((s) => (
            // No other top-level step to jump to: the option cannot produce a valid flow.
            <option key={s} value={s} disabled={s === "goto" && oe.strategy !== "goto" && others.length === 0}>{t(`onError.${s}`)}</option>
          ))}
        </select>
        {oe.strategy === "retry" && (
          <div className="input-group">
            <NumberInput className="input" integer min={1} max={10} value={oe.retries} onChange={(v) => patch({ retries: v })} aria-label={t("editor.retries")} />
            <span className="small muted">{t("editor.retries")}</span>
          </div>
        )}
        {oe.strategy === "goto" && (
          <select className="select" value={gotoOk ? oe.gotoStepId : ""} onChange={(e) => e.target.value && patch({ gotoStepId: e.target.value })} aria-label={t("onError.goto")} aria-invalid={!gotoOk}>
            <option value="" disabled>—</option>
            {targets.map((x) => <option key={x.id} value={x.id}>{x.text}</option>)}
          </select>
        )}
        {oe.strategy === "goto" && !gotoOk && <small className="hint" style={{ color: "var(--af-danger)" }}>{t("lint.badGoto")}</small>}
      </Field>
      {oe.strategy === "retry" && (
        <div className="grid" style={PAIR}>
          {/* A field of its own: next to the retry count it ran out of the panel and could not be reached. */}
          <Field label={t("editor.backoff")}>
            <DurationInput step={100} value={oe.backoffMs} onChange={(v) => patch({ backoffMs: v })} aria-label={t("editor.backoff")} />
          </Field>
          <Field label={t("editor.backoffCurve")}>
            {/* Unset means linear in every executor, so "linear" is stored as no value. */}
            <select className="select" value={oe.backoff ?? "linear"} onChange={(e) => patch({ backoff: e.target.value === "linear" ? undefined : (e.target.value as OnError["backoff"]) })}>
              {(["fixed", "linear", "exponential"] as const).map((b) => <option key={b} value={b}>{t(`backoff.${b}`)}</option>)}
            </select>
          </Field>
          <Field label={t("editor.maxBackoff")}>
            <OptionalDurationInput value={oe.maxBackoffMs} step={100} onChange={(maxBackoffMs) => patch({ maxBackoffMs })} aria-label={t("editor.maxBackoff")} />
          </Field>
          <Field label={t("editor.retryJitter")} hint={t("editor.retryJitterHint")}>
            <div className="input-group">
              <NumberInput className="input" min={0} max={100} step={5} value={Math.round((oe.jitter ?? 0) * 100)} onChange={(v) => patch({ jitter: v / 100 || undefined })} />
              <span className="small muted">%</span>
            </div>
          </Field>
        </div>
      )}
    </>
  );
}

function ExprInput({ value, onChange, label, hint }: { value: string; onChange: (v: string) => void; label: ReactNode; hint?: ReactNode }) {
  const t = useT();
  const err = checkExpr(value);
  return (
    <Field label={label} error={err} hint={hint ?? t("editor.exprHint", { fns: FUNCTION_NAMES.slice(0, 12).join(", ") })}>
      <input className={`input mono${err ? " invalid" : ""}`} value={value} maxLength={2000} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
    </Field>
  );
}

/** A duration in ms, typed in ms or seconds (DurationInput). */
function Dur({ label, value, onChange, min = 0, max = 86_400_000, step }: { label: ReactNode; value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number }) {
  return (
    <Field label={label}>
      <DurationInput value={value} min={min} max={max} step={step} onChange={onChange} />
    </Field>
  );
}

function Num({ label, value, onChange, min = 0, max = 86_400_000, step = 1, suffix }: { label: ReactNode; value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; suffix?: string }) {
  return (
    <Field label={label}>
      <div className="input-group">
        <DraftInput className="input" type="number" value={value} min={min} max={max} step={step} show={String} parse={(text) => parseNumberDraft(text, min, max, Number.isInteger(step))} onChange={onChange} />
        {suffix && <span className="small muted">{suffix}</span>}
      </div>
    </Field>
  );
}

/** Move / resize fail at run time without a rectangle: choosing them stores the one the fields show. */
function windowRect(op: string, rect: { x: number; y: number; w: number; h: number } | undefined) {
  if (op === "move") return { rect: rect ?? { x: 0, y: 0, w: 0, h: 0 } };
  if (op === "resize") return { rect: rect && rect.w > 0 && rect.h > 0 ? rect : { x: rect?.x ?? 0, y: rect?.y ?? 0, w: 800, h: 600 } };
  return {};
}


function TypeFields({ step, set, flow, onFlow }: { step: Step; set: (p: Record<string, unknown>) => void; flow: Flow; onFlow: (f: Flow) => void }) {
  const t = useT();
  const flows = useStore((s) => s.flows);
  const profiles = useStore((s) => s.profiles);
  switch (step.type) {
    case "click":
      return (
        <>
          {/* Another place is another thing: the picture of the old one would pull the click back. */}
          <TargetEditor target={step.target} onChange={(target) => set({ target, look: undefined })} />
          {step.look && <LookFields look={step.look} onChange={(look) => set({ look })} />}
          <Group label={t("editor.button")}>
            <Seg value={step.button} onChange={(button) => set({ button })} options={(["left", "right", "middle", "x1", "x2"] as const).map((b) => ({ value: b, label: t(`button.${b}`) }))} />
          </Group>
          <div className="grid" style={PAIR}>
            <Num label={t("editor.clicks")} value={step.clicks} min={1} max={3} onChange={(clicks) => set({ clicks })} />
            <Dur label={t("easy.hold")} value={step.holdMs} max={60000} step={50} onChange={(holdMs) => set({ holdMs })} />
          </div>
          <ModifierPicker value={step.modifiers} onChange={(modifiers) => set({ modifiers })} />
        </>
      );
    case "move":
      return (
        <>
          <TargetEditor target={step.target} onChange={(target) => set({ target })} />
          <Dur label={t("editor.duration")} value={step.durationMs} max={60000} step={50} onChange={(durationMs) => set({ durationMs })} />
        </>
      );
    case "drag":
      return (
        <>
          <span className="label">{t("editor.from")}</span>
          <TargetEditor target={step.from} onChange={(from) => set({ from })} />
          <span className="label">{t("editor.to")}</span>
          <TargetEditor target={step.to} onChange={(to) => set({ to })} />
          <Dur label={t("editor.duration")} value={step.durationMs} max={60000} step={50} onChange={(durationMs) => set({ durationMs })} />
        </>
      );
    case "scroll":
      return (
        <div className="grid cols-2">
          <Num label={t("editor.dx")} value={step.dx} min={-10000} max={10000} step={40} onChange={(dx) => set({ dx })} />
          <Num label={t("editor.dy")} value={step.dy} min={-10000} max={10000} step={40} onChange={(dy) => set({ dy })} />
        </div>
      );
    case "key":
      return (
        <>
          <Group label={t("editor.key")}>
            <div className="row wrap">
              <HotkeyInput value={{ key: step.key, modifiers: step.modifiers }} onChange={(h) => h && set({ key: h.key, modifiers: h.modifiers })} />
              <select className="select" style={{ flex: "1 1 130px", width: "auto" }} value={pressableKeys().find((k) => k.toUpperCase() === step.key.toUpperCase()) ?? ""} onChange={(e) => e.target.value && set({ key: e.target.value })} aria-label={t("editor.key")}>
                <option value="">…</option>
                {pressableKeys().map((k) => <option key={k}>{k}</option>)}
              </select>
            </div>
          </Group>
          <Group label={t("editor.keyAction")}>
            <Seg value={step.action} onChange={(action) => set({ action })} options={[{ value: "press", label: t("editor.press") }, { value: "down", label: t("editor.down") }, { value: "up", label: t("editor.up") }]} />
          </Group>
          <Num label={t("editor.repeat")} value={step.repeat} min={1} max={1000} onChange={(repeat) => set({ repeat })} />
        </>
      );
    case "type":
      return (
        <>
          <Field label={t("editor.text")} hint={t("editor.textHint")}>
            <textarea className="textarea" rows={5} maxLength={10_000} value={step.text} onChange={(e) => set({ text: e.target.value })} />
          </Field>
          <Dur label={t("editor.perChar")} value={step.perCharDelayMs} max={2000} onChange={(perCharDelayMs) => set({ perCharDelayMs })} />
        </>
      );
    case "wait":
      return (
        <>
          <Dur label={t("editor.waitMs")} value={step.ms} step={50} onChange={(ms) => set({ ms })} />
          <Dur label={t("editor.jitter")} value={step.jitterMs} max={600000} step={50} onChange={(jitterMs) => set({ jitterMs })} />
          {step.jitterMs > 0 && <p className="hint">{t("editor.jitterHint")}</p>}
        </>
      );
    case "waitFor":
      return (
        <>
          <ConditionEditor value={step.condition} onChange={(condition) => set({ condition })} flow={flow} />
          <div className="grid" style={PAIR}>
            <Dur label={t("editor.poll")} value={step.pollMs} min={50} max={60000} onChange={(pollMs) => set({ pollMs })} />
            <Dur label={t("editor.timeout")} value={step.timeoutMs} step={500} onChange={(timeoutMs) => set({ timeoutMs })} />
          </div>
        </>
      );
    case "setVar":
      return (
        <>
          <VarField required label={t("editor.varName")} value={step.name} onChange={(name) => set({ name })} />
          <ExprInput label={t("editor.value")} value={step.value} onChange={(value) => set({ value })} />
        </>
      );
    case "log":
      return (
        <>
          <Field label={t("editor.message")}><input className="input" value={step.message} maxLength={2000} onChange={(e) => set({ message: e.target.value })} /></Field>
          <Seg value={step.level} onChange={(level) => set({ level })} label={t("editor.logLevel")} options={[{ value: "info", label: t("editor.logLevel.info") }, { value: "warn", label: t("editor.logLevel.warn") }, { value: "error", label: t("editor.logLevel.error") }]} />
        </>
      );
    case "notify":
      return (
        <>
          <Field label={t("editor.title")}><input className="input" value={step.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} /></Field>
          <Field label={t("editor.body")}><textarea className="textarea" rows={3} value={step.body} maxLength={1000} onChange={(e) => set({ body: e.target.value })} /></Field>
        </>
      );
    case "confirm":
      return (
        <>
          <Field label={t("editor.message")}><input className="input" value={step.message} maxLength={500} onChange={(e) => set({ message: e.target.value })} /></Field>
          <VarField label={t("editor.resultVar")} hint={t("editor.confirmHint")} value={step.resultVar} onChange={(resultVar) => set({ resultVar })} />
        </>
      );
    case "clipboard":
      return (
        <>
          <Seg value={step.op} onChange={(op) => set({ op })} options={[{ value: "get", label: t("editor.clipGet") }, { value: "set", label: t("editor.clipSet") }]} />
          {step.op === "set" ? (
            <Field label={t("editor.text")}><textarea className="textarea" rows={3} value={step.value ?? ""} maxLength={10_000} onChange={(e) => set({ value: e.target.value })} /></Field>
          ) : (
            <VarField label={t("editor.resultVar")} value={step.var} onChange={(v) => set({ var: v })} />
          )}
        </>
      );
    case "launchApp":
      return (
        <>
          {/* Windows: program path or name; Android: the package name (picked by app label, the package is stored). */}
          <LaunchAppField value={step.app} onChange={(app) => set({ app })} />
          <Field label={t("editor.args")} hint={t("editor.argsHint")}><DraftInput className="input mono" spellCheck={false} value={step.args} show={showArgs} parse={parseArgs} onChange={(args) => set({ args })} /></Field>
        </>
      );
    case "openUrl":
      return <UrlField mailto value={step.url} onChange={(url) => set({ url: url.trim() })} />;
    case "window":
      return (
        <>
          <Field label={t("editor.windowOp")}>
            <select className="select" value={step.op} onChange={(e) => set({ op: e.target.value, ...windowRect(e.target.value, step.rect) })}>
              {["focus", "minimize", "maximize", "restore", "close", "move", "resize"].map((o) => <option key={o} value={o}>{t(`explain.window.${o}`, { title: "" }).trim()}</option>)}
            </select>
          </Field>
          <WindowMatchFields title={step.match.title} app={step.match.app} onChange={(m) => set({ match: { ...step.match, ...m } })} labels={{ title: t("editor.windowTitle"), app: t("editor.app") }} />
          {(step.op === "move" || step.op === "resize") && (
            <>
              <div className="grid" style={COORDS}>
                {/* Resize never moves the window, so it has no position to set. */}
                {(step.op === "move" ? (["x", "y", "w", "h"] as const) : (["w", "h"] as const)).map((k) => (
                  <Num key={k} label={k} value={step.rect?.[k] ?? 0} min={k === "x" || k === "y" ? -20000 : step.op === "resize" ? 1 : 0} max={20000} suffix="px" onChange={(v) => set({ rect: { x: 0, y: 0, w: 0, h: 0, ...step.rect, [k]: v } })} />
                ))}
              </div>
              {step.op === "move" && <p className="hint">{t("editor.windowKeepSize")}</p>}
            </>
          )}
        </>
      );
    case "androidGlobal":
      return (
        <Field label={t("editor.action")}>
          <select className="select" value={step.action} onChange={(e) => set({ action: e.target.value })}>
            {["back", "home", "recents", "notifications", "quickSettings", "lockScreen", "screenshot", "powerDialog"].map((a) => <option key={a} value={a}>{t(`explain.android.${a}`)}</option>)}
          </select>
        </Field>
      );
    case "http":
      return (
        <>
          <Group label={t("editor.method")}>
            <Seg value={step.method} onChange={(method) => set({ method })} options={(["GET", "POST", "PUT", "PATCH", "DELETE"] as const).map((m) => ({ value: m, label: m }))} />
          </Group>
          <UrlField value={step.url} onChange={(url) => set({ url: url.trim() })} />
          <HeadersField value={step.headers} onChange={(headers) => set({ headers })} />
          {step.method !== "GET" && <Field label={t("editor.body")}><textarea className="textarea mono" rows={4} value={step.body ?? ""} maxLength={100_000} onChange={(e) => set({ body: e.target.value || undefined })} /></Field>}
          <VarField label={t("editor.resultVar")} value={step.resultVar} onChange={(resultVar) => set({ resultVar })} />
        </>
      );
    case "file":
      return (
        <>
          <Field label={t("editor.fileOp")}>
            <select className="select" value={step.op} onChange={(e) => set({ op: e.target.value })}>
              {["read", "write", "append", "copy", "move", "delete", "exists"].map((o) => <option key={o} value={o}>{t(`explain.file.${o}`, { path: "" }).trim()}</option>)}
            </select>
          </Field>
          <Field label={t("editor.path")}><input className="input mono" value={step.path} maxLength={1024} onChange={(e) => set({ path: e.target.value })} /></Field>
          {(step.op === "copy" || step.op === "move") && <Field label={t("editor.dest")}><input className="input mono" value={step.dest ?? ""} maxLength={1024} onChange={(e) => set({ dest: e.target.value })} /></Field>}
          {(step.op === "write" || step.op === "append") && <Field label={t("editor.content")}><textarea className="textarea mono" rows={4} value={step.content ?? ""} maxLength={1_000_000} onChange={(e) => set({ content: e.target.value })} /></Field>}
          <VarField label={t("editor.resultVar")} value={step.resultVar} onChange={(resultVar) => set({ resultVar })} />
        </>
      );
    case "ocr":
      return (
        <>
          {hasNativeBridge && (
            <button type="button" className="btn sm" style={{ justifySelf: "start" }} onClick={() => void pickArea().then((a) => a && set({ region: a.region, display: a.display }))}>
              <Icon name="Target" size={14} /> {t("editor.pickArea")}
            </button>
          )}
          <div className="grid" style={COORDS}>
            {(["x", "y", "w", "h"] as const).map((k) => (
              <Num key={k} label={k} value={step.region[k]} min={k === "w" || k === "h" ? 1 : step.display === undefined ? -20000 : 0} max={20000} suffix="px" onChange={(v) => set({ region: { ...step.region, [k]: v } })} />
            ))}
          </div>
          <DisplayPicker value={step.display} onChange={(display) => set({ display })} label={t("display.scope")} />
          <VarField required label={t("editor.resultVar")} value={step.resultVar} onChange={(resultVar) => set({ resultVar })} />
        </>
      );
    case "pixelCheck":
      return <PixelCheckFields step={step} set={set} />;
    case "waitForPixel":
      return <WaitForPixelFields step={step} set={set} />;
    case "matchScene":
      return <MatchSceneFields step={step} set={set} flow={flow} />;
    case "findImage":
      return (
        <>
          <ImageRefField value={step.target.ref} onChange={(ref) => set({ target: { ...step.target, ref } })} />
          <Num label={t("editor.confidence")} value={Math.round(step.target.confidence * 100)} min={50} max={100} suffix="%" onChange={(v) => set({ target: { ...step.target, confidence: v / 100 } })} />
          <Dur label={t("editor.timeout")} value={step.timeoutMs} step={500} onChange={(timeoutMs) => set({ timeoutMs })} />
          <DisplayPicker value={step.target.display} onChange={(display) => set({ target: { ...step.target, display } })} label={t("display.scope")} />
          <VarField required label={t("editor.resultVar")} value={step.resultVar} onChange={(resultVar) => set({ resultVar })} />
        </>
      );
    case "runFlow":
      return (
        <Field label={t("editor.flow")}>
          <select className="select" value={step.flowId} onChange={(e) => set({ flowId: e.target.value })}>
            <option value="f_unset">—</option>
            {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </Field>
      );
    case "switchProfile":
      return (
        <Field label={t("nav.keyforge")}>
          <select className="select" value={step.profileId} onChange={(e) => set({ profileId: e.target.value })}>
            <option value="default">{t("editor.profileAuto")}</option>
            {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
      );
    case "stop":
      return <Field label={t("editor.reason")}><input className="input" value={step.reason ?? ""} maxLength={200} onChange={(e) => set({ reason: e.target.value || undefined })} /></Field>;
    case "if":
      return <ConditionEditor value={step.condition} onChange={(condition) => set({ condition })} flow={flow} />;
    case "loop":
      return (
        <>
          <Group label={t("editor.loopMode")}>
            <Seg value={step.mode} onChange={(mode) => set({ mode, count: mode === "count" ? (step.count ?? 10) : step.count, condition: mode === "while" ? (step.condition ?? { expr: "true" }) : step.condition })} options={[{ value: "count", label: t("easy.repeat.count") }, { value: "while", label: t("editor.while") }, { value: "forever", label: t("easy.repeat.until") }]} />
          </Group>
          {step.mode === "count" && <Num label={t("easy.times")} value={step.count ?? 1} min={1} max={10_000_000} onChange={(count) => set({ count })} />}
          {step.mode === "while" && <ConditionEditor value={step.condition ?? { expr: "true" }} onChange={(condition) => set({ condition })} flow={flow} />}
          <VarField label={t("editor.indexVar")} hint={t("editor.indexVarHint")} value={step.indexVar} onChange={(indexVar) => set({ indexVar })} />
          <Field label={t("editor.loopCooldown")} hint={t("editor.loopCooldownHint")}>
            <OptionalDurationInput step={500} value={step.cooldownMs} onChange={(cooldownMs) => set({ cooldownMs })} aria-label={t("editor.loopCooldown")} />
          </Field>
        </>
      );
    case "forEach":
      return (
        <>
          <TableButton step={step} flow={flow} onFlow={onFlow} />
          <ExprInput label={t("editor.list")} value={step.list} onChange={(list) => set({ list })} hint={t("editor.listHint")} />
          <VarField required label={t("editor.itemVar")} value={step.itemVar} onChange={(itemVar) => set({ itemVar })} />
        </>
      );
    case "try":
      return <VarField label={t("editor.errorVar")} value={step.errorVar} onChange={(errorVar) => set({ errorVar })} />;
    case "group":
      return <Field label={t("editor.groupName")}><input className="input" value={step.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} /></Field>;
    case "break":
    case "continue":
      return null;
  }
}

/** The app must have a name in the flow, so an emptied field stays empty (with the reason) until something is typed. */
function LaunchAppField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  const [empty, setEmpty] = useState(false);
  return (
    <Field label={t("editor.app")} hint={t("editor.appHint")} error={empty ? t("editor.appRequired") : null}>
      <AppInput value={empty ? "" : value} onChange={(v) => { setEmpty(!v); if (v) onChange(v); }} label={t("editor.app")} />
    </Field>
  );
}

function ModifierPicker({ value, onChange }: { value: string[]; onChange: (v: ("ctrl" | "alt" | "shift" | "meta")[]) => void }) {
  const t = useT();
  return (
    <Group label={t("editor.modifiers")}>
      <div className="row wrap">
        {(["ctrl", "alt", "shift", "meta"] as const).map((m) => (
          <button key={m} type="button" aria-pressed={value.includes(m)} className={`btn sm${value.includes(m) ? " primary" : ""}`} onClick={() => onChange(value.includes(m) ? (value.filter((x) => x !== m) as ("ctrl" | "alt" | "shift" | "meta")[]) : [...(value as ("ctrl" | "alt" | "shift" | "meta")[]), m])}>
            {m}
          </button>
        ))}
      </div>
    </Group>
  );
}

/** The picture a recorded click finds its button by. */
function LookFields({ look, onChange }: { look: ClickLook; onChange: (look: ClickLook | undefined) => void }) {
  const t = useT();
  return (
    <div className="card stack-sm" style={{ padding: 12, background: "var(--af-bg-2)" }}>
      <div className="row between">
        <span className="label">{t("editor.look")}</span>
        <button type="button" className="btn ghost icon sm" onClick={() => onChange(undefined)} title={t("editor.look.remove")} aria-label={t("editor.look.remove")}><Icon name="Trash2" size={14} /></button>
      </div>
      <img className="look" src={`data:image/png;base64,${look.png}`} alt={t("editor.look.alt")} />
      <p className="hint">{t(platform === "windows" ? "editor.look.body" : "editor.look.windowsOnly")}</p>
      <Field label={t("editor.look.miss")}>
        <select className="select" value={look.onMiss} onChange={(e) => onChange({ ...look, onMiss: e.target.value as ClickLook["onMiss"] })}>
          {(["point", "fail"] as const).map((m) => <option key={m} value={m}>{t(`editor.look.miss.${m}`)}</option>)}
        </select>
      </Field>
    </div>
  );
}

/** Pastes a table for this "for each" step, or changes the one it has. */
function TableButton({ step, flow, onFlow }: { step: Extract<Step, { type: "forEach" }>; flow: Flow; onFlow: (f: Flow) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const table = tableOf(flow.variables, step);
  const live = liveFileOf(flow.steps, step);
  const columns = table || live ? columnsOf(step) : [];
  const taken = new Set(flow.variables.map((v) => v.name));
  for (const c of columns) taken.delete(c.name);
  taken.add(step.itemVar);
  return (
    <>
      <button type="button" className="btn sm" style={{ justifySelf: "start" }} onClick={() => setOpen(true)}><Icon name="Table" size={14} /> {table ? t("editor.table.edit", { n: table.rows.length }) : live ? t("editor.table.live") : t("editor.table.paste")}</button>
      {open && (
        <TableDialog
          initial={table || live ? { rows: table?.rows ?? [], columns } : undefined}
          live={live ?? undefined}
          canReadFiles={platform === "windows" || !!live}
          taken={taken}
          note={(example) => t("table.use", { example })}
          confirmLabel={t("table.insert")}
          onClose={() => setOpen(false)}
          onDone={(rows, cols, live, absent) => {
            setOpen(false);
            const next = live ? withCsvFile(flow, step.id, live, rows.length, cols, absent) : withPastedTable(flow, step.id, rows, cols, absent);
            onFlow(next);
            const left = stillUsed(next, step.id, columns, cols);
            if (left.length) useStore.getState().toast("warning", t("table.stillUsed", { names: left.map((n) => `{{${n}}}`).join(", ") }));
          }}
        />
      )}
    </>
  );
}

/** Kinds of element the Windows engine knows (control_type_id in uia.rs). */
const ELEMENT_ROLES = ["button", "checkbox", "radiobutton", "edit", "combobox", "link", "menuitem", "tabitem", "listitem", "treeitem", "row", "text", "image", "slider", "spinner", "splitbutton", "document", "pane", "window"];

export function TargetEditor({ target, onChange }: { target: Target; onChange: (t: Target) => void }) {
  const t = useT();
  const kinds: Target["kind"][] = ["point", "current", "region", "element", "image", "calc"];
  /** Beside a picture is a kind of its own only in the flow. */
  const picture = target.kind === "image" || target.kind === "near" ? target : null;
  const setPicture = (p: Partial<Extract<Target, { kind: "near" }>>) => {
    const { dx = 0, dy = 0, ...rest } = { ...picture!, ...p } as Extract<Target, { kind: "near" }>;
    onChange(dx || dy ? { ...rest, kind: "near", dx, dy } : { ...rest, kind: "image" });
  };
  const pick = async () => {
    const at = await pickOnScreen();
    if (at) onChange({ kind: "point", x: at.x, y: at.y, space: "normalized", ...(at.display ? { display: at.display.primary ? "primary" : at.display.id } : {}) });
  };
  return (
    <div className="card stack-sm" style={{ padding: 12, background: "var(--af-bg-2)" }}>
      <div className="row between">
        <span className="label">{t("editor.target")}</span>
        <select className="select" style={{ width: "auto", height: 30 }} value={picture ? "image" : target.kind} onChange={(e) => {
          const k = e.target.value as Target["kind"];
          onChange(k === "point" ? { kind: "point", x: 0.5, y: 0.5, space: "normalized" } : k === "current" ? { kind: "current" } : k === "region" ? { kind: "region", x: 0.4, y: 0.4, w: 0.2, h: 0.2, space: "normalized", pick: "center" } : k === "element" ? { kind: "element", selector: {} } : k === "calc" ? { kind: "calc", x: "found[0]", y: "found[1]", space: "screen" } : { kind: "image", ref: "", confidence: 0.9 });
        }} aria-label={t("editor.target")}>
          {kinds.map((k) => <option key={k} value={k}>{t(`targetKind.${k}`)}</option>)}
        </select>
      </div>
      {target.kind === "point" && (
        <>
          <div className="grid" style={COORDS}>
            <Num label="x" value={target.space === "normalized" ? +(target.x * 100).toFixed(2) : target.x} min={target.space === "normalized" ? 0 : -20000} max={target.space === "normalized" ? 100 : 20000} step={target.space === "normalized" ? 0.5 : 1} suffix={target.space === "normalized" ? "%" : "px"} onChange={(v) => onChange({ ...target, x: target.space === "normalized" ? v / 100 : v })} />
            <Num label="y" value={target.space === "normalized" ? +(target.y * 100).toFixed(2) : target.y} min={target.space === "normalized" ? 0 : -20000} max={target.space === "normalized" ? 100 : 20000} step={target.space === "normalized" ? 0.5 : 1} suffix={target.space === "normalized" ? "%" : "px"} onChange={(v) => onChange({ ...target, y: target.space === "normalized" ? v / 100 : v })} />
          </div>
          <div className="row wrap">
            <Seg value={target.space} onChange={(space) => {
              if (space === target.space) return;
              // px to px keeps the numbers; only % ↔ px has no meaning without the screen size.
              const reset = space === "normalized" ? { x: 0.5, y: 0.5 } : target.space === "normalized" ? { x: 400, y: 300 } : {};
              onChange({ ...target, space, ...reset });
            }} options={[{ value: "normalized", label: "%" }, { value: "display", label: t("editor.space.display") }, { value: "screen", label: t("editor.space.screen") }, { value: "window", label: t("editor.space.window") }]} />
            {hasNativeBridge && <button className="btn sm" onClick={pick}><Icon name="Target" size={14} /> {t("easy.pickOnScreen")}</button>}
          </div>
          {target.space !== "window" && <DisplayPicker value={target.display} onChange={(display) => onChange({ ...target, display })} />}
        </>
      )}
      {target.kind === "region" && (
        <>
          <div className="grid" style={COORDS}>
            {(["x", "y", "w", "h"] as const).map((k) => (
              <Num key={k} label={k} value={target.space === "normalized" ? +(target[k] * 100).toFixed(2) : target[k]} min={target.space === "screen" && (k === "x" || k === "y") ? -20000 : 0} max={target.space === "normalized" ? 100 : 20000} step={0.5} suffix={target.space === "normalized" ? "%" : "px"} onChange={(v) => onChange({ ...target, [k]: target.space === "normalized" ? Math.max(k === "w" || k === "h" ? 0.001 : 0, v / 100) : k === "w" || k === "h" ? Math.max(1, v) : target.space === "screen" ? v : Math.max(0, v) })} />
            ))}
          </div>
          <Seg value={target.pick} onChange={(pick) => onChange({ ...target, pick })} options={[{ value: "center", label: t("editor.center") }, { value: "random", label: t("editor.randomPoint") }]} />
          {target.space !== "window" && <DisplayPicker value={target.display} onChange={(display) => onChange({ ...target, display })} />}
        </>
      )}
      {target.kind === "element" && (
        <div className="grid cols-2">
          {(["app", "window", "name", "role", "automationId", "text"] as const).map((k) => (
            <Field key={k} label={k === "app" ? t("editor.app") : k === "window" ? t("editor.windowTitle") : t(`editor.sel.${k}`)}><input className="input" list={k === "role" ? "element-roles" : undefined} maxLength={k === "role" ? 64 : 260} value={target.selector[k] ?? ""} onChange={(e) => onChange({ ...target, selector: { ...target.selector, [k]: e.target.value || undefined } })} /></Field>
          ))}
          <datalist id="element-roles">{ELEMENT_ROLES.map((r) => <option key={r} value={r} />)}</datalist>
        </div>
      )}
      {picture && (
        <>
          <ImageRefField value={picture.ref} onChange={(ref) => setPicture({ ref })} />
          <Num label={t("editor.confidence")} value={Math.round(picture.confidence * 100)} min={50} max={100} suffix="%" onChange={(v) => setPicture({ confidence: v / 100 })} />
          <Group label={t("editor.beside")} hint={t("editor.besideHint")}>
            <div className="grid" style={COORDS}>
              <Num label={t("editor.besideX")} value={picture.kind === "near" ? picture.dx : 0} min={-5000} max={5000} suffix="px" onChange={(v) => setPicture({ dx: Math.round(v) })} />
              <Num label={t("editor.besideY")} value={picture.kind === "near" ? picture.dy : 0} min={-5000} max={5000} suffix="px" onChange={(v) => setPicture({ dy: Math.round(v) })} />
            </div>
          </Group>
          <DisplayPicker value={picture.display} onChange={(display) => setPicture({ display })} label={t("display.scope")} />
        </>
      )}
      {target.kind === "calc" && (
        <>
          <div className="grid" style={COORDS}>
            {(["x", "y"] as const).map((k) => (
              <Field key={k} label={k} error={checkExpr(target[k])}>
                <input className={`input mono${checkExpr(target[k]) ? " invalid" : ""}`} value={target[k]} maxLength={2000} spellCheck={false} onChange={(e) => onChange({ ...target, [k]: e.target.value })} />
              </Field>
            ))}
          </div>
          <p className="hint">{t("editor.calcHint")}</p>
          <Seg value={target.space} onChange={(space) => onChange({ ...target, space })} options={[{ value: "screen", label: t("editor.space.screen") }, { value: "display", label: t("editor.space.display") }, { value: "normalized", label: "0–1" }]} />
          {target.space !== "screen" && <DisplayPicker value={target.display} onChange={(display) => onChange({ ...target, display })} />}
        </>
      )}
      {target.kind === "current" && <p className="hint">{t("editor.currentHint")}</p>}
    </div>
  );
}
